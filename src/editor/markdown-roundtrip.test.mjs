import assert from 'node:assert/strict';
import test from 'node:test';
import { parseClipboardText, parseMarkdown, serializeMarkdown, serializeSliceMarkdown } from './markdown.ts';
import { editorSchema as S, sanitizeLinkHref } from './schema.ts';

function roundtrip(doc) {
  const md = serializeMarkdown(doc);
  const reopened = parseMarkdown(md);
  assert.deepEqual(reopened.toJSON(), doc.toJSON(), md);
  assert.equal(serializeMarkdown(reopened), md);
  return md;
}

function clipboardRoundtrip(doc) {
  const copied = serializeSliceMarkdown(doc.slice(0, doc.content.size));
  const ctx = parseMarkdown('').resolve(1);
  const pasted = parseClipboardText(copied, ctx, false);
  assert.ok(pasted.content.eq(doc.firstChild.type === S.nodes.paragraph ? doc.firstChild.content : doc.content), copied);
}

test('literal paragraph prefixes and underscores remain prose after saving', () => {
  for (const line of ['\\# 标题', '\\- 文字', '\\> 引用', '\\[TOC\\]', '1\\. 正文', '2\\) 正文', 'a\\. 正文', '\\_字面\\_', '- \\# 子项']) {
    const doc = parseMarkdown(line);
    roundtrip(doc);
    clipboardRoundtrip(doc);
  }
  assert.equal(roundtrip(parseMarkdown('变量 foo_bar 和 name_abc')), '变量 foo_bar 和 name_abc\n');
});

test('links and images preserve quotes, brackets, unmatched parentheses and HTML entities', () => {
  for (const md of ['[地址](<https://example.org/a(b>)', '[标题](https://example.org "书 \\"本\\"")',
    '![图\\]](icon.png "包含 \\"引号\\"")', '[前\\]后](https://example.org)', '<a href="https://e.com/?x=1&amp;y=2">网址</a>']) {
    const doc = parseMarkdown(md);
    roundtrip(doc);
    clipboardRoundtrip(doc);
    if (md.startsWith('<a')) assert.equal(doc.firstChild.firstChild.marks[0].attrs.href, 'https://e.com/?x=1&y=2');
  }
});

test('relative document links survive saving, reopening and clipboard Markdown', () => {
  for (const href of ['笔记.md', './notes.md#计划', '会议记录/周报.md?date=1#结论', '../index.md', '/docs/a.md', '#本节', '设计 稿.md']) {
    const doc = parseMarkdown(`[引用](${href.includes(' ') ? `<${href}>` : href} "标题") 正文`);
    const link = S.marks.link.isInSet(doc.firstChild.firstChild.marks);
    assert.equal(decodeURI(link?.attrs.href), href);
    assert.equal(link.attrs.title, '标题');
    roundtrip(doc);
    clipboardRoundtrip(doc);
  }
  const image = parseMarkdown('[![图](icon.png)](./notes.md)');
  assert.equal(image.firstChild.firstChild.attrs.src, 'icon.png');
  assert.equal(image.firstChild.firstChild.marks[0].attrs.href, './notes.md');
  roundtrip(image);
  clipboardRoundtrip(image);
});

test('HTML and rich paste preserve local links without accepting new protocols', () => {
  const pasted = href => S.marks.link.spec.parseDOM[0].getAttrs({ getAttribute: name => name === 'href' ? href : null });
  const html = href => parseMarkdown(`<a href="${href}">目标</a>`).firstChild.firstChild.marks;
  assert.equal(pasted('docs/notes.md').href, 'docs/notes.md');
  assert.equal(html('notes.md')[0].attrs.href, 'notes.md');
  assert.equal(sanitizeLinkHref('notes.md'), '');
  for (const href of ['javascript:alert(1)', 'JaVa\tScript:foo', 'data:text/html,hi', 'file:///tmp/a', 'custom:notes.md', '//remote/a', '/\\remote/a']) {
    assert.equal(pasted(href), false, href);
    assert.deepEqual(html(href), [], href);
    assert.equal(sanitizeLinkHref(href), '', href);
  }
});

test('stacked marks survive both Markdown saves and clipboard text between Chinese characters', () => {
  const ctx = parseMarkdown('').resolve(1);
  for (const inner of ['**==重点==**', '**~~取消~~**', '**~下标~**', '**^上标^**', '~下标~', '^上标^']) {
    const doc = parseMarkdown('今天' + inner + '完成');
    assert.equal(doc.firstChild.child(1).marks.length, inner.startsWith('**') ? 2 : 1);
    const md = roundtrip(doc);
    const copied = serializeSliceMarkdown(doc.slice(1, doc.content.size - 1, true));
    assert.equal(copied, md.trimEnd());
    assert.ok(parseClipboardText(copied, ctx, false).content.eq(doc.firstChild.content));
  }
  roundtrip(parseMarkdown('今天**提交==重点==内容**完成'));
  roundtrip(parseMarkdown('今天<sup><mark><em>重点</em></mark></sup>完成'));
  const simple = '**粗体** *斜体* ~~删除~~ ==高亮== ~下标~ ^上标^\n';
  assert.equal(roundtrip(parseMarkdown(simple)), simple);
});

test('a leading block stays in the same list item as its placeholder paragraph', () => {
  for (const md of ['- # 标题\n- 下文', '1. > 引用\n2. 下文', '- ```js\n  test()\n  ```\n- 下文', '- \n  ---\n- 下文']) {
    const doc = parseMarkdown(md);
    assert.equal(doc.childCount, 1);
    assert.equal(doc.firstChild.childCount, 2);
    assert.equal(doc.firstChild.firstChild.childCount, 2);
    roundtrip(doc);
  }
});

