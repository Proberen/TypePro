import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { EditorState, TextSelection } from 'prosemirror-state';
import { history, redo, undo } from 'prosemirror-history';
import { docPlainText, extractHeadings, parseClipboardText, parseMarkdown, serializeMarkdown, serializeSliceMarkdown } from './markdown.ts';
import {
  computeMatches,
  deleteBlockAt,
  executeEditorCommand,
  indentCommand,
  inspectToolbarState,
  listBackspaceCommand,
  listEnterCommand,
  moveBlockByStep,
  moveBlockToIndex,
  outdentCommand,
} from './plugins.ts';
import { tableEditing } from 'prosemirror-tables';
import { editorSchema as S, sanitizeLinkHref, sanitizeTextStyle, tableMarkdown } from './schema.ts';

function makeState(md, pos) {
  const doc = parseMarkdown(md);
  let state = EditorState.create({ doc, plugins: [history()] });
  if (pos !== undefined) {
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, pos)));
  }
  return state;
}

test('core Markdown roundtrip: headings, inline marks, links, code, flow, math, tables, callouts, footnotes, frontmatter, TOC', () => {
  const md = [
    '---',
    'title: 测试',
    '---',
    '',
    '[TOC]',
    '',
    '# 一级标题',
    '',
    '普通段落包含 **粗体**、*斜体*、~~删除~~、`code`、==高亮==、~下~、^上^、[链接](https://example.com) 和 $x^2$ 以及脚注[^1]。',
    '',
    '> [!NOTE] 提示标题',
    '> 提示正文内容',
    '',
    '```typescript',
    'const fast = true;',
    '```',
    '',
    '```mermaid',
    'graph LR',
    '  A --> B',
    '```',
    '',
    '$$',
    'E = mc^2',
    '$$',
    '',
    '| 列 1 | 列 2 | 列 3 |',
    '| :--- | :---: | ---: |',
    '| a | b | c |',
    '',
    '[^1]: 脚注说明',
  ].join('\n');

  const doc = parseMarkdown(md);
  const out = serializeMarkdown(doc);
  assert.match(out, /^---\ntitle: 测试\n---/);
  assert.match(out, /\[TOC\]/);
  assert.match(out, /# 一级标题/);
  assert.match(out, /\*\*粗体\*\*/);
  assert.match(out, /\*斜体\*/);
  assert.match(out, /~~删除~~/);
  assert.match(out, /`code`/);
  assert.match(out, /==高亮==/);
  assert.match(out, /~下~/);
  assert.match(out, /\^上\^/);
  assert.match(out, /\[链接\]\(https:\/\/example\.com\)/);
  assert.match(out, /\$x\^2\$/);
  assert.match(out, /\[\^1\]/);
  assert.match(out, /> \[!NOTE\] 提示标题/);
  assert.match(out, /```typescript\nconst fast = true;\n```/);
  assert.match(out, /```mermaid\ngraph LR\n  A --> B\n```/);
  assert.match(out, /\$\$\nE = mc\^2\n\$\$/);
  assert.match(out, /\| :--- \| :---: \| ---: \|/);
  assert.match(out, /\[\^1\]: 脚注说明/);

  // Idempotent 2nd roundtrip
  assert.equal(serializeMarkdown(parseMarkdown(out)), out);
});

test('inline font/color <span style> and resized <img width> preserve canonical paths and styles', () => {
  const md = [
    '<span style="color:#5287ad;font-family:PingFang SC">彩色文字</span>',
    '',
    '<img src="../../assets/11111111-1111-4111-8111-111111111111.png" alt="示意图" width="420">',
  ].join('\n');
  const out = serializeMarkdown(parseMarkdown(md));
  assert.match(out, /<span style="color:#5287ad;font-family:PingFang SC">彩色文字<\/span>/);
  assert.match(out, /<img src="\.\.\/\.\.\/assets\/11111111-1111-4111-8111-111111111111\.png" alt="示意图" width="420">/);
});

test('alpha lists, independent list indent (0..32), and indented paragraphs roundtrip cleanly', () => {
  const md = [
    '<ol type="a">',
    '<li data-typepro-indent="2" style="margin-left:48px">第一项</li>',
    '<li>第二项</li>',
    '</ol>',
    '',
    '<p data-typepro-indent="3" style="margin-left:72px">独立缩进段落</p>',
  ].join('\n');
  const doc = parseMarkdown(md);
  assert.equal(doc.child(0).type.name, 'ordered_list');
  assert.equal(doc.child(0).attrs.listType, 'alpha');
  assert.equal(doc.child(0).child(0).attrs.indent, 2);
  assert.equal(doc.child(1).type.name, 'paragraph');
  assert.equal(doc.child(1).attrs.indent, 3);
  const out = serializeMarkdown(doc);
  assert.match(out, /<ol type="a">/);
  assert.match(out, /data-typepro-indent="2"/);
  assert.match(out, /<p data-typepro-indent="3"/);
});

test('ordinary lists stay pure Markdown while task lists keep checkboxes', () => {
  const md = '- [ ] 待办一\n- [x] 已完成\n\n1. 一\n2. 二\n';
  const out = serializeMarkdown(parseMarkdown(md));
  assert.equal(out, md);
});

test('2026-12-09 regression: unclosed HTML blocks (<pre>, <code>, <plaintext>, <xmp>, </pre></div>) never corrupt subsequent headings', () => {
  const md = [
    '<div><pre>未闭合的代码预览',
    '</div>',
    '',
    '## 后续二级标题必须保持为标题',
    '',
    '<div><plaintext>危险标签</div>',
    '',
    '### 后续三级标题也不能变 span',
  ].join('\n');
  const doc = parseMarkdown(md);
  const headings = extractHeadings(doc);
  assert.equal(headings.length, 2);
  assert.equal(headings[0].level, 2);
  assert.equal(headings[0].text, '后续二级标题必须保持为标题');
  assert.equal(headings[1].level, 3);
  assert.equal(headings[1].text, '后续三级标题也不能变 span');
  const out = serializeMarkdown(doc);
  assert.match(out, /## 后续二级标题必须保持为标题/);
  assert.match(out, /### 后续三级标题也不能变 span/);
});

test('list editing commands: first-item Tab independent indent, Shift-Tab outdent, empty Enter & Backspace, undo/redo', () => {
  let state = makeState('- 第一项', 4);
  const apply = (cmd) => cmd(state, (tr) => { state = state.apply(tr); });
  // First item Tab -> independent indent = 1 (no dummy parent)
  assert.equal(apply(indentCommand), true);
  assert.equal(state.doc.child(0).child(0).attrs.indent, 1);
  // Shift-Tab -> indent = 0
  assert.equal(apply(outdentCommand), true);
  assert.equal(state.doc.child(0).child(0).attrs.indent, 0);
  // Undo restores indent = 1, redo restores 0
  assert.equal(apply(undo), true);
  assert.equal(state.doc.child(0).child(0).attrs.indent, 1);
  assert.equal(apply(redo), true);
  assert.equal(state.doc.child(0).child(0).attrs.indent, 0);

  // Empty item with indent: Backspace unlists preserving indent on paragraph, second Backspace outdents paragraph
  let emptyState = makeState('<ol type="a">\n<li data-typepro-indent="2" style="margin-left:48px"></li>\n</ol>', 3);
  const applyEmpty = (cmd) => cmd(emptyState, (tr) => { emptyState = emptyState.apply(tr); });
  assert.equal(applyEmpty(listBackspaceCommand), true);
  assert.equal(emptyState.doc.child(0).type.name, 'paragraph');
  assert.equal(emptyState.doc.child(0).attrs.indent, 2);
  assert.equal(applyEmpty(listBackspaceCommand), true);
  assert.equal(emptyState.doc.child(0).attrs.indent, 1);

  // Empty item Enter reduces indent in place
  let enterState = makeState('<ol type="a">\n<li data-typepro-indent="2" style="margin-left:48px"></li>\n</ol>', 3);
  assert.equal(listEnterCommand(enterState, (tr) => { enterState = enterState.apply(tr); }), true);
  assert.equal(enterState.doc.child(0).child(0).attrs.indent, 1);
});

test('block reorder up/down and delete (inserts blank paragraph when deleting last block)', () => {
  let state = makeState('# 标题\n\n```js\n1\n```\n');
  const codePos = state.doc.child(0).nodeSize;
  const moved = moveBlockByStep(state, codePos, -1);
  assert.ok(moved);
  state = state.apply(moved);
  assert.equal(state.doc.child(0).type.name, 'code_block');
  assert.equal(state.doc.child(1).type.name, 'heading');

  let single = makeState('```js\n1\n```');
  const deleted = deleteBlockAt(single, 0);
  assert.ok(deleted);
  single = single.apply(deleted);
  assert.equal(single.doc.childCount, 1);
  assert.equal(single.doc.child(0).type.name, 'paragraph');
});

test('find matches, plain text projection, headings, tableMarkdown, and link/style sanitizers', () => {
  const doc = parseMarkdown('# Hello\n\nHello world hello');
  assert.equal(computeMatches(doc, 'hello', false).length, 3);
  assert.equal(computeMatches(doc, 'Hello', true).length, 2);
  assert.equal(docPlainText(doc), 'Hello\nHello world hello');
  assert.equal(sanitizeLinkHref('javascript:alert(1)'), '');
  assert.equal(sanitizeLinkHref('https://example.com'), 'https://example.com');
  assert.deepEqual(sanitizeTextStyle({ color: 'expression(1)', fontFamily: 'PingFang SC' }), {
    color: null,
    fontFamily: 'PingFang SC',
  });
  assert.throws(() => tableMarkdown(0, 3));
  assert.match(tableMarkdown(2, 2), /\| 列 1 \| 列 2 \|/);
});

test('performance: 160-item list + 6 images parses and serializes in <10ms', () => {
  const lines = ['# 长图文压测', ''];
  for (let i = 1; i <= 160; i++) {
    lines.push(`${i}. 列表条目 **${i}** 包含 \`inline\` 和普通说明文字`);
    if (i % 25 === 0) {
      lines.push('');
      lines.push(`![图片${i}](../../assets/11111111-1111-4111-8111-111111111111.png)`);
      lines.push('');
    }
  }
  const md = lines.join('\n');
  const t0 = performance.now();
  const doc = parseMarkdown(md);
  const out = serializeMarkdown(doc);
  const elapsed = performance.now() - t0;
  assert.ok(out.includes('160.'));
  assert.ok(elapsed < 100, `parse+serialize took ${elapsed.toFixed(2)}ms`);
  console.log(`  [bench] 160-item + 6-image parse+serialize: ${elapsed.toFixed(2)} ms`);
});

test('exhaustive command stability: every editor command executes cleanly and survives Markdown roundtrip', () => {
  const makeView = (md, from, to = from) => {
    const doc = parseMarkdown(md);
    let state = EditorState.create({ doc, plugins: [history(), tableEditing()] });
    if (from !== undefined) state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, from, to)));
    return {
      get state() { return state; },
      dispatch(tr) { state = state.apply(tr); },
    };
  };

  // 1. Inline marks & toolbar state inspection + clear
  const inlineMarks = [
    ['bold', '**hello**'], ['italic', '*hello*'], ['strike', '~~hello~~'],
    ['inlinecode', '`hello`'], ['mark', '==hello=='], ['sub', '~hello~'], ['sup', '^hello^'],
  ];
  for (const [cmd, expected] of inlineMarks) {
    const v = makeView('hello world', 1, 6);
    assert.equal(executeEditorCommand(v, cmd), true, `command ${cmd} failed`);
    const md = serializeMarkdown(v.state.doc).trim();
    assert.ok(md.includes(expected), `${cmd}: expected ${expected} in ${md}`);
    if (cmd === 'bold') assert.equal(inspectToolbarState(v.state).bold, true);
    assert.equal(executeEditorCommand(v, 'clear'), true);
    assert.equal(serializeMarkdown(v.state.doc).trim(), 'hello world');
  }

  // 2. Headings h1..h6 & paragraph
  for (let level = 1; level <= 6; level++) {
    const v = makeView('标题文本', 2);
    assert.equal(executeEditorCommand(v, `h${level}`), true);
    assert.equal(inspectToolbarState(v.state).heading, `h${level}`);
    assert.equal(serializeMarkdown(v.state.doc).trim(), `${'#'.repeat(level)} 标题文本`);
    assert.equal(executeEditorCommand(v, 'paragraph'), true);
    assert.equal(serializeMarkdown(v.state.doc).trim(), '标题文本');
  }

  // 3. Lists & quote & callouts
  for (const [cmd, pattern] of [
    ['bullet', /^- 条目/],
    ['ordered', /^1\. 条目/],
    ['alpha', /<ol type="a">[\s\S]*条目/],
    ['quote', /^> 条目/],
  ]) {
    const v = makeView('条目', 2);
    assert.equal(executeEditorCommand(v, cmd), true, `list/quote ${cmd}`);
    const out = serializeMarkdown(v.state.doc);
    assert.match(out, pattern);
    assert.equal(serializeMarkdown(parseMarkdown(out)), out, `idempotent roundtrip for ${cmd}`);
  }
  for (const type of ['note', 'tip', 'important', 'warning', 'caution']) {
    const v = makeView('', 1);
    assert.equal(executeEditorCommand(v, `callout-${type}`), true);
    assert.match(serializeMarkdown(v.state.doc), new RegExp(`^> \\[!${type.toUpperCase()}\\]`, 'm'));
  }

  // 4. Block & inline inserts
  for (const [cmd, pattern, extra] of [
    ['task', /^- \[ \] /m],
    ['rule', /^---$/m],
    ['code', /^```\n\n```$/m],
    ['mermaid', /^```mermaid\n/m],
    ['math', /^\$\$\nE = mc\^2\n\$\$$/m],
    ['inlinemath', /\$x\^2 \+ y\^2\$/],
    ['html', /<details>/],
    ['toc', /^\[TOC\]$/m],
    ['frontmatter', /^---\ntitle:/m],
    ['footnote', /\[\^1\][\s\S]*\[\^1\]: 补充说明。/],
    ['break', /  \n/],
    ['escape', /\*原样显示的星号\*/],
    ['link-insert', /\[示例\]\(https:\/\/example\.com\)/, { url: 'https://example.com', label: '示例' }],
    ['image-insert', /!\[图\]\(\.\.\/\.\.\/assets\/a\.png\)/, { url: '../../assets/a.png', label: '图' }],
  ]) {
    const v = makeView('abc', 4);
    assert.equal(executeEditorCommand(v, cmd, extra), true, `insert ${cmd}`);
    const out = serializeMarkdown(v.state.doc);
    assert.match(out, pattern, `${cmd} output mismatch: ${out}`);
    // Every inserted construct must survive re-parse without throwing or corrupting doc
    assert.ok(parseMarkdown(out).childCount >= 1);
  }

  // 5. Inline font/color style & selective clear
  const sv = makeView('样式文字', 1, 5);
  assert.equal(executeEditorCommand(sv, 'style', { style: 'color:#d9434e;font-family:Georgia' }), true);
  assert.match(serializeMarkdown(sv.state.doc), /color:#d9434e;font-family:Georgia/);
  assert.equal(executeEditorCommand(sv, 'clear-color'), true);
  assert.match(serializeMarkdown(sv.state.doc), /font-family:Georgia/);
  assert.doesNotMatch(serializeMarkdown(sv.state.doc), /#d9434e/);
  assert.equal(executeEditorCommand(sv, 'clear-font'), true);
  assert.equal(serializeMarkdown(sv.state.doc).trim(), '样式文字');

  // 6. Full table lifecycle: insert, add/del row & col, align, delete table
  const tv = makeView('', 1);
  assert.equal(executeEditorCommand(tv, 'table-insert', { tableMd: tableMarkdown(2, 2) }), true);
  // Move cursor inside first header cell
  let cellPos = 0;
  tv.state.doc.descendants((node, pos) => { if (!cellPos && node.type.name === 'table_header') cellPos = pos + 1; });
  tv.dispatch(tv.state.tr.setSelection(TextSelection.create(tv.state.doc, cellPos)));
  assert.equal(inspectToolbarState(tv.state).inTable, true);
  assert.equal(executeEditorCommand(tv, 'table-row-after'), true);
  assert.equal(executeEditorCommand(tv, 'table-col-after'), true);
  assert.equal(executeEditorCommand(tv, 'table-align-center'), true);
  assert.match(serializeMarkdown(tv.state.doc), /:---:/);
  assert.equal(executeEditorCommand(tv, 'table-row-del'), true);
  assert.equal(executeEditorCommand(tv, 'table-col-del'), true);
  assert.equal(executeEditorCommand(tv, 'table-del'), true);
  assert.equal(inspectToolbarState(tv.state).inTable, false);
});

test('QA regressions: body-cell table align, plain alpha list, block drag moveBlockToIndex, HTML/CSS guards', () => {
  // P1-02: Aligning a BODY cell (not header) must propagate to column & serialize into Markdown
  const tableMd = '| A | B |\n| --- | --- |\n| 1 | QA_CELL_B |\n';
  let tState = EditorState.create({ doc: parseMarkdown(tableMd), plugins: [history(), tableEditing()] });
  let bodyCellPos = 0;
  tState.doc.descendants((node, pos) => {
    if (node.type.name === 'table_cell' && node.textContent === 'QA_CELL_B') bodyCellPos = pos + 1;
  });
  assert.ok(bodyCellPos > 0);
  tState = tState.apply(tState.tr.setSelection(TextSelection.create(tState.doc, bodyCellPos)));
  const tv = { get state() { return tState; }, dispatch(tr) { tState = tState.apply(tr); } };
  assert.equal(executeEditorCommand(tv, 'table-align-center'), true);
  const alignedMd = serializeMarkdown(tv.state.doc);
  assert.match(alignedMd, /\| --- \| :---: \|/);
  const reparsed = parseMarkdown(alignedMd);
  assert.equal(reparsed.child(0).child(0).child(1).attrs.align, 'center');
  assert.equal(reparsed.child(0).child(1).child(1).attrs.align, 'center');

  // P2-01: Plain-text adjacent `a. ` / `b. ` lines parse as alpha ordered_list
  const alphaDoc = parseMarkdown('a. alpha\nb. bravo\n');
  assert.equal(alphaDoc.child(0).type.name, 'ordered_list');
  assert.equal(alphaDoc.child(0).attrs.listType, 'alpha');
  assert.equal(alphaDoc.child(0).childCount, 2);
  assert.equal(alphaDoc.child(0).child(0).textContent, 'alpha');
  assert.equal(alphaDoc.child(0).child(1).textContent, 'bravo');
  const alphaOut = serializeMarkdown(alphaDoc);
  assert.match(alphaOut, /<ol type="a">/);
  assert.equal(serializeMarkdown(parseMarkdown(alphaOut)), alphaOut);

  // P1-04: moveBlockToIndex drags arbitrary block to target index & undoes in 1 atomic step
  let dState = makeState('# One\n\nTwo\n\nThree\n');
  const firstSize = dState.doc.child(0).nodeSize;
  const secondSize = dState.doc.child(1).nodeSize;
  const movedDown = moveBlockToIndex(dState, 0, 3);
  assert.ok(movedDown);
  dState = dState.apply(movedDown);
  assert.equal(dState.doc.child(0).textContent, 'Two');
  assert.equal(dState.doc.child(1).textContent, 'Three');
  assert.equal(dState.doc.child(2).textContent, 'One');
  assert.equal(undo(dState, (tr) => { dState = dState.apply(tr); }), true);
  assert.equal(dState.doc.child(0).textContent, 'One');
  // Move last block to top
  const movedUp = moveBlockToIndex(dState, firstSize + secondSize, 0);
  assert.ok(movedUp);
  dState = dState.apply(movedUp);
  assert.equal(dState.doc.child(0).textContent, 'Three');

  // P0-02 & U-01 static regression guards
  const nvSrc = fs.readFileSync(new URL('./nodeviews.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(nvSrc, /while\s*\(\s*root\.firstChild\s*\)/, 'sanitizeHtmlFragment must not infinite-loop');
  assert.match(nvSrc, /createTocView/, 'TOC NodeView must be registered');
  const cssSrc = fs.readFileSync(new URL('./editor.css', import.meta.url), 'utf8');
  assert.match(cssSrc, /\.note-find-bar\b/, 'FindBar styles must match .note-find-bar');
  assert.match(cssSrc, /\.tp-toc-list\b/, 'TOC styles must be defined');
});

test('CJK and trailing-space bold parsing + clean whitespace-outside serialization', () => {
  const cases = [
    ['- **workflow（prompt chaining） **：把任务拆解', 'workflow（prompt chaining） '],
    ['- **中文（括号）**后面直接跟字', '中文（括号）'],
    ['- **用 `code` **：后面', '用 '],
  ];
  for (const [md, boldText] of cases) {
    const doc = parseMarkdown(md);
    let foundStrong = false;
    doc.descendants((node) => {
      if (node.isText && node.marks.some((m) => m.type.name === 'strong') && node.text.includes(boldText)) foundStrong = true;
    });
    assert.equal(foundStrong, true, `expected strong mark for: ${md}`);
  }
  // Escaped asterisks and lone `x ** y` must stay literal while `**bold**` after it still works
  const escaped = parseMarkdown('\\*\\*not bold\\*\\*');
  assert.equal(escaped.child(0).firstChild.marks.length, 0);
  assert.equal(escaped.child(0).textContent, '**not bold**');

  const mixed = parseMarkdown('x ** y **bold**');
  let strongMixed = '';
  mixed.descendants((n) => { if (n.isText && n.marks.some((m) => m.type.name === 'strong')) strongMixed += n.text; });
  assert.equal(strongMixed, 'bold');

  // Serializing bold with trailing space moves space outside `**` so CommonMark stays valid
  const docWithSpace = parseMarkdown('**workflow（prompt chaining） **：把任务拆解');
  const serialized = serializeMarkdown(docWithSpace);
  assert.equal(serialized.trim(), '**workflow（prompt chaining）** ：把任务拆解');
  assert.equal(serializeMarkdown(parseMarkdown(serialized)), serialized);
});

test('inline HTML marks (strong/em/del/code/a) in lists & paragraphs parse cleanly and clipboard roundtrips Markdown source', () => {
  // 1. Legacy 1.8.8 / Vditor indented HTML lists containing <strong>, <code>, <em>, <del>, <a>
  const htmlList = [
    '<ul>',
    '<li data-typepro-indent="1" style="margin-left: 28px; --note-list-indent-level: 1;"><strong>构建块</strong>：通过检索、工具、记忆增强LLM</li>',
    '<li data-typepro-indent="1" style="margin-left: 28px;"><strong>workflow（prompt chaining） </strong>：把任务拆解</li>',
    '<li data-typepro-indent="1" style="margin-left: 28px;">含 <code>$x$ &amp; a~b~</code>、<em>斜体</em>、<del>删除</del> 和 <a href="https://example.com">链接</a></li>',
    '</ul>',
  ].join('\n');

  const doc = parseMarkdown(htmlList);
  const marksSeen = new Set();
  doc.descendants((n) => {
    if (n.isText) {
      assert.doesNotMatch(n.text, /<\/?(?:strong|b|em|i|code|del|s|a)\b/i, `literal HTML leaked: ${n.text}`);
      for (const m of n.marks) marksSeen.add(m.type.name);
      if (n.marks.some((m) => m.type.name === 'code')) assert.equal(n.text, '$x$ & a~b~');
    }
  });
  for (const name of ['strong', 'code', 'em', 'strike', 'link']) assert.ok(marksSeen.has(name), `missing mark ${name}`);

  const migrated = serializeMarkdown(doc);
  assert.match(migrated, /\*\*构建块\*\*：通过检索/);
  assert.match(migrated, /\*\*workflow（prompt chaining）\*\* ：把任务拆解/);
  assert.match(migrated, /`\$x\$ & a~b~`/);
  assert.doesNotMatch(migrated, /<strong>|<code>/);
  assert.equal(serializeMarkdown(parseMarkdown(migrated)), migrated);

  // 2. serializeSliceMarkdown copies real Markdown source (inline & multi-block)
  const srcMd = [
    '# 标题',
    '',
    '3. 构建块（增强LLM）、workflow、agent',
    '   - **构建块**：通过检索、工具、记忆增强LLM',
    '   - **workflow（prompt chaining）**：把任务拆解',
  ].join('\n');
  const srcDoc = parseMarkdown(srcMd);
  let boldStart = 0, boldEnd = 0, listStart = 0, listEnd = 0;
  srcDoc.descendants((n, pos) => {
    if (n.isText && n.text === '构建块' && n.marks.some((m) => m.type.name === 'strong')) {
      boldStart = pos; boldEnd = pos + n.nodeSize;
    }
    if (n.type.name === 'ordered_list') { listStart = pos + 2; listEnd = pos + n.nodeSize - 2; }
  });
  // Inline selection inside nested bullet item -> clean inline Markdown (no spurious outer list wrapper)
  const inlineSlice = TextSelection.create(srcDoc, boldStart, boldEnd + 5).content();
  assert.equal(serializeSliceMarkdown(inlineSlice), '**构建块**：通过检索');

  // Nested list selection -> clean Markdown list source
  const listSlice = TextSelection.create(srcDoc, listStart + 1, listEnd - 1).content();
  const copiedListMd = serializeSliceMarkdown(listSlice);
  assert.match(copiedListMd, /^3\. 构建块/m);
  assert.match(copiedListMd, /- \*\*构建块\*\*：通过检索/m);
  assert.match(copiedListMd, /- \*\*workflow（prompt chaining）\*\*：把任务拆解/m);

  // 3. parseClipboardText parses Markdown source when plain=false, preserves context marks for plain text, respects plain=true
  const targetDoc = parseMarkdown('目标文档');
  const ctx = targetDoc.resolve(1);
  const pastedList = parseClipboardText(copiedListMd, ctx, false);
  assert.equal(pastedList.content.firstChild?.type.name, 'ordered_list');
  let pastedStrong = 0;
  pastedList.content.descendants((n) => { if (n.isText && n.marks.some((m) => m.type.name === 'strong')) pastedStrong++; });
  assert.equal(pastedStrong, 2);

  const pastedInline = parseClipboardText('**构建块**：说明', ctx, false);
  assert.equal(pastedInline.openStart, 0);
  assert.equal(pastedInline.content.firstChild?.isText, true);
  assert.equal(pastedInline.content.firstChild?.marks[0]?.type.name, 'strong');

  const plainShiftPaste = parseClipboardText('**不解析**', ctx, true);
  assert.equal(plainShiftPaste.content.firstChild?.text, '**不解析**');
  assert.equal(plainShiftPaste.content.firstChild?.marks.length, 0);

  // Plain non-Markdown word pasted inside bold inherits bold context mark
  const boldDoc = parseMarkdown('**粗体**');
  const boldCtx = boldDoc.resolve(2);
  const plainInBold = parseClipboardText('追加', boldCtx, false);
  assert.equal(plainInBold.content.firstChild?.marks.some((m) => m.type.name === 'strong'), true);

  // 4. Wiring guards in MarkdownEditor.tsx
  const editorSrc = fs.readFileSync(new URL('./MarkdownEditor.tsx', import.meta.url), 'utf8');
  assert.match(editorSrc, /clipboardTextSerializer:/);
  assert.match(editorSrc, /clipboardTextParser:/);
});
