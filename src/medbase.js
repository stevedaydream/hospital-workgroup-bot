import { disabledFeatureMessage } from './features.js';
import crypto from 'crypto';
import dotenv from 'dotenv';
import { db } from './db.js';
import { todayInTaipei, addDays, dayOfWeek } from './util/date.js';
import { doctorRoster } from './doctor-roster.js';
import { medbaseLinkCommand } from './medbase-links.js';
import { selfPayRequest, selfPayResults } from './self-pay.js';

dotenv.config();

// MedBase scheduling system (H:\project\medbase). The bot only talks to its
// read-only /api/bot entry on medbase-mobile. The attending roster exposes only
// names, departments and titles; credentials and other contact fields stay there.
//
// LINE pushes are billed per group member (200/month on the free plan), so
// every query here is answered with a free reply; only swap notices (one
// person), publish notices and opt-in reminders (one group each) are pushed.

const MEDBASE_API_URL = (process.env.MEDBASE_API_URL || 'https://medbase-mobile.vercel.app').replace(/\/+$/, '');
const MEDBASE_API_KEY = process.env.MEDBASE_API_KEY || '';
const MEDBASE_NOTIFY_SECRET = process.env.MEDBASE_NOTIFY_SECRET || '';
const LINE_BOT_BASIC_ID = process.env.LINE_BOT_BASIC_ID || '@270auclk';
export const MEDBASE_APP_URL = `${MEDBASE_API_URL}/schedule`;
export const DEFAULT_MEDBASE_GROUP = '9A9B';

const NOTIFY_MAX_SKEW_MS = 5 * 60 * 1000;
const MY_SCHEDULE_DAYS = 7;

export const medbaseEnabled = Boolean(MEDBASE_API_KEY);
if (medbaseEnabled) console.log(`MedBase: integration enabled (${MEDBASE_API_URL})`);

// MedBase reads go through Google Apps Script and take seconds, so schedule
// and duty answers are kept for a while. Swap notices and newly published
// schedules clear them early; edits nobody announces show up within the TTL.
// Self-pay items stay live: MedBase rechecks the asker's permission on every page.
const CACHED_ACTIONS = new Set(['day', 'duty', 'person']);
const MEDBASE_CACHE_MS = 10 * 60 * 1000;
const MEDBASE_CACHE_MAX = 500;
const medbaseCache = new Map();   // key → { at, promise }

export function clearMedbaseCache() {
  medbaseCache.clear();
}

function callMedbase(action, args = {}) {
  if (!CACHED_ACTIONS.has(action)) return callMedbaseLive(action, args);
  const key = `${action}:${JSON.stringify(args)}`;
  const hit = medbaseCache.get(key);
  if (hit && Date.now() - hit.at < MEDBASE_CACHE_MS) return hit.promise;
  // The promise itself is kept, so questions asked at the same moment share one request.
  const promise = callMedbaseLive(action, args);
  medbaseCache.set(key, { at: Date.now(), promise });
  promise.catch(() => { if (medbaseCache.get(key)?.promise === promise) medbaseCache.delete(key); });
  if (medbaseCache.size > MEDBASE_CACHE_MAX) medbaseCache.delete(medbaseCache.keys().next().value);
  return promise;
}

