import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SQLITE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'view-result-')), 'test.db');
process.env.LINE_CHANNEL_ACCESS_TOKEN = 'test-token';
const { viewResultReply, privateChatLink } = await import('../src/line.js');
const { createJob, latestJobFor, updateJob } = await import('../src/progress.js');

test('查看結果 replies with the finished result, waits while running, and stays with its owner', () => {
  const job = createJob('Uowner');
  const waiting = viewResultReply(job, 'Cgroup', 'Uowner');
  assert.match(waiting.text, /還在處理中/);
  assert.equal(waiting.quickReply.items[0].action.data, `viewresult:${job.id}`);

  job.resultMessages = [{ type: 'text', text: '已建立 2 則公告' }];
  updateJob(job, { stage: 'done' });
  assert.deepEqual(viewResultReply(job, 'Cgroup', 'Uowner'), [{ type: 'text', text: '已建立 2 則公告' }]);
  assert.match(viewResultReply(job, 'Cgroup', 'Uother').text, /只有按下辨識按鈕的人/);
  assert.match(viewResultReply(null, 'Cgroup', 'Uowner').text, /找不到/);
  assert.equal(latestJobFor('Uowner'), job);
  assert.equal(latestJobFor('Unobody'), null);
});

test('a case-table result opened in a chat offers the re-upload there, within LINE\'s five messages', () => {
  const job = createJob('Ucase');
  job.resultMessages = Array.from({ length: 5 }, (_, i) => ({ type: 'text', text: `m${i}` }));
  job.caseReupload = { userId: 'Ucase', targetId: 'Ctarget' };
  updateJob(job, { stage: 'done' });
  const reply = viewResultReply(job, 'Cgroup', 'Ucase');
  assert.equal(reply.length, 5);
  const withRoom = createJob('Ucase');
  withRoom.resultMessages = [{ type: 'text', text: 'summary' }];
  withRoom.caseReupload = { userId: 'Ucase', targetId: 'Ctarget' };
  assert.match(viewResultReply(withRoom, 'Cgroup', 'Ucase').at(-1).text, /重傳/);
});

test('the 我的班 link opens the 1:1 chat with the command typed in', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async url => { calls++; assert.match(String(url), /\/v2\/bot\/info$/); return Response.json({ basicId: '@abc1234' }); };
  try {
    assert.equal(await privateChatLink('我的班'), `https://line.me/R/oaMessage/%40abc1234/?${encodeURIComponent('我的班')}`);
    await privateChatLink('我的班');
    assert.equal(calls, 1, 'the bot ID is fetched once');
  } finally { globalThis.fetch = realFetch; }
});
