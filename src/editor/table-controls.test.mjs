import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { applyTableAction } from './table-controls.ts';

const require = createRequire(import.meta.url);
require('vditor/dist/js/lute/lute.min.js');
const Lute = globalThis.Lute;

function createLute() {
  const lute = Lute.New();
  lute.SetVditorIR(true);
  lute.SetGFMTable(true);
  return lute;
}

class MockNode {
  constructor(nodeType, ownerDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
    this.parentElement = null;
    this.childNodes = [];
  }
  get nextSibling() {
    if (!this.parentElement) return null;
    const list = this.parentElement.childNodes;
    const idx = list.indexOf(this);
    return idx >= 0 && idx + 1 < list.length ? list[idx + 1] : null;
  }
  get nextElementSibling() {
    let cur = this.nextSibling;
    while (cur && cur.nodeType !== 1) cur = cur.nextSibling;
    return cur;
  }
  get previousElementSibling() {
    if (!this.parentElement) return null;
    const list = this.parentElement.childNodes;
    let idx = list.indexOf(this) - 1;
    while (idx >= 0 && list[idx].nodeType !== 1) idx -= 1;
    return idx >= 0 ? list[idx] : null;
  }
  get firstChild() {
    return this.childNodes[0] || null;
  }
  append(...nodes) {
    for (const n of nodes) {
      const node = typeof n === 'string' ? this.ownerDocument.createTextNode(n) : n;
      node.remove();
      node.parentElement = this;
      this.childNodes.push(node);
    }
  }
  insertBefore(newNode, refNode) {
    if (!refNode) {
      this.append(newNode);
      return newNode;
    }
    newNode.remove();
    const idx = this.childNodes.indexOf(refNode);
    newNode.parentElement = this;
    if (idx === -1) this.childNodes.push(newNode);
    else this.childNodes.splice(idx, 0, newNode);
    return newNode;
  }
  remove() {
    if (!this.parentElement) return;
    const idx = this.parentElement.childNodes.indexOf(this);
    if (idx >= 0) this.parentElement.childNodes.splice(idx, 1);
    this.parentElement = null;
  }
  replaceWith(newNode) {
    if (!this.parentElement) return;
    const parent = this.parentElement;
    parent.insertBefore(newNode, this);
    this.remove();
  }
}

class MockText extends MockNode {
  constructor(data, ownerDocument) {
    super(3, ownerDocument);
    this.data = data;
  }
  get textContent() { return this.data; }
  set textContent(v) { this.data = String(v); }
}

