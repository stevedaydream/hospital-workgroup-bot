import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import dotenv from 'dotenv';
import { db } from './db.js';
import { offerImage, chooseImage, cancelImages, expectCaseTable, REUPLOAD_MINUTES } from './image-choice.js';
import { analyzeCaseImage, analyzeMultipleImages, modelLabel, isModelLoaded } from './ai.js';
import { createJob, updateJob, trackModelStage, getJob, latestJobFor, STAGES } from './progress.js';
import { medbaseCommand, medbaseEnabled, MEDBASE_APP_URL, selfPayCommand, getNpNames } from './medbase.js';
import { selfPayPage } from './self-pay.js';
import { parseLeaveMessage } from './leave-message.js';
import { ABROAD_COMMAND, ABROAD_POSTBACK, abroadCommandReply, abroadPostback } from './abroad-message.js';
import { allAnnouncement } from './all-announcement.js';
import { collectShared, handleSharedCommand, handleSharedPostback, SHARED_COMMANDS } from './shared-announcement.js';
import { prepareLeaveAlias, leaveAliasPostback, leaveRegistrationReply } from './leave-alias.js';
import { todayInTaipei, dayOfWeek, nextDispatchDate, dispatchMorningLabel } from './util/date.js';
import { resolveTableDate, normalizeAssignments, correctNpNames, pushSlotPassed } from './case-table.js';
import { featureEnabled, disabledFeatureMessage as disabledMessage } from './features.js';
import { IMAGES_DIR } from './images.js';
import { CASE_PULL_COMMAND, casePullReply } from './case-pull.js';
import { autoRemindersForNotes, formatTaipei, LEAD_MINUTES } from './note-reminders.js';

dotenv.config();

// Confirmed recognition jobs; unconfirmed images live in image-choice.js.
const imageGroupSessions = new Map();
const imageUploadIntents = new Map();
const IMAGE_INTENT_MS = 2 * 60 * 1000;
const imageSessionKey = (sourceId, userId) => JSON.stringify([sourceId, userId]);
export const GROUP_WINDOW_MS = 0; // Recognition begins only after explicit confirmation.


const LINE_CHANNEL_ACCESS_TOKEN = process.env.LINE_CHANNEL_ACCESS_TOKEN;
const LINE_CHANNEL_SECRET = process.env.LINE_CHANNEL_SECRET;
const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
const LIFF_NOTES_ID = process.env.LIFF_NOTES_ID;
const LIFF_DISPATCH_ID = process.env.LIFF_DISPATCH_ID;

// 出國登記 has its own LIFF app when LIFF_TRAVEL_ID is set; otherwise it opens
// through the calendar app, whose /liff/calendar route forwards ?page=travel.
function travelLiffUrl() {
  return process.env.LIFF_TRAVEL_ID
    ? `https://liff.line.me/${process.env.LIFF_TRAVEL_ID}`
    : `https://liff.line.me/${process.env.LIFF_CALENDAR_ID || 'placeholder_calendar_liff_id'}?page=travel`;
}


// ----------------------------------------------------
// Signature Verification
// ----------------------------------------------------
export function verifySignature(rawBody, signature) {
  if (!signature || !LINE_CHANNEL_SECRET) return false;
  const hash = crypto
    .createHmac('SHA256', LINE_CHANNEL_SECRET)
    .update(rawBody)
    .digest('base64');
  return hash === signature;
}

// ----------------------------------------------------
// LINE API Helpers
// ----------------------------------------------------
// Silent placeholders (e.g. a switched-off feature) are never sent to LINE.
const sendable = messages => (Array.isArray(messages) ? messages : [messages]).filter(m => m && !m.silent);

export async function replyMessage(replyToken, messages) {
  messages = sendable(messages);
  if (!messages.length) return;
  const startedAt = Date.now();
  try {
    const response = await fetch('https://api.line.me/v2/bot/message/reply', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${LINE_CHANNEL_ACCESS_TOKEN}`
      },
      body: JSON.stringify({
        replyToken,
        messages: Array.isArray(messages) ? messages : [messages]
      })
    });
    
    if (!response.ok) {
      const errorText = await response.text();
      console.error('LINE reply error:', errorText);
    } else {
      console.log(`[Reply] sent in ${Date.now() - startedAt}ms`);
    }
  } catch (error) {
    console.error('Error sending LINE reply:', error);
  }
}

// Group sizes change rarely; cache them so logging a push does not add a LINE call each time.
const memberCountCache = new Map();
const MEMBER_COUNT_TTL_MS = 6 * 60 * 60 * 1000;
async function pushCost(to) {
  if (to.startsWith('U')) return 1;
  const hit = memberCountCache.get(to);
  if (hit && hit.at > Date.now() - MEMBER_COUNT_TTL_MS) return hit.count;
  const count = await getGroupMemberCount(to);
  if (count != null) memberCountCache.set(to, { count, at: Date.now() });
  return count;
}

/**
 * Pushes count against the monthly quota (replies do not), so every push is
 * logged with why it was sent. LINE bills one per recipient however many
 * message objects one request carries, so a group costs its member count.
 */
export async function pushMessage(to, messages, reason = '其他', { retryKey } = {}) {
  const list = sendable(messages);
  if (!list.length) return false;
  const result = await sendPush(to, list, retryKey);
  const ok = result === true;
  const cost = ok ? await pushCost(to).catch(() => null) : null;
  try { db.push_log.add({ reason, target: to, messages: list.length, cost, ok, error: ok ? null : result }); }
  catch (logError) { console.error('[Push log]', logError.message); }
  return ok;
}

/**
 * Returns true when LINE accepted the push, otherwise the error text. With a
 * retry key, a 409 that names an accepted request means an earlier try got through.
 */
async function sendPush(to, messages, retryKey) {
  try {
    const response = await fetch('https://api.line.me/v2/bot/message/push', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${LINE_CHANNEL_ACCESS_TOKEN}`,
        ...(retryKey ? { 'X-Line-Retry-Key': retryKey } : {})
      },
      body: JSON.stringify({
        to,
        messages
      })
    });

    if (retryKey && response.status === 409 && response.headers.get('x-line-accepted-request-id')) return true;
    if (!response.ok) {
      const errorText = await response.text();
      console.error(`LINE push error to ${to}:`, errorText);
      return `HTTP ${response.status} ${errorText}`;
    }
    return true;
  } catch (error) {
    console.error(`Error sending LINE push to ${to}:`, error);
    return error.message;
  }
}

