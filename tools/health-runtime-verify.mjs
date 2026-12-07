import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createTestDataDir, cleanupTestDir } from './test-isolation.mjs';

const dataDir = createTestDataDir('wuxin-health-runtime');
const { fetchBoundedBody } = await import('../server/httpBody.ts');
const { CodexAppServerClient, completeCodexAppServerChat } = await import('../server/codexAppServer.ts');
const { recentVisionImageMessages } = await import('../server/bot/gate.ts');
const { SocialCoordinator } = await import('../server/bot/social/coordinator.ts');
const store = await import('../server/store.ts');
const { sendOptionalNotice } = await import('../server/bot/notice.ts');
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

try {
  let unhandled = false;
  const onUnhandled = () => { unhandled = true; };
  process.on('unhandledRejection', onUnhandled);
  await new Promise(resolve => setTimeout(() => {
    void sendOptionalNotice(async () => { throw new Error('notification delivery failed'); });
    setImmediate(resolve);
  }, 0));
  process.off('unhandledRejection', onUnhandled);
  assert.equal(unhandled, false);
  console.log('PASS real optional notice: timer rejection stays local');
  const children = [];
  const fakeSpawn = () => {
    const child = new EventEmitter();
    Object.assign(child, { killed: false, exitCode: null, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    child.kill = () => { child.killed = true; };
    child.requests = [];
    child.stdin.on('data', bytes => {
      const rpc = JSON.parse(String(bytes));
      child.requests.push(rpc);
      if (rpc.method !== 'initialize' && rpc.id) child.stdout.write(JSON.stringify({ id: rpc.id, result: { ok: true } }) + '\n');
    });
    child.handshake = () => {
      const rpc = child.requests.find(r => r.method === 'initialize');
      assert.ok(rpc);
      child.stdout.write(JSON.stringify({ id: rpc.id, result: {} }) + '\n');
    };
    children.push(child);
    queueMicrotask(() => child.emit('spawn'));
    return child;
  };
  const client = new CodexAppServerClient(fakeSpawn);
  const first = client.request('account/read');
  const second = client.request('model/list');
  await new Promise(r => setImmediate(r));
  assert.equal(children.length, 1);
  assert.deepEqual(children[0].requests.map(r => r.method), ['initialize']);
  children[0].handshake();
  await Promise.all([first, second]);
  assert.equal(children[0].requests[1].method, 'initialized');
  client.shutdown();
  const next = client.request('account/read');
  await new Promise(r => setImmediate(r));
  children[0].emit('exit', 1, null);
  children[1].handshake();
  await next;
  let failedTurn = false;
  const off = client.onFailure(() => { failedTurn = true; });
  children[1].emit('exit', 1, null);
  assert.equal(failedTurn, true);
  off(); client.shutdown();
  console.log('PASS real Codex client: handshake barrier, old-process isolation, exit notification');

  const lifecycleClient = new CodexAppServerClient(fakeSpawn);
  const lifecycleRequest = lifecycleClient.request('account/read');
  await new Promise(r => setImmediate(r));
  const lifecycleChild = children.at(-1);
  lifecycleChild.handshake();
  await lifecycleRequest;
  lifecycleClient.beginWuxinTurn();
  lifecycleClient.endWuxinTurn({ timedOut: true });
  assert.equal(lifecycleClient.isRunning(), false, 'a timed-out Wuxin turn must request app-server recycling');
  assert.equal(lifecycleChild.killed, true, 'recycling must terminate the stale app-server child');
  console.log('PASS Codex lifecycle: timed-out Wuxin turn requests bounded app-server recycling');

  for (const exitDuringTurn of [false, true]) {
    const processFailure = new Error('process lost');
    const rpc = new CodexAppServerClient(() => {
      const child = new EventEmitter();
      Object.assign(child, { killed: false, exitCode: null, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      child.kill = () => { child.killed = true; };
      const emit = message => child.stdout.write(JSON.stringify(message) + '\n');
      child.stdin.on('data', bytes => {
        const request = JSON.parse(String(bytes));
        if (!request.id) return;
        if (request.method === 'initialize') emit({ id: request.id, result: {} });
        if (request.method === 'thread/start') emit({ id: request.id, result: { thread: { id: 'thread-fixture' } } });
        if (request.method === 'turn/start') {
          emit({ id: request.id, result: { turn: { id: 'turn-fixture' } } });
          setImmediate(() => {
            emit({ method: 'thread/tokenUsage/updated', params: { threadId: 'thread-fixture', tokenUsage: { last: { totalTokens: 12, inputTokens: 10, cachedInputTokens: 7, outputTokens: 2 } } } });
            if (exitDuringTurn) { child.emit('error', processFailure); child.emit('exit', 1, null); return; }
            emit({ method: 'item/completed', params: { threadId: 'thread-fixture', turnId: 'turn-fixture', item: { type: 'agentMessage', text: '{"kind":"final","content":"答案","tool_calls":[]}' } } });
            emit({ method: 'turn/completed', params: { threadId: 'thread-fixture', turn: { id: 'turn-fixture', status: 'completed', items: [] } } });
          });
        }
      });
      queueMicrotask(() => child.emit('spawn')); return child;
    });
    try {
      const start = Date.now();
      const pendingTurn = completeCodexAppServerChat({ settings: {} }, { timeoutMs: 5000, messages: [] }, rpc);
      if (exitDuringTurn) {
        await assert.rejects(pendingTurn, error => {
          assert.equal(error.usage.total_tokens, 12); return true;
        });
        assert.ok(Date.now() - start < 1000, 'turn waiter must reject on exit, not 5s deadline');
        assert.equal(Object.hasOwn(processFailure, 'usage'), false, 'shared process failure cannot be mutated with per-turn usage');
      } else {
        const result = await pendingTurn;
        assert.equal(result.text, '答案');
        assert.equal(result.usage.prompt_tokens_details.cached_tokens, 7);
      }
    } finally { rpc.shutdown(); }
  }
  console.log('PASS real Codex completion: item fallback and immediate turn failure retain known usage');

  {
  const queue = new SocialCoordinator(0), hold = deferred();
  const event = id => ({ type: 'private', userId: 'u', groupId: 'private', text: id, messageId: id });
  let active = 0, maxActive = 0, calls = 0;
  const worker = async () => { calls++; active++; maxActive = Math.max(maxActive, active);
    if (calls === 1) await hold.promise;
    active--; if (calls === 2) throw new Error('queued failure');
    return { replied: false };
  };
  const first = queue.submit(event('A'), 1, worker);
  while (!calls) await new Promise(r => setTimeout(r, 5));
  const second = queue.submit(event('B'), 1, worker);
  const failure = assert.rejects(second, /queued failure/);
  hold.resolve(); await first; await failure;
  assert.equal(calls, 2); assert.equal(maxActive, 1); assert.deepEqual(queue.stats, {});
  await queue.submit(event('C'), 1, worker); assert.deepEqual(queue.stats, {});
  console.log('PASS shared coordinator: queued failure and early return release ownership');
  }

  const img = (userId, inContext) => ({ id: userId, role: 'user', accountId: 'bot', type: 'private', groupId: 'private', userId, inContext, createdAt: new Date().toISOString(), media: { images: [{ url: 'https://example.invalid/image' }] } });
  const messages = [img('other', true), img('owner', false)];
  assert.deepEqual(recentVisionImageMessages({ messages, settings: { selfQq: 'bot' } }, { type: 'private', groupId: 'private', userId: 'owner' }), []);
  messages.push(img('owner', true));
  assert.equal(recentVisionImageMessages({ messages, settings: { selfQq: 'bot' } }, { type: 'private', groupId: 'private', userId: 'owner' }).length, 1);
  console.log('PASS real image selector: private isolation and context exclusions');

  const timers = [];
  const server = http.createServer((req, res) => {
    res.writeHead(200); res.flushHeaders();
    if (req.url === '/large') res.end('x'.repeat(4096));
    else timers.push(setTimeout(() => res.end('late'), 500));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const start = Date.now();
    await assert.rejects(fetchBoundedBody(base + '/slow', {}, 100, 1024));
    assert.ok(Date.now() - start < 450);
    await assert.rejects(fetchBoundedBody(base + '/large', {}, 1000, 1024), /byte limit/);
  } finally { timers.forEach(clearTimeout); server.closeAllConnections(); await new Promise(r => server.close(r)); }
  console.log('PASS real HTTP reader: slow body deadline and streaming byte cap');

  store.ensureStore();
  const previous = store.readDb().settings.model;
  const rename = fs.renameSync;
  fs.renameSync = () => { throw new Error('injected ENOSPC'); };
  try { assert.throws(() => store.updateDb(db => { db.settings.model = 'uncommitted'; }), /ENOSPC/); }
  finally { fs.renameSync = rename; }
  assert.equal(store.readDb().settings.model, previous);
  console.log('PASS real store: persistence failure invalidates mutated cache');
} finally {
  cleanupTestDir(dataDir);
}
