import { createHash } from 'node:crypto';
import { sharedStore, validateDraft, deadlineReminderTimes } from './shared-announcement-store.js';
import { extractFile, extractLink, readLimited, MAX_FILE_BYTES, SUPPORTED_FILES } from './announcement-files.js';
import { organizeSharedAnnouncement } from './local-ai.js';
import { featureEnabled, disabledFeatureMessage } from './features.js';
import { todayInTaipei } from './util/date.js';
import { db } from './db.js';
import { transcribeAudio, audioMime, AUDIO_FILES, MAX_AUDIO_BYTES } from './transcribe.js';

const inboxes = new Map();
const running = new Map();
const TTL = 15 * 60000;
const pruneInbox = setInterval(() => {
  for (const [key, box] of inboxes) {
    box.items = box.items.filter(item => item.at > Date.now() - TTL);
    if (box.updated <= Date.now() - TTL) inboxes.delete(key);
  }
}, 60000);
pruneInbox.unref();
const keyOf = (source, user) => JSON.stringify([source, user]);
export const SHARED_COMMANDS = ['整理公告', '查看公告草稿', '查看逐字稿', '取消整理公告'];
const linksIn = text => [...new Set(text.match(/https?:\/\/[^\s<>"「」『』]+/g) || [])].map(url => url.replace(/[。，、；！？）)]+$/, ''));

/** What 整理公告 reads from a LINE message: text, a document, or a recording (voice message or audio file). */
export function sharedItem(message, now = Date.now()) {
  if (!message?.id || !['text', 'file', 'audio'].includes(message.type)) return null;
  const audio = message.type === 'audio' || (message.type === 'file' && AUDIO_FILES.test(message.fileName || ''));
  return { id: message.id, type: audio ? 'audio' : message.type, text: message.text || '',
    name: message.fileName || (message.type === 'audio' ? '語音訊息' : ''), size: message.fileSize || 0, at: now };
}

export function collectShared(source, user, message, now = Date.now()) {
  const item = sharedItem(message, now);
  if (!source || !user || !item) return;
  for (const [key, item] of inboxes) if (item.updated <= now - TTL) inboxes.delete(key);
  const key = keyOf(source, user);
  if (!inboxes.has(key) && inboxes.size >= 500) return;
  const box = inboxes.get(key) || { items: [], updated: now, overflow: false };
  box.items = box.items.filter(item => item.at > now - TTL);
  if (box.items.some(item => item.id === message.id)) return;
  if (box.items.length >= 20) box.overflow = true;
  else box.items.push(item);
  box.updated = now;
  inboxes.set(key, box);
}

export function sharedInputs(source, user, now = Date.now()) {
  const box = inboxes.get(keyOf(source, user));
  if (box?.overflow && box.updated > now - TTL) throw new Error('收集內容超過 20 則。請輸入「取消整理公告」，再分批傳送資料');
  return box?.items.filter(item => item.at > now - TTL) || [];
}

async function lineContent(item) {
  return fetch(`https://api-data.line.me/v2/bot/message/${encodeURIComponent(item.id)}/content`, {
    headers: { Authorization: `Bearer ${process.env.LINE_CHANNEL_ACCESS_TOKEN}` }, signal: AbortSignal.timeout(120000)
  });
}

async function lineAudio(item) {
  if (item.size > MAX_AUDIO_BYTES) throw new Error('錄音超過 50 MB，請剪短或分段');
  const response = await lineContent(item);
  if (!response.ok) throw new Error(`下載失敗（HTTP ${response.status}），錄音可能已過期，請重新傳送`);
  return transcribeAudio(Buffer.from(await response.arrayBuffer()), audioMime(item.name));
}

async function lineFile(item) {
  if (!SUPPORTED_FILES.test(item.name)) throw new Error('支援 PDF、DOCX、XLSX、TXT、CSV；其他格式請轉存或改傳截圖使用圖片辨識');
  if (item.size > MAX_FILE_BYTES) throw new Error('檔案超過 10 MB');
  const response = await fetch(`https://api-data.line.me/v2/bot/message/${encodeURIComponent(item.id)}/content`, {
    headers: { Authorization: `Bearer ${process.env.LINE_CHANNEL_ACCESS_TOKEN}` }, signal: AbortSignal.timeout(30000)
  });
  return extractFile(await readLimited(response), item.name);
}

/** The text to organize, plus each recording's transcript to keep beside the draft. */
export async function materializeShared(items, { file = lineFile, link = extractLink, audio = lineAudio } = {}) {
  const parts = [];
  const transcripts = [];
  const links = new Set();
  let total = 0;
  for (const item of items) {
    try {
      const text = item.type === 'file' ? await file(item) : item.type === 'audio' ? await audio(item) : item.text;
      if (item.type === 'audio') transcripts.push({ name: item.name, text });
      parts.push(`【${item.type === 'file' ? `檔案：${item.name}` : item.type === 'audio' ? `錄音逐字稿：${item.name}` : '轉傳文字'}】\n${text}`);
      total += text.length;
      if (item.type === 'text') for (const url of linksIn(item.text)) links.add(url);
    } catch (error) { throw new Error(`${item.name || '文字'}：${error.message}`); }
    if (total > 100000) throw new Error('資料總文字超過 10 萬字，請分批整理');
  }
  if (links.size > 5) throw new Error('一次最多讀取 5 個連結，請分批整理');
  for (const url of links) {
    try {
      const text = await link(url);
      total += text.length;
      parts.push(`【來源連結：${url}】\n${text}`);
    } catch (error) { throw new Error(`連結 ${url}：${error.message}`); }
    if (total > 100000) throw new Error('資料總文字超過 10 萬字，請分批整理');
  }
  if (!parts.length) throw new Error('沒有可整理的內容');
  return { content: parts.join('\n\n'), transcripts };
}

/** Transcripts as kept with the draft: each recording under its own heading. */
export const joinTranscripts = transcripts => transcripts.map(t => transcripts.length > 1 ? `【${t.name}】\n${t.text}` : t.text).join('\n\n');

/** LINE text messages of at most 4500 UTF-16 units, never splitting a surrogate pair. */
function chunks(text, size = 4500) {
  const out = [];
  while (text.length) {
    let length = Math.min(size, text.length);
    if (/[\uD800-\uDBFF]/.test(text[length - 1])) length--;
    out.push(text.slice(0, length));
    text = text.slice(length);
  }
  return out;
}

/** Reply to 查看逐字稿: up to LINE's five messages; the rest is on the notes page after confirming. */
export function transcriptMessages(row) {
  if (!row?.transcript) return [{ type: 'text', text: row?.status === 'processing' ? '還在轉逐字稿或整理，請稍候再試。' : '最近的草稿沒有錄音逐字稿。' }];
  const parts = chunks(`📄 錄音逐字稿（${row.transcript.length} 字，語音辨識結果，可能有錯字）\n\n${row.transcript}`);
  const messages = parts.slice(0, 5).map(text => ({ type: 'text', text }));
  if (parts.length > 5) messages[4] = { type: 'text', text: `${parts[4].slice(0, 4300)}\n\n……逐字稿太長，其餘部分在確認公告後附在注意事項的公告裡。` };
  messages.at(-1).quickReply = VIEW_DRAFT_QUICK_REPLY;
  return messages;
}

/** The group's name as the bot last saw it, for previews read outside the group. */
export function groupLabel(sourceId) {
  try { return db.line_groups.getAll().find(g => g.line_group_id === sourceId)?.group_name || ''; }
  catch { return ''; }
}

/** With a group name, the preview says which group it belongs to (needed when it arrives privately). */
const VIEW_DRAFT_QUICK_REPLY = { items: [{ type: 'action', action: { type: 'message', label: '📋 查看公告草稿', text: '查看公告草稿' } }] };

export function sharedPreview(row, groupName = '') {
  const messages = previewMessages(row);
  if (groupName) messages[0] = { ...messages[0], text: `📍 群組：${groupName}\n${messages[0].text}` };
  return messages;
}

function previewMessages(row) {
  if (row.status === 'processing') return [{ type: 'text', text: '還在下載及整理資料，請稍候再點「查看公告草稿」。', quickReply: VIEW_DRAFT_QUICK_REPLY }];
  if (row.status === 'failed') return [{ type: 'text', text: `尚未建立公告或提醒：${row.error}\n修正資料後重新輸入「整理公告」。可先輸入「取消整理公告」清空收集內容。` }];
  if (row.status !== 'ready' || row.expires_at <= new Date().toISOString()) return [{ type: 'text', text: '這份草稿已處理或到期，未重複新增。' }];
  const draft = validateDraft(JSON.parse(row.draft));
  let text = `📝 公告草稿（尚未發布）\n${draft.title}\n\n${draft.content}\n\n`;
  if (row.transcript) text += `📄 含錄音逐字稿 ${row.transcript.length} 字，輸入「查看逐字稿」可看全文；確認後附在公告最後。\n\n`;
  text += '📅 待建立行程（台灣時間）：\n';
  text += draft.events.length ? draft.events.map((e, i) => `${i + 1}. ${e.date} ${e.time || '時間待確認'} ${e.title}${e.location ? `｜${e.location}` : ''}${e.description ? `\n${e.description}` : ''}`).join('\n') : '沒有可確定日期的課程。';
  text += '\n\n⏰ 待建立期限與一週前提醒（台灣時間）：\n';
  text += draft.deadlines.length ? draft.deadlines.map((e, i) => {
    const due = deadlineReminderTimes(e)[0];
    const schedule = due ? new Date(due).toLocaleString('sv-SE', { timeZone: 'Asia/Taipei' }).slice(0, 16) : '一週前時點已過，不補設提醒';
    return `${i + 1}. ${e.title}｜截止 ${e.date}${e.time ? ` ${e.time}` : ''}\n提醒：${schedule}${e.description ? `\n${e.description}` : ''}`;
  }).join('\n') : '未辨識到明確期限。';
  text += '\n\n提醒規則：課程前一天 09:00、上課前 1 小時，有線上連結的課程另在上課前 10 分鐘傳送連結；期限前 7 天 09:00。只建立未來時點；期限只有日期也可提醒，課程沒有明確開始時間則不設提醒。\n請核對日期、時間與注意事項；有誤請取消後補充資料重傳。草稿保留 7 天。';
  const messages = chunks(text).map(part => ({ type: 'text', text: part }));
  messages.at(-1).quickReply = { items: [
    ['確認含提醒', 'all'], ['僅公告與行程', 'calendar'], ['僅建立公告', 'note'], ['取消', 'cancel']
  ].map(([label, mode]) => ({ type: 'action', action: { type: 'postback', label, data: `sharednotice:${row.id}:${mode}` } })) };
  return messages;
}

/**
 * `quoted` is set when 整理公告 was typed as a LINE reply: the cached message it
 * quotes (db.line_text_messages row), or null when that message is not cached.
 */
export async function handleSharedCommand(text, source, user, { reply, organize = organizeSharedAnnouncement, materialize = materializeShared, quoted }) {
  if (!SHARED_COMMANDS.includes(text)) return false;
  if (!featureEnabled(source, 'notes')) { await reply(disabledFeatureMessage('notes')); return true; }
  if (!user) { await reply({ type: 'text', text: '無法識別傳送者，請重新傳送。' }); return true; }
  const key = keyOf(source, user);
  const latest = sharedStore.latest(source, user);
  if (text === '取消整理公告') {
    inboxes.delete(key);
    if (latest) sharedStore.cancel(latest.id, source, user);
    await reply({ type: 'text', text: '已清空收集內容並取消最近的公告草稿。' });
    return true;
  }
  if (text === '查看逐字稿') {
    await reply(transcriptMessages(latest));
    return true;
  }
  if (text === '查看公告草稿') {
    await reply(latest ? sharedPreview(latest) : { type: 'text', text: '尚無草稿，請先轉傳資料，再輸入「整理公告」。' });
    return true;
  }
  if (running.has(key)) { await reply({ type: 'text', text: '上一批仍在處理，請稍候；完成後可再整理新一批。' }); return true; }
  let items;
  if (quoted !== undefined) {
    // A reply to one message organizes that message alone.
    const item = quoted && sharedItem({ id: quoted.message_id, type: quoted.type, text: quoted.text, fileName: quoted.file_name, fileSize: quoted.file_size });
    if (!item) {
      await reply({ type: 'text', text: quoted?.type === 'image'
        ? '圖片請點圖片下方的「新增公告」選項。'
        : '找不到那則訊息的內容。只能讀 7 天內、本群組的文字、檔案或錄音（機器人自己的訊息不行）。也可以轉傳到群組後再輸入「整理公告」。' });
      return true;
    }
    items = [item];
  } else {
    try { items = sharedInputs(source, user); } catch (error) { await reply({ type: 'text', text: error.message }); return true; }
  }
  if (!items.length) {
    await reply(latest ? sharedPreview(latest) : { type: 'text', text: '請先在本群組轉傳文字、檔案、錄音或檔案連結，15 分鐘內輸入「整理公告」。只收集您本人傳送的最近 20 則資料。支援 PDF、DOCX、XLSX、TXT／CSV（每檔 10 MB）及錄音（LINE 語音訊息或 m4a／mp3 等，50 MB 內）。也可以長按某則訊息 →「回覆」→ 輸入「整理公告」，只整理那一則。圖片請使用圖片的「新增公告」選項。' });
    return true;
  }
  const inputKey = createHash('sha256').update(JSON.stringify(items.map(i => i.id))).digest('hex');
  const { row, started } = sharedStore.begin(source, user, inputKey);
  if (!started) { await reply(sharedPreview(row)); return true; }
  // Reserve before awaiting reply so concurrent webhook deliveries cannot start another batch.
  running.set(key, true);
  const recordings = items.filter(i => i.type === 'audio').length;
  await reply({ type: 'text', text: `${quoted !== undefined ? '開始整理您回覆的那則訊息' : `已收集您最近 15 分鐘的 ${items.length} 則資料，開始讀取及 AI 整理`}，${recordings ? `含 ${recordings} 段錄音要先轉逐字稿，依錄音長度約需 3～20 分鐘` : '約需 1～3 分鐘'}。完成後請點下方「📋 查看公告草稿」（或輸入「查看公告草稿」）核對並確認；也可以到注意事項頁面確認。輸入「取消整理公告」可取消。`, quickReply: VIEW_DRAFT_QUICK_REPLY });
  const work = Promise.resolve().then(async () => {
    const materialized = await materialize(items);
    const { content, transcripts = [] } = typeof materialized === 'string' ? { content: materialized } : materialized;
    if (sharedStore.get(row.id, source, user)?.status !== 'processing') return;
    const draft = validateDraft(await organize(content, todayInTaipei(), { transcript: transcripts.length > 0 }));
    const sources = items.filter(i => i.type === 'file' || i.type === 'audio').map(i => `${i.type === 'audio' ? '錄音' : '檔案'}：${i.name}`);
    for (const item of items.filter(i => i.type === 'text')) sources.push(...linksIn(item.text));
    if (sources.length) draft.content += `\n\n來源：\n${[...new Set(sources)].join('\n')}`;
    if (!featureEnabled(source, 'notes')) throw new Error('本群組注意事項功能已關閉');
    if (!sharedStore.ready(row.id, draft, joinTranscripts(transcripts) || null)) return;
    const box = inboxes.get(key);
    if (box) box.items = box.items.filter(i => !items.some(old => old.id === i.id));
    // No push: the draft waits for 查看公告草稿 (a free reply) or the notes page.
  }).catch(error => {
    sharedStore.fail(row.id, error.message);
  }).finally(() => running.delete(key));
  running.set(key, work);
  return true;
}

export async function handleSharedPostback(data, chat, user, reply) {
  if (!data.startsWith('sharednotice:')) return false;
  const [, id, mode] = data.split(':');
  // Previews arrive privately, so a button pressed there acts on the draft's own group.
  const source = chat === user ? sharedStore.ownedBy(id, user || '')?.source_id : chat;
  try {
    if (!source) throw new Error('只有原傳送者能確認這份草稿');
    if (!featureEnabled(source, 'notes')) { await reply(disabledFeatureMessage('notes')); return true; }
    const row = sharedStore.get(id, source, user || '');
    if (!row) throw new Error('只有原傳送者能在原群組確認這份草稿');
    if (mode === 'cancel') {
      const cancelled = sharedStore.cancel(id, source, user);
      await reply({ type: 'text', text: cancelled ? '已取消這份草稿。' : '草稿已處理或到期。' });
      return true;
    }
    if (mode !== 'note' && !featureEnabled(source, 'calendar')) throw new Error('本群組行事曆已關閉，請改選「僅建立公告」');
    if (mode === 'all' && !featureEnabled(source, 'course_reminder')) throw new Error('本群組課程提醒已關閉，請改選「僅公告與行程」');
    const result = sharedStore.confirm(id, source, user, mode);
    await reply({ type: 'text', text: result.duplicate ? '這份公告已確認，未重複建立。'
      : `✅ 已建立公告、${result.events} 筆行程及 ${result.reminders} 筆提醒。
公告：https://liff.line.me/${process.env.LIFF_NOTES_ID}?groupId=${source}
行事曆：https://liff.line.me/${process.env.LIFF_CALENDAR_ID || 'placeholder_calendar_liff_id'}?groupId=${encodeURIComponent(source)}
輸入「行事曆」可查看或刪除行程，刪除行程也會取消其提醒。` });
  } catch (error) { await reply({ type: 'text', text: `尚未新增：${error.message}` }); }
  return true;
}

let sending = false;
export async function runCourseReminders(send = sendReminder, now = Date.now()) {
  if (sending) return;
  sending = true;
  try {
    sharedStore.prune();
    let count = 0;
    for (const reminder of sharedStore.due(now)) {
      if (!featureEnabled(reminder.source_id, 'notes') || !featureEnabled(reminder.source_id, 'calendar') || !featureEnabled(reminder.source_id, 'course_reminder')) continue;
      if (++count > 50) break;
      try {
        sharedStore.attempted(reminder.id);
        await send(reminder);
        sharedStore.sent(reminder.id);
      } catch (error) { console.error('[Course reminder] delivery failed:', error.message); }
    }
  } finally { sending = false; }
}

// Goes through pushMessage so these group pushes show up in the admin push log.
async function sendReminder(reminder) {
  const { pushMessage } = await import('./line.js');
  const ok = await pushMessage(reminder.source_id, { type: 'text', text: reminder.text }, '整理公告提醒', { retryKey: reminder.id });
  if (!ok) throw new Error('LINE 推播失敗');
}
