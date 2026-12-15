import assert from 'node:assert/strict';
import test from 'node:test';
import { undo } from 'prosemirror-history';
import { undo as undoSource } from '@codemirror/commands';
import { codeHighlights, codeSearchHits, createCodeEditorState, replaceMatchesTransaction, setCodeHits } from './code-editor-state.ts';
import { EditorState, TextSelection } from 'prosemirror-state';
import { parseMarkdown, serializeMarkdown } from './markdown.ts';
import { buildEditorPlugins, computeMatches, executeEditorCommand, findPluginKey, replaceFindMatches } from './plugins.ts';
import { editorSchema as S } from './schema.ts';
import { parseSourceHeadings } from './commands.ts';

test('source outline distinguishes leading rules from front matter and points at the right lines', () => {
  for (const prefix of ['---\n\n', '---\n# metadata\n---\n']) {
    const source = (prefix + '😀\n\n# 一级 ##\n> ### 引用\n\n~~~\n# 隐藏\n~~~\n\n标题\n===\n<h4>四级</h4>').replaceAll('\n', '\r\n');
    const headings = parseSourceHeadings(source);
    assert.deepEqual(headings.map(h => [h.level, h.text]), [[1, '一级'], [3, '引用'], [1, '标题'], [4, '四级']]);
    assert.deepEqual(headings.map(h => h.offset), ['# 一级', '> ###', '标题', '<h4>'].map(line => source.indexOf(line)));
  }
});

test('source replacements use literal text and undo as a single change', () => {
  const original = 'İ😀版本 **版本**\n[版本](demo)';
  const hits = computeMatches(original, '版本', false);
  for (const [ranges, insert, expected] of [
    [[hits[1]], '$&', 'İ😀版本 **$&**\n[版本](demo)'],
    [hits, '新', 'İ😀新 **新**\n[新](demo)'],
    [hits, '', 'İ😀 ****\n[](demo)'],
  ]) {
    const state = replaceMatchesTransaction(createCodeEditorState(original), ranges, insert).state;
    assert.equal(state.doc.toString(), expected);
    let restored;
    assert.ok(undoSource({ state, dispatch(tr) { restored = tr.state.doc.toString(); } }));
    assert.equal(restored, original);
  }
});

function editor(doc, from, to = from) {
  const plugins = buildEditorPlugins({ onShortcutCommand(id) { executeEditorCommand(view, id); }, onSlashTrigger() {}, onBlockHover() {} });
  const view = {
    state: EditorState.create({ doc, plugins, selection: TextSelection.create(doc, from, to) }),
    dispatch(tr) { view.state = view.state.apply(tr); },
  };
  return view;
}

test('embedded code receives block-relative highlights without changing the caret or history', () => {
  const doc = parseMarkdown('上文\n\n```js\n😀版本\n版本\n```\n\n版本');
  const view = editor(doc, 1);
  const code = doc.child(1);
  let cm = createCodeEditorState(code.textContent, codeHighlights);
  const update = meta => {
    view.dispatch(view.state.tr.setMeta(findPluginKey, meta));
    const inner = findPluginKey.getState(view.state).decorations.forChild(doc.firstChild.nodeSize, code);
    const hits = codeSearchHits(inner);
    cm = cm.update({ effects: setCodeHits.of(hits) }).state;
    assert.equal(cm.field(codeHighlights).size, hits.length);
    assert.equal(cm.selection.main.head, 0);
    return hits;
  };
  assert.deepEqual(update({ query: '版本' }), [{ from: 2, to: 4, current: true }, { from: 5, to: 7, current: false }]);
  assert.equal(update({ index: 1 })[1].current, true);
  assert.ok(update({ index: 2 }).every(hit => !hit.current));
  assert.deepEqual(update({ query: '' }), []);
  assert.equal(undoSource({ state: cm, dispatch: assert.fail }), false);
});

