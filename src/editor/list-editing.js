import { clearListMarkers, decorateLists, listIndent, listKind, setListIndent } from './list-markdown.js';
import { createIMEGuard } from './ime-guard.ts';

const LIST = /^(UL|OL)$/;
const EXCLUDED = '.cm-editor,[data-render],.vditor-ir__preview,[data-type="code-block"],[data-type="math-block"],[data-type="html-block"],table,pre:not(.vditor-reset),code';
const CONTENT = 'img,audio,canvas,embed,hr,iframe,object,ol,pre,svg,table,ul,video,[data-type="img"],[data-type="inline-node"],[data-type="html-inline"],[data-type="code-block"],[data-type="math-block"],[data-type="html-block"]';
const EXIT = 'data-typepro-list-exit';

function element(node) { return node.nodeType === 1 ? node : node.parentElement; }
function paragraph(doc) {
  const node = doc.createElement('p'); node.dataset.block = '0'; node.append(doc.createElement('br')); return node;
}
function visibleContent(node) {
  const copy = node.cloneNode(true);
  clearListMarkers(copy);
  copy.querySelectorAll('[data-render],.vditor-ir__marker,wbr,input[type="checkbox"]').forEach(item => item.remove());
  return copy;
}
function isEmpty(node) {
  const copy = visibleContent(node);
  return !(copy.textContent || '').replace(/[\u200b\ufeff\s]/gu, '') && !copy.querySelector(CONTENT);
}
function setSelection(field, range) {
  const selection = field.ownerDocument.defaultView.getSelection();
  selection.removeAllRanges(); selection.addRange(range); field.focus({ preventScroll: true });
}
function focusStart(field, node) {
  const range = field.ownerDocument.createRange();
  const walker = field.ownerDocument.createTreeWalker(node, 4, { acceptNode(text) {
    const parent = text.parentElement;
    return parent?.closest(`${EXCLUDED},[data-type="html-inline"],.vditor-ir__marker`) || (node.tagName === 'LI' && parent?.closest('li') !== node) || !text.textContent.replace(/[\u200b\ufeff\s]/gu, '') ? 2 : 1;
  } });
  const first = walker.nextNode();
  if (first) range.setStart(first, 0);
  else {
    let offset = 0;
    while (node.childNodes[offset]?.nodeType === 1 && node.childNodes[offset].matches('[data-type="html-inline"],input[type="checkbox"]')) offset++;
    range.setStart(node, offset);
  }
  range.collapse(true); setSelection(field, range);
}
function bookmark(field, range, mutate) {
  const text = range.startContainer.nodeType === 3 ? { node: range.startContainer, offset: range.startOffset } : null;
  const marker = field.ownerDocument.createElement('wbr');
  range.insertNode(marker); mutate();
  if (text && field.contains(text.node) && text.offset <= text.node.length) range.setStart(text.node, text.offset);
  else range.setStartBefore(marker);
  range.collapse(true); marker.remove(); setSelection(field, range);
}
function startOf(list) { return Math.max(1, Number(list.getAttribute('start')) || 1); }
function renumber(list) {
  if (!list?.isConnected || !LIST.test(list.tagName)) return;
  const ordered = list.tagName === 'OL', start = startOf(list);
  list.dataset.marker = ordered ? `${start}.` : list.dataset.marker || '-';
  [...list.children].filter(child => child.tagName === 'LI').forEach((item, index) => {
    item.dataset.marker = ordered ? `${start + index}.` : (item.classList.contains('vditor-task') ? '*' : list.dataset.marker);
  });
}
function newList(doc, kind, start = 1) {
  const bullet = kind === 'bullet' || kind === 'task';
  const list = doc.createElement(bullet ? 'ul' : 'ol');
  list.dataset.block = '0'; list.dataset.tight = 'true'; list.dataset.marker = bullet ? '-' : `${start}.`;
  if (!bullet) list.setAttribute('start', String(start));
  if (kind === 'alpha') list.setAttribute('type', 'a');
  return list;
}
function ensureParagraph(item) {
  const first = [...item.children].find(child => child.tagName === 'P');
  const current = first || item;
  if (isEmpty(current) && !current.querySelector('br')) current.append(item.ownerDocument.createElement('br'));
  return current;
}

