import { randomBytes } from 'node:crypto';
import { db } from './db.js';
import { parseTravel } from './travel.js';
import { daysBetween } from './util/date.js';

// 「登記出國」 typed as a LINE reply to a colleague's casual message, such as
// 「小霙 1／567，想小出一下台灣，可能會預個45678」. LINE does not let a bot read
// a quoted message, so group texts are kept for CACHE_DAYS and looked up by
// quotedMessageId. Nothing is written until someone taps 確認登記.

export const ABROAD_COMMAND = '登記出國';
export const ABROAD_POSTBACK = 'abroad:';
export const CACHE_DAYS = 7;
const PENDING_MS = 24 * 60 * 60 * 1000;
const MAX_SPAN_DAYS = 60;

/** Text without its @mentions, which carry display names and digits. */
export function stripMentions(text, mention) {
  let content = String(text || '');
  const spans = (mention?.mentionees || []).filter(m => Number.isInteger(m?.index) && Number.isInteger(m?.length) && m.index >= 0 && m.length > 0);
  for (const m of spans.sort((a, b) => b.index - a.index)) content = content.slice(0, m.index) + ' ' + content.slice(m.index + m.length);
  return content.replace(/@\S+/g, ' ');
}

/** 「柳春霙（公務用）62847」→「柳春霙」; null when nothing name-like is left. */
export function cleanDisplayName(name) {
  const cleaned = String(name || '').replace(/[（(［\[【〔].*?[）)］\]】〕]/gu, '').replace(/[^\p{Script=Han}A-Za-z]/gu, '');
  return cleaned.length >= 2 && cleaned.length <= 20 ? cleaned : null;
}

const consecutive = digits => digits.length >= 3 && [...digits].every((d, i) => i === 0 || Number(d) === Number(digits[i - 1]) + 1);

/**
 * Every date the message names, spanned from first to last: the leave around
 * a trip is part of it (1/567 abroad + 預 45678 → 1/4–1/8).
 * Reads 1/4-1/8, 1/4~8, 1/5,6,7, 1/567, 1月4日到8日, and a bare 45678 or
 * 4-8號 after a month has been named.
 */
export function parseAbroadDates(text, today) {
  let s = String(text || '').normalize('NFKC').replace(/[、，]/g, ',').replace(/\d{1,2}:\d{2}/g, ' ');
  const days = [];
  let lastMonth = null;
  let bad = false;
  const push = (month, day) => {
    if (month < 1 || month > 12 || day < 1 || day > 31) { bad = true; return; }
    days.push({ month, day, order: days.length });
  };
  const dayList = digits => {
    if (digits.length <= 2) return [Number(digits)];
    if (consecutive(digits)) return [...digits].map(Number);
    bad = true;
    return [];
  };
  const RANGE = '\\s*(?:-|~|到|至|—|–)\\s*';
  const dated = new RegExp(`(?<!\\d)(\\d{1,2})\\s*(?:/|月)\\s*(\\d{1,8})(?!\\d)\\s*[日號]?(?:${RANGE}(?:(\\d{1,2})\\s*(?:/|月)\\s*)?(\\d{1,2})(?!\\d)\\s*[日號]?|((?:\\s*,\\s*\\d{1,2}(?!\\d)\\s*[日號]?)+))?`, 'g');
  s = s.replace(dated, (_, m, d, m2, d2, list) => {
    const month = Number(m);
    lastMonth = month;
    if (d2) {
      if (d.length > 2) { bad = true; return ' '; }
      push(month, Number(d));
      const endMonth = m2 ? Number(m2) : month;
      lastMonth = endMonth;
      push(endMonth, Number(d2));
    } else {
      dayList(d).forEach(day => push(month, day));
      if (list) list.match(/\d{1,2}/g).forEach(day => push(month, Number(day)));
    }
    return ' ';
  });
  if (lastMonth) {
    s.replace(new RegExp(`(?<!\\d)(\\d{1,2})${RANGE}(\\d{1,2})(?!\\d)\\s*[日號]`, 'g'), (_, a, b) => { push(lastMonth, Number(a)); push(lastMonth, Number(b)); return ' '; })
      .replace(/(?<!\d)(\d{3,8})(?!\d)/g, (_, run) => { if (consecutive(run)) run.split('').forEach(d => push(lastMonth, Number(d))); return ' '; });
  }
  if (bad) return { error: '日期寫法看不懂' };
  if (!days.length) return { error: '訊息裡沒有日期' };

  // No year is ever written: a date more than a month back means next year,
  // and a range that wraps from December into January crosses the year.
  const year = Number(today.slice(0, 4));
  const iso = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const valid = v => new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
  let base = year;
  const first = iso(year, days[0].month, days[0].day);
  if (valid(first) && daysBetween(first, today) > 30) base++;
  let prevMonth = days[0].month;
  const dates = [];
  for (const { month, day } of days) {
    if (month < prevMonth && prevMonth - month > 6) base++;
    prevMonth = month;
    const date = iso(base, month, day);
    if (!valid(date)) return { error: `沒有 ${month}/${day} 這天` };
    dates.push(date);
  }
  dates.sort();
  const departDate = dates[0], returnDate = dates.at(-1);
  if (daysBetween(departDate, returnDate) > MAX_SPAN_DAYS) return { error: `日期跨了超過 ${MAX_SPAN_DAYS} 天` };
  return { departDate, returnDate };
}