test('search reuses highlights when moving the cursor and refreshes on edits or a new target', () => {
  const view = editor(parseMarkdown('测试，测试'), 1);
  const highlights = () => findPluginKey.get(view.state).props.decorations(view.state);
  view.dispatch(view.state.tr.setMeta(findPluginKey, { query: '测试' }));
  const first = highlights();
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2)));
  assert.equal(highlights(), first);
  view.dispatch(view.state.tr.setMeta(findPluginKey, { index: 1 }));
  assert.notEqual(highlights(), first);
  view.dispatch(view.state.tr.insertText('甲', 1, 3));
  assert.equal(highlights().find().length, 1);
  view.dispatch(view.state.tr.setMeta(findPluginKey, { query: '' }));
  assert.equal(highlights().find().length, 0);
});

test('rich replace advances past the insertion even if it contains the search term', () => {
  const view = editor(parseMarkdown('版本 **版本** 版本'), 1);
  view.dispatch(view.state.tr.setMeta(findPluginKey, { query: '版本' }));
  for (let i = 0; i < 3; i++) {
    view.dispatch(replaceFindMatches(view.state, '版本号', false));
    assert.equal(findPluginKey.getState(view.state).index, (i + 1) % 3);
  }
  assert.equal(view.state.doc.textContent, '版本号 版本号 版本号');
  assert.ok(undo(view.state, view.dispatch));
  assert.equal(view.state.doc.textContent, '版本号 版本号 版本');
  view.dispatch(replaceFindMatches(view.state, '', true));
  assert.equal(view.state.doc.textContent, '号 号 ');
  assert.ok(undo(view.state, view.dispatch));
  assert.equal(view.state.doc.textContent, '版本号 版本号 版本');
});

test('editing a link label respects the selection without dropping images or existing formatting', () => {
  const url = 'https://example.org';
  const view = editor(parseMarkdown('前**旧名**后'), 2, 4);
  assert.ok(executeEditorCommand(view, 'link-insert', { url, label: '新标题' }));
  assert.equal(view.state.doc.textContent, '前新标题后');
  assert.equal(view.state.doc.firstChild.child(1).marks.length, 2);
  assert.ok(parseMarkdown(serializeMarkdown(view.state.doc)).eq(view.state.doc));
  const image = editor(parseMarkdown('![图](demo.png)'), 1, 2);
  assert.ok(executeEditorCommand(image, 'link-insert', { url, label: '保留图片' }));
  assert.equal(image.state.doc.firstChild.firstChild.type.name, 'image');
});

function type(view, text) {
  const rule = view.state.plugins.find(p => p.props.handleTextInput);
  for (const char of text) {
    const pos = view.state.selection.from;
    if (!rule.props.handleTextInput(view, pos, pos, char)) view.dispatch(view.state.tr.insertText(char));
  }
}

test('typed inline syntax becomes rich text and following typing stays unmarked', () => {
  for (const [syntax, mark] of [['**中文**', 'strong'], ['*中文*', 'em'], ['`中文`', 'code'], ['***', null], ['```', null], ['\\*文字*', null], ['2 * 3 *', null]]) {
    const view = editor(parseMarkdown('前'), 2);
    type(view, syntax + '后');
    const p = view.state.doc.firstChild;
    assert.equal(p.textContent, '前' + (mark ? '中文' : syntax) + '后');
    if (mark) {
      assert.equal(p.child(1).marks[0].type.name, mark);
      assert.ok(parseMarkdown(serializeMarkdown(view.state.doc)).eq(view.state.doc));
    }
    assert.deepEqual(p.lastChild.marks, []);
  }
});