async function lineGet(path) {
  try {
    const response = await fetch(`https://api.line.me${path}`, {
      headers: { 'Authorization': `Bearer ${LINE_CHANNEL_ACCESS_TOKEN}` },
      signal: AbortSignal.timeout(8000)
    });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

/** Looks up a member's name: the bot's own user list first, then LINE's group member profile. */
function memberName(source) {
  return async userId => (await db.users.getByLineUserId(userId))?.display_name ||
    (source?.groupId ? (await lineGet(`/v2/bot/group/${source.groupId}/member/${userId}`))?.displayName : null) || null;
}

/** A group's display name from LINE; '' for rooms or when LINE does not answer. */
async function getGroupName(groupId) {
  if (!groupId.startsWith('C')) return '';
  return (await lineGet(`/v2/bot/group/${groupId}/summary`))?.groupName || '';
}

/** Members in a group (a push to a group is billed once per member); null if unknown. */
export async function getGroupMemberCount(groupId) {
  const path = groupId.startsWith('R') ? `/v2/bot/room/${groupId}/members/count` : `/v2/bot/group/${groupId}/members/count`;
  return (await lineGet(path))?.count ?? null;
}


/**
 * A link that opens the 1:1 chat with the bot with `text` typed in, so the
 * person's own message gets a free reply there. null when LINE does not answer.
 */
let basicIdCache = null;
export async function privateChatLink(text) {
  basicIdCache ||= (await lineGet('/v2/bot/info'))?.basicId || null;
  return basicIdCache ? `https://line.me/R/oaMessage/${encodeURIComponent(basicIdCache)}/?${encodeURIComponent(text)}` : null;
}
/** This month's push quota: { limit, used } (limit null when unlimited). */
export async function getPushQuota() {
  const [quota, usage] = await Promise.all([lineGet('/v2/bot/message/quota'), lineGet('/v2/bot/message/quota/consumption')]);
  return {
    limit: quota?.type === 'limited' ? quota.value : null,
    used: usage?.totalUsage ?? null
  };
}

async function downloadMessageContent(messageId) {
  const url = `https://api-data.line.me/v2/bot/message/${messageId}/content`;
  const response = await fetch(url, {
    headers: {
      'Authorization': `Bearer ${LINE_CHANNEL_ACCESS_TOKEN}`
    }
  });
  
  if (!response.ok) {
    throw new Error(`Failed to download LINE content: ${response.statusText}`);
  }
  
  return Buffer.from(await response.arrayBuffer());
}

// ----------------------------------------------------
// Rich Flex Messages (JSON)
// ----------------------------------------------------

/** Reply text for 出國: who is away (abroad or on long leave) now, who leaves soon, and the form link. */
function travelSummaryText() {
  const today = todayInTaipei();
  const fmt = (date) => `${date.slice(5).replace('-', '/')}(${dayOfWeek(date).slice(1)})`;
  const where = (t) => t.kind !== '出國' ? `休假・${t.leave_period || '全天'}${t.destination ? ` ${t.destination}` : ''}` : (t.destination || '出國');
  const line = (t) => `• ${t.traveler}｜${where(t)}｜${fmt(t.depart_date)}–${fmt(t.return_date)}` +
    (t.deputy ? `｜代理 ${t.deputy}` : '');
  const trips = db.travels.list();
  const abroad = trips.filter(t => t.depart_date <= today);
  const upcoming = trips.filter(t => t.depart_date > today);

  const parts = ['✈️ NP/醫師休假與出國'];
  parts.push(abroad.length ? '\n今日休假／出國：\n' + abroad.map(line).join('\n') : '\n今日沒有休假或出國登記。');
  if (upcoming.length) parts.push('\n即將休假／出國：\n' + upcoming.map(line).join('\n'));
  parts.push('\n登記或修改：\n' + travelLiffUrl());
  return parts.join('\n');
}

/** A short text with quick-reply buttons for the everyday commands this group has on. */
function quickMenuText(text, sourceId) {
  const on = (feature) => featureEnabled(sourceId, feature);
  const item = (label, message) => ({ type: "action", action: { type: "message", label, text: message } });
  const items = [
    medbaseEnabled && on('duty') && item("📋 近期值班", "近期值班"),
    medbaseEnabled && on('my_schedule') && item("🗓 我的班", "我的班"),
    on('dispatch') && item("📋 今日 Case", "今日 Case"),
    on('calendar') && item("📅 今日行程", "今日行程"),
    on('notes') && item("📝 整理公告", "整理公告"),
    on('travel') && item("休假/出國", "出國"),
    on('medbase_lookup') && item("MedBase 查詢", "MedBase 查詢"),
    on('menu') && item("📖 主選單", "主選單")
  ].filter(Boolean);
  return items.length ? { type: "text", text, quickReply: { items } } : { type: "text", text };
}

// Which feature switch a text command belongs to; null for commands that are
// always available (e.g. 「ID」, needed to set a group up in the first place).
const COMMAND_FEATURES = [
  [/^(選單|menu|助手|說明)$|選單$/, 'menu'],
  [/^(\/notes|編輯筆記)$/, 'notes'],
  [/^(出國|出國登記|登記出國|誰出國|長假|誰請長假|休假|休假登記|誰休假)$/, 'travel'],
  [/^(行事曆|行程|活動|(今日|今天|明日|明天)(行程|活動))$/, 'calendar'],
  [/^(取消轉發|取消發送)$/, 'dispatch'],
  [CASE_PULL_COMMAND, 'dispatch'],
  [/^(辨識照片|取消照片辨識|清空轉發|取消今日轉發)$/, 'image_ai']
];

function commandFeature(text) {
  return COMMAND_FEATURES.find(([re]) => re.test(text))?.[1] ?? null;
}

// One accent colour, grouped two-column tiles, admin tucked into the footer.
const MENU_COLORS = { accent: '#0f5f58', ink: '#17212b', muted: '#66727c', tile: '#f1f6f5', line: '#e1e6e9' };

function menuTile([icon, label, action]) {
  return {
    type: "box", layout: "vertical", flex: 1, spacing: "xs",
    backgroundColor: MENU_COLORS.tile, cornerRadius: "12px", paddingAll: "12px",
    action,
    contents: [
      { type: "text", text: icon, size: "xl", align: "center" },
      { type: "text", text: label, size: "sm", weight: "bold", color: MENU_COLORS.ink, align: "center", wrap: true }
    ]
  };
}

/**
 * A titled group of tiles; nothing when every tile in it is switched off.
 * Three tiles share one row, otherwise two per row, so no row is left half empty.
 */
function menuSection(title, tiles) {
  const items = tiles.filter(Boolean);
  if (!items.length) return [];
  const perRow = items.length === 3 ? 3 : 2;
  const rows = [];
  for (let i = 0; i < items.length; i += perRow) {
    const row = items.slice(i, i + perRow).map(menuTile);
    while (row.length < perRow) row.push({ type: "box", layout: "vertical", flex: 1, contents: [] });
    rows.push({ type: "box", layout: "horizontal", spacing: "sm", contents: row });
  }
  return [
    { type: "text", text: title, size: "xs", weight: "bold", color: MENU_COLORS.muted, margin: "lg" },
    { type: "box", layout: "vertical", spacing: "sm", margin: "sm", contents: rows }
  ];
}

function getMainMenuFlex(sourceId) {
  const on = (feature) => featureEnabled(sourceId, feature);
  const liffUrl = `https://liff.line.me/${LIFF_NOTES_ID}?groupId=${sourceId}`;
  const adminLiffUrl = `https://liff.line.me/${process.env.LIFF_ADMIN_ID || 'placeholder_admin_liff_id'}?groupId=${sourceId}`;
  const calendarLiffUrl = `https://liff.line.me/${process.env.LIFF_CALENDAR_ID || 'placeholder_calendar_liff_id'}?groupId=${sourceId}`;
  const dispatchLiffUrl = `https://liff.line.me/${LIFF_DISPATCH_ID}?groupId=${sourceId}`;
  const uri = (label, link) => ({ type: "uri", label, uri: link });
  // message actions trigger a reply, which LINE does not bill
  const say = (label, text) => ({ type: "message", label, text });
  const schedule = medbaseEnabled;

  return {
    type: "flex",
    altText: "醫院工作助手 - 主選單",
    contents: {
      type: "bubble",
      size: "giga",
      body: {
        type: "box",
        layout: "vertical",
        paddingAll: "20px",
        contents: [
          { type: "text", text: "醫院工作助手", size: "lg", weight: "bold", color: MENU_COLORS.accent },
          { type: "text", text: "點選要使用的功能", size: "xs", color: MENU_COLORS.muted, margin: "xs" },
          ...menuSection("日常", [
            on('notes') && ["📝", "注意事項", uri("注意事項", liffUrl)],
            on('calendar') && ["📅", "行事曆", uri("行事曆", calendarLiffUrl)],
            on('travel') && ["✈️", "休假／出國", uri("休假出國", travelLiffUrl())]
          ]),
          ...menuSection("Case 分配表", [
            on('image_ai') && ["📷", "辨識照片", say("辨識照片", "辨識照片")],
            on('image_ai') && ["🔍", "審查分流", uri("審查分流", dispatchLiffUrl)],
            on('dispatch') && ["📋", "今日 Case", say("今日 Case", "今日 Case")]
          ]),
          ...menuSection("排班", [
            schedule && on('my_schedule') && ["🗓", "我的班", say("我的班", "我的班")],
            schedule && on('duty') && ["👥", "近期值班", say("近期值班", "近期值班")],
            on('medbase_lookup') && ["🔎", "MedBase 查詢", say("MedBase 查詢", "MedBase 查詢")],
            schedule && (on('duty') || on('my_schedule')) && ["📱", "開啟班表", uri("開啟班表", MEDBASE_APP_URL)]
          ])
        ]
      },
      footer: {
        type: "box",
        layout: "horizontal",
        paddingAll: "12px",
        borderColor: MENU_COLORS.line,
        borderWidth: "1px",
        action: uri("管理後台", adminLiffUrl),
        contents: [
          { type: "text", text: "⚙️ 管理後台（群組 ID、醫師對照）", size: "xs", color: MENU_COLORS.muted, align: "center" }
        ]
      }
    }
  };
}

/** Quick reply under a case table result: send the corrected photo straight back to this chat. */
export function caseReuploadMessage() {
  return {
    type: 'text',
    text: `表有更新？${REUPLOAD_MINUTES} 分鐘內按下方「拍照重傳」或「從相簿重傳」，傳到這裡的下一張圖會直接重新辨識並取代這張。`,
    quickReply: { items: [
      { type: 'action', action: { type: 'camera', label: '📷 拍照重傳' } },
      { type: 'action', action: { type: 'cameraRoll', label: '🖼️ 從相簿重傳' } }
    ] }
  };
}

function getOcrSummaryFlex(dispatchedGroups, hasUro, messageId, sourceId, dateWarning = null, tableDate = nextDispatchDate()) {
  const selectUrl = `https://liff.line.me/${LIFF_DISPATCH_ID}?msgId=${messageId}&sourceId=${sourceId}`;
  
  const contents = [
    {
      type: "text",
      text: "📋 Case 分配表自動分流結果",
      weight: "bold",
      size: "md",
      color: "#17212b"
    },
    {
      type: "text",
      text: `📅 ${tableDate === todayInTaipei() ? '今日' : '明日'}（${Number(tableDate.slice(5, 7))}/${Number(tableDate.slice(8, 10))}）的分配表`,
      color: "#4f5d68",
      size: "xs",
      margin: "sm"
    }
  ];

  if (dateWarning) {
    contents.push({
      type: "text",
      text: `⚠️ ${dateWarning}`,
      color: "#be123c",
      weight: "bold",
      size: "xs",
      margin: "md",
      wrap: true
    });
  }

  const listGroups = (title, groups) => {
    contents.push({ type: "text", text: title, color: "#4f5d68", size: "xs", margin: "md", weight: "bold", wrap: true });
    groups.forEach(g => contents.push({ type: "text", text: `• ${g.name}`, color: "#36434e", size: "xs", margin: "xs", wrap: true }));
  };
  const pushGroups = dispatchedGroups.filter(g => g.push);
  const shareGroups = dispatchedGroups.filter(g => !g.push);
  if (pushGroups.length) listGroups(`【已自動排程${dispatchMorningLabel(tableDate)} 07:30 推播】：`, pushGroups);
  if (shareGroups.length) listGroups('【請按「分享分配表到群組」傳送（不扣推播額度）】：', shareGroups);
  if (!dispatchedGroups.length) {
    contents.push({
      type: "text",
      text: "【沒有比對到已設定對應的醫師】",
      color: "#4f5d68",
      size: "xs",
      margin: "md"
    });
  }

  if (hasUro) {
    contents.push({
      type: "separator",
      color: "#e1e6e9",
      margin: "md"
    });
    contents.push({
      type: "text",
      text: "⚠️ 偵測到今日有 URO (泌尿科) 刀表，請務必點擊下方按鈕審查今日負責人。",
      color: "#be123c",
      size: "xs",
      margin: "md",
      wrap: true
    });
  } else {
    contents.push({
      type: "text",
      text: "所有發送對象已自動比對完成。若發現有錯，可點擊下方按鈕進行手動調整。",
      color: "#047857",
      size: "xs",
      margin: "md",
      wrap: true
    });
  }

  // Sharing sends the photo as the person who taps, so it does not use the bot's push quota.
  contents.push({
    type: "button",
    action: { type: "uri", label: "📤 分享分配表到群組", uri: `${selectUrl}&share=1` },
    style: "primary",
    color: "#1d4ed8",
    margin: "md",
    height: "sm"
  });

  // Always render the Review & Adjust Button
  contents.push({
    type: "button",
    action: {
      type: "uri",
      label: "🔍 審查與修改今日轉發名單",
      uri: selectUrl
    },
    style: "primary",
    color: "#0f766e",
    margin: "md",
    height: "sm"
  });

  // Add the cancel button at the bottom of the card
  contents.push({
    type: "separator",
    color: "#e1e6e9",
    margin: "md"
  });
  contents.push({
    type: "button",
    action: {
      type: "message",
      label: "🗑️ 取消今日所有轉發任務",
      text: "取消今日轉發"
    },
    style: "secondary",
    height: "sm",
    margin: "md"
  });

  return {
    type: "flex",
    altText: "Case 分配表分流排程結果",
    contents: {
      type: "bubble",
      size: "giga",
      header: {
        type: "box",
        layout: "vertical",
        backgroundColor: "#e6f4f2",
        paddingAll: "15px",
        contents: [
          {
            type: "text",
            text: "醫院工作助手 - 分流系統",
            color: "#0f5f58",
            weight: "bold",
            size: "sm"
          }
        ]
      },
      body: {
        type: "box",
        layout: "vertical",
        backgroundColor: "#ffffff",
        paddingAll: "20px",
        spacing: "xs",
        contents: contents
      }
    }
  };
}

function getAutoNotesAddedFlex(addedNotes, sourceId) {
  const liffUrl = `https://liff.line.me/${LIFF_NOTES_ID}?groupId=${sourceId}`;
  const contents = [
    {
      type: "text",
      text: "✨ AI 已自動新增病房公告",
      weight: "bold",
      size: "md",
      color: "#17212b"
    },
    {
      type: "text",
      text: "偵測到公告內容，已自動儲存至病房注意事項管理目錄：",
      color: "#4f5d68",
      size: "xs",
      margin: "sm",
      wrap: true
    },
    {
      type: "separator",
      color: "#e1e6e9",
      margin: "md"
    }
  ];

  addedNotes.forEach((note, idx) => {
    contents.push({
      type: "box",
      layout: "vertical",
      margin: "md",
      spacing: "xs",
      contents: [
        {
          type: "text",
          text: `📌 類別/標題：${note.title}`,
          color: "#0f766e",
          weight: "bold",
          size: "sm"
        },
        {
          type: "text",
          text: note.content,
          color: "#36434e",
          size: "xs",
          wrap: true
        }
      ]
    });
    if (idx < addedNotes.length - 1) {
      contents.push({
        type: "separator",
        color: "#eef1f3",
        margin: "md"
      });
    }
  });

  contents.push({
    type: "separator",
    color: "#e1e6e9",
    margin: "md"
  });

  contents.push({
    type: "button",
    action: {
      type: "uri",
      label: "📝 開啟注意事項目錄",
      uri: liffUrl
    },
    style: "primary",
    color: "#047857",
    margin: "md",
    height: "sm"
  });

  return {
    type: "flex",
    altText: "AI 圖片自動新增公告通知",
    contents: {
      type: "bubble",
      size: "giga",
      header: {
        type: "box",
        layout: "vertical",
        backgroundColor: "#e5f5ee",
        paddingAll: "15px",
        contents: [
          {
            type: "text",
            text: "醫院工作助手 - 公告系統",
            color: "#065f46",
            weight: "bold",
            size: "sm"
          }
        ]
      },
      body: {
        type: "box",
        layout: "vertical",
        backgroundColor: "#ffffff",
        paddingAll: "20px",
        spacing: "xs",
        contents: contents
      }
    }
  };
}

function getAutoCalendarAddedFlex(addedEvents, sourceId) {
  const liffUrl = `https://liff.line.me/${process.env.LIFF_CALENDAR_ID || 'placeholder_calendar_liff_id'}?groupId=${sourceId}`;
  const contents = [
    {
      type: "text",
      text: "📅 AI 已自動新增行程活動",
      weight: "bold",
      size: "md",
      color: "#17212b"
    },
    {
      type: "text",
      text: "偵測到行事曆排程，已自動儲存至病房行事曆：",
      color: "#4f5d68",
      size: "xs",
      margin: "sm",
      wrap: true
    },
    {
      type: "separator",
      color: "#e1e6e9",
      margin: "md"
    }
  ];

  addedEvents.forEach((evt, idx) => {
    let timeStr = evt.time ? ` ⏰ ${evt.time}` : '';
    let locStr = evt.location ? ` 📍 ${evt.location}` : '';
    
    contents.push({
      type: "box",
      layout: "vertical",
      margin: "md",
      spacing: "xs",
      contents: [
        {
          type: "text",
          text: `📌 ${evt.date}${timeStr}${locStr}`,
          color: "#6d28d9",
          weight: "bold",
          size: "xs"
        },
        {
          type: "text",
          text: evt.title,
          color: "#36434e",
          weight: "bold",
          size: "sm",
          wrap: true
        },
        evt.description ? {
          type: "text",
          text: evt.description,
          color: "#4f5d68",
          size: "xs",
          wrap: true
        } : null
      ].filter(Boolean)
    });
    if (idx < addedEvents.length - 1) {
      contents.push({
        type: "separator",
        color: "#eef1f3",
        margin: "md"
      });
    }
  });

  contents.push({
    type: "separator",
    color: "#e1e6e9",
    margin: "md"
  });

  contents.push({
    type: "button",
    action: {
      type: "uri",
      label: "📅 開啟病房行事曆",
      uri: liffUrl
    },
    style: "primary",
    color: "#6d28d9",
    margin: "md",
    height: "sm"
  });

  return {
    type: "flex",
    altText: "AI 圖片自動新增行程通知",
    contents: {
      type: "bubble",
      size: "giga",
      header: {
        type: "box",
        layout: "vertical",
        backgroundColor: "#f1ebfd",
        paddingAll: "15px",
        contents: [
          {
            type: "text",
            text: "醫院工作助手 - 行事曆系統",
            color: "#5b21b6",
            weight: "bold",
            size: "sm"
          }
        ]
      },
      body: {
        type: "box",
        layout: "vertical",
        backgroundColor: "#ffffff",
        paddingAll: "20px",
        spacing: "xs",
        contents: contents
      }
    }
  };
}

/**
 * Handles batch image analysis after the debounce window expires.
 * @param {string} sourceId - LINE Group/Room/User ID
 */
/** Every button link in a set of messages, for the progress page. */
function resultLinks(messages) {
  const links = [];
  const walk = node => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    if (node.type === 'uri' && node.uri) links.push({ label: node.label || '開啟', uri: node.uri });
    Object.values(node).forEach(walk);
  };
  walk(messages);
  return links;
}

/**
 * Image results go privately to whoever pressed the button rather than to the
 * group: a group push is billed once per member, a private one once. The
 * progress page shows the same text and links, in case the private push fails
 * because the person has not added the bot as a friend.
 */
function sendResult(session, sourceId, messages) {
  const list = Array.isArray(messages) ? messages : [messages];
  session.job.result_texts = list.map(m => m.text || m.altText).filter(Boolean);
  session.job.links = resultLinks(list);
  session.job.resultMessages = list;
}

export const VIEW_RESULT_COMMAND = '查看結果';
const viewResultQuickReply = jobId => ({ items: [
  { type: 'action', action: { type: 'postback', label: '📋 查看結果', data: `viewresult:${jobId}`, displayText: VIEW_RESULT_COMMAND } }
] });

/**
 * Results are pulled, not pushed: the person taps 查看結果 (or types it) and
 * the result comes back as a reply, which costs no push quota.
 */
export function viewResultReply(job, chatId, userId) {
  if (!job) return { type: 'text', text: '找不到這次的辨識結果（超過 1 小時或伺服器重啟過）。已建立的公告和行程可在注意事項、行事曆查看。' };
  if (job.ownerId && job.ownerId !== userId) return { type: 'text', text: '只有按下辨識按鈕的人可以查看這次結果。' };
  if (!job.resultMessages) {
    return { type: 'text', text: `還在處理中（${STAGES[job.stage] || job.stage}），請稍候再點「查看結果」。\n即時進度：${BASE_URL}/progress.html?job=${job.id}`, quickReply: viewResultQuickReply(job.id) };
  }
  const messages = [...job.resultMessages];
  // A corrected case table is expected in whichever chat the result was opened.
  if (job.caseReupload) {
    expectCaseTable(chatId, job.caseReupload.userId, job.caseReupload.targetId);
    messages.push(caseReuploadMessage());
  }
  return messages.slice(0, 5);
}

/** Downloads the photos and runs recognition for `sourceId`; the result waits for `userId` to pull it. */
async function startImageJob(replyToken, sourceId, userId, ids, announcementOnly, intro) {
  const sessionKey = imageSessionKey(sourceId, userId);
  const job = createJob(userId);
  await replyMessage(replyToken, {
    type: 'text',
    text: `${intro}\n完成後請點下方「📋 查看結果」（或輸入「查看結果」）取得結果。\n即時進度：${BASE_URL}/progress.html?job=${job.id}`,
    quickReply: viewResultQuickReply(job.id)
  });
  try {
    const buffers = [];
    for (const id of ids) {
      const buffer = await downloadMessageContent(id);
      buffers.push(buffer);
      if (!announcementOnly) await fs.writeFile(path.join(IMAGES_DIR, `${id}.jpg`), buffer);
    }
    // Each confirmation gets its own key so parallel jobs cannot overwrite one another.
    const jobKey = `${sessionKey}:${job.id}`;
    imageGroupSessions.set(jobKey, { buffers, messageIds: ids, job, announcementOnly, userId });
    await triggerBatchProcess(sourceId, jobKey);
  } catch (error) {
    job.resultMessages = [{ type: 'text', text: '圖片讀取失敗，請重新傳送並選擇新增公告。' }];
    updateJob(job, { stage: 'failed', error: error.message });
  }
}

async function triggerBatchProcess(sourceId, sessionKey) {
  const session = imageGroupSessions.get(sessionKey);
  if (!session) return;

  imageGroupSessions.delete(sessionKey);
  imageUploadIntents.delete(sessionKey);
  if (!featureEnabled(sourceId, 'image_ai')) {
    sendResult(session, sourceId, disabledMessage('image_ai'));
    updateJob(session.job, { stage: 'done', resultLabel: '功能已關閉' });
    return;
  }
  if (session.announcementOnly) {
    const seen = new Set();
    const unique = session.buffers.map((buffer, i) => ({ buffer, id: session.messageIds[i], hash: crypto.createHash('sha256').update(buffer).digest('hex') }))
      .filter(({ hash }) => {
        if (seen.has(hash) || db.general_notes.hasImportedImage(hash)) return false;
        seen.add(hash);
        return true;
      });
    if (!unique.length) {
      sendResult(session, sourceId, { type: 'text', text: `♻️ 這些圖片已建立過公告，已略過，未重複新增。\n公告目錄：https://liff.line.me/${LIFF_NOTES_ID}?groupId=${sourceId}` });
      updateJob(session.job, { stage: 'done', resultLabel: '已略過重複圖片' });
      return;
    }
    session.buffers = unique.map(item => item.buffer);
    session.messageIds = unique.map(item => item.id);
  }
  console.log(`[Batch Process] Starting processing of ${session.buffers.length} images for ${sourceId}`);

  // Use the last uploaded image message ID as the reference
  const messageId = session.messageIds[session.messageIds.length - 1];

  // Progress lives on the page linked from the first reply; the outcome goes
  // out as ONE private push to the person who pressed the button.
  const { job } = session;
  const resultMessages = [];
  const stage = trackModelStage(job, { isModelLoaded, modelLabel });
  const { onAttempt } = stage;

  try {
    updateJob(job, { stage: 'recognizing', imageCount: session.buffers.length });

    let ocrResult;
    if (!session.announcementOnly && session.buffers.length === 1) {
      // Single image: Classify and process
      ocrResult = await analyzeCaseImage(session.buffers[0], onAttempt);
    } else {
      // Multiple images: Consolidate as ward announcements
      ocrResult = await analyzeMultipleImages(session.buffers, onAttempt);
    }
    stage.stop();

    if (!featureEnabled(sourceId, 'image_ai')) {
      sendResult(session, sourceId, disabledMessage('image_ai'));
      updateJob(job, { stage: 'done', resultLabel: '功能已關閉' });
      return;
    }

    console.log('Batch Analysis Result:', ocrResult);

    // Decision 8·9: the fallback stays automatic, but the group must be told
    // that the photos left the local machine.
    if (ocrResult.fallbackReason) {
      resultMessages.push({
        type: "text",
        text: "☁️ 本機 AI 暫時無法連線，本次照片已改上傳至 Google Gemini 雲端辨識。"
      });
    }

    if (ocrResult.type === 'WARD_NOTE') {
      // --- 🔴 WARD_NOTE Pipeline: Auto-Create Notices ---
      const notes = Array.isArray(ocrResult.notes) ? ocrResult.notes : [];
      const { created: addedNotes, skipped, similar = [] } = db.general_notes.importFromImages(
        notes, session.buffers.map(buffer => crypto.createHash('sha256').update(buffer).digest('hex')),
        { sourceId, userId: session.userId || '' }
      );
      if (skipped > 0) {
        resultMessages.push({ type: 'text', text: `♻️ 已略過 ${skipped} 筆重複公告，未重複新增。\n公告目錄：https://liff.line.me/${LIFF_NOTES_ID}?groupId=${sourceId}` });
      }
      if (similar.length > 0) {
        const titles = [...new Set(similar.map(note => note.title))].join('、');
        resultMessages.push({ type: 'text', text: `⚠️ 疑似已有相同公告：${titles}\n已暫存 ${similar.length} 筆至「待確認公告」。若攔錯，可直接補建，不用重新辨識。\nhttps://liff.line.me/${LIFF_NOTES_ID}?groupId=${sourceId}#note-reviews` });
      }

      if (addedNotes.length > 0) {
        const flexNotesCard = getAutoNotesAddedFlex(addedNotes, sourceId);
        resultMessages.push(flexNotesCard);
        const reminders = autoRemindersForNotes(addedNotes, notes, sourceId);
        if (reminders.length > 0) {
          resultMessages.push({ type: 'text', text: `🔔 已設定上課提醒，開始前 ${LEAD_MINUTES} 分鐘會把公告裡的連結傳到本群組：\n${reminders.map(r => `• ${r.note.title}｜${formatTaipei(Date.parse(r.startAt))} 開始`).join('\n')}\n時間有誤可在公告目錄修改或取消：https://liff.line.me/${LIFF_NOTES_ID}?groupId=${sourceId}` });
        }
      } else if (skipped === 0 && similar.length === 0) {
        resultMessages.push({
          type: "text",
          text: "⚠️ AI 判斷此圖片為公告，但未能解析出任何具體公告項目。"
        });
      }
    } else if (ocrResult.type === 'CALENDAR') {
      // --- 🔴 CALENDAR Pipeline: Auto-Create Calendar Events ---
      const addedEvents = [];
      if (ocrResult.events && Array.isArray(ocrResult.events)) {
        for (const evt of ocrResult.events) {
          const created = await db.group_events.create(sourceId, {
            title: evt.title,
            date: evt.date,
            time: evt.time || null,
            location: evt.location || null,
            description: evt.description || null,
            created_by: 'AI 自動生成'
          });
          addedEvents.push(created);
        }
      }

      if (addedEvents.length > 0) {
        const flexCalendarCard = getAutoCalendarAddedFlex(addedEvents, sourceId);
        resultMessages.push(flexCalendarCard);
      } else {
        resultMessages.push({
          type: "text",
          text: "⚠️ AI 判斷此圖片為行事曆排程，但未能解析出任何具體活動項目。"
        });
      }
    } else if (ocrResult.type === 'CASE_TABLE') {
      // --- 🔴 CASE_TABLE Pipeline: Schedule case dispatch ---
      // The date printed on the table decides which day it is for; upload time only as a fallback.
      const { date: tableDate, warning: dateWarning } = resolveTableDate(ocrResult.date);
      const assignments = correctNpNames(normalizeAssignments(ocrResult.assignments), await getNpNames(tableDate));
      db.case_tables.save(messageId, tableDate, assignments);
      const pushPassed = pushSlotPassed(tableDate);

      // Resolve mappings
      const dispatchedGroups = [];
      let hasUro = false;

      // Process Direct Doctors (names in the NP rows count too, in case the list missed one)
      const doctorNames = [...new Set([
        ...(Array.isArray(ocrResult.doctors) ? ocrResult.doctors : []),
        ...assignments.flatMap(row => row.doctors.map(d => d.name))
      ].filter(name => typeof name === 'string' && name.trim()))];
      for (const docName of doctorNames) {
        const mappings = await db.doctor_group_mapping.getByMatchKey(docName);
        for (const map of mappings) {
          if (!featureEnabled(map.line_group_id, 'dispatch')) continue;
          if (map.type === 'DIRECT') {
            await db.daily_dispatch_cache.add(map.line_group_id, messageId, true, tableDate);
            dispatchedGroups.push({ name: `${map.group_name} (${docName}醫師)`, push: !pushPassed && featureEnabled(map.line_group_id, 'dispatch_push') });
          }
        }
      }

      // Process Flexible Departments (e.g. URO)
      if (ocrResult.departments && Array.isArray(ocrResult.departments)) {
        for (const deptCode of ocrResult.departments) {
          const mappings = await db.doctor_group_mapping.getByMatchKey(deptCode);
          const flexibleMaps = mappings.filter(m => m.type === 'FLEXIBLE' && featureEnabled(m.line_group_id, 'dispatch'));
          
          if (flexibleMaps.length > 0) {
            if (deptCode.toUpperCase() === 'URO') {
              hasUro = true;
              // Add all to Cache as unconfirmed by default
              for (const map of flexibleMaps) {
                await db.daily_dispatch_cache.add(map.line_group_id, messageId, false, tableDate);
              }
            }
          }
        }
      }

      // A re-upload for the same date replaces the earlier table, so groups it no longer lists stop getting the old photo.
      const dropped = await db.daily_dispatch_cache.dropOtherTables(tableDate, messageId);

      // Send feedback response to group
      const flexSummaryCard = getOcrSummaryFlex(dispatchedGroups, hasUro, messageId, sourceId, dateWarning, tableDate);
      resultMessages.push(flexSummaryCard);
      if (dropped.length > 0) {
        const names = new Map(db.line_groups.getAll().map(g => [g.line_group_id, g.group_name]));
        resultMessages.push({ type: 'text', text: `♻️ 這張取代了先前上傳的 ${tableDate} 分配表，以下群組不在新表上，已取消轉發舊圖：\n${[...new Set(dropped)].map(id => `• ${names.get(id) || id}`).join('\n')}` });
      }
      // When the uploader opens the result, a photo sent back to that chat is the corrected table.
      if (session.userId) job.caseReupload = { userId: session.userId, targetId: sourceId };
    } else {
      // --- 🔴 UNKNOWN/OTHER Pipeline ---
      resultMessages.push({
        type: "text",
        text: "⚠️ AI 無法辨識此圖片為『Case分配表』或『病房公告事項』。請確認圖片內容是否清晰，或使用主選單手動編輯公告。"
      });
    }

    const RESULT_LABELS = { WARD_NOTE: '病房公告', CALENDAR: '行事曆', CASE_TABLE: 'Case 分配表' };
    sendResult(session, sourceId, resultMessages);
    updateJob(job, { stage: 'done', resultLabel: RESULT_LABELS[ocrResult.type] || '無法辨識' });
  } catch (error) {
    stage.stop();
    console.error('Error processing batch images:', error);
    sendResult(session, sourceId, {
      type: "text",
      text: `❌ 圖片整併分析失敗，錯誤原因：${error.message}`
    });
    updateJob(job, { stage: 'failed', error: error.message });
  }
}

// ----------------------------------------------------
// Webhook Web Entry
// ----------------------------------------------------
export async function handleWebhookEvent(event) {
  const sourceIdForGate = event.source?.groupId || event.source?.roomId || event.source?.userId;
  if (event.type === 'postback' && event.postback?.data?.startsWith('sharednotice:')) {
    await handleSharedPostback(event.postback.data, sourceIdForGate, event.source?.userId, messages => replyMessage(event.replyToken, messages));
    return;
  }
  // Kept 7 days so a LINE reply (「登記出國」「整理公告」) can read the message it quotes.
  const cached = event.message;
  if (event.type === 'message' && event.source?.type === 'group' && cached?.id && ['text', 'file', 'audio', 'image'].includes(cached.type) &&
      (featureEnabled(sourceIdForGate, 'travel') || featureEnabled(sourceIdForGate, 'notes'))) {
    db.line_text_messages.save({ id: cached.id, groupId: sourceIdForGate, userId: event.source.userId, type: cached.type,
      text: cached.text || '', fileName: cached.fileName || null, fileSize: cached.fileSize || null, mention: cached.mention });
  }
  if (event.type === 'message' && event.message?.type === 'text' && SHARED_COMMANDS.includes(event.message.text.trim())) {
    const quotedId = event.message.text.trim() === '整理公告' && event.source?.type === 'group' ? event.message.quotedMessageId : null;
    await handleSharedCommand(event.message.text.trim(), sourceIdForGate, event.source?.userId, {
      reply: messages => replyMessage(event.replyToken, messages),
      ...(quotedId ? { quoted: db.line_text_messages.get(quotedId, sourceIdForGate) } : {})
    });
    return;
  }
  if (event.type === 'message' && featureEnabled(sourceIdForGate, 'notes')) {
    // LINE does not identify forwarded text; keep a short sender-scoped buffer, with no AI or downloads here.
    if (event.message?.type === 'file') {
      collectShared(sourceIdForGate, event.source?.userId, event.message);
      await replyMessage(event.replyToken, { type: 'text', text: '已暫存檔案資訊。傳完文字、檔案或連結後，15 分鐘內輸入「整理公告」。確認前不下載檔案；支援 PDF、DOCX、XLSX、TXT／CSV（每檔 10 MB），以及 m4a、mp3 等錄音（50 MB 內，會先轉逐字稿）。' });
      return;
    }
    // Voice messages are ordinary chat too, so they are kept without a reply; 整理公告 mentions them.
    if (event.message?.type === 'audio') {
      collectShared(sourceIdForGate, event.source?.userId, event.message);
      return;
    }
    if (event.message?.type === 'text' && !commandFeature(event.message.text.trim()) && !allAnnouncement(event.message)) {
      collectShared(sourceIdForGate, event.source?.userId, event.message);
    }
  }
  const gatedFeature = event.type === 'message'
    ? (event.message?.type === 'image' ? 'image_ai' : event.message?.type === 'text' ? commandFeature(event.message.text.trim()) : null)
    : event.type === 'postback'
      ? (event.postback?.data?.startsWith('imagechoice:') ? 'image_ai' : event.postback?.data?.startsWith('mbitems:') ? 'medbase_lookup' : event.postback?.data?.startsWith('leavealias:') ? 'leave_autoreg' : event.postback?.data?.startsWith(ABROAD_POSTBACK) ? 'travel' : null)
      : null;
  if (gatedFeature && !featureEnabled(sourceIdForGate, gatedFeature)) {
    if (gatedFeature === 'image_ai') cancelImages(sourceIdForGate, event.source.userId);
    await replyMessage(event.replyToken, disabledMessage(gatedFeature));
    return;
  }
  // Delay from the user sending to us receiving; a redelivery means LINE's
  // first attempt failed, which is where long waits usually come from.
  const delayMs = event.timestamp ? Date.now() - event.timestamp : null;
  const redelivery = event.deliveryContext?.isRedelivery ? ', REDELIVERY' : '';
  console.log(`[Webhook Event] ${new Date().toISOString()} type: ${event.type}, delay: ${delayMs}ms${redelivery}, source: ${JSON.stringify(event.source)}`);

  if (event.type === 'postback' && event.postback?.data?.startsWith('leavealias:')) {
    const sourceId = event.source.groupId || event.source.roomId || event.source.userId;
    if (!featureEnabled(sourceId, 'travel') || !featureEnabled(sourceId, 'leave_autoreg')) return;
    const result = leaveAliasPostback(event.postback.data, event.source, travelLiffUrl());
    if (!result.silent) await replyMessage(event.replyToken, result);
    return;
  }

  if (event.type === 'postback' && event.postback?.data?.startsWith(ABROAD_POSTBACK)) {
    await replyMessage(event.replyToken, await abroadPostback(event.postback.data, event.source, { travelUrl: travelLiffUrl(), lookupName: memberName(event.source) }));
    return;
  }

  if (event.type === 'postback' && event.postback?.data?.startsWith('imagechoice:')) {
    const sourceId = event.source.groupId || event.source.roomId || event.source.userId;
    if (!featureEnabled(sourceId, 'image_ai') || !event.source.userId) return;
    const choice = chooseImage(event.postback.data, sourceId, event.source.userId);
    if (choice.message) {
      await replyMessage(event.replyToken, choice.message);
      return;
    }
    await startImageJob(event.replyToken, sourceId, event.source.userId, choice.ids, choice.announcementOnly,
      `已開始處理 ${choice.ids.length} 張圖片。`);
    return;
  }

  // 查看結果 (button or typed): the image result comes back as a free reply.
  const viewChat = event.source?.groupId || event.source?.roomId || event.source?.userId;
  if (event.type === 'postback' && event.postback?.data?.startsWith('viewresult:')) {
    const job = getJob(event.postback.data.slice('viewresult:'.length));
    await replyMessage(event.replyToken, viewResultReply(job, viewChat, event.source?.userId));
    return;
  }
  if (event.type === 'message' && event.message?.type === 'text' && event.message.text.trim() === VIEW_RESULT_COMMAND && event.source?.userId) {
    await replyMessage(event.replyToken, viewResultReply(latestJobFor(event.source.userId), viewChat, event.source.userId));
    return;
  }

  if (event.type === 'postback' && event.postback?.data?.startsWith('mbitems:')) {
    const sourceId = event.source.groupId || event.source.roomId || event.source.userId;
    const request = selfPayPage(event.postback.data);
    if (!featureEnabled(sourceId, 'medbase_lookup')) return;
    const message = request ? await selfPayCommand(request, event.source, f => featureEnabled(sourceId, f))
      : { type: 'text', text: '分頁資料無效，請重新輸入「自費 關鍵字」。' };
    if (!message.silent) await replyMessage(event.replyToken, message);
    return;
  }

  if (event.type === 'join') {
    // Keep the join quiet: just the group ID, with quick replies; the full menu comes on 「主選單」
    const sourceId = event.source.groupId || event.source.roomId || event.source.userId;
    console.log(`[Webhook Join] Joined group/room/user ID: ${sourceId}`);
    db.line_groups.recordJoin(sourceId, await getGroupName(sourceId));

    await replyMessage(event.replyToken, quickMenuText(`本群組的 LINE ID：\n${sourceId}\n\n輸入「主選單」可開啟完整選單。`, sourceId));
    return;
  }

  if (event.type === 'leave') {
    const sourceId = event.source.groupId || event.source.roomId;
    console.log(`[Webhook Leave] Left group/room ID: ${sourceId}`);
    if (sourceId) db.line_groups.recordLeave(sourceId);
    return;
  }

  if (event.type === 'message') {
    const { message } = event;

    if (message.type === 'text') {
      const text = message.text.trim();
      const sourceId = event.source.groupId || event.source.roomId || event.source.userId;

      if (text === ABROAD_COMMAND) {
        await replyMessage(event.replyToken, await abroadCommandReply(
          { message, source: event.source, today: todayInTaipei(new Date(event.timestamp || Date.now())) },
          { travelUrl: travelLiffUrl(), lookupName: memberName(event.source) }));
        return;
      }

      const announcement = event.source.type === 'group' && message.id ? allAnnouncement(message) : null;
      if (announcement) {
        if (!featureEnabled(sourceId, 'notes')) {
          await replyMessage(event.replyToken, disabledMessage('notes'));
          return;
        }
        const user = event.source.userId && await db.users.getByLineUserId(event.source.userId);
        const result = db.general_notes.importFromImages([announcement], [`line-text:${message.id}`], {
          sourceId, userId: event.source.userId || '', updatedBy: user?.display_name || 'LINE @all 公告', reviewOnly: true
        });
        const link = `https://liff.line.me/${LIFF_NOTES_ID}?groupId=${sourceId}`;
        await replyMessage(event.replyToken, {
          type: 'text', text: result.created.length
            ? `📝 已將 @all 訊息記錄為公告／提醒：${announcement.title}\n${link}`
            : result.similar?.length
              ? `📝 @all 訊息已暫存至「待確認公告」7 天，可先 AI 整理、修改草稿，再確認發布。\n${link}#note-reviews`
              : `♻️ 這則 @all 公告已記錄，未重複新增。\n${link}`
        });
        return;
      }

      if (event.source.type === 'group' && event.source.userId && message.id &&
          featureEnabled(sourceId, 'travel') && featureEnabled(sourceId, 'leave_autoreg')) {
        const parsed = parseLeaveMessage(text, todayInTaipei(new Date(event.timestamp || Date.now())));
        if (parsed) {
          if (parsed.error) {
            await replyMessage(event.replyToken, { type: 'text', text: `尚未登記休假：${parsed.error}` });
            return;
          }
          const user = await db.users.getByLineUserId(event.source.userId);
          const meta = {
            messageId: message.id, sourceId, userId: event.source.userId, by: user?.display_name || 'LINE 群組訊息'
          };
          const pending = await prepareLeaveAlias(parsed.trip, meta, travelLiffUrl());
          const result = pending || leaveRegistrationReply(db.travels.importFromLine(parsed.trip, meta), parsed.trip, travelLiffUrl());
          if (!result.silent) await replyMessage(event.replyToken, result);
          return;
        }
      }

      if (CASE_PULL_COMMAND.test(text)) {
        await replyMessage(event.replyToken, await casePullReply(text, event.source));
        return;
      }

      const medbaseReply = await medbaseCommand(text, event.source, (f) => featureEnabled(sourceId, f));
      if (medbaseReply) {
        if (!medbaseReply.silent) await replyMessage(event.replyToken, medbaseReply);
        return;
      }

      if (text === '辨識照片' || text === '取消照片辨識') {
        if (!event.source.userId) return;
        const key = imageSessionKey(sourceId, event.source.userId);
        cancelImages(sourceId, event.source.userId);
        const session = imageGroupSessions.get(key);
        if (session) {
          clearTimeout(session.timer);
          imageGroupSessions.delete(key);
          updateJob(session.job, { stage: 'done', resultLabel: '已取消' });
        }
        imageUploadIntents.delete(key);
        // Prune unused requests without keeping a timer alive for each sender.
        for (const [pendingKey, expires] of imageUploadIntents) {
          if (expires <= Date.now()) imageUploadIntents.delete(pendingKey);
        }
        if (text === '辨識照片') imageUploadIntents.set(key, Date.now() + IMAGE_INTENT_MS);
        await replyMessage(event.replyToken, {
          type: 'text',
          text: text === '辨識照片'
            ? '請直接傳送圖片，選擇「新增公告」「連續圖片公告」或「辨識 Case 表／行程」。未點選不會處理。'
            : '已取消等待上傳及尚未開始的照片辨識。'
        });
      } else if (text === '選單') {
        await replyMessage(event.replyToken, quickMenuText('要做什麼？點下方按鈕，或輸入「主選單」看全部功能。', sourceId));
      } else if (text === 'menu' || text.endsWith('選單') || text === '助手' || text === '說明') {
        await replyMessage(event.replyToken, getMainMenuFlex(sourceId));
      } else if (text === '/notes' || text === '編輯筆記') {
        const liffUrl = `https://liff.line.me/${LIFF_NOTES_ID}?groupId=${sourceId}`;
        await replyMessage(event.replyToken, {
          type: "text",
          text: `📝 點選此連結編輯注意事項：\n${liffUrl}`
        });
      } else if (text === '出國' || text === '出國登記' || text === '誰出國' || text === '長假' || text === '誰請長假' || text === '休假' || text === '休假登記' || text === '誰休假') {
        await replyMessage(event.replyToken, { type: 'text', text: travelSummaryText() });
      } else if (text === '行事曆' || text === '行程' || text === '活動') {
        const liffUrl = `https://liff.line.me/${process.env.LIFF_CALENDAR_ID || 'placeholder_calendar_liff_id'}?groupId=${sourceId}`;
        await replyMessage(event.replyToken, {
          type: "text",
          text: `📅 點選此連結查看病房行事曆與排程：\n${liffUrl}`
        });
      } else if (text === '今日行程' || text === '今天活動' || text === '今日活動' || text === '今天行程') {
        if (sourceId) {
          try {
            const now = new Date();
            const tzOffset = 8 * 60 * 60 * 1000;
            const todayStr = new Date(now.getTime() + tzOffset).toISOString().split('T')[0];
            
            const events = await db.group_events.getAll(sourceId);
            const todayEvents = events.filter(e => e.date === todayStr);
            
            if (todayEvents.length === 0) {
              await replyMessage(event.replyToken, {
                type: "text",
                text: `📅 今日 (${todayStr}) 尚無排定任何活動或報告。`
              });
            } else {
              let resp = `📅 今日 (${todayStr}) 活動排程如下：\n\n`;
              todayEvents.forEach((e, idx) => {
                const timeStr = e.time ? `⏰ ${e.time} ` : '';
                const locStr = e.location ? `📍 ${e.location} ` : '';
                resp += `${idx + 1}. ${timeStr}${locStr}${e.title}\n`;
                if (e.description) resp += `   └ 備註: ${e.description}\n`;
              });
              await replyMessage(event.replyToken, {
                type: "text",
                text: resp.trim()
              });
            }
          } catch (err) {
            console.error('Failed to query today events:', err);
            await replyMessage(event.replyToken, {
              type: "text",
              text: "❌ 查詢今日行程時發生錯誤。"
            });
          }
        }
      } else if (text === '明日行程' || text === '明天活動' || text === '明日活動' || text === '明天行程') {
        if (sourceId) {
          try {
            const now = new Date();
            const tzOffset = 8 * 60 * 60 * 1000;
            const tomorrowStr = new Date(now.getTime() + 24 * 60 * 60 * 1000 + tzOffset).toISOString().split('T')[0];
            
            const events = await db.group_events.getAll(sourceId);
            const tomorrowEvents = events.filter(e => e.date === tomorrowStr);
            
            if (tomorrowEvents.length === 0) {
              await replyMessage(event.replyToken, {
                type: "text",
                text: `📅 明日 (${tomorrowStr}) 尚無排定任何活動或報告。`
              });
            } else {
              let resp = `📅 明日 (${tomorrowStr}) 活動排程如下：\n\n`;
              tomorrowEvents.forEach((e, idx) => {
                const timeStr = e.time ? `⏰ ${e.time} ` : '';
                const locStr = e.location ? `📍 ${e.location} ` : '';
                resp += `${idx + 1}. ${timeStr}${locStr}${e.title}\n`;
                if (e.description) resp += `   └ 備註: ${e.description}\n`;
              });
              await replyMessage(event.replyToken, {
                type: "text",
                text: resp.trim()
              });
            }
          } catch (err) {
            console.error('Failed to query tomorrow events:', err);
            await replyMessage(event.replyToken, {
              type: "text",
              text: "❌ 查詢明日行程時發生錯誤。"
            });
          }
        }
      } else if (text === '取消轉發' || text === '取消發送') {
        if (sourceId) {
          await db.daily_dispatch_cache.remove(sourceId);
          await replyMessage(event.replyToken, {
            type: "text",
            text: `❌ 已取消此群組${dispatchMorningLabel(nextDispatchDate())} 07:30 的 Case 分配表自動轉發任務。`
          });
        }
      } else if (text === '清空轉發' || text === '取消今日轉發') {
        await db.daily_dispatch_cache.clearAll();
        await replyMessage(event.replyToken, {
          type: "text",
          text: `🗑️ 已成功清空所有科室的分配表自動轉發排程，${dispatchMorningLabel(nextDispatchDate())} 07:30 將不會發送任何圖片。`
        });
      } else if (text.toUpperCase() === 'ID' || text === '群組ID' || text === '查詢ID') {
        if (sourceId) {
          await replyMessage(event.replyToken, {
            type: "text",
            text: `ℹ️ 本群組/聊天的 LINE ID 為：\n${sourceId}`
          });
        }
      }
    }

    if (message.type === 'image') {
      const sourceId = event.source.groupId || event.source.roomId || event.source.userId;
      if (!featureEnabled(sourceId, 'image_ai') || !event.source.userId) return;
      const prompt = offerImage(sourceId, event.source.userId, message.id);
      if (prompt?.recognize) {
        const { ids, targetId } = prompt.recognize;
        if (!featureEnabled(targetId, 'image_ai')) return;
        await startImageJob(event.replyToken, targetId, event.source.userId, ids, false, '收到新的分配表，開始重新辨識，會取代先前上傳的同日分配表。');
      } else if (prompt) await replyMessage(event.replyToken, prompt);
    }
  }
}
