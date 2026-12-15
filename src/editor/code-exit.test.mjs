import test from 'node:test';
import assert from 'node:assert/strict';
import { EditorState, TextSelection } from 'prosemirror-state';
import { runScopeHandlers } from '@codemirror/view';
import { codeBlockExitKeys, createCodeEditorState } from './code-editor-state.ts';
import { parseMarkdown } from './markdown.ts';
import { paragraphAtBoundary } from './paragraph-boundary.ts';

test('embedded code exits before default CodeMirror bindings and keeps normal editing keys', () => {
  const exits = [];
  const view = {
    state: createCodeEditorState('abc', codeBlockExitKeys(side => { exits.push(side); return true; })),
    dispatch: tr => { view.state = tr.state; },
    moveVertically: range => range,
    moveToLineBoundary: range => range,
  };
  const press = (key, mods = {}) => runScopeHandlers(view, { key, ...mods }, 'editor');
  assert.ok(press('ArrowUp'));
  view.state = view.state.update({ selection: { anchor: 3 } }).state;
  assert.ok(press('ArrowDown'));
  const mac = /Mac|iP(hone|ad|od)/.test(globalThis.navigator?.platform ?? '');
  assert.ok(press('Enter', { metaKey: mac, ctrlKey: !mac }));
  assert.deepEqual(exits, [-1, 1, 1]);
  assert.equal(view.state.doc.toString(), 'abc');
  view.state = view.state.update({ selection: { anchor: 1, head: 3 } }).state;
  press('ArrowDown');
  view.composing = true;
  press('ArrowDown');
  assert.deepEqual(exits, [-1, 1, 1]);
  view.composing = false;
  assert.ok(press('Enter'));
  assert.equal(view.state.doc.toString(), 'abc\n');
});

test('code exits and repeated blank area clicks land in a paragraph without consuming neighboring blocks', () => {
  const code = '```js\nlet v = 1;\n```';
  for (const md of [code, code + '\n\n' + code, code + '\n\n# 标题', '- 段落\n\n  ' + code.replaceAll('\n', '\n  ')]) {
    const doc = parseMarkdown(md);
    let pos;
    doc.descendants((node, start) => { if (node.type.name === 'code_block') pos ??= start + node.nodeSize; });
    let state = EditorState.create({ doc });
    state = state.apply(paragraphAtBoundary(state, pos, 1));
    assert.equal(state.selection.$from.parent.type.name, 'paragraph');
    assert.equal(state.selection.from, pos + 1);
    assert.equal(state.doc.textContent, doc.textContent);
    const second = paragraphAtBoundary(state, pos + 2, -1, true);
    assert.equal(second.docChanged, false);
    assert.equal(second.selection.from, pos + 1);
    state.doc.check();
  }
});

test('code exits use the end of preceding prose or start of following prose', () => {
  const doc = parseMarkdown('上文\n\n```\nx\n```\n\n下文');
  const before = doc.firstChild.nodeSize, after = before + doc.child(1).nodeSize;
  const state = EditorState.create({ doc });
  for (const [pos, side] of [[before, -1], [after, 1]]) {
    const tr = paragraphAtBoundary(state, pos, side);
    assert.equal(tr.docChanged, false);
    assert.ok(tr.selection.eq(TextSelection.create(doc, pos + side)));
  }
});