test('inline code owns stars between its backticks without disabling later formatting', () => {
  for (const literal of ['a*b*c', '**注意**', '*斜体*']) {
    const view = editor(parseMarkdown('前'), 2);
    type(view, '`' + literal + '` 后**加粗**');
    const p = view.state.doc.firstChild;
    assert.equal(p.child(1).text, literal);
    assert.deepEqual(p.child(1).marks.map(mark => mark.type.name), ['code']);
    assert.equal(p.lastChild.marks[0].type, S.marks.strong);
    assert.ok(parseMarkdown(serializeMarkdown(view.state.doc)).eq(view.state.doc));
  }
});

test('Enter before a checked task leaves its check on the text, including nested tasks', () => {
  for (const md of ['- [x] 已发货', '- 父项\n  - [x] 已发货\n    - 备注']) {
    const doc = parseMarkdown(md);
    let pos;
    doc.descendants((n, p) => { if (n.text === '已发货') pos = p; });
    for (const offset of [0, 1, 3]) {
      const view = editor(doc, pos + offset);
      assert.ok(view.state.plugins.some(p => p.props.handleKeyDown?.(view, { key: 'Enter', keyCode: 13 })));
      const checked = [];
      view.state.doc.descendants(n => {
        if (n.type === S.nodes.list_item && n.attrs.checked !== null) checked.push(n.attrs.checked);
      });
      assert.deepEqual(checked, offset ? [true, false] : [false, true]);
      assert.equal(view.state.doc.textContent, doc.textContent);
      assert.ok(undo(view.state, view.dispatch));
      assert.ok(view.state.doc.eq(doc));
    }
  }
});

test('code and formula commands use selected text instead of placeholders', () => {
  const doc = parseMarkdown('前文a+b后文');
  const mac = /Mac|iP(hone|[oa]d)/.test(globalThis.navigator?.platform ?? '');
  for (const [id, key, expected] of [
    ['code', 'c', '前文\n\n```\na+b\n```\n\n后文'],
    ['math', 'b', '前文\n\n$$\na+b\n$$\n\n后文'],
    ['inlinemath', null, '前文$a+b$后文'],
  ]) {
    const view = editor(doc, 3, 6);
    if (key) {
      const event = { key, keyCode: key.toUpperCase().charCodeAt(0), ctrlKey: !mac, metaKey: mac, altKey: true };
      assert.ok(view.state.plugins.some(p => p.props.handleKeyDown?.(view, event)));
    } else assert.ok(executeEditorCommand(view, id));
    assert.equal(serializeMarkdown(view.state.doc).trimEnd(), expected);
    assert.ok(undo(view.state, view.dispatch));
    assert.ok(view.state.doc.eq(doc));
  }
  const multiline = parseMarkdown('第一行  \n第二行\n\n第三行');
  const view = editor(multiline, 1, multiline.content.size - 1);
  assert.equal(executeEditorCommand(view, 'inlinemath'), false);
  assert.ok(executeEditorCommand(view, 'code'));
  assert.equal(view.state.doc.firstChild.textContent, '第一行\n第二行\n第三行');
  const image = parseMarkdown('前![图](demo.png)后');
  const mixed = editor(image, 1, image.content.size - 1);
  assert.equal(executeEditorCommand(mixed, 'code'), false);
  assert.ok(mixed.state.doc.eq(image));
});

test('typing a rule leaves the caret in the following paragraph and keeps text after the cursor', () => {
  for (const marker of ['---', '___', '***']) {
    for (const tail of ['', '保留']) {
      const doc = S.node('doc', null, S.node('paragraph', null, S.text(marker + tail)));
      const view = editor(doc, 4);
      const rule = view.state.plugins.find((p) => p.props.handleTextInput);
      assert.ok(rule.props.handleTextInput(view, 4, 4, ' '));
      assert.equal(view.state.doc.firstChild.type, S.nodes.horizontal_rule);
      assert.equal(view.state.doc.childCount, 2);
      assert.equal(view.state.selection.$from.parent.type, S.nodes.paragraph);
      view.dispatch(view.state.tr.insertText('新'));
      assert.equal(view.state.doc.lastChild.textContent, '新' + tail);
    }
  }
});