/** Split only the item's own list; sibling items and component nodes retain identity. */
function replaceItem(item, replacement) {
  const list = item.parentElement;
  const index = [...list.children].indexOf(item);
  let trailing = null;
  if (item.nextElementSibling) {
    trailing = list.cloneNode(false); trailing.removeAttribute('data-node-id');
    if (list.tagName === 'OL') trailing.setAttribute('start', String(startOf(list) + index + 1));
    while (item.nextSibling) trailing.append(item.nextSibling);
    list.after(trailing);
  }
  list.after(replacement); item.remove();
  if (!list.querySelector(':scope > li')) list.remove(); else renumber(list);
  if (trailing) renumber(trailing);
}
function exitEmptyItem(field, item) {
  const list = item.parentElement;
  const next = paragraph(field.ownerDocument);
  setListIndent(next, listIndent(item));
  if (list.parentElement?.tagName === 'LI') next.setAttribute(EXIT, 'pending');
  replaceItem(item, next); focusStart(field, next);
}
function unlistItem(field, item, range) {
  bookmark(field, range, () => {
    const fragment = field.ownerDocument.createDocumentFragment();
    clearListMarkers(item);
    [...item.querySelectorAll('input[type="checkbox"]')].filter(input => input.closest('li') === item).forEach(input => input.remove());
    let inline = null;
    for (const node of [...item.childNodes]) {
      if (node.nodeType === 1 && node.matches('[data-block],ul,ol,blockquote,table,hr')) {
        inline = null; fragment.append(node);
      } else {
        if (!inline) { inline = field.ownerDocument.createElement('p'); inline.dataset.block = '0'; fragment.append(inline); }
        inline.append(node);
      }
    }
    replaceItem(item, fragment);
  });
}
function indentItem(field, item, range) {
  const previous = item.previousElementSibling;
  const source = item.parentElement, kind = listKind(source);
  if (previous?.tagName !== 'LI') {
    let changed = false;
    bookmark(field, range, () => { changed = setListIndent(item, listIndent(item) + 1); });
    return changed;
  }
  bookmark(field, range, () => {
    let nested = previous.lastElementChild;
    if (!nested || !LIST.test(nested.tagName) || listKind(nested) !== kind) {
      nested = newList(field.ownerDocument, kind); previous.append(nested);
    }
    const residualIndent = Math.max(0, listIndent(item) - listIndent(previous));
    setListIndent(item, residualIndent); nested.append(item); renumber(nested);
    if (!source.querySelector(':scope > li')) source.remove(); else renumber(source);
  });
  return true;
}
function outdentItem(field, item, range) {
  if (listIndent(item)) { bookmark(field, range, () => setListIndent(item, listIndent(item) - 1)); return; }
  const source = item.parentElement, parentItem = source.parentElement;
  if (parentItem.tagName !== 'LI') { unlistItem(field, item, range); return; }
  bookmark(field, range, () => {
    if (item.nextElementSibling) {
      const trailing = source.cloneNode(false); trailing.removeAttribute('data-node-id');
      while (item.nextSibling) trailing.append(item.nextSibling);
      item.append(trailing); renumber(trailing);
    }
    // The outer list owns this item's style; its nested lists keep their own type.
    clearListMarkers(item);
    parentItem.after(item);
    setListIndent(item, listIndent(parentItem));
    if (!source.querySelector(':scope > li')) source.remove(); else renumber(source);
    renumber(item.parentElement);
  });
}

