import assert from 'node:assert/strict';
import test from 'node:test';
import { createIMEGuard, isIMEConfirmEvent } from './ime-guard.ts';

function makeKeyEvent(overrides = {}) {
  let prevented = false;
  let stopped = false;
  return {
    key: 'Enter',
    isComposing: false,
    preventDefault() { prevented = true; },
    stopPropagation() { stopped = true; },
    get prevented() { return prevented; },
    get stopped() { return stopped; },
    ...overrides,
  };
}

test('Chromium 正常组词时序：compositionstart -> keydown(Enter, isComposing:true) -> compositionend', () => {
  let t = 100;
  const guard = createIMEGuard(() => t);
  guard.onCompositionStart();
  assert.equal(guard.isComposing, true);

  const event = makeKeyEvent({ key: 'Enter', isComposing: true });
  assert.equal(guard.handleKeyDown(event), 'composing');
  assert.equal(event.prevented, false);
  assert.equal(event.stopped, true);

  t += 12;
  guard.onCompositionEnd();
  assert.equal(guard.isComposing, false);
});

test('Safari / WKWebView 乱序时序：compositionend -> (5ms) keydown(Enter) -> (2ms) beforeinput(insertParagraph)，随后再次 Enter 允许换行', () => {
  let t = 100;
  const guard = createIMEGuard(() => t);
  guard.onCompositionStart();
  t += 20;
  guard.onCompositionEnd();

  t += 5;
  const firstEnter = makeKeyEvent({ key: 'Enter', isComposing: false });
  assert.equal(guard.handleKeyDown(firstEnter), 'swallow');
  assert.equal(firstEnter.prevented, true);
  assert.equal(firstEnter.stopped, true);

  t += 2;
  const beforeInput = makeKeyEvent({ inputType: 'insertParagraph', isComposing: false });
  assert.equal(guard.shouldSuppressBeforeInput(beforeInput), true);
  assert.equal(beforeInput.prevented, true);
  assert.equal(beforeInput.stopped, true);

  t += 15;
  const secondEnter = makeKeyEvent({ key: 'Enter', isComposing: false });
  assert.equal(guard.handleKeyDown(secondEnter), 'allow');
  assert.equal(secondEnter.prevented, false);
  assert.equal(secondEnter.stopped, false);
});

test('快速打字时序：Space 选词后 keyup 再紧接 Enter 必须允许换行', () => {
  let t = 100;
  const guard = createIMEGuard(() => t);
  guard.onCompositionStart();
  t += 15;
  guard.onCompositionEnd();
  guard.onKeyUp({ key: ' ' });

  t += 10;
  const enter = makeKeyEvent({ key: 'Enter', isComposing: false });
  assert.equal(guard.handleKeyDown(enter), 'allow');
  assert.equal(enter.prevented, false);
});

test('keyCode 229 / key Process / 超时 80ms 边界与 isIMEConfirmEvent', () => {
  let t = 100;
  const guard = createIMEGuard(() => t);

  const e229 = makeKeyEvent({ key: 'Enter', keyCode: 229, isComposing: false });
  assert.equal(guard.handleKeyDown(e229), 'swallow');
  assert.equal(e229.prevented, true);

  const eProcess = makeKeyEvent({ key: 'Process', isComposing: false });
  assert.equal(guard.handleKeyDown(eProcess), 'swallow');
  assert.equal(eProcess.prevented, true);

  guard.onCompositionStart();
  guard.onCompositionEnd();
  t += 85;
  const lateEnter = makeKeyEvent({ key: 'Enter', isComposing: false });
  assert.equal(guard.handleKeyDown(lateEnter), 'allow');

  assert.equal(isIMEConfirmEvent({ isComposing: true }), true);
  assert.equal(isIMEConfirmEvent({ nativeEvent: { keyCode: 229 } }), true);
  assert.equal(isIMEConfirmEvent({ key: 'Process' }), true);
  assert.equal(isIMEConfirmEvent({ key: 'Enter', isComposing: false }), false);
});
