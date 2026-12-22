import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOpenAIFetch } from '../server/openAITransport.ts';

const api = 'https://api.openai.com/v1/';
const proxy = 'http://127.0.0.1:18080';
const newProxy = 'http://127.0.0.1:18081';
const refused = () => new TypeError('fetch failed', {
  cause: { code: 'ECONNREFUSED', syscall: 'connect', address: '127.0.0.1', port: 18080 },
});

test('only official HTTPS requests use the local proxy and share its lookup', async () => {
  let reads = 0;
  const send = createOpenAIFetch(async () => { reads++; return proxy; }, async (_url, init) => init);
  const plain = { method: 'GET' };
  for (const url of ['https://api.deepseek.com/v1/models', 'https://api.openai.com.example.org/',
    'https://gchat.qpic.cn/', 'http://127.0.0.1:8787/', 'http://api.openai.com/', 'https://api.openai.com:8443/']) {
    assert.equal(await send(url, plain), plain);
  }
  assert.equal(reads, 0);
  const paths = ['models', 'chat/completions', 'responses', 'images/edits', 'images/generations'];
  const calls = await Promise.all(paths.map(path => send(new URL(api + path))));
  assert.ok(calls[0].dispatcher);
  assert.ok(calls.every(init => init.redirect === 'error' && init.dispatcher === calls[0].dispatcher));
  assert.equal((await send(new Request(api + 'models'))).dispatcher, calls[0].dispatcher);
  assert.equal(reads, 1);
});

test('no custom dispatcher for direct, remote, credentialed or invalid proxies', async () => {
  for (const value of ['', 'http://example.org:18080', 'http://me@localhost:18080', 'socks://127.0.0.1:90', 'invalid']) {
    const send = createOpenAIFetch(async () => value, async (_url, init) => init);
    assert.equal((await send(api)).dispatcher, undefined);
  }
});

test('a refused local port refreshes the route once before retrying a replayable body', async () => {
  for (const body of ['{}', new FormData()]) {
    let reads = 0;
    const calls = [];
    const send = createOpenAIFetch(async () => reads++ ? newProxy : proxy, async (_url, init) => {
      calls.push(init);
      if (calls.length === 1) throw refused();
      return new Response('ok');
    });
    await send(api + 'responses', { method: 'POST', body });
    assert.equal(calls.length, 2);
    assert.equal(reads, 2);
    assert.notEqual(calls[0].dispatcher, calls[1].dispatcher);
    assert.equal(calls[1].body, body);
  }
});

test('no duplicate POST on an unchanged port, timeout, stream, server error or cancellation', async () => {
  let calls = 0;
  const fail = async (_url, init) => { calls++; throw init.error; };
  const send = createOpenAIFetch(async () => proxy, fail);
  await assert.rejects(send(api, { method: 'POST', error: refused() }));
  assert.equal(calls, 1);
  for (const code of ['ECONNRESET', 'ETIMEDOUT']) {
    let reads = 0;
    const sender = createOpenAIFetch(async () => reads++ ? newProxy : proxy, fail);
    const error = refused();
    error.cause.code = code;
    await assert.rejects(sender(api, { method: 'POST', error }));
    assert.equal(reads, 1);
  }
  let reads = 0;
  const streaming = createOpenAIFetch(async () => reads++ ? newProxy : proxy, fail);
  await assert.rejects(streaming(api, { method: 'POST', error: refused(), body: new ReadableStream() }));
  await assert.rejects(send(api, { signal: AbortSignal.abort() }), { name: 'AbortError' });
  const busy = createOpenAIFetch(async () => proxy, async () => { calls++; return new Response(null, { status: 503 }); });
  assert.equal((await busy(api, { method: 'POST' })).status, 503);
  assert.equal(calls, 5);
});