/** A cancelled nested marker leaves a paragraph; further backspace lifts only it. */
function liftParagraph(field, current) {
  const owner = current.parentElement;
  if (owner.tagName !== 'LI') return false;
  const list = owner.parentElement;
  const after = owner.cloneNode(false); after.removeAttribute('data-node-id');
  while (current.nextSibling) after.append(current.nextSibling);
  if (after.childNodes.length) owner.after(after);
  current.remove();
  if (owner.childNodes.length) owner.after(current); else owner.replaceWith(current);
  // Reuse list splitting with a temporary LI, keeping earlier and later items intact.
  const anchor = field.ownerDocument.createElement('li'); current.replaceWith(anchor);
  replaceItem(anchor, current);
  if (!list.querySelector(':scope > li')) list.remove();
  focusStart(field, current); return true;
}
function splitItem(field, item, range) {
  const indent = listIndent(item);
  range.deleteContents();
  const suffix = range.cloneRange(); suffix.setEnd(item, item.childNodes.length);
  const next = item.cloneNode(false); next.removeAttribute('data-node-id'); next.removeAttribute(EXIT);
  next.append(suffix.extractContents());
  clearListMarkers(next);
  if (item.classList.contains('vditor-task')) {
    next.querySelector(':scope > input[type="checkbox"]')?.remove();
    const checkbox = field.ownerDocument.createElement('input'); checkbox.type = 'checkbox'; next.prepend(checkbox);
  }
  const focus = ensureParagraph(next); ensureParagraph(item);
  item.after(next); setListIndent(next, indent); renumber(item.parentElement); focusStart(field, focus);
}
function prefixKind(text) {
  if (text === '-') return { kind: 'bullet', start: 1 };
  if (text === 'a.') return { kind: 'alpha', start: 1 };
  if (/^[1-9]\d{0,8}\.$/.test(text)) return { kind: 'decimal', start: Number(text.slice(0, -1)) };
  if (text === '[ ]' || text === '- [ ]') return { kind: 'task', checked: false, start: 1 };
  if (text === '[x]' || text === '[X]' || text === '- [x]' || text === '- [X]') return { kind: 'task', checked: true, start: 1 };
  return null;
}
function context(field) {
  if (field.getAttribute('contenteditable') === 'false' || field.closest('[hidden]')) return null;
  const selection = field.ownerDocument.defaultView.getSelection();
  if (!selection?.rangeCount) return null;
  const range = selection.getRangeAt(0).cloneRange();
  if (!field.contains(range.startContainer) || !field.contains(range.endContainer)) return null;
  const first = element(range.startContainer), last = element(range.endContainer);
  if (!first || !last || first.closest(EXCLUDED) || last.closest(EXCLUDED)) return null;
  const item = first.closest('li'), endItem = last.closest('li');
  if (item !== endItem) return null;
  // Tight IR lists store text directly in LI; loose lists use paragraphs.
  const current = first.closest('p') || item;
  return { range, item, current: current && field.contains(current) ? current : null };
}
function convertPrefix(field, state) {
  const { range, item, current } = state;
  if (!range.collapsed || !current) return null;
  const leading = range.cloneRange(); leading.selectNodeContents(current); leading.setEnd(range.startContainer, range.startOffset);
  const copy = visibleContent(leading.cloneContents());
  if (copy.querySelector(CONTENT)) return null;
  const prefix = prefixKind((copy.textContent || '').replace(/[\u200b\ufeff]/g, ''));
  if (!prefix) return null;
  return () => {
    leading.deleteContents(); current.removeAttribute(EXIT);
    const list = newList(field.ownerDocument, prefix.kind, prefix.start);
    let targetItem;
    if (item && (current === item || [...item.children].find(child => child.tagName === 'P') === current)) {
      clearListMarkers(item);
      item.classList.remove('vditor-task', 'vditor-task--done');
      [...item.querySelectorAll('input[type="checkbox"]')].filter(input => input.closest('li') === item).forEach(input => input.remove());
      replaceItem(item, list); list.append(item);
      targetItem = item;
    } else {
      const next = field.ownerDocument.createElement('li');
      const indent = listIndent(current); setListIndent(current, 0);
      current.replaceWith(list); next.append(current); list.append(next); setListIndent(next, indent);
      targetItem = next;
    }
    if (prefix.kind === 'task') {
      targetItem.classList.add('vditor-task');
      if (prefix.checked) targetItem.classList.add('vditor-task--done');
      targetItem.dataset.marker = '*';
      const checkbox = field.ownerDocument.createElement('input');
      checkbox.type = 'checkbox';
      if (prefix.checked) {
        checkbox.checked = true;
        checkbox.setAttribute('checked', 'checked');
      }
      targetItem.prepend(checkbox);
    }
    renumber(list); focusStart(field, ensureParagraph(targetItem)); return true;
  };
}
function actionFor(field, state, key, shift) {
  const { range, item, current } = state;
  if (key === ' ' && !shift) return convertPrefix(field, state);
  if (key === 'Enter' && !shift) {
    if (current?.tagName === 'P' && isEmpty(current) && listIndent(current)) return () => { setListIndent(current, listIndent(current) - 1); return true; };
    if (current?.hasAttribute(EXIT) && isEmpty(current)) return () => { current.removeAttribute(EXIT); return true; };
    if (!item) return null;
    return () => {
      if (isEmpty(item)) outdentItem(field, item, range); else splitItem(field, item, range);
      return true;
    };
  }
  if (key === 'Backspace' && range.collapsed) {
    if (current?.tagName === 'P' && isEmpty(current) && listIndent(current)) return () => { setListIndent(current, listIndent(current) - 1); return true; };
    if (current && isEmpty(current) && current.hasAttribute(EXIT)) return () => { current.removeAttribute(EXIT); return true; };
    if (item && isEmpty(item)) return () => { exitEmptyItem(field, item); return true; };
    if (current?.parentElement?.tagName === 'LI' && isEmpty(current)) return () => liftParagraph(field, current);
  }
  if (key === 'Tab' && current?.tagName === 'P' && range.collapsed && (current.hasAttribute(EXIT) || listIndent(current))) {
    return () => {
      if (shift && !listIndent(current)) { current.removeAttribute(EXIT); return true; }
      let changed = false; bookmark(field, range, () => { changed = setListIndent(current, listIndent(current) + (shift ? -1 : 1)); }); return changed;
    };
  }
  if (key === 'Tab' && item && range.collapsed) {
    return () => { if (shift) { outdentItem(field, item, range); return true; } return indentItem(field, item, range); };
  }
  return null;
}

