import test from 'node:test';
import assert from 'node:assert/strict';
import { createDocumentQueue } from './documentQueue.ts';

const doc = (id, markdown) => ({ id, markdown, title: id, updatedAt: '2026-12-12' });

function harness({ read = async (_, id) => doc(id, 'old'), save } = {}) {
  const writes = [], states = [];
  const queue = createDocumentQueue(read, async (book, id, title, markdown) => {
    writes.push([book, id, markdown]);
    await save?.(id, markdown);
  }, (state) => states.push(state));
  return { ...queue, writes, states };
}

test('window close collects again after a slow write and cannot close after a failure', async () => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const q = harness({ save: async (_, md) => {
    if (md === 'first') { started.resolve(); await release.promise; }
    if (md === 'failure') throw new Error('disk full');
  } });
  let latest = 'first', collected = '';
  const collect = () => {
    if (latest !== collected) q.enqueue('book', doc('A', collected = latest));
  };
  const closing = q.drain(collect);
  await started.promise;
  latest = 'last words';
  release.resolve();
  await closing;
  assert.deepEqual(q.writes.map(w => w[2]), ['first', 'last words']);
  assert.equal(q.hasDrafts(), false);
  latest = 'failure';
  await assert.rejects(q.drain(collect), /disk full/);
  assert.equal(q.hasDrafts(), true);
});

test('a debounce window keeps each document and coalesces its own edits', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const q = harness();
  q.enqueue('book', doc('A', 'one'));
  t.mock.timers.tick(80);
  q.enqueue('other', doc('B', 'two'));
  q.enqueue('book', doc('A', 'three'));
  t.mock.timers.tick(170);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(q.writes, [['book', 'A', 'three'], ['other', 'B', 'two']]);
  assert.equal(q.states.at(-1), 'saved');
});

test('reopen prefers the latest draft throughout a write and concurrent flushes stay serial', async () => {
  const started = Promise.withResolvers(), blocked = Promise.withResolvers();
  const q = harness({ save: async (_, text) => {
    if (text === 'one') { started.resolve(); await blocked.promise; }
  } });
  q.enqueue('book', doc('A', 'one'));
  const first = q.flush();
  await started.promise;
  assert.equal((await q.openDocument('book', 'A')).markdown, 'one');
  q.enqueue('book', doc('A', 'two'));
  q.enqueue('book', doc('B', 'three'));
  const second = q.flush();
  assert.equal((await q.openDocument('book', 'A')).markdown, 'two');
  assert.equal(q.writes.length, 1);
  blocked.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(q.writes.map(w => w[2]), ['one', 'two', 'three']);
  assert.equal(q.states.filter(s => s === 'saved').length, 1);
});

test('a failed save retains its draft without blocking another document or retrying stale content', async () => {
  const q = harness({ save: async (_, text) => { if (text === 'fail') throw new Error('disk full'); } });
  q.enqueue('book', doc('A', 'fail'));
  q.enqueue('book', doc('B', 'independent'));
  await assert.rejects(q.flush(), /disk full/);
  assert.equal(q.states.at(-1), 'error');
  assert.equal(q.states.includes('saved'), false);
  q.cache.clear();
  assert.equal((await q.openDocument('book', 'A')).markdown, 'fail');
  q.enqueue('book', doc('A', 'revised'));
  await q.flush();
  assert.equal(q.states.at(-1), 'saved');
  assert.deepEqual(q.writes.map(w => w[2]), ['fail', 'independent', 'revised']);
});

test('a read straddling a full snapshot install cannot reintroduce stale text', async () => {
  const old = Promise.withResolvers();
  let calls = 0;
  const q = harness({ read: async () => ++calls === 1 ? old.promise : doc('A', 'synced') });
  const opening = q.openDocument('book', 'A');
  assert.ok(q.acceptSnapshot(q.localRevision()));
  old.resolve(doc('A', 'before sync'));
  assert.equal((await opening).markdown, 'synced');
  assert.equal(q.cache.get('A').markdown, 'synced');
});

test('a read started before an edit cannot overwrite the already saved draft', async () => {
  const diskRead = Promise.withResolvers();
  const q = harness({ read: () => diskRead.promise });
  const loading = q.openDocument('book', 'A');
  q.enqueue('book', doc('A', 'latest'));
  await q.flush();
  diskRead.resolve(doc('A', 'obsolete'));
  assert.equal((await loading).markdown, 'latest');
  assert.equal(q.cache.get('A').markdown, 'latest');
});

test('a late failure cannot put an older revision back in front of its retry', async () => {
  const started = Promise.withResolvers(), blocked = Promise.withResolvers();
  const q = harness({ save: async (_, text) => {
    if (text === 'one') { started.resolve(); await blocked.promise; }
  } });
  q.enqueue('book', doc('A', 'one'));
  const first = q.flush();
  await started.promise;
  q.enqueue('book', doc('A', 'two'));
  blocked.reject(new Error('disk full'));
  await assert.rejects(first, /disk full/);
  assert.equal((await q.openDocument('book', 'A')).markdown, 'two');
  await q.flush();
  assert.deepEqual(q.writes.map(w => w[2]), ['one', 'two']);
  assert.equal(q.states.at(-1), 'saved');
});
