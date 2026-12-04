import test from 'node:test';
import assert from 'node:assert/strict';
import { transcribeAudio, audioMime } from '../src/transcribe.js';

test('recordings go to LiveCatch transcript-only and the job is removed afterwards', async () => {
  const calls = [];
  const views = [{ status: 'queued', waiting: '有課程任務在跑' }, { status: 'done', transcript: '[0:00] 您好\n' }];
  const fetchImpl = async (url, options = {}) => {
    calls.push([options.method || 'GET', url, options.body && JSON.parse(options.body)]);
    if (options.method === 'POST') return Response.json({ id: 'job1', status: 'queued' }, { status: 202 });
    if (options.method === 'DELETE') return new Response(null, { status: 204 });
    return Response.json(views.shift());
  };
  assert.equal(await transcribeAudio(Buffer.from('m4a'), audioMime('晨會.M4A'), { pollMs: 0, fetchImpl }), '[0:00] 您好');
  assert.deepEqual(calls[0][2], { audio_base64: Buffer.from('m4a').toString('base64'), mime: 'audio/x-m4a', analyze: false });
  assert.match(calls[0][1], /\/osce\/v1\/analysis$/);
  assert.equal(calls.at(-1)[0], 'DELETE');
  assert.match(calls.at(-1)[1], /\/job1$/);
});

test('failures say what went wrong', async () => {
  const refused = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };
  await assert.rejects(transcribeAudio(Buffer.from('a'), 'audio/x-m4a', { fetchImpl: refused }), /LiveCatch.*沒有開啟/);
  const errored = async (url, options = {}) => options.method === 'POST' ? Response.json({ id: 'j' }, { status: 202 })
    : options.method === 'DELETE' ? new Response(null, { status: 204 }) : Response.json({ status: 'error', error: '錄音幾乎沒有聲音' });
  await assert.rejects(transcribeAudio(Buffer.from('a'), 'audio/x-m4a', { pollMs: 0, fetchImpl: errored }), /錄音幾乎沒有聲音/);
  await assert.rejects(transcribeAudio(Buffer.alloc(0), 'audio/x-m4a'), /空的/);
  assert.equal(audioMime('a.mp3'), 'audio/mpeg');
  assert.equal(audioMime(''), 'audio/x-m4a');
});
