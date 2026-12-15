import assert from 'node:assert/strict';
import test from 'node:test';
import { bindDocumentDrag } from './documentDrag.ts';

// Synthetic pointer input with three rows visible. The real handler owns hit testing and scrolling.
function sidebar(t, ids = 'ABC') {
  const calls = [];
  let frame, capture;
  globalThis.window = new EventTarget();
  globalThis.requestAnimationFrame = callback => { frame = callback; return 1; };
  globalThis.cancelAnimationFrame = () => { frame = undefined; };
  const tree = Object.assign(new EventTarget(), {
    scrollTop: 0,
    getBoundingClientRect: () => ({ left: 0, right: 210, top: 0, bottom: 120, height: 120 }),
    getElementsByClassName: () => labels,
  });
  const rows = [...ids].map(docId => ({
    dataset: { docId }, parentElement: tree,
  }));
  const labels = rows.map(parentElement => ({
    parentElement,
    getBoundingClientRect() { return { top: labels.indexOf(this) * 40 - tree.scrollTop, height: 40 }; },
    setPointerCapture(id) { capture = id; },
    hasPointerCapture(id) { return capture === id; },
    releasePointerCapture() { capture = undefined; },
  }));
  const unbind = bindDocumentDrag(tree, (...args) => calls.push(args));
  t.after(() => {
    unbind();
    delete globalThis.window;
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
  });
  function fire(element, type, y, props = {}) {
    const event = Object.assign(new Event(type, { cancelable: true }), {
      pointerId: 1, button: 0, isPrimary: true, pointerType: 'mouse', clientX: 24, clientY: y, ...props,
    });
    element.dispatchEvent(event);
    return event.defaultPrevented;
  }
  function down(i, part = 'title', pointerType = 'mouse') {
    const label = labels[i];
    tree.closest = selector => selector === '.tree-label' ? part !== 'menu' && label : part === 'icon';
    fire(tree, 'pointerdown', i * 40 + 20, { pointerType });
    return (type, y, props) => fire(window, type, y, { pointerType, ...props });
  }
  const click = (detail = 1) => fire(tree, 'click', 0, { detail });
  const clear = () => {
    assert.equal(capture, undefined);
    assert.equal(frame, undefined);
    for (const row of rows) assert.deepEqual(Object.keys(row.dataset), ['docId']);
  };
  return { calls, rows, labels, tree, down, click, clear, unbind, tick: () => frame() };
}

test('dragging a title marks the last gap and suppresses the release click only', t => {
  const s = sidebar(t);
  let pointer = s.down(0);
  pointer('pointermove', 112);
  assert.equal(s.rows[0].dataset.dragging, '');
  assert.equal(s.rows[2].dataset.drop, 'after');
  assert.deepEqual(s.calls, []);
  pointer('pointerup', 112);
  assert.deepEqual(s.calls, [['A', 'C', true]]);
  s.clear();
  assert.equal(s.click(), true);
  assert.equal(s.click(0), false); // keyboard
  pointer = s.down(1);
  pointer('pointermove', 64);
  pointer('pointerup', 64);
  assert.equal(s.click(), false);
  assert.equal(s.calls.length, 1);
});

test('touch starts on the icon only and can insert above the first row', t => {
  const s = sidebar(t);
  for (const [part, device] of [['title', 'touch'], ['menu', 'touch'], ['menu', 'mouse']]) {
    const ignored = s.down(2, part, device);
    s.clear();
    ignored('pointermove', 6);
    ignored('pointerup', 6);
    assert.equal(s.click(), false);
  }
  const touch = s.down(2, 'icon', 'touch');
  touch('pointermove', 10);
  assert.equal(s.rows[0].dataset.drop, 'before');
  touch('pointerup', 10);
  assert.deepEqual(s.calls, [['C', 'A', false]]);
  s.clear();
});

test('returning to either original gap, leaving the tree or cancelling makes no write', t => {
  const s = sidebar(t);
  for (const end of ['above', 'below', 'outside', 'pointercancel', 'lostpointercapture', 'blur', 'Escape', 'unbind']) {
    const pointer = s.down(1);
    pointer('pointermove', 111);
    if (end === 'above' || end === 'below') pointer('pointerup', end === 'above' ? 40 : 80);
    else if (end === 'outside') pointer('pointerup', 115, { clientX: 220 });
    else if (end === 'blur') window.dispatchEvent(new Event('blur'));
    else if (end === 'Escape') window.dispatchEvent(Object.assign(new Event('keydown'), { key: end }));
    else if (end === 'unbind') s.unbind();
    else pointer(end, 111);
    pointer('pointerup', 111);
    s.clear();
    assert.deepEqual(s.calls, [], end);
  }
});

test('holding near the edge scrolls the directory and updates the insertion line', t => {
  const s = sidebar(t, 'ABCDEFG');
  const pointer = s.down(0);
  pointer('pointermove', 115);
  assert.equal(s.rows[3].dataset.drop, 'before');
  for (let i = 0; i < 5; i++) s.tick();
  assert.equal(s.tree.scrollTop, 40);
  assert.equal(s.rows[3].dataset.drop, undefined);
  assert.equal(s.rows[4].dataset.drop, 'before');
  pointer('pointerup', 115);
  assert.deepEqual(s.calls, [['A', 'E', false]]);
  s.clear();
});

test('a second touch cannot cancel the drag and the drop follows the current row order', t => {
  const s = sidebar(t);
  const touch = s.down(2, 'icon', 'touch');
  touch('pointermove', 10);
  touch('pointercancel', 10, { pointerId: 2 });
  [s.labels[0], s.labels[1]] = [s.labels[1], s.labels[0]];
  touch('pointerup', 10);
  assert.deepEqual(s.calls, [['C', 'B', false]]);
  s.clear();

  const removed = s.down(2);
  removed('pointermove', 10);
  s.labels.pop().parentElement.parentElement = null;
  removed('pointerup', 10);
  assert.equal(s.calls.length, 1);
  s.clear();
});