test('ordered sublists with a custom start keep the gap after preceding text', () => {
  for (const md of ['- 父项\n\n  3. 子项\n  4. 子二\n- 下文\n', '1. 父项\n\n   3. 子项\n2. 下文\n',
    '- [ ] 任务\n\n  3. 子项\n', '- 父项\n  1. 子项\n- 下文\n', '- 父项\n  - 子项\n- 下文\n']) {
    assert.equal(roundtrip(parseMarkdown(md)), md);
  }
});

test('a leading rule cannot turn subsequent prose or code into front matter on save or copy', () => {
  for (const source of ['***\n\n# 标题\n\n这是**正文**\n\n***\n\n下文', '***\n\n```\n---\n```']) {
    const doc = parseMarkdown(source);
    const saved = roundtrip(doc);
    assert.equal(doc.firstChild.type, S.nodes.horizontal_rule);
    const copied = serializeSliceMarkdown(doc.slice(0, doc.content.size));
    assert.equal(copied, saved.trimEnd());
    assert.ok(parseClipboardText(copied, parseMarkdown('').resolve(1), false).content.eq(doc.content));
  }
  for (const md of ['---\n\n# 正文\n', '---\ntitle: 说明文档\n---\n\n正文\n\n---\n']) {
    assert.equal(roundtrip(parseMarkdown(md)), md);
  }
});

test('indented and alphabetic lists preserve task status, paragraphs, nested code, and following siblings', () => {
  const content = 'const tag = "</li><ul>&#10;";\n\n  return tag;\n';
  const paragraph = (text) => S.node('paragraph', null, S.text(text));
  const code = S.node('code_block', { language: 'tsx' }, S.text(content));
  const nested = S.node('bullet_list', null, S.node('list_item', null, [paragraph('子项'), code]));
  for (const alpha of [true, false]) {
    const task = S.node('list_item', { indent: alpha ? 0 : 1, checked: false },
      [paragraph('第一段'), paragraph('第二段'), code, paragraph('第三段'), nested]);
    const list = S.node(alpha ? 'ordered_list' : 'bullet_list', alpha ? { listType: 'alpha', start: 2 } : null,
      [task, S.node('list_item', null, paragraph('其他项'))]);
    roundtrip(S.node('doc', null, [list, S.node('heading', { level: 2 }, S.text('下文'))]));
  }
});

test('legacy list containing a raw fenced code block can still be edited', () => {
  const doc = parseMarkdown('<ul>\n<li data-typepro-indent="1">父项\n```js\nalert(1)\n```</li>\n</ul>');
  const code = doc.firstChild.firstChild.lastChild;
  assert.equal(code.type, S.nodes.code_block);
  assert.equal(code.attrs.language, 'js');
  assert.equal(code.textContent, 'alert(1)');
  roundtrip(doc);
});

test('callout with no blank line retains marks, links, images, math and footnotes', () => {
  const body = '**重点** [说明](https://example.org) ![图](img.png) $x$ [^1]';
  for (const lineEnd of ['\n', '  \n']) {
    const doc = parseMarkdown('> [!NOTE] 标题' + lineEnd + '> ' + body);
    assert.equal(doc.firstChild.attrs.calloutTitle, '标题');
    assert.ok(doc.firstChild.firstChild.eq(parseMarkdown(body).firstChild));
    roundtrip(doc);
  }
});

test('empty tasks stay interactive on reopening, ordinary bracketed text stays literal', () => {
  const doc = parseMarkdown('- [ ] \n- [x]\n- [x]abc\n- `[x]`\n- [x]**正文**');
  const items = doc.firstChild;
  assert.deepEqual([0, 1, 2, 3, 4].map(i => items.child(i).attrs.checked), [false, true, null, null, null]);
  assert.equal(items.firstChild.textContent, '');
  roundtrip(doc);
});

test('table hard breaks keep exact whitespace without accumulating spaces on save', () => {
  const md = '| 名称 |\n| --- |\n| 甲<br>乙  <br>丙 |\n';
  assert.equal(roundtrip(parseMarkdown(md)), md);
});

test('literal stars, inline code delimiters and surrounding spaces survive saving', () => {
  const doc = parseMarkdown('\\*保留星号\\* 与 \\*\\*字面\\*\\* 和 ```a``b```、`` `a` ``、`  x  `');
  assert.equal(doc.firstChild.firstChild.marks.length, 0);
  roundtrip(doc);
});

test('linked and resized images keep destinations and single encoding', () => {
  const md = '<img src="https://example.org/a?b=1&amp;c=2" alt="图" width="120">\n\n[![图](icon.png)](https://example.org)\n';
  const doc = parseMarkdown(md);
  assert.equal(doc.firstChild.firstChild.attrs.src, 'https://example.org/a?b=1&c=2');
  assert.equal(doc.lastChild.firstChild.marks[0].attrs.href, 'https://example.org');
  assert.equal(roundtrip(doc), md);
});

test('plain clipboard recognizes isolated italic and formula, while literal paste bypasses parsing', () => {
  const ctx = parseMarkdown('文本').resolve(1);
  for (const text of ['*斜体*', '_斜体_', '$x^2$', '公式 $x + y$']) {
    assert.ok(parseClipboardText(text, ctx, false).content.eq(parseMarkdown(text).firstChild.content));
    assert.equal(parseClipboardText(text, ctx, true).content.firstChild.text, text);
  }
});
