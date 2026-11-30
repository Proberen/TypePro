import assert from 'node:assert/strict';
import test from 'node:test';
import { collectDOMMatches, findTextMatches, replaceTextMatches } from './find.ts';

class MockText {
  constructor(data, ownerDocument) {
    this.nodeType = 3;
    this.data = data;
    this.ownerDocument = ownerDocument;
  }
}

class MockElement {
  constructor(tagName, ownerDocument, attrs = {}, classList = []) {
    this.nodeType = 1;
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.attrs = attrs;
    this.classes = new Set(classList);
    this.childNodes = [];
    this.classList = {
      contains: cls => this.classes.has(cls),
    };
  }
  append(...nodes) {
    this.childNodes.push(...nodes);
  }
  matches(selector) {
    return selector.split(',').map(s => s.trim()).some(part => {
      if (part === '.vditor-ir__marker') return this.classes.has('vditor-ir__marker');
      if (part === '[data-render]') return 'data-render' in this.attrs;
      if (part === '.vditor-ir__preview') return this.classes.has('vditor-ir__preview');
      if (part === '.note-line-gutter') return this.classes.has('note-line-gutter');
      if (part === '.note-codehead') return this.classes.has('note-codehead');
      if (part === '[data-type="code-block"]') return this.attrs['data-type'] === 'code-block';
      if (part === '.note-codebox') return this.classes.has('note-codebox');
      return false;
    });
  }
  querySelector(sel) {
    if (sel === 'pre > code') {
      for (const c of this.childNodes) {
        if (c.nodeType === 1 && c.tagName === 'PRE') {
          const code = c.childNodes.find(gc => gc.nodeType === 1 && gc.tagName === 'CODE');
          if (code) return code;
        }
      }
    }
    return null;
  }
}

class MockRange {
  setStart(node, offset) { this.startContainer = node; this.startOffset = offset; }
  setEnd(node, offset) { this.endContainer = node; this.endOffset = offset; }
}

class MockDocument {
  createRange() { return new MockRange(); }
}

test('findTextMatches handles empty needle, case sensitivity, and multiple matches', () => {
  assert.deepEqual(findTextMatches('Hello world', ''), []);
  assert.deepEqual(findTextMatches('Hello hello HELLO', 'hello', false), [
    { index: 0, start: 0, end: 5 },
    { index: 1, start: 6, end: 11 },
    { index: 2, start: 12, end: 17 },
  ]);
  assert.deepEqual(findTextMatches('Hello hello HELLO', 'hello', true), [
    { index: 0, start: 6, end: 11 },
  ]);
});

test('replaceTextMatches supports single targetIndex and replace-all', () => {
  const single = replaceTextMatches('foo bar foo', 'foo', 'baz', { targetIndex: 1 });
  assert.deepEqual(single, { text: 'foo bar baz', count: 1 });

  const all = replaceTextMatches('Foo bar foo', 'foo', 'baz', { caseSensitive: false });
  assert.deepEqual(all, { text: 'baz bar baz', count: 2 });

  const none = replaceTextMatches('abc', 'xyz', '123');
  assert.deepEqual(none, { text: 'abc', count: 0 });
});

test('collectDOMMatches spans across text nodes, skips markers, and flags collapsed code blocks', () => {
  const doc = new MockDocument();
  const root = new MockElement('div', doc);

  // Paragraph with split text nodes and a skipped marker
  const p = new MockElement('p', doc);
  const t1 = new MockText('Type', doc);
  const marker = new MockElement('span', doc, {}, ['vditor-ir__marker']);
  marker.append(new MockText('**', doc));
  const strong = new MockElement('strong', doc);
  const t2 = new MockText('Pro', doc);
  strong.append(t2);
  p.append(t1, marker, strong);

  // Collapsed reading-mode codebox
  const codebox = new MockElement('div', doc, {}, ['note-codebox', 'note-code-collapsed']);
  const head = new MockElement('div', doc, {}, ['note-codehead']);
  head.append(new MockText('TypePro', doc));
  const pre = new MockElement('pre', doc);
  const code = new MockElement('code', doc);
  const codeText = new MockText('const app = "TypePro";', doc);
  code.append(codeText);
  pre.append(code);
  codebox.append(head, pre);

  // Edit-mode code-block with widget value
  const widgetBlock = new MockElement('div', doc, { 'data-type': 'code-block' }, ['note-code-collapsed']);

  root.append(p, codebox, widgetBlock);

  const targets = collectDOMMatches(root, 'typepro', false, block => {
    if (block === widgetBlock) return 'let name = "TypePro";';
    return undefined;
  });

  assert.equal(targets.length, 3);
  assert.equal(targets[0].kind, 'dom-range');
  assert.equal(targets[0].range.startContainer, t1);
  assert.equal(targets[0].range.startOffset, 0);
  assert.equal(targets[0].range.endContainer, t2);
  assert.equal(targets[0].range.endOffset, 3);
  assert.equal(targets[0].collapsedCodeBlock, undefined);

  assert.equal(targets[1].kind, 'dom-range');
  assert.equal(targets[1].range.startContainer, codeText);
  assert.equal(targets[1].collapsedCodeBlock, codebox);

  assert.equal(targets[2].kind, 'code-widget');
  assert.equal(targets[2].block, widgetBlock);
  assert.equal(targets[2].from, 12);
  assert.equal(targets[2].to, 19);
  assert.equal(targets[2].collapsedCodeBlock, widgetBlock);
});
