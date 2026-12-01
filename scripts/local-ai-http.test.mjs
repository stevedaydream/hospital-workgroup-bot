import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { postJson, isUnreachable } from '../src/local-ai.js';

const listen = handler => new Promise(resolve => {
  const server = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(server));
});

test('postJson returns status and body', async () => {
  const server = await listen((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => res.writeHead(503).end(`echo:${body}`));
  });
  const { port } = server.address();
  const res = await postJson(`http://127.0.0.1:${port}/v1/chat/completions`, {}, '{"a":1}', { timeoutMs: 5000 });
  assert.equal(res.status, 503);
  assert.equal(res.text, 'echo:{"a":1}');
  server.close();
});

test('a slow service times out and is not reported as unreachable', async () => {
  const server = await listen(() => {}); // never answers, like Port Monitor queueing
  const { port } = server.address();
  const error = await postJson(`http://127.0.0.1:${port}/`, {}, '{}', { timeoutMs: 300 }).catch(e => e);
  assert.equal(error.code, 'ETIMEDOUT');
  assert.equal(isUnreachable(error), false);
  server.closeAllConnections();
  server.close();
});

test('nothing listening is reported as unreachable', async () => {
  const server = await listen(() => {});
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  const error = await postJson(`http://127.0.0.1:${port}/`, {}, '{}', { timeoutMs: 2000 }).catch(e => e);
  assert.equal(isUnreachable(error), true);
});