async function callMedbaseLive(action, args = {}) {
  const res = await fetch(`${MEDBASE_API_URL}/api/bot`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${MEDBASE_API_KEY}` },
    body: JSON.stringify({ action, ...args }),
    signal: AbortSignal.timeout(15000)
  });
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export async function getAttendingRoster() {
  if (!medbaseEnabled) throw new Error('尚未設定 MedBase 串接，請先設定 MEDBASE_API_KEY');
  try {
    const result = await callMedbase('attendingRoster');
    return doctorRoster(result.items);
  } catch (error) {
    if (error.message.includes('不允許的操作')) throw new Error('MedBase 尚未提供主治醫師名單，請先部署新版 MedBase 手機 API');
    throw error;
  }
}

// The roster changes rarely; pages that only label departments read it at most hourly.
const ROSTER_CACHE_MS = 60 * 60 * 1000;
let rosterCache = { at: 0, roster: null };
let rosterLoading = null;

function reloadRoster() {
  rosterLoading ??= getAttendingRoster()
    .then(roster => { rosterCache = { at: Date.now(), roster }; })
    .catch(error => console.error('[MedBase] roster for department labels:', error.message))
    .finally(() => { rosterLoading = null; });
  return rosterLoading;
}

/**
 * The attending roster for labels, or null if MedBase is off or unreachable.
 * Only the very first call waits for MedBase; after that an expired copy is
 * returned at once and refreshed in the background, so pages never wait on it.
 */
export async function getCachedRoster() {
  if (!medbaseEnabled) return null;
  if (!rosterCache.roster) {
    await reloadRoster();
  } else if (Date.now() - rosterCache.at >= ROSTER_CACHE_MS) {
    void reloadRoster();
  }
  return rosterCache.roster;
}

/**
 * NP names MedBase knows for `date`: everyone on the NP schedule that day
 * (off duty included) plus the NP duty roster. [] if MedBase is off or fails.
 */
export async function getNpNames(date) {
  if (!medbaseEnabled) return [];
  const [day, duty] = await Promise.allSettled([callMedbase('day', { date }), callMedbase('duty', { date })]);
  for (const r of [day, duty]) if (r.status === 'rejected') console.error('[MedBase] NP names:', r.reason?.message);
  return [day, duty].flatMap(r => (r.status === 'fulfilled' ? r.value.items || [] : []).map(i => i.name));
}

// ----------------------------------------------------
// Formatting
// ----------------------------------------------------
const shortDate = date => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}（${dayOfWeek(date).slice(1)}）`;

// The NP/VS duty table (MedBase home page "今日值班"), same rules as MedBase
// src/shared/duty.ts: NP per ward with 白八/夜八, VS shows 總值 only.
const NP_WARDS = ['9A', '9B', '8A'];
const VS_PRIMARY = '總值';
const SHIFT_LABELS = { 白八: '白🌞', 夜八: '夜🌜' };

/** One day of duty: each NP ward on its own line with a line per shift, then the VS on call. */
async function dutyBlock(date, label) {
  const { items } = await callMedbase('duty', { date });
  const head = `【${label} ${shortDate(date)}】`;
  if (!items.length) return `${head}\n尚無值班資料`;
  const ext = r => (r.extension ? ` ${r.extension}` : '');
  const lines = [];
  for (const ward of NP_WARDS) {
    const rows = items.filter(r => r.ward === ward);
    lines.push(`${ward}　`);
    if (!rows.length) lines.push('未排');
    for (const r of rows) lines.push(`${SHIFT_LABELS[r.shift] ?? r.shift} ${r.name}${ext(r)}`.trim());
  }
  const vs = items.filter(r => r.ward === VS_PRIMARY);
  lines.push(`VS ${VS_PRIMARY}🙏`);
  if (!vs.length) lines.push('未排');
  for (const r of vs) lines.push(`${r.name}${r.his ? `（${r.his}）` : ''}${ext(r)}`);
  return `${head}\n${lines.join('\n')}`;
}

async function dutyText(offsets) {
  const today = todayInTaipei();
  const labels = ['今天', '明天', '後天'];
  const blocks = await Promise.all(offsets.map(o => dutyBlock(addDays(today, o), labels[o])));
  return `📋 ${offsets.length > 1 ? '近期' : ''}值班\n\n${blocks.join('\n\n')}`;
}

// ----------------------------------------------------
// Text commands (all answered by reply)
// ----------------------------------------------------
const DUTY_COMMANDS = [
  { re: /^近期值班$|^誰值班$|^值班$/, offsets: [0, 1] },
  { re: /^(今天|今日)(值班|班表|誰值班)?$/, offsets: [0] },
  { re: /^(明天|明日)(值班|班表|誰值班)?$/, offsets: [1] },
  { re: /^後天(值班|班表|誰值班)?$/, offsets: [2] }
];

function linkHelp() {
  return `🔗 尚未綁定 MedBase。\n請在 MedBase 手機版「設定 → LINE 通知」按「綁定 LINE」，送出自動帶入的訊息即可。\n${MEDBASE_API_URL}/settings`;
}

export async function selfPayCommand(request, source, on = () => true) {
  if (!on('medbase_lookup')) return disabledFeatureMessage('medbase_lookup');
  if (request.query.length > 100) return { type: 'text', text: '搜尋關鍵字請限制在 100 字以內。' };
  if (source.type !== 'user') {
    const command = request.query ? `自費 ${request.query}` : '自費';
    const uri = `https://line.me/R/oaMessage/${encodeURIComponent(LINE_BOT_BASIC_ID)}/?${encodeURIComponent(command)}`;
    return {
      type: 'text',
      text: `自費查詢請在官方帳號私訊進行。\n點下方連結開啟「醫院群組助手」，查詢文字已帶入，按「送出」即可：\n${uri}`,
      quickReply: { items: [{ type: 'action', action: { type: 'uri', label: '開啟官方帳號聊天', uri } }] }
    };
  }
  if (!request.query) return { type: 'text', text: '請輸入「自費 關鍵字」，例如「自費 人工關節」。也可搜尋英文名、院內碼或科別。' };
  if (!medbaseEnabled) return { type: 'text', text: '自費直接查詢尚未設定 MedBase 串接，請聯絡管理者。' };
  const me = source.userId && db.medbase_links.get(source.userId);
  if (!me) return { type: 'text', text: linkHelp() };
  try {
    const result = await callMedbase('items', { his: me.his, query: request.query, offset: request.offset });
    return selfPayResults(result, request, MEDBASE_API_URL);
  } catch (error) {
    const message = error.message.includes('不允許的操作') ? '請先更新 MedBase 手機 API 與 GAS。' : error.message;
    return { type: 'text', text: `自費查詢失敗：${message}` };
  }
}

/**
 * Handles MedBase commands. Returns the reply message, or null when `text`
 * is not a MedBase command (the caller then tries its own commands).
 * `on(feature)` tells whether a feature switch is on for this chat; a command
 * whose feature is off gets a development notice.
 */
export async function medbaseCommand(text, source, on = () => true) {
  const itemRequest = selfPayRequest(text);
  if (itemRequest) return selfPayCommand(itemRequest, source, on);
  const navigation = medbaseLinkCommand(text, MEDBASE_API_URL);
  if (navigation) return on('medbase_lookup') ? navigation : disabledFeatureMessage('medbase_lookup');
  if (!medbaseEnabled) return null;
  const userId = source.userId;

  const link = text.match(/^綁定\s+(\S+)$/);
  if (link) {
    if (source.type !== 'user') {
      return { type: 'text', text: '🔒 綁定碼等同你的身分，請改在與「醫院群組助手」的私訊中傳送，並不要轉傳。' };
    }
    try {
      const r = await callMedbase('redeem', { code: link[1] });
      db.medbase_links.upsert(userId, { his: r.his, name: r.name, group: r.group ?? DEFAULT_MEDBASE_GROUP });
      return { type: 'text', text: `✅ 已綁定 MedBase：${r.name}${r.group ? `（${r.group}）` : ''}\n\n可以輸入「自費 關鍵字」查詢並複製品項資料；有排班身分時，也可使用「我的班」。` };
    } catch (error) {
      return { type: 'text', text: `❌ 綁定失敗：${error.message}` };
    }
  }

  if (text === '解除綁定') {
    const removed = userId && db.medbase_links.remove(userId);
    return { type: 'text', text: removed ? '已解除 MedBase 綁定，之後不會再收到換班通知。' : '你目前沒有綁定 MedBase。' };
  }

  if (/^(我的班|我的班表|我的值班)$/.test(text)) {
    if (!on('my_schedule')) return disabledFeatureMessage('my_schedule');
    const me = userId && db.medbase_links.get(userId);
    if (!me) return { type: 'text', text: linkHelp() };
    // Asked in a group: a person's shifts are their own business. Rather than a
    // billed private push, hand them a one-tap link that asks again in the 1:1
    // chat, where the answer is a free reply. Imported lazily: line.js imports this module.
    if (source.type !== 'user') {
      const { privateChatLink } = await import('./line.js');
      const uri = await privateChatLink('我的班');
      if (!uri) return { type: 'text', text: '🔒 班表只在私訊顯示：請打開與「醫院群組助手」的一對一聊天，輸入「我的班」。' };
      return {
        type: 'template', altText: '🔒 點按鈕在私訊查看你的班表',
        template: { type: 'buttons', text: '🔒 班表只在私訊顯示。點下方按鈕會打開與機器人的私訊並填好「我的班」，按送出即可。', actions: [{ type: 'uri', label: '私訊查看我的班', uri }] }
      };
    }
    let message;
    try {
      const from = todayInTaipei();
      const r = await callMedbase('person', { his: me.his, from, to: addDays(from, MY_SCHEDULE_DAYS - 1) });
      if (!r.found) return { type: 'text', text: '在 MedBase 排班名單中找不到你，請確認帳號仍為啟用狀態。' };
      const lines = r.days.map(d => `${shortDate(d.date)}  ${d.published ? (d.shift || '—') : '未發布'}`);
      message = { type: 'text', text: `🗓 ${r.name} 接下來 ${MY_SCHEDULE_DAYS} 天\n${lines.join('\n')}\n\n完整班表：${MEDBASE_APP_URL}` };
    } catch (error) {
      return { type: 'text', text: `❌ 查詢班表失敗：${error.message}` };
    }
    return message;
  }

  // The duty table is hospital-wide, so it needs neither a linked account nor a group setting.
  const duty = DUTY_COMMANDS.find(c => c.re.test(text));
  if (duty) {
    if (!on('duty')) return disabledFeatureMessage('duty');
    try {
      return { type: 'text', text: await dutyText(duty.offsets) };
    } catch (error) {
      return { type: 'text', text: `❌ 查詢值班失敗：${error.message}` };
    }
  }

  return null;
}

// ----------------------------------------------------
// Swap notices pushed from medbase-mobile /api/swap
// ----------------------------------------------------
/** HMAC-SHA256 over `${timestamp}.${rawBody}`, as sent by medbase mobile/api/_lib/botNotify.ts. */
export function verifyNotifySignature(rawBody, timestamp, signature, now = Date.now()) {
  if (!MEDBASE_NOTIFY_SECRET || !timestamp || !signature) return false;
  if (Math.abs(now - Number(timestamp)) > NOTIFY_MAX_SKEW_MS) return false;
  const expected = crypto.createHmac('sha256', MEDBASE_NOTIFY_SECRET).update(`${timestamp}.${rawBody}`).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Pushes a notice to every LINE account linked to `toHis`; returns how many were sent. */
export async function deliverNotice({ toHis, text }, pushMessage) {
  clearMedbaseCache();   // a swap changed someone's shifts
  const links = db.medbase_links.getByHis(String(toHis || '').trim());
  for (const link of links) {
    await pushMessage(link.line_user_id, { type: 'text', text });
  }
  return links.length;
}

// ----------------------------------------------------
// Scheduled jobs
// ----------------------------------------------------
/** Pushes tomorrow's duty to each group whose reminder time has come (once a day). */
export async function sendDueReminders(pushMessage, now = new Date()) {
  if (!medbaseEnabled) return;
  const today = todayInTaipei();
  const hhmm = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hour12: false }).format(now);
  for (const g of db.medbase_groups.getAll()) {
    if (!g.remind_enabled || g.last_reminded === today || hhmm < g.remind_time) continue;
    // Mark first: a failure must not turn into a push every minute.
    db.medbase_groups.markReminded(g.line_group_id, today);
    try {
      const text = await dutyText([1]);
      await pushMessage(g.line_group_id, { type: 'text', text });
      console.log(`[MedBase] reminder sent to ${g.group_name || g.line_group_id}`);
    } catch (error) {
      console.error(`[MedBase] reminder for ${g.line_group_id} failed:`, error.message);
    }
  }
}

/**
 * Detects newly published / updated schedules for this and next month by
 * comparing sheet versions. The first check of a group only records a baseline.
 */
export async function checkPublished(pushMessage) {
  if (!medbaseEnabled) return;
  const thisYm = todayInTaipei().slice(0, 7).replace('-', '');
  const nextYm = addDays(`${todayInTaipei().slice(0, 7)}-28`, 7).slice(0, 7).replace('-', '');
  const watched = [thisYm, nextYm].map(ym => `Schedule_${ym}`);

  const versionsByGroup = new Map();
  for (const g of db.medbase_groups.getAll()) {
    if (!g.notify_publish) continue;
    try {
      if (!versionsByGroup.has(g.medbase_group)) {
        versionsByGroup.set(g.medbase_group, (await callMedbase('versions', { group: g.medbase_group })).sheets || {});
      }
      const sheets = versionsByGroup.get(g.medbase_group);
      const current = Object.fromEntries(watched.filter(k => sheets[k]).map(k => [k, sheets[k]]));
      const baseline = Object.keys(g.last_versions).length === 0;
      const changed = watched.filter(k => current[k] && current[k] !== g.last_versions[k]);
      db.medbase_groups.setVersions(g.line_group_id, current);
      if (changed.length) clearMedbaseCache();   // a schedule was published or updated
      if (baseline || !changed.length) continue;

      const months = changed.map(k => {
        const ym = k.slice(-6);
        return `${Number(ym.slice(4))} 月${g.last_versions[k] ? '班表已更新' : '班表已發布'}`;
      });
      await pushMessage(g.line_group_id, { type: 'text', text: `📢 ${months.join('、')}（${g.medbase_group}）\n查看：${MEDBASE_APP_URL}` });
      console.log(`[MedBase] publish notice sent to ${g.group_name || g.line_group_id}: ${changed.join(', ')}`);
    } catch (error) {
      console.error(`[MedBase] publish check for ${g.line_group_id} failed:`, error.message);
    }
  }
}
