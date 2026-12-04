import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { parseAbroadDates, cleanDisplayName, stripMentions } from '../src/abroad-message.js';

const TODAY = '2026-12-04';

test('casual dates are spanned from first to last, leave included', () => {
  const span = text => { const r = parseAbroadDates(text, TODAY); return r.error || `${r.departDate}~${r.returnDate}`; };
  assert.equal(span('各位，小霙 1／567，想小出一下台灣，可能會預個45678喔～'), '2027-01-04~2027-01-08');
  assert.equal(span('1/4-1/8 日本'), '2027-01-04~2027-01-08');
  assert.equal(span('12/30～1/2 去韓國'), '2026-12-30~2027-01-02');
  assert.equal(span('12/28-30 出國'), '2026-12-28~2026-12-30');
  assert.equal(span('1/5、6、7 出去玩'), '2027-01-05~2027-01-07');
  assert.equal(span('1月10日到15日 出國'), '2027-01-10~2027-01-15');
  assert.equal(span('2/4 出發，預 3-6號'), '2027-02-03~2027-02-06');
  assert.equal(span('12/20 10:30 的飛機，12/24 回來'), '2026-12-20~2026-12-24');
});

test('messages without readable dates are refused, not guessed', () => {
  assert.match(parseAbroadDates('下個月想出國', TODAY).error, /沒有日期/);
  assert.match(parseAbroadDates('1/135 出國', TODAY).error, /看不懂/);
  assert.match(parseAbroadDates('2/30 出國', TODAY).error, /沒有 2\/30/);
  assert.match(parseAbroadDates('1/1 和 4/1', TODAY).error, /超過/);
});

test('display names lose notes and extensions; mentions are dropped', () => {
  assert.equal(cleanDisplayName('柳春霙（公務用）62847'), '柳春霙');
  assert.equal(cleanDisplayName('🌷林小嫻🌷'), '林小嫻');
  assert.equal(cleanDisplayName('62847'), null);
  const text = '@柳春霙（公務用）62847 1/5-1/8';
  assert.doesNotMatch(stripMentions(text, { mentionees: [{ index: 0, length: 16, type: 'user' }] }), /62847/);
});

test('replying 登記出國 to a cached message shows a card, and only the asker or sender can confirm it once', () => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    const { db } = await import('./src/db.js');
    const { handleWebhookEvent } = await import('./src/line.js');
    const replies = [];
    globalThis.fetch = async (url, options) => {
      if (String(url).includes('/member/')) return Response.json({ displayName: '柳春霙（公務用）62847' });
      assert.equal(url, 'https://api.line.me/v2/bot/message/reply');
      replies.push(JSON.parse(options.body).messages[0]);
      return new Response('{}', { status: 200 });
    };
    const group = { type: 'group', groupId: 'Cabroad' };
    const original = '@All 各位，小霙 1／567，想小出一下台灣，可能會預個45678喔～';
    await handleWebhookEvent({ type: 'message', timestamp: Date.parse('2026-12-04T06:12:00Z'), replyToken: 't0',
      source: { ...group, userId: 'Uauthor' },
      message: { type: 'text', id: 'm1', text: original, mention: { mentionees: [{ index: 0, length: 4, type: 'all' }] } } });
    replies.length = 0;
    const ask = (userId, quotedMessageId) => handleWebhookEvent({ type: 'message', timestamp: Date.parse('2026-12-04T06:20:00Z'), replyToken: 't1',
      source: { ...group, userId }, message: { type: 'text', id: 'q' + Math.random(), text: '登記出國', quotedMessageId } });
    await ask('Uasker');
    assert.match(replies.at(-1).text, /回覆/);
    await ask('Uasker', 'unknown');
    assert.match(replies.at(-1).text, /找不到/);
    await ask('Uasker', 'm1');
    const card = replies.at(-1);
    assert.equal(card.type, 'flex');
    assert.match(card.altText, /柳春霙 2027-01-04～2027-01-08/);
    const ok = card.contents.footer.contents[0].action.data;
    const cancel = card.contents.footer.contents[2].action.data;
    const tap = (userId, data) => handleWebhookEvent({ type: 'postback', replyToken: 't2', source: { ...group, userId }, postback: { data } });
    await tap('Ustranger', ok);
    assert.match(replies.at(-1).text, /只有/);
    assert.equal(db.travels.list({ includePast: true }).length, 0);
    await tap('Uauthor', ok);
    assert.match(replies.at(-1).text, /已登記出國/);
    const [trip] = db.travels.list({ includePast: true });
    assert.equal(trip.kind, '出國');
    assert.equal(trip.traveler, '柳春霙');
    assert.equal(trip.depart_date, '2027-01-04');
    assert.equal(trip.return_date, '2027-01-08');
    assert.match(trip.note, /小霙 1／567/);
    await tap('Uasker', ok);
    assert.match(replies.at(-1).text, /已處理或過期/);
    await ask('Uasker', 'm1');
    assert.match(replies.at(-1).text, /已經登記過/);
    await tap('Uasker', cancel);
    assert.equal(db.travels.list({ includePast: true }).length, 1);
    db.group_features.save('Cabroad', { travel: false, notes: false }, 'test');
    await handleWebhookEvent({ type: 'message', replyToken: 't3', source: { ...group, userId: 'Uauthor' }, message: { type: 'text', id: 'm2', text: '1/9-1/10' } });
    assert.equal(db.line_text_messages.get('m2', 'Cabroad'), null);
  `], { cwd: new URL('..', import.meta.url), env: { ...process.env, SQLITE_PATH: ':memory:', MEDBASE_API_KEY: '' }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