/** Intercept only list structure changes before Vditor's default keyboard normalization. */
export function installListEditing({ field, transact }) {
  const imeGuard = createIMEGuard();
  function handle(event, key, shift = false) {
    if (event.defaultPrevented || event.isComposing) return;
    // Restore native-normalized list groups before capturing their caret and item.
    decorateLists(field);
    const state = context(field);
    if (!state) return;
    const action = actionFor(field, state, key, shift);
    if (action === null) return;
    event.preventDefault(); event.stopImmediatePropagation();
    transact(action);
  }
  function onCompositionStart() { imeGuard.onCompositionStart(); }
  function onCompositionEnd(event) { imeGuard.onCompositionEnd(event?.timeStamp); }
  function onKeyUp(event) { imeGuard.onKeyUp(event); }
  function onPointerDown() { imeGuard.onPointerDown(); }
  function onBlur() { imeGuard.onBlur(); }
  function keydown(event) {
    if (imeGuard.handleKeyDown(event) !== 'allow') return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (['Enter', 'Backspace', 'Tab'].includes(event.key)) handle(event, event.key, event.shiftKey);
  }
  function beforeinput(event) {
    if (imeGuard.shouldSuppressBeforeInput(event)) return;
    if (event.inputType === 'insertText' && event.data === ' ') handle(event, ' ');
    else if (event.inputType === 'insertParagraph') handle(event, 'Enter');
    else if (event.inputType === 'deleteContentBackward') handle(event, 'Backspace');
    if (!event.defaultPrevented && /^insert/.test(event.inputType)) {
      const current = context(field)?.current;
      current?.removeAttribute(EXIT);
    }
  }
  field.addEventListener('compositionstart', onCompositionStart, true);
  field.addEventListener('compositionend', onCompositionEnd, true);
  field.addEventListener('keyup', onKeyUp, true);
  field.addEventListener('pointerdown', onPointerDown, true);
  field.addEventListener('blur', onBlur, true);
  field.addEventListener('keydown', keydown, true);
  field.addEventListener('beforeinput', beforeinput, true);
  return () => {
    field.removeEventListener('compositionstart', onCompositionStart, true);
    field.removeEventListener('compositionend', onCompositionEnd, true);
    field.removeEventListener('keyup', onKeyUp, true);
    field.removeEventListener('pointerdown', onPointerDown, true);
    field.removeEventListener('blur', onBlur, true);
    field.removeEventListener('keydown', keydown, true);
    field.removeEventListener('beforeinput', beforeinput, true);
  };
}
