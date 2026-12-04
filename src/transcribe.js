// Recordings become text through LiveCatch (H:\project\livecatch), which runs
// Qwen3-ASR on this PC and coordinates the GPU with Port Monitor. Its
// /osce/v1/analysis endpoint with analyze:false only transcribes; 整理公告 then
// organizes the transcript with the bot's own model. Nothing leaves the PC.

const BASE = (process.env.LIVECATCH_URL || 'http://127.0.0.1:8765').replace(/\/+$/, '');
export const MAX_AUDIO_BYTES = 50 * 1024 * 1024;
const UNREACHABLE = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'EADDRNOTAVAIL']);

const MIME = { m4a: 'audio/x-m4a', mp4: 'audio/mp4', aac: 'audio/aac', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', webm: 'audio/webm' };
export const AUDIO_FILES = /\.(m4a|mp4|aac|mp3|wav|ogg|webm)$/i;
/** LINE voice messages are m4a; files go by their extension. */
export const audioMime = name => MIME[String(name || '').match(AUDIO_FILES)?.[1]?.toLowerCase()] || 'audio/x-m4a';

/**
 * Transcript of a recording, one "[m:ss] sentence" per line.
 * Waits while LiveCatch is busy with a class or an OSCE session.
 */
export async function transcribeAudio(buffer, mime, { pollMs = 5000, timeoutMs = 45 * 60000, fetchImpl = fetch } = {}) {
  if (!buffer?.length) throw new Error('錄音是空的');
  if (buffer.length > MAX_AUDIO_BYTES) throw new Error('錄音超過 50 MB，請剪短或分段');
  const call = async (path, options = {}) => {
    try {
      return await fetchImpl(`${BASE}/osce/v1/analysis${path}`, { ...options, signal: AbortSignal.timeout(60000) });
    } catch (error) {
      if (UNREACHABLE.has(error.cause?.code ?? error.code)) throw new Error(`轉逐字稿需要 LiveCatch，但它沒有開啟（${BASE}）`);
      throw error;
    }
  };
  const submitted = await call('', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ audio_base64: buffer.toString('base64'), mime, analyze: false })
  });
  const job = await submitted.json().catch(() => ({}));
  if (!submitted.ok || !job.id) throw new Error(`LiveCatch 不收這個錄音：${job.detail || `HTTP ${submitted.status}`}`);
  const deadline = Date.now() + timeoutMs;
  try {
    for (;;) {
      await new Promise(resolve => setTimeout(resolve, pollMs));
      const view = await (await call(`/${job.id}`)).json();
      if (view.status === 'done') {
        if (!view.transcript?.trim()) throw new Error('轉出來的逐字稿是空的');
        return view.transcript.trim();
      }
      if (view.status === 'error') throw new Error(`轉逐字稿失敗：${view.error || '原因不明'}`);
      if (Date.now() > deadline) throw new Error(`轉逐字稿超過 ${Math.round(timeoutMs / 60000)} 分鐘仍未完成${view.waiting ? `（${view.waiting}）` : ''}`);
    }
  } finally {
    // The transcript is ours now; LiveCatch keeps nothing (a running job refuses, and expires in two days).
    await call(`/${job.id}`, { method: 'DELETE' }).catch(() => {});
  }
}
