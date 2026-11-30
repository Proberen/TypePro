import assert from 'node:assert/strict';
import test from 'node:test';
import { PAIR_MARKERS, clearSelectedTextStyle, inspectSelectionStyle } from './formatting.ts';

class MockNode {
  constructor(nodeType, nodeName) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.parentNode = null;
    this.childNodes = [];
    this.ownerDocument = null;
  }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
  get nextSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? this.parentNode.childNodes[idx + 1] ?? null : null;
  }
  get previousSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? this.parentNode.childNodes[idx - 1] ?? null : null;
  }
  get parentElement() {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
  }
  get textContent() {
    return this.childNodes.map(c => c.textContent).join('');
  }
  set textContent(val) {
    this.childNodes = [];
    if (val) this.append(this.ownerDocument.createTextNode(String(val)));
  }
  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  append(...nodes) {
    for (const n of nodes) {
      if (n.nodeType === 11) {
        const children = [...n.childNodes];
        for (const c of children) this.append(c);
        continue;
      }
      if (n.parentNode) n.remove();
      n.parentNode = this;
      n.ownerDocument = this.ownerDocument;
      this.childNodes.push(n);
    }
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }
  before(...nodes) {
    if (!this.parentNode) return;
    const parent = this.parentNode;
    const idx = parent.childNodes.indexOf(this);
    const flat = [];
    for (const n of nodes) {
      if (n.nodeType === 11) flat.push(...n.childNodes);
      else flat.push(n);
    }
    for (const n of flat) {
      if (n.parentNode) n.remove();
      n.parentNode = parent;
      n.ownerDocument = parent.ownerDocument;
    }
    parent.childNodes.splice(idx, 0, ...flat);
  }
  replaceWith(...nodes) {
    this.before(...nodes);
    this.remove();
  }
}

class MockText extends MockNode {
  constructor(text, doc) {
    super(3, '#text');
    this.data = text;
    this.ownerDocument = doc;
  }
  get textContent() { return this.data; }
  set textContent(v) { this.data = String(v); }
  get length() { return this.data.length; }
}

class MockFragment extends MockNode {
  constructor(doc) {
    super(11, '#document-fragment');
    this.ownerDocument = doc;
  }
  querySelector() { return null; }
}