class MockElement extends MockNode {
  constructor(tagName, ownerDocument) {
    super(1, ownerDocument);
    this.tagName = tagName.toUpperCase();
    this.attrs = new Map();
    this.style = {};
  }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  closest(selector) {
    const parts = selector.split(',').map(s => s.trim());
    let cur = this;
    while (cur) {
      for (const p of parts) {
        if (p === '[data-render]' && cur.attrs?.has('data-render')) return cur;
        if (/^[a-z0-9]+$/i.test(p) && cur.tagName === p.toUpperCase()) return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }
  get textContent() {
    return this.childNodes.map(c => c.textContent).join('');
  }
  set textContent(v) {
    this.childNodes = [];
    if (v !== '') this.append(this.ownerDocument.createTextNode(String(v)));
  }
  get rows() {
    const out = [];
    for (const c of this.childNodes) {
      if (c.tagName === 'TR') out.push(c);
      else if (c.tagName === 'THEAD' || c.tagName === 'TBODY') {
        for (const r of c.childNodes) if (r.tagName === 'TR') out.push(r);
      }
    }
    return out;
  }
  get tHead() {
    return this.childNodes.find(c => c.tagName === 'THEAD') || null;
  }
  get tBodies() {
    return this.childNodes.filter(c => c.tagName === 'TBODY');
  }
  get cells() {
    return this.childNodes.filter(c => c.tagName === 'TH' || c.tagName === 'TD');
  }
  get cellIndex() {
    if (!this.parentElement) return -1;
    return this.parentElement.cells.indexOf(this);
  }
  querySelectorAll(sel) {
    const res = [];
    const walk = el => {
      for (const c of el.childNodes) {
        if (c.nodeType === 1) {
          if (sel === 'tbody tr' && c.tagName === 'TR' && c.parentElement?.tagName === 'TBODY') res.push(c);
          else if (sel === 'thead tr th' && c.tagName === 'TH' && c.parentElement?.parentElement?.tagName === 'THEAD') res.push(c);
          else if (sel === 'table' && c.tagName === 'TABLE') res.push(c);
          walk(c);
        }
      }
    };
    walk(this);
    return res;
  }
  querySelector(sel) {
    if (sel === 'tbody tr td') {
      for (const r of this.querySelectorAll('tbody tr')) {
        const td = r.cells.find(c => c.tagName === 'TD');
        if (td) return td;
      }
      return null;
    }
    return this.querySelectorAll(sel)[0] || null;
  }
  get innerHTML() {
    return this.childNodes.map(serializeNode).join('');
  }
}

function serializeNode(node) {
  if (node.nodeType === 3) return node.data;
  const tag = node.tagName.toLowerCase();
  const attrs = [...node.attrs.entries()].map(([k, v]) => ` ${k}="${v}"`).join('');
  if (tag === 'br') return '<br>';
  return `<${tag}${attrs}>${node.childNodes.map(serializeNode).join('')}</${tag}>`;
}

class MockDocument {
  createElement(tag) { return new MockElement(tag, this); }
  createTextNode(text) { return new MockText(text, this); }
}

function buildTableField(headers, rows) {
  const doc = new MockDocument();
  const field = doc.createElement('div');
  const table = doc.createElement('table');
  const thead = doc.createElement('thead');
  const htr = doc.createElement('tr');
  for (const h of headers) {
    const th = doc.createElement('th');
    th.textContent = h;
    htr.append(th);
  }
  thead.append(htr);
  const tbody = doc.createElement('tbody');
  for (const r of rows) {
    const tr = doc.createElement('tr');
    for (const cell of r) {
      const td = doc.createElement('td');
      td.textContent = cell;
      tr.append(td);
    }
    tbody.append(tr);
  }
  table.append(thead, tbody);
  field.append(table);
  return field;
}

test('table-controls: row-above, row-below, col-left, col-right, align and Lute VditorIRDOM2Md', () => {
  const lute = createLute();
  const field = buildTableField(['A', 'B'], [['1', '2']]);

  const firstBodyCell = field.querySelector('tbody tr td');
  assert.ok(firstBodyCell);

  // 1. row-below
  const belowCell = applyTableAction(field, firstBodyCell, 'row-below');
  assert.ok(belowCell);
  belowCell.textContent = '3';
  assert.equal(field.querySelectorAll('tbody tr').length, 2);

  // 2. row-above on thead inserts at top of tbody
  const headerCell = field.querySelector('thead tr th');
  const aboveFromHead = applyTableAction(field, headerCell, 'row-above');
  assert.ok(aboveFromHead);
  aboveFromHead.textContent = '0';
  assert.equal(field.querySelectorAll('tbody tr').length, 3);
  assert.equal(field.querySelector('tbody tr td').textContent, '0');

  // 3. col-right on first column
  const insertedColCell = applyTableAction(field, headerCell, 'col-right');
  assert.ok(insertedColCell);
  insertedColCell.textContent = 'M';
  assert.equal(field.querySelectorAll('thead tr th').length, 3);

  // 4. align-left, align-center, align-right
  const ths = field.querySelectorAll('thead tr th');
  applyTableAction(field, ths[0], 'align-left');
  applyTableAction(field, ths[1], 'align-center');
  applyTableAction(field, ths[2], 'align-right');

  const outMd = lute.VditorIRDOM2Md(field.innerHTML);
  assert.match(outMd, /\| :-+ \| :-+: \| -+: \|/);
});

test('table-controls: delete-row, delete-col, and single-column delete collapses to empty paragraph', () => {
  const field = buildTableField(['A', 'B'], [['1', '2'], ['3', '4']]);

  const firstTd = field.querySelector('tbody tr td');
  const nextFocus = applyTableAction(field, firstTd, 'delete-row');
  assert.ok(nextFocus);
  assert.equal(field.querySelectorAll('tbody tr').length, 1);

  const remainingTd = field.querySelector('tbody tr td');
  const colFocus = applyTableAction(field, remainingTd, 'delete-col');
  assert.ok(colFocus);
  assert.equal(field.querySelectorAll('thead tr th').length, 1);

  const lastTd = field.querySelector('tbody tr td');
  const para = applyTableAction(field, lastTd, 'delete-col');
  assert.ok(para);
  assert.equal(para.tagName, 'P');
  assert.equal(para.getAttribute('data-block'), '0');
  assert.equal(field.querySelector('table'), null);
});
