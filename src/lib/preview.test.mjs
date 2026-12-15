import assert from 'node:assert/strict';
import test from 'node:test';
import { previewCommand } from './preview.ts';

const mutate = op => previewCommand('mutate_vault', { op });
const load = () => previewCommand('load_workspace');
const exportMd = (notebookId, documentId) => previewCommand('export_markdown', { notebookId, documentId });
const move = { op: 'moveDocument', fromNotebookId: 'A', toNotebookId: 'B', documentId: '1' };
const remove = { op: 'deleteDocument', notebookId: 'A', documentId: '1' };

test.beforeEach(t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const doc = id => ({ id, title: '同名文档', markdown: '内容 ' + id, updatedAt: '2026-12-12T00:00:00Z' });
  let data = JSON.stringify({ version: 1, plugins: [], notebooks: [
    { id: 'A', name: '同名笔记', documents: [doc('1'), doc('2')] },
    { id: 'B', name: '同名笔记', documents: [doc('3')] },
  ] });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: () => data, setItem: (_, value) => { data = value; },
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });
});

test('moving a document invalidates its former location for move, delete and Markdown export', async () => {
  const index = await mutate(move);
  assert.deepEqual(index.notebooks.map(b => b.documents.map(d => d.id)), [['2'], ['3', '1']]);
  const moved = await load();
  await assert.rejects(mutate(move), /文档不存在/);
  await assert.rejects(mutate(remove), /文档不存在/);
  await assert.rejects(exportMd('A', '1'), /文档不存在/);
  assert.deepEqual(await load(), moved);
  const file = await exportMd('B', '1');
  assert.equal(Buffer.from(file.bytes).toString(), '内容 1');
});

test('missing targets fail and a move within the same notebook preserves order', async () => {
  const before = await load();
  await assert.rejects(mutate({ ...move, fromNotebookId: 'gone' }), /源笔记本不存在/);
  await assert.rejects(mutate({ ...move, toNotebookId: 'gone' }), /目标笔记本不存在/);
  await assert.rejects(exportMd('gone', '1'), /笔记本不存在/);
  await assert.rejects(exportMd('A', null), /文档不存在/);
  await mutate({ ...move, toNotebookId: 'A' });
  assert.deepEqual(await load(), before);
});

test('reordering by ID persists both directions and preserves document contents and other notebooks', async () => {
  const expected = await load();
  const docs = expected.notebooks[0].documents;
  docs.push({ ...docs[0], id: '4', markdown: '内容 4' });
  await previewCommand('save_workspace', { workspace: expected });
  for (const [documentId, targetId, after, order] of [
    ['1', '4', true, ['2', '4', '1']],
    ['1', '2', false, ['1', '2', '4']],
    ['1', '4', false, ['2', '1', '4']],
    ['4', '2', true, ['2', '4', '1']],
  ]) {
    const index = await mutate({ op: 'reorderDocument', notebookId: 'A', documentId, targetId, after });
    assert.deepEqual(index.notebooks[0].documents.map(d => d.id), order);
    expected.notebooks[0].documents = order.map(id => docs.find(d => d.id === id));
    assert.deepEqual(await load(), expected);
  }
});

test('unchanged and invalid reorder requests never write the workspace', async () => {
  const op = { op: 'reorderDocument', notebookId: 'A', documentId: '1', targetId: '2', after: false };
  localStorage.setItem = () => assert.fail('unexpected workspace write');
  await mutate(op);
  await mutate({ ...op, documentId: '2', targetId: '1', after: true });
  await mutate({ ...op, targetId: '1', after: true });
  await assert.rejects(mutate({ ...op, notebookId: 'gone' }), /笔记本不存在/);
  await assert.rejects(mutate({ ...op, documentId: '3' }), /文档不存在/);
  await assert.rejects(mutate({ ...op, targetId: '3' }), /目标文档不存在/);
  await assert.rejects(mutate({ ...op, after: undefined }), /插入位置/);
});

test('a failed reorder write reports the error and keeps the saved order', async () => {
  const before = await load();
  localStorage.setItem = () => { throw new Error('写入失败'); };
  await assert.rejects(mutate({ op: 'reorderDocument', notebookId: 'A', documentId: '2', targetId: '1', after: false }), /写入失败/);
  assert.deepEqual(await load(), before);
});

test('deleting twice cannot remove a different document or notebook with the same title', async () => {
  await mutate(remove);
  await assert.rejects(mutate(remove), /文档不存在/);
  await assert.rejects(exportMd('A', '1'), /文档不存在/);
  const drop = { op: 'deleteNotebook', notebookId: 'B' };
  await mutate(drop);
  await assert.rejects(mutate(drop), /笔记本不存在/);
  await assert.rejects(mutate({ ...remove, notebookId: 'B', documentId: '3' }), /笔记本不存在/);
  assert.deepEqual((await load()).notebooks.map(b => b.documents.map(d => d.id)), [['2']]);
});