const NOT_A_NAME = /^(各位|大家|全員|同仁|同事|本人|我們|主任|學長|學姐|學弟|學妹|今天|明天|下週|下周|這週|這周)$/;

/**
 * The trip a quoted message describes. A message that starts with a full
 * name (「王小明 1/5-1/8 日本」) is about that person; otherwise about its
 * sender, whose LINE name is cleaned of notes like （公務用）.
 */
export function abroadTripFrom({ text, mention, authorName, sourceId }, today) {
  const content = stripMentions(text, mention).replace(/\s+/g, ' ').trim();
  const dates = parseAbroadDates(content, today);
  if (dates.error) return { error: dates.error };
  const lead = content.normalize('NFKC').match(/^([\p{Script=Han}]{2,4})\s*\d/u)?.[1];
  const named = lead && !NOT_A_NAME.test(lead) && !/^[小阿老大]/.test(lead) ? lead : null;
  const traveler = db.person_aliases.resolve(named || cleanDisplayName(authorName) || '', sourceId);
  if (!traveler) return { error: '認不出是誰要出國' };
  const original = Array.from(content).slice(0, 150).join('');
  return parseTravel({
    kind: '出國', traveler, destination: '', purpose: '休假旅遊',
    departDate: dates.departDate, returnDate: dates.returnDate,
    note: `由 LINE 訊息登記：「${original}」`
  });
}

const WEEKDAYS = '日一二三四五六';
const showDate = iso => { const [y, m, d] = iso.split('-').map(Number); return `${m}/${d}（${WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]}）`; };
const withEdit = (url, id) => url + (url.includes('?') ? '&' : '?') + `edit=${id}`;
const action = (token, op) => ABROAD_POSTBACK + JSON.stringify({ token, op });

export function abroadConfirmCard(pending, travelUrl) {
  const t = pending.trip;
  const year = t.depart_date.slice(0, 4);
  const span = daysBetween(t.depart_date, t.return_date) + 1;
  const row = (label, value) => ({ type: 'box', layout: 'baseline', spacing: 'sm', contents: [
    { type: 'text', text: label, size: 'sm', color: '#66727c', flex: 2 },
    { type: 'text', text: value, size: 'sm', wrap: true, flex: 7 }
  ] });
  return { type: 'flex', altText: `登記出國？${t.traveler} ${t.depart_date}～${t.return_date}`, contents: {
    type: 'bubble',
    body: { type: 'box', layout: 'vertical', spacing: 'md', contents: [
      { type: 'text', text: '✈️ 要登記這筆出國嗎？', weight: 'bold', size: 'lg', wrap: true },
      row('姓名', t.traveler),
      row('期間', `${year} ${showDate(t.depart_date)}～${showDate(t.return_date)}，共 ${span} 天`),
      row('原文', t.note.replace(/^由 LINE 訊息登記：/, '')),
      { type: 'text', text: '日期取訊息中最早到最晚的一天（含預假）。按「確認登記」才會寫入，24 小時內有效。', size: 'xs', color: '#66727c', wrap: true }
    ] },
    footer: { type: 'box', layout: 'vertical', spacing: 'sm', contents: [
      { type: 'button', style: 'primary', color: '#0f5f58', height: 'sm', action: { type: 'postback', label: '確認登記', data: action(pending.token, 'ok'), displayText: '確認登記出國' } },
      { type: 'button', height: 'sm', action: { type: 'uri', label: '改用表單登記', uri: travelUrl } },
      { type: 'button', height: 'sm', action: { type: 'postback', label: '取消', data: action(pending.token, 'cancel'), displayText: '取消登記出國' } }
    ] }
  } };
}