test('heading shortcuts and toolbar lift nested items and mixed-depth selections in one undo step', () => {
  const doc = parseMarkdown('- 父\n  - 子\n    - 孙\n  - 邻\n- 末');
  const at = {};
  doc.descendants((node, pos) => { if (node.isText) at[node.text] = pos; });
  const mac = /Mac|iP(hone|[oa]d)/.test(globalThis.navigator?.platform ?? '');
  for (const [from, to, expected] of [[at.孙, at.孙, '孙'], [at.子, at.末 + 1, '子孙邻末'], [at.末 + 1, at.孙, '孙邻末']]) {
    const toolbar = editor(doc, from, to);
    const keyboard = editor(doc, from, to);
    assert.ok(executeEditorCommand(toolbar, 'h2'));
    const key = { key: '2', keyCode: 50, ctrlKey: !mac, metaKey: mac };
    assert.ok(keyboard.state.plugins.some((p) => p.props.handleKeyDown?.(keyboard, key)));
    assert.ok(toolbar.state.doc.eq(keyboard.state.doc));
    const headings = [];
    keyboard.state.doc.forEach((n) => { if (n.type === S.nodes.heading) headings.push(n.textContent); });
    assert.equal(headings.join(''), expected);
    assert.equal(keyboard.state.doc.textContent, doc.textContent);
    assert.ok(undo(keyboard.state, keyboard.dispatch));
    assert.ok(keyboard.state.doc.eq(doc));
  }
});

test('task clipboard schema reads its own data-task attribute and external checkbox states', () => {
  const spec = S.nodes.list_item.spec;
  const parse = (attrs, cb = null) => spec.parseDOM[0].getAttrs({ getAttribute: (name) => attrs[name], querySelector: () => cb });
  for (const checked of [true, false, null]) {
    const item = S.nodes.list_item.create({ checked, indent: 2 }, S.nodes.paragraph.create());
    assert.deepEqual(parse(spec.toDOM(item)[1]), { checked, indent: 2 });
  }
  assert.equal(parse({ 'data-task': 'checked' }, { checked: false }).checked, false);
  assert.equal(parse({ 'data-task': 'other' }).checked, null);
});

test('footnotes avoid duplicate labels across references and definitions', () => {
  const view = editor(parseMarkdown('正文[^1]\n\n[^3]: 已有定义'), 3);
  for (let i = 0; i < 2; i++) assert.ok(executeEditorCommand(view, 'footnote'));
  const saved = serializeMarkdown(view.state.doc);
  assert.match(saved, /正文\[\^2\]\[\^4\]\[\^1\]/);
  for (const label of [2, 3, 4]) assert.equal(saved.split(`[^${label}]:`).length, 2);
});

test('literal search spans marks, respects block and atom boundaries, and replaces exact UTF-16 ranges', () => {
  const doc = parseMarkdown('İ😀版本**更新**说明\n\n甲\n\n乙\n\n甲![图](demo.png)乙\n\n甲  \n乙');
  const hits = computeMatches(doc, '版本更新说明', false);
  assert.deepEqual(hits, [{ from: 4, to: 10 }]);
  assert.deepEqual(computeMatches(doc, '甲乙', false), []);
  const view = editor(doc, 1);
  view.dispatch(view.state.tr.insertText('变更', hits[0].from, hits[0].to));
  assert.equal(view.state.doc.firstChild.textContent, 'İ😀变更');
  assert.deepEqual(computeMatches('İabcABC', 'b', false), [{ from: 2, to: 3 }, { from: 5, to: 6 }]);
  assert.deepEqual(computeMatches('İabcABC', 'b', true), [{ from: 2, to: 3 }]);
  assert.deepEqual(computeMatches('A.*[]B', '.*[]', false), [{ from: 1, to: 5 }]);
  assert.deepEqual(computeMatches('正文', '', false), []);
});
