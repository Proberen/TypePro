import assert from 'node:assert/strict';
import test from 'node:test';
import { startWorkspaceRead } from './workspace-startup.ts';

const doc = (id, markdown) => ({ id, title: id, updatedAt: 'same-index-timestamp', markdown });
const workspace = (...documents) => ({ version: 1, plugins: [], notebooks: [{ id: 'book', name: 'Book', documents }] });
function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}
function start(readPreview, refresh) {
  const scan = deferred();
  let scans = 0;
  const opening = startWorkspaceRead(listener => {
    scans++;
    if (listener) return scan.promise;
    assert.equal(scans, 2);
    return refresh();
  }, readPreview, () => {});
  return { ...opening, scan, scans: () => scans };
}

test('ordinary startup and matching previews adopt the first full scan', async () => {
  const full = workspace(doc('a', ''), doc('b', '# other'));
  for (const ids of [[], ['a', 'b', 'a']]) {
    const session = start(async (_book, id) => full.notebooks[0].documents.find(doc => doc.id === id), assert.fail);
    await Promise.all(ids.map(id => session.preview('book', id)));
    session.scan.resolve(full);
    assert.equal(await session.ready, full);
    assert.equal(session.scans(), 1);
    assert.equal(await session.preview('book', 'a'), null);
  }
});

test('a different body in either read order requires a fresh validated scan', async () => {
  for (const [scanned, shown] of [['old', 'new'], ['new', 'old']]) {
    const fresh = workspace(doc('a', 'new'));
    const session = start(async () => doc('a', shown), async () => fresh);
    await session.preview('book', 'a');
    session.scan.resolve(workspace(doc('a', scanned)));
    assert.equal(await session.ready, fresh);
    assert.equal(session.scans(), 2);
  }
});

test('switching documents waits for earlier pending reads, then reloads before adopting any workspace', async () => {
  const pending = deferred();
  const full = workspace(doc('a', 'old a'), doc('b', 'b'));
  const fresh = workspace(doc('a', 'latest a'), doc('b', 'b'));
  const session = start(async (_book, id) => id === 'a' ? pending.promise : doc('b', 'b'), async () => fresh);
  const earlyA = session.preview('book', 'a');
  await session.preview('book', 'b');
  session.scan.resolve(full);
  await Promise.resolve();
  assert.equal(await session.preview('book', 'b'), null);
  assert.equal(session.scans(), 1);
  pending.resolve(doc('a', 'new a'));
  await earlyA;
  assert.equal(await session.ready, fresh);
});

test('missing or corrupt preview data cannot make an old snapshot writable', async () => {
  for (const read of [async () => doc('vanished', 'exists'), async () => { throw Error('unreadable'); }]) {
    const session = start(read, async () => { throw Error('disk still corrupt'); });
    await session.preview('book', 'vanished').catch(() => {});
    session.scan.resolve(workspace(doc('a', 'unrelated')));
    await assert.rejects(session.ready, /disk still corrupt/);
  }
});

test('a corrupt full scan is never replaced with a partial preview', async () => {
  const session = start(async () => doc('a', 'readable'), assert.fail);
  await session.preview('book', 'a');
  session.scan.reject(Error('another document is corrupt'));
  await assert.rejects(session.ready, /another document is corrupt/);
  assert.equal(session.scans(), 1);
});