/**
 * Reply to 「登記出國」. `lookupName(userId)` gives the sender's LINE name.
 * Group texts must already be cached with db.line_text_messages.save.
 */
export async function abroadCommandReply({ message, source, today }, { travelUrl, lookupName }) {
  if (source.type !== 'group') return { type: 'text', text: '請在群組裡，長按同仁的出國訊息 →「回覆」→ 輸入「登記出國」。' };
  if (!message.quotedMessageId) return { type: 'text', text: `請長按同仁的出國訊息 →「回覆」→ 輸入「登記出國」，我會讀那則訊息的日期。\n也可以直接用表單登記：\n${travelUrl}` };
  const quoted = db.line_text_messages.get(message.quotedMessageId, source.groupId);
  if (!quoted) return { type: 'text', text: `找不到那則訊息的內容。只能讀 ${CACHE_DAYS} 天內、本群組的文字訊息（機器人自己的訊息不行）。\n請改用表單登記：\n${travelUrl}` };
  if (db.travels.importedMessage(quoted.message_id)) return { type: 'text', text: `那則訊息已經登記過了，查看或修改：\n${travelUrl}` };
  const authorName = quoted.user_id ? await lookupName(quoted.user_id) : null;
  const parsed = abroadTripFrom({ text: quoted.text, mention: quoted.mention, authorName, sourceId: source.groupId }, today);
  if (parsed.error) return { type: 'text', text: `沒有登記：${parsed.error}。\n請改用表單登記：\n${travelUrl}` };
  const pending = db.pending_abroad.create(randomBytes(12).toString('hex'), parsed.trip, {
    messageId: quoted.message_id, sourceId: source.groupId, requestedBy: source.userId || '', authorId: quoted.user_id || '',
    expiresAt: Date.now() + PENDING_MS
  });
  return abroadConfirmCard(pending, travelUrl);
}

/** 確認登記 / 取消: only the person who asked or the message's sender. */
export async function abroadPostback(data, source, { travelUrl, lookupName }) {
  let request;
  try { request = JSON.parse(data.slice(ABROAD_POSTBACK.length)); } catch { request = null; }
  if (!request || typeof request.token !== 'string') return { type: 'text', text: '這張確認卡無效，請重新回覆訊息「登記出國」。' };
  const pending = db.pending_abroad.get(request.token);
  if (!pending || pending.status !== 'pending' || pending.expires_at < Date.now()) return { type: 'text', text: '這張確認卡已處理或過期，請重新回覆訊息「登記出國」。' };
  if (source.type !== 'group' || source.groupId !== pending.source_group_id || ![pending.requested_by, pending.author_user_id].includes(source.userId)) {
    return { type: 'text', text: '只有輸入「登記出國」的人或原訊息發送者可以確認。' };
  }
  if (request.op === 'cancel') {
    db.pending_abroad.finish(request.token, 'cancelled');
    return { type: 'text', text: '已取消，沒有登記出國。' };
  }
  if (request.op !== 'ok') return { type: 'text', text: '這張確認卡無效，請重新回覆訊息「登記出國」。' };
  const by = (source.userId && await lookupName(source.userId)) || 'LINE 群組訊息';
  const result = db.travels.importAbroad(pending, by);
  if (result.status === 'duplicate') return { type: 'text', text: `那則訊息已經登記過了，查看或修改：\n${travelUrl}` };
  const t = result.registration;
  const heading = result.status === 'created' ? '✅ 已登記出國' : `⚠️ ${t.traveler} 這段期間已有出國登記，沒有重複新增`;
  return { type: 'text', text: `${heading}\n${t.traveler}｜${t.depart_date}～${t.return_date}\n目的地、航班、代理人可在這裡補上：\n${withEdit(travelUrl, t.id)}` };
}