class MockElement extends MockNode {
  constructor(tagName, doc) {
    super(1, tagName.toUpperCase());
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = doc;
    this.attributes = new Map();
    this.dataset = {};
    this.classList = {
      _set: new Set(),
      add: (...cls) => cls.forEach(c => this.classList._set.add(c)),
      contains: c => this.classList._set.has(c),
    };
  }
  get className() { return [...this.classList._set].join(' '); }
  set className(val) {
    this.classList._set = new Set(String(val).split(/\s+/).filter(Boolean));
  }
  setAttribute(k, v) { this.attributes.set(k, String(v)); }
  getAttribute(k) { return this.attributes.get(k) ?? null; }
  closest(selector) {
    const tags = selector.split(',').map(s => s.trim().toUpperCase());
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (tags.includes(cur.tagName)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = node => {
      for (const child of node.childNodes) {
        if (child.nodeType === 1) {
          if (
            (selector === '[data-type="html-inline"]' && child.dataset.type === 'html-inline') ||
            (selector === '.note-inline-style' && child.classList.contains('note-inline-style'))
          ) {
            out.push(child);
          }
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

class MockRange {
  constructor(doc) {
    this.doc = doc;
    this.startContainer = null;
    this.startOffset = 0;
    this.endContainer = null;
    this.endOffset = 0;
  }
  get collapsed() {
    return this.startContainer === this.endContainer && this.startOffset === this.endOffset;
  }
  get commonAncestorContainer() {
    const ancestors = new Set();
    let cur = this.startContainer;
    while (cur) { ancestors.add(cur); cur = cur.parentNode; }
    cur = this.endContainer;
    while (cur) { if (ancestors.has(cur)) return cur; cur = cur.parentNode; }
    return null;
  }
  setStart(node, offset) { this.startContainer = node; this.startOffset = offset; }
  setEnd(node, offset) { this.endContainer = node; this.endOffset = offset; }
  setStartAfter(node) {
    this.startContainer = node.parentNode;
    this.startOffset = node.parentNode.childNodes.indexOf(node) + 1;
  }
  setEndBefore(node) {
    this.endContainer = node.parentNode;
    this.endOffset = node.parentNode.childNodes.indexOf(node);
  }
  _pointPos(container, offset) {
    const path = [];
    let cur = container;
    while (cur && cur.parentNode) {
      path.unshift(cur.parentNode.childNodes.indexOf(cur));
      cur = cur.parentNode;
    }
    path.push(offset);
    return path;
  }
  _cmp(a, b) {
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i++) {
      if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    }
    return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
  }
  compareBoundaryPoints(how, other) {
    // 0: START_TO_START, 1: START_TO_END, 2: END_TO_END, 3: END_TO_START
    const thisStart = this._pointPos(this.startContainer, this.startOffset);
    const thisEnd = this._pointPos(this.endContainer, this.endOffset);
    const otherStart = this._pointPos(other.startContainer, other.startOffset);
    const otherEnd = this._pointPos(other.endContainer, other.endOffset);
    if (how === 0) return this._cmp(thisStart, otherStart);
    if (how === 1) return this._cmp(thisEnd, otherStart);
    if (how === 2) return this._cmp(thisEnd, otherEnd);
    if (how === 3) return this._cmp(thisStart, otherEnd);
    return 0;
  }
  extractContents() {
    const frag = this.doc.createDocumentFragment();
    if (this.collapsed) return frag;
    if (this.startContainer === this.endContainer && this.startContainer.nodeType === 3) {
      const text = this.startContainer;
      const sliced = text.data.slice(this.startOffset, this.endOffset);
      text.data = text.data.slice(0, this.startOffset) + text.data.slice(this.endOffset);
      this.endOffset = this.startOffset;
      if (sliced) frag.append(this.doc.createTextNode(sliced));
      return frag;
    }
    if (this.startContainer === this.endContainer && this.startContainer.nodeType === 1) {
      const parent = this.startContainer;
      const taken = parent.childNodes.slice(this.startOffset, this.endOffset);
      for (const n of taken) frag.append(n);
      this.endOffset = this.startOffset;
      return frag;
    }
    // Cross-node extraction within same parent
    if (this.startContainer.nodeType === 3 && this.endContainer.nodeType === 3 && this.startContainer.parentNode === this.endContainer.parentNode) {
      const parent = this.startContainer.parentNode;
      const startIdx = parent.childNodes.indexOf(this.startContainer);
      const endIdx = parent.childNodes.indexOf(this.endContainer);
      const head = this.startContainer.data.slice(this.startOffset);
      this.startContainer.data = this.startContainer.data.slice(0, this.startOffset);
      const tail = this.endContainer.data.slice(0, this.endOffset);
      this.endContainer.data = this.endContainer.data.slice(this.endOffset);
      if (head) frag.append(this.doc.createTextNode(head));
      for (const mid of parent.childNodes.slice(startIdx + 1, endIdx)) frag.append(mid);
      if (tail) frag.append(this.doc.createTextNode(tail));
      return frag;
    }
    if (this.startContainer.nodeType === 3 && this.endContainer === this.startContainer.parentNode) {
      const parent = this.endContainer;
      const startIdx = parent.childNodes.indexOf(this.startContainer);
      const head = this.startContainer.data.slice(this.startOffset);
      this.startContainer.data = this.startContainer.data.slice(0, this.startOffset);
      if (head) frag.append(this.doc.createTextNode(head));
      for (const mid of parent.childNodes.slice(startIdx + 1, this.endOffset)) frag.append(mid);
      return frag;
    }
    if (this.endContainer.nodeType === 3 && this.startContainer === this.endContainer.parentNode) {
      const parent = this.startContainer;
      const endIdx = parent.childNodes.indexOf(this.endContainer);
      for (const mid of parent.childNodes.slice(this.startOffset, endIdx)) frag.append(mid);
      const tail = this.endContainer.data.slice(0, this.endOffset);
      this.endContainer.data = this.endContainer.data.slice(this.endOffset);
      if (tail) frag.append(this.doc.createTextNode(tail));
      return frag;
    }
    return frag;
  }
}

function createMockDOM() {
  const doc = {
    createElement: tag => new MockElement(tag, doc),
    createTextNode: text => new MockText(text, doc),
    createDocumentFragment: () => new MockFragment(doc),
    createRange: () => new MockRange(doc),
  };
  globalThis.HTMLElement = MockElement;
  globalThis.Range = { START_TO_START: 0, START_TO_END: 1, END_TO_END: 2, END_TO_START: 3 };
  return doc;
}

function makeMarker(doc, text) {
  const span = doc.createElement('span');
  span.dataset.type = 'html-inline';
  span.className = 'vditor-ir__node';
  const code = doc.createElement('code');
  code.className = 'vditor-ir__marker';
  code.textContent = text;
  span.append(code);
  return span;
}

function mockVditorIRDOM2Md(root) {
  let md = '';
  for (const child of root.childNodes) {
    if (child.nodeType === 3) md += child.data;
    else if (child.nodeType === 1) {
      if (child.dataset.type === 'html-inline') md += child.textContent;
      else md += mockVditorIRDOM2Md(child);
    }
  }
  return md;
}

test('PAIR_MARKERS 包含预期的成对包裹映射', () => {
  assert.deepEqual(PAIR_MARKERS['*'], ['*', '*']);
  assert.deepEqual(PAIR_MARKERS['`'], ['`', '`']);
  assert.deepEqual(PAIR_MARKERS['~'], ['~~', '~~']);
  assert.deepEqual(PAIR_MARKERS['='], ['==', '==']);
  assert.deepEqual(PAIR_MARKERS['$'], ['$', '$']);
});

test('clearSelectedTextStyle: 全选剥离颜色与字体，零脏标签残留', () => {
  const doc = createMockDOM();
  const root = doc.createElement('pre');
  const p = doc.createElement('p');
  const start = makeMarker(doc, '<span style="color:#ff0000">');
  const text = doc.createTextNode('hello');
  const end = makeMarker(doc, '</span>');
  p.append(start, text, end);
  root.append(p);

  const range = doc.createRange();
  range.setStart(text, 0);
  range.setEnd(text, 5);

  const changed = clearSelectedTextStyle(root, range, 'color');
  assert.equal(changed, true);
  assert.equal(mockVditorIRDOM2Md(p), 'hello');
  assert.equal(p.querySelectorAll('[data-type="html-inline"]').length, 0);
});

test('clearSelectedTextStyle: 双属性仅剥离 color 时保留 font-family', () => {
  const doc = createMockDOM();
  const root = doc.createElement('pre');
  const p = doc.createElement('p');
  const start = makeMarker(doc, '<span style="color:#ff0000;font-family:Georgia">');
  const text = doc.createTextNode('hello');
  const end = makeMarker(doc, '</span>');
  p.append(start, text, end);
  root.append(p);

  const range = doc.createRange();
  range.setStart(text, 0);
  range.setEnd(text, 5);

  const changed = clearSelectedTextStyle(root, range, 'color');
  assert.equal(changed, true);
  assert.equal(mockVditorIRDOM2Md(p), '<span style="font-family:Georgia">hello</span>');
});

test('clearSelectedTextStyle: 部分选区切分剥离，未选中部分保留原样式', () => {
  const doc = createMockDOM();
  const root = doc.createElement('pre');
  const p = doc.createElement('p');
  const start = makeMarker(doc, '<span style="color:#ff0000">');
  const text = doc.createTextNode('hello world');
  const end = makeMarker(doc, '</span>');
  p.append(start, text, end);
  root.append(p);

  const range = doc.createRange();
  range.setStart(text, 6);
  range.setEnd(text, 11);

  const changed = clearSelectedTextStyle(root, range, 'color');
  assert.equal(changed, true);
  assert.equal(mockVditorIRDOM2Md(p), '<span style="color:#ff0000">hello </span>world');
});

test('inspectSelectionStyle: 解析字体、颜色与标题级别', () => {
  const doc = createMockDOM();
  const root = doc.createElement('pre');
  const h2 = doc.createElement('h2');
  const start = makeMarker(doc, '<span style="color:#123456;font-family:\'PingFang SC\'">');
  const text = doc.createTextNode('标题文本');
  const end = makeMarker(doc, '</span>');
  h2.append(start, text, end);
  root.append(h2);

  assert.deepEqual(inspectSelectionStyle(root, text), {
    fontFamily: 'PingFang SC',
    color: '#123456',
    heading: 'h2',
  });

  const p = doc.createElement('p');
  const plain = doc.createTextNode('普通段落');
  p.append(plain);
  root.append(p);
  assert.deepEqual(inspectSelectionStyle(root, plain), {
    fontFamily: '',
    color: '',
    heading: 'paragraph',
  });
});
