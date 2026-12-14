import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createConsoleStateReader } from '../src/app/consoleState.js';

const version = (revision) => ({ revision, db: { settings: { selfQq: 'fixture', revision } } });

function setup() {
  const reads = [],
    applied = [],
    errors = [];
  function request(path, { signal }) {
    // Simulate a Desktop request that can still finish after the IPC cancellation.
    const deferred = Promise.withResolvers();
    reads.push({ path, signal, ...deferred });
    return deferred.promise;
  }
  const reader = createConsoleStateReader(
    request,
    (data) => applied.push(data),
    (error) => errors.push(error)
  );
  return { reader, reads, applied, errors };
}

test('a save supersedes an older revision read and preserves the next pending poll', async () => {
  const { reader, reads, applied, errors } = setup();
  const stale = reader.poll();
  assert.equal(reader.poll(), stale);
  await reader.refresh(version('saved'));
  assert.equal(reads[0].signal.aborted, true);
  assert.deepEqual(applied, [version('saved')]);
  const next = reader.poll();
  reads[0].resolve({ revision: 'old' });
  await stale;
  assert.equal(reader.poll(), next);
  reads[1].resolve({ revision: 'saved' });
  await next;
  assert.deepEqual(
    reads.map((x) => x.path),
    ['/api/state/revision', '/api/state/revision']
  );
  assert.deepEqual(errors.filter(Boolean), []);
});

for (const failed of [false, true]) {
  test('a late state ' + (failed ? 'failure' : 'response') + ' cannot undo a saved snapshot', async () => {
    const { reader, reads, applied, errors } = setup();
    const poll = reader.poll();
    reads[0].resolve({ revision: 'old' });
    await Promise.resolve();
    assert.equal(reads[1].path, '/api/state');
    await reader.refresh(version('new'));
    assert.equal(reads[1].signal.aborted, true);
    if (failed) reads[1].reject(new Error('stale error'));
    else reads[1].resolve(version('old'));
    await poll;
    assert.deepEqual(applied, [version('new')]);
    assert.deepEqual(errors.filter(Boolean), []);
  });
}

test('a partial acknowledgment forces a fresh read, and failed reads can retry', async () => {
  const { reader, reads, applied, errors } = setup();
  await reader.refresh(version('a'));
  const reload = reader.refresh({ ok: true });
  reads[0].resolve({ revision: 'a' });
  await Promise.resolve();
  assert.equal(reads[1].path, '/api/state');
  reads[1].reject(new Error('offline'));
  await reload;
  assert.equal(errors.at(-1), 'offline');
  const retry = reader.poll();
  reads[2].resolve({ revision: 'a' });
  await Promise.resolve();
  reads[3].resolve(version('b'));
  await retry;
  assert.equal(errors.at(-1), '');
  assert.deepEqual(
    applied.map((x) => x.revision),
    ['a', 'b']
  );
});

test('unmount cancels the read even when the transport ignores abort', async () => {
  const { reader, reads, applied, errors } = setup();
  const initial = reader.poll();
  reader.cancel();
  reads[0].reject(new Error('cancelled'));
  await initial;
  assert.equal(reads[0].signal.aborted, true);
  assert.deepEqual(applied, []);
  assert.deepEqual(errors, []);
});
