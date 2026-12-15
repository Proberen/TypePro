import { baseKeymap, chainCommands, exitCode, setBlockType, toggleMark, wrapIn } from 'prosemirror-commands';
import { dropCursor } from 'prosemirror-dropcursor';
import { gapCursor } from 'prosemirror-gapcursor';
import { closeHistory, history, redo, undo } from 'prosemirror-history';
import { InputRule, inputRules, textblockTypeInputRule, wrappingInputRule } from 'prosemirror-inputrules';
import { keymap } from 'prosemirror-keymap';
import { liftListItem, sinkListItem, splitListItem, wrapInList } from 'prosemirror-schema-list';
import { Fragment, type MarkType, type Node as PMNode, type NodeType } from 'prosemirror-model';
import { EditorState, NodeSelection, Plugin, PluginKey, Selection, TextSelection, type Command, type Transaction } from 'prosemirror-state';
import { CellSelection, TableMap, addColumnAfter, addColumnBefore, addRowAfter, addRowBefore, deleteColumn, deleteRow, deleteTable, goToNextCell, isInTable, tableEditing } from 'prosemirror-tables';
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view';
import { parseMarkdown } from './markdown.ts';
import { MAX_INDENT, REORDERABLE_BLOCKS, clampIndent, editorSchema as S, parseInlineStyle, sanitizeTextStyle, tableMarkdown } from './schema.ts';

function findAncestor(state: EditorState, name: string): { node: PMNode; pos: number; depth: number } | null {
  const { $from } = state.selection;
  for (let d = $from.depth; d > 0; d--) {
    const node = $from.node(d);
    if (node.type.name === name) return { node, pos: $from.before(d), depth: d };
  }
  return null;
}

const isListNode = (node: PMNode | null | undefined): boolean =>
  !!node && (node.type === S.nodes.bullet_list || node.type === S.nodes.ordered_list);

const sameListKind = (a: PMNode, b: PMNode): boolean =>
  a.type === b.type && (a.type !== S.nodes.ordered_list || a.attrs.listType === b.attrs.listType);

function listKindOf(listNode: PMNode, liNode: PMNode): 'bullet' | 'ordered' | 'alpha' | 'task' {
  if (liNode.attrs.checked !== null) return 'task';
  if (listNode.type === S.nodes.ordered_list) return listNode.attrs.listType === 'alpha' ? 'alpha' : 'ordered';
  return 'bullet';
}

function collectSelectedListItems(state: EditorState): { listPos: number; listDepth: number; listNode: PMNode; firstIdx: number; lastIdx: number; firstItemPos: number } | null {
  const { $from, $to } = state.selection;
  let liDepth = -1;
  for (let d = $from.depth; d > 0; d--) {
    if ($from.node(d).type === S.nodes.list_item) { liDepth = d; break; }
  }
  if (liDepth < 2) return null;
  const listDepth = liDepth - 1;
  const listNode = $from.node(listDepth);
  if (!isListNode(listNode)) return null;
  const listPos = $from.before(listDepth);
  const firstIdx = $from.index(listDepth);
  let lastIdx = firstIdx;
  if ($to.pos > $from.pos && $to.depth >= listDepth && $to.before(listDepth) === listPos) {
    lastIdx = Math.max(firstIdx, $to.index(listDepth));
  }
  let firstItemPos = listPos + 1;
  for (let i = 0; i < firstIdx; i++) firstItemPos += listNode.child(i).nodeSize;
  return { listPos, listDepth, listNode, firstIdx, lastIdx, firstItemPos };
}

function liftListItemPreservingIndent(state: EditorState, dispatch?: (tr: Transaction) => void, preserveSelfIndentToPara = false): boolean {
  const { $from } = state.selection;
  let innerLiDepth = -1, selfIndent = 0, parentLiIndent = 0;
  for (let d = $from.depth; d > 0; d--) {
    if ($from.node(d).type === S.nodes.list_item) {
      if (innerLiDepth === -1) { innerLiDepth = d; selfIndent = clampIndent($from.node(d).attrs.indent); }
      else { parentLiIndent = clampIndent($from.node(d).attrs.indent); break; }
    }
  }
  return liftListItem(S.nodes.list_item)(state, dispatch ? (tr) => {
    const nextState = state.apply(tr);
    const { from, to } = nextState.selection;
    if (parentLiIndent > 0) {
      const seen = new Set<number>();
      nextState.doc.nodesBetween(from, to, (node, pos) => {
        if (node.type === S.nodes.list_item && !seen.has(pos)) {
          seen.add(pos);
          if (clampIndent(node.attrs.indent) !== parentLiIndent) {
            tr.setNodeMarkup(pos, undefined, { ...node.attrs, indent: parentLiIndent });
          }
          return false;
        }
        return node.isBlock;
      });
    } else if (preserveSelfIndentToPara && selfIndent > 0 && !findAncestor(nextState, 'list_item')) {
      const seen = new Set<number>();
      nextState.doc.nodesBetween(from, to, (node, pos) => {
        if (node.type === S.nodes.paragraph && !seen.has(pos)) {
          seen.add(pos);
          tr.setNodeMarkup(pos, undefined, { ...node.attrs, indent: selfIndent });
          return false;
        }
        return node.isBlock;
      });
    }
    dispatch(closeHistory(tr));
  } : undefined);
}

function joinWithPrecedingSameList(state: EditorState, dispatch?: (tr: Transaction) => void): boolean {
  const info = collectSelectedListItems(state);
  if (!info || info.firstIdx !== 0 || clampIndent(info.listNode.child(0).attrs.indent) > 0) return false;
  const { listPos, listDepth, listNode } = info;
  const parentDepth = listDepth - 1;
  const listIdx = state.selection.$from.index(parentDepth);
  if (listIdx === 0) return false;
  const prevList = state.selection.$from.node(parentDepth).child(listIdx - 1);
  if (!isListNode(prevList) || !sameListKind(prevList, listNode)) return false;
  if (listNode.type === S.nodes.ordered_list) {
    const expectedNext = Number(prevList.attrs.start || 1) + prevList.childCount;
    if (Number(listNode.attrs.start || 1) !== expectedNext) return false;
  }
  if (!state.tr.doc.resolve(listPos).parent) return false;
  try {
    const tr = state.tr.join(listPos);
    dispatch?.(closeHistory(tr));
    return true;
  } catch {
    return false;
  }
}

function appendSteps(target: Transaction, source: Transaction): Transaction {
  for (const step of source.steps) target.step(step);
  const max = target.doc.content.size;
  const anchor = Math.max(0, Math.min(max, source.selection.anchor));
  const head = Math.max(0, Math.min(max, source.selection.head));
  try {
    target.setSelection(TextSelection.create(target.doc, anchor, head));
  } catch {
    target.setSelection(TextSelection.near(target.doc.resolve(anchor)));
  }
  return target;
}

function wrapSelectionInListWithIndent(
  state: EditorState,
  kind: 'bullet' | 'ordered' | 'alpha' | 'task',
  start = 1,
  extraIndent = 0,
  checkedDefault = false,
  dispatch?: (tr: Transaction) => void,
): boolean {
  const targetType: NodeType = kind === 'ordered' || kind === 'alpha' ? S.nodes.ordered_list : S.nodes.bullet_list;
  const targetAttrs = kind === 'alpha' ? { start, listType: 'alpha' } : kind === 'ordered' ? { start, listType: 'decimal' } : undefined;
  const paraIndents: number[] = [];
  state.doc.nodesBetween(state.selection.from, state.selection.to, (node) => {
    if (node.type === S.nodes.paragraph) { paraIndents.push(clampIndent(node.attrs.indent)); return false; }
    return node.isBlock;
  });

  let wrappedTr: Transaction | null = null;
  if (!wrapInList(targetType, targetAttrs)(state, (tr) => { wrappedTr = tr; })) return false;
  if (!dispatch || !wrappedTr) return true;

  const stepsTr = appendSteps(state.tr, wrappedTr);
  let curState = state.apply(stepsTr);

  // Move any paragraph indent onto its enclosing list_item (never leave margin-left on <p> inside <li>)
  let itemIdx = 0;
  let movedIndent = 0;
  const liUpdates: { liPos: number; liNode: PMNode; pPos: number; pNode: PMNode; indent: number }[] = [];
  curState.doc.nodesBetween(curState.selection.from, curState.selection.to, (node, pos) => {
    if (node.type === S.nodes.list_item) {
      const pNode = node.firstChild?.type === S.nodes.paragraph ? node.firstChild : null;
      const pIndent = paraIndents[itemIdx++] ?? (pNode ? clampIndent(pNode.attrs.indent) : 0);
      const totalIndent = Math.min(MAX_INDENT, pIndent + extraIndent);
      if (itemIdx === 1) movedIndent = totalIndent;
      if (pNode) liUpdates.push({ liPos: pos, liNode: node, pPos: pos + 1, pNode, indent: totalIndent });
      return false;
    }
    return node.isBlock;
  });

  for (const u of liUpdates) {
    if (clampIndent(u.pNode.attrs.indent) > 0) {
      stepsTr.setNodeMarkup(u.pPos, undefined, { ...u.pNode.attrs, indent: 0 });
    }
    const nextChecked = kind === 'task' ? checkedDefault : u.liNode.attrs.checked;
    if (nextChecked !== u.liNode.attrs.checked || u.indent > 0) {
      stepsTr.setNodeMarkup(u.liPos, undefined, { ...u.liNode.attrs, checked: nextChecked, indent: 0 });
    }
  }
  curState = state.apply(stepsTr);

  // If indented (via prior Tab or leading spaces) and immediately after a list, nest into that list cleanly
  let adopted = false;
  if (movedIndent > 0) {
    let adoptTr: Transaction | null = null;
    if (adoptIntoPrecedingList(curState, (tr) => { adoptTr = tr; }) && adoptTr) {
      appendSteps(stepsTr, adoptTr);
      adopted = true;
      // Apply any remaining indent beyond the 1 level consumed by structural nesting
      if (movedIndent > 1) {
        const afterAdopt = state.apply(stepsTr);
        const info = collectSelectedListItems(afterAdopt);
        if (info) {
          let off = info.listPos + 1;
          for (let i = 0; i < info.listNode.childCount; i++) {
            const it = info.listNode.child(i);
            if (i >= info.firstIdx && i <= info.lastIdx) {
              stepsTr.setNodeMarkup(off, undefined, { ...it.attrs, indent: movedIndent - 1 });
            }
            off += it.nodeSize;
          }
        }
      }
    }
  }
  if (!adopted) {
    if (movedIndent > 0) {
      const afterClear = state.apply(stepsTr);
      const info = collectSelectedListItems(afterClear);
      if (info) {
        let off = info.listPos + 1;
        for (let i = 0; i < info.listNode.childCount; i++) {
          const it = info.listNode.child(i);
          if (i >= info.firstIdx && i <= info.lastIdx) {
            const want = liUpdates[i - info.firstIdx]?.indent ?? movedIndent;
            if (want > 0) stepsTr.setNodeMarkup(off, undefined, { ...it.attrs, indent: want });
          }
          off += it.nodeSize;
        }
      }
    } else {
      // Same-type list immediately after a preceding list (e.g. typing `2. ` after `1. `, or `- ` after `- `) auto-joins
      let joinTr: Transaction | null = null;
      if (joinWithPrecedingSameList(curState, (tr) => { joinTr = tr; }) && joinTr) {
        appendSteps(stepsTr, joinTr);
      }
    }
  }
  dispatch(closeHistory(stepsTr));
  return true;
}

function adoptIntoPrecedingList(state: EditorState, dispatch?: (tr: Transaction) => void): boolean {
  const info = collectSelectedListItems(state);
  if (!info || info.firstIdx !== 0) return false;
  const { listPos, listDepth, listNode, lastIdx, firstItemPos } = info;
  if (clampIndent(listNode.child(0).attrs.indent) > 0) return false;
  const { $from, $to } = state.selection;
  const parentDepth = listDepth - 1;
  const parentNode = $from.node(parentDepth);
  const listIndexInParent = $from.index(parentDepth);
  if (listIndexInParent === 0) return false;

  const prevList = parentNode.child(listIndexInParent - 1);
  if (!isListNode(prevList) || prevList.childCount === 0) return false;

  const prevListPos = listPos - prevList.nodeSize;
  const prevLi = prevList.lastChild!;
  const adopted: PMNode[] = [];
  for (let i = 0; i <= lastIdx; i++) {
    const item = listNode.child(i);
    adopted.push(clampIndent(item.attrs.indent) > 0 ? item.type.create({ ...item.attrs, indent: 0 }, item.content, item.marks) : item);
  }
  const remaining: PMNode[] = [];
  for (let i = lastIdx + 1; i < listNode.childCount; i++) remaining.push(listNode.child(i));

  const appendToExistingSub = prevLi.childCount > 1 && sameListKind(prevLi.lastChild!, listNode);
  const prevLiChildren: PMNode[] = [];
  for (let i = 0; i < prevLi.childCount; i++) {
    if (appendToExistingSub && i === prevLi.childCount - 1) {
      const sub = prevLi.child(i);
      const mergedSub: PMNode[] = [];
      sub.forEach((c) => mergedSub.push(c));
      mergedSub.push(...adopted);
      prevLiChildren.push(sub.type.create(sub.attrs, mergedSub));
    } else {
      prevLiChildren.push(prevLi.child(i));
    }
  }
  if (!appendToExistingSub) {
    const subAttrs = listNode.type === S.nodes.ordered_list ? { ...listNode.attrs, start: 1 } : null;
    prevLiChildren.push(listNode.type.create(subAttrs, adopted));
  }
  const newPrevLi = prevLi.type.create(prevLi.attrs, prevLiChildren, prevLi.marks);

  const prevListItems: PMNode[] = [];
  for (let i = 0; i < prevList.childCount - 1; i++) prevListItems.push(prevList.child(i));
  prevListItems.push(newPrevLi);

  let replaceEnd = listPos + listNode.nodeSize;
  const nextSibling = remaining.length === 0 && listIndexInParent + 1 < parentNode.childCount
    ? parentNode.child(listIndexInParent + 1) : null;
  if (nextSibling && sameListKind(prevList, nextSibling)) {
    nextSibling.forEach((c) => prevListItems.push(c));
    replaceEnd += nextSibling.nodeSize;
  }

  const replacement: PMNode[] = [prevList.type.create(prevList.attrs, prevListItems)];
  if (remaining.length) replacement.push(listNode.type.create(listNode.attrs, remaining));

  if (dispatch) {
    const relFrom = $from.pos - firstItemPos;
    const relTo = Math.min($to.pos, listPos + listNode.nodeSize - 1) - firstItemPos;
    const newFirstItemPos = prevListPos + prevList.nodeSize - (appendToExistingSub ? 3 : 1);
    const tr = state.tr.replaceWith(prevListPos, replaceEnd, replacement);
    const maxPos = tr.doc.content.size;
    const mappedFrom = Math.max(0, Math.min(maxPos, newFirstItemPos + relFrom));
    const mappedTo = Math.max(mappedFrom, Math.min(maxPos, newFirstItemPos + Math.max(relFrom, relTo)));
    try {
      tr.setSelection(TextSelection.create(tr.doc, mappedFrom, mappedTo));
    } catch {
      tr.setSelection(TextSelection.near(tr.doc.resolve(mappedFrom)));
    }
    dispatch(closeHistory(tr));
  }
  return true;
}

export function toggleListCommand(kind: 'bullet' | 'ordered' | 'alpha' | 'task', start = 1): Command {
  return (state, dispatch) => {
    const info = collectSelectedListItems(state);
    if (!info) return wrapSelectionInListWithIndent(state, kind, start, 0, false, dispatch);

    const { listPos, listNode, firstIdx, lastIdx, firstItemPos } = info;
    const curKind = listKindOf(listNode, listNode.child(firstIdx));
    if (curKind === kind && (kind !== 'ordered' || listNode.attrs.start === start)) {
      return liftListItemPreservingIndent(state, dispatch, true);
    }

    const targetType: NodeType = kind === 'ordered' || kind === 'alpha' ? S.nodes.ordered_list : S.nodes.bullet_list;
    const targetAttrs = kind === 'alpha' ? { start, listType: 'alpha' } : kind === 'ordered' ? { start, listType: 'decimal' } : null;

    if (dispatch) {
      const { $from, $to } = state.selection;
      const relFrom = $from.pos - firstItemPos;
      const relTo = Math.min($to.pos, listPos + listNode.nodeSize - 1) - firstItemPos;
      const before: PMNode[] = [], middle: PMNode[] = [], after: PMNode[] = [];
      listNode.forEach((child, _off, idx) => {
        if (idx < firstIdx) before.push(child);
        else if (idx <= lastIdx) {
          const checked = kind === 'task' ? (child.attrs.checked ?? false) : null;
          middle.push(child.type.create({ ...child.attrs, checked }, child.content, child.marks));
        } else after.push(child);
      });
      const nodes: PMNode[] = [];
      let beforeSize = 0;
      if (before.length) {
        const b = listNode.type.create(listNode.attrs, before);
        beforeSize = b.nodeSize;
        nodes.push(b);
      }
      nodes.push(targetType.create(targetAttrs, middle));
      if (after.length) nodes.push(listNode.type.create(listNode.attrs, after));

      const tr = state.tr.replaceWith(listPos, listPos + listNode.nodeSize, Fragment.from(nodes));
      const newFirstItemPos = listPos + beforeSize + 1;
      const maxPos = tr.doc.content.size;
      const mappedFrom = Math.max(0, Math.min(maxPos, newFirstItemPos + relFrom));
      const mappedTo = Math.max(mappedFrom, Math.min(maxPos, newFirstItemPos + Math.max(relFrom, relTo)));
      try {
        tr.setSelection(TextSelection.create(tr.doc, mappedFrom, mappedTo));
      } catch {
        tr.setSelection(TextSelection.near(tr.doc.resolve(mappedFrom)));
      }
      dispatch(closeHistory(tr));
    }
    return true;
  };
}

export const indentCommand: Command = (state, dispatch) => {
  const info = collectSelectedListItems(state);
  if (info) {
    // 1. Structural nesting ONLY when current item and previous sibling are at the same manual indent level
    // (prevents jumping 0->3 into a deeper sibling or backwards 2->1 into a shallower sibling)
    const canSinkIntoPrev = info.firstIdx > 0
      && clampIndent(info.listNode.child(info.firstIdx - 1).attrs.indent) === clampIndent(info.listNode.child(info.firstIdx).attrs.indent);
    if (canSinkIntoPrev && sinkListItem(S.nodes.list_item)(state, dispatch ? (tr) => {
      const next = state.apply(tr);
      const { from, to } = next.selection;
      const seen = new Set<number>();
      next.doc.nodesBetween(from, to, (node, pos) => {
        if (node.type === S.nodes.list_item && clampIndent(node.attrs.indent) > 0 && !seen.has(pos)) {
          const $p = next.doc.resolve(pos);
          let hasParentLi = false;
          for (let d = $p.depth; d > 0; d--) if ($p.node(d).type === S.nodes.list_item) { hasParentLi = true; break; }
          if (hasParentLi) {
            seen.add(pos);
            tr.setNodeMarkup(pos, undefined, { ...node.attrs, indent: 0 });
          }
        }
      });
      dispatch(closeHistory(tr));
    } : undefined)) return true;

    // 2. Cross-list adoption (e.g. pressing Tab on `- sub` right after `1. parent`)
    if (adoptIntoPrecedingList(state, dispatch)) return true;

    // 3. Fallback: independent visual indent across all selected items in the list
    const { listPos, listNode, firstIdx, lastIdx } = info;
    if (dispatch) {
      const tr = state.tr;
      let offset = listPos + 1;
      let changed = false;
      for (let i = 0; i < listNode.childCount; i++) {
        const item = listNode.child(i);
        if (i >= firstIdx && i <= lastIdx) {
          const next = Math.min(MAX_INDENT, clampIndent(item.attrs.indent) + 1);
          if (next !== item.attrs.indent) { tr.setNodeMarkup(offset, undefined, { ...item.attrs, indent: next }); changed = true; }
        }
        offset += item.nodeSize;
      }
      if (changed) dispatch(closeHistory(tr));
    }
    return true;
  }

  // Paragraphs outside lists: indent all paragraphs intersecting selection
  const targets: { pos: number; node: PMNode }[] = [];
  const { from, to } = state.selection;
  state.doc.nodesBetween(from, to, (node, pos) => {
    if (node.type === S.nodes.paragraph) { targets.push({ pos, node }); return false; }
    return node.isBlock;
  });
  if (!targets.length) return false;
  if (dispatch) {
    const tr = state.tr;
    let changed = false;
    for (const { pos, node } of targets) {
      const next = Math.min(MAX_INDENT, clampIndent(node.attrs.indent) + 1);
      if (next !== node.attrs.indent) { tr.setNodeMarkup(pos, undefined, { ...node.attrs, indent: next }); changed = true; }
    }
    if (changed) dispatch(closeHistory(tr));
  }
  return true;
};

export const outdentCommand: Command = (state, dispatch) => {
  const info = collectSelectedListItems(state);
  if (info) {
    const { listPos, listNode, firstIdx, lastIdx } = info;
    let hasIndent = false;
    for (let i = firstIdx; i <= lastIdx; i++) if (clampIndent(listNode.child(i).attrs.indent) > 0) hasIndent = true;
    if (hasIndent) {
      if (dispatch) {
        const tr = state.tr;
        let offset = listPos + 1;
        for (let i = 0; i < listNode.childCount; i++) {
          const item = listNode.child(i);
          if (i >= firstIdx && i <= lastIdx) {
            const cur = clampIndent(item.attrs.indent);
            if (cur > 0) tr.setNodeMarkup(offset, undefined, { ...item.attrs, indent: cur - 1 });
          }
          offset += item.nodeSize;
        }
        dispatch(closeHistory(tr));
      }
      return true;
    }
    return liftListItemPreservingIndent(state, dispatch);
  }

  const targets: { pos: number; node: PMNode }[] = [];
  const { from, to } = state.selection;
  state.doc.nodesBetween(from, to, (node, pos) => {
    if (node.type === S.nodes.paragraph && clampIndent(node.attrs.indent) > 0) { targets.push({ pos, node }); return false; }
    return node.isBlock;
  });
  if (!targets.length) return false;
  if (dispatch) {
    const tr = state.tr;
    for (const { pos, node } of targets) {
      tr.setNodeMarkup(pos, undefined, { ...node.attrs, indent: clampIndent(node.attrs.indent) - 1 });
    }
    dispatch(closeHistory(tr));
  }
  return true;
};

export const listEnterCommand: Command = (state, dispatch) => {
  const li = findAncestor(state, 'list_item');
  if (!li || !state.selection.empty) return false;
  if (li.node.childCount === 1 && li.node.firstChild?.content.size === 0) {
    const cur = clampIndent(li.node.attrs.indent);
    if (cur > 0) {
      dispatch?.(state.tr.setNodeMarkup(li.pos, undefined, { ...li.node.attrs, indent: cur - 1 }));
      return true;
    }
    return liftListItemPreservingIndent(state, dispatch);
  }
  const { $from } = state.selection;
  const { checked } = li.node.attrs;
  const atStart = $from.index(li.depth) === 0 && $from.parentOffset === 0;
  const next = { ...li.node.attrs, checked: checked === null || atStart ? checked : false };
  return splitListItem(S.nodes.list_item, next)(state, dispatch ? (tr) => {
    if (atStart && checked) tr.setNodeMarkup(li.pos, undefined, { ...li.node.attrs, checked: false });
    dispatch(tr);
  } : undefined);
};

export const listBackspaceCommand: Command = (state, dispatch) => {
  if (!state.selection.empty || state.selection.$from.parentOffset !== 0) return false;
  const { $from } = state.selection;
  const li = findAncestor(state, 'list_item');
  if (li) {
    // Only intercept Backspace at start of the FIRST child block inside list_item
    if ($from.index(li.depth) !== 0) return false;
    const indent = clampIndent(li.node.attrs.indent);
    // Empty item: unlist preserving indent on paragraph (or lift out of nested list preserving parent indent)
    if (li.node.childCount === 1 && li.node.firstChild?.content.size === 0) {
      return liftListItemPreservingIndent(state, dispatch, true);
    }
    // Non-empty item with manual indent: reduce indent by 1 step
    if (indent > 0) {
      dispatch?.(closeHistory(state.tr.setNodeMarkup(li.pos, undefined, { ...li.node.attrs, indent: indent - 1 })));
      return true;
    }
    // Nested non-empty item: outdent 1 level cleanly
    let hasParentLi = false;
    for (let d = li.depth - 1; d > 0; d--) if ($from.node(d).type === S.nodes.list_item) { hasParentLi = true; break; }
    if (hasParentLi) return liftListItemPreservingIndent(state, dispatch);
    // First item of a top-level list: unwrap to plain paragraph instead of merging into heading above
    const listDepth = li.depth - 1;
    if (listDepth >= 1 && $from.index(listDepth) === 0) return liftListItem(S.nodes.list_item)(state, dispatch);
    return false;
  }
  const para = findAncestor(state, 'paragraph');
  if (!para) return false;
  if (clampIndent(para.node.attrs.indent) > 0) {
    dispatch?.(closeHistory(state.tr.setNodeMarkup(para.pos, undefined, { ...para.node.attrs, indent: clampIndent(para.node.attrs.indent) - 1 })));
    return true;
  }
  // Default joinBackward would wrap the empty paragraph back into a list item.
  if (para.node.content.size) return false;
  const prev = state.doc.resolve(para.pos).nodeBefore;
  if (!prev || !isListNode(prev)) return false;
  if (dispatch) {
    const tr = state.tr.delete(para.pos, $from.after());
    const $cut = tr.doc.resolve(para.pos);
    tr.setSelection(Selection.near($cut, -1));
    // Lifting a middle item splits the list into two with identical attributes.
    if ($cut.nodeAfter?.sameMarkup(prev)) tr.join(para.pos);
    dispatch(closeHistory(tr).scrollIntoView());
  }
  return true;
};

function listInputRule(regex: RegExp, kind: 'bullet' | 'ordered' | 'alpha' | 'task', getStart?: (m: RegExpMatchArray) => number) {
  return new InputRule(regex, (state, m, start, end) => {
    const leadingSpaces = (m[0].match(/^([ \t]*)/)?.[1] || '').replace(/\t/g, '  ').length;
    const extraIndent = Math.floor(leadingSpaces / 2);
    const delTr = state.tr.delete(start, end);
    const nextState = state.apply(delTr);
    const li = findAncestor(nextState, 'list_item');
    // Inside an existing list item: convert list type in place when kind differs (never double-nest markers like `1. • `)
    if (li) {
      if (nextState.selection.$from.index(li.depth) !== 0) return null;
      const curInfo = collectSelectedListItems(nextState);
      if (!curInfo) return null;
      const curKind = listKindOf(curInfo.listNode, curInfo.listNode.child(curInfo.firstIdx));
      const nextStart = getStart ? getStart(m) : 1;
      if (curKind === kind && (kind !== 'ordered' || curInfo.listNode.attrs.start === nextStart)) return null;
      let resultTr: Transaction | null = null;
      const ok = toggleListCommand(kind, nextStart)(nextState, (tr) => { resultTr = tr; });
      if (!ok || !resultTr) return null;
      return appendSteps(delTr, resultTr);
    }
    const nextStart = getStart ? getStart(m) : 1;
    const checkedDefault = kind === 'task' && (m[1] || '').toLowerCase() === 'x';
    let wrapped: Transaction | null = null;
    wrapSelectionInListWithIndent(nextState, kind, nextStart, extraIndent, checkedDefault, (tr) => { wrapped = tr; });
    if (!wrapped) return null;
    return appendSteps(delTr, wrapped);
  });
}

function inlineInputRule(pattern: RegExp, mark: MarkType) {
  return new InputRule(pattern, (state, match, start, end) => {
    const { $from, empty } = state.selection;
    if (!empty || !$from.parent.type.allowsMarkType(mark) || state.storedMarks?.length) return null;
    // Inside an unfinished code span, stars belong to the code.
    if (mark !== S.marks.code && (($from.nodeBefore?.text?.match(/(?<!\\)`+/g)?.length ?? 0) % 2)) return null;
    const content = state.doc.slice(start, end).content;
    if (content.childCount !== 1 || !content.firstChild?.isText || content.firstChild.marks.length) return null;
    const tr = state.tr.replaceWith(start, end, S.text(match[1], [mark.create()]));
    return tr.setSelection(TextSelection.create(tr.doc, start + match[1].length)).setStoredMarks([]);
  });
}

function buildInputRules() {
  return inputRules({
    rules: [
      inlineInputRule(/(?<![\\*])\*\*(?!\s)([^*\n\uFFFC]+?)(?<![\\\s])\*\*$/, S.marks.strong),
      inlineInputRule(/(?<![\\*])\*(?!\s)([^*\n\uFFFC]+?)(?<![\\\s])\*$/, S.marks.em),
      inlineInputRule(/(?<![\\`])`([^`\n\uFFFC]+)`$/, S.marks.code),
      textblockTypeInputRule(/^(#{1,6})\s$/, S.nodes.heading, (m) => ({ level: m[1].length })),
      wrappingInputRule(/^\s*>\s$/, S.nodes.blockquote),
      listInputRule(/^\s*-\s\[([ xX])\]\s$/, 'task'),
      new InputRule(/^\[([ xX])\]\s$/, (state, m, start, end) => {
        const li = findAncestor(state, 'list_item');
        if (!li || state.selection.$from.index(li.depth) !== 0) return null;
        const checked = m[1].toLowerCase() === 'x';
        const delTr = state.tr.delete(start, end);
        const nextState = state.apply(delTr);
        const info = collectSelectedListItems(nextState);
        if (!info) return null;
        if (info.listNode.type === S.nodes.bullet_list) {
          const curLi = findAncestor(nextState, 'list_item');
          return curLi ? delTr.setNodeMarkup(curLi.pos, undefined, { ...curLi.node.attrs, checked }) : null;
        }
        let converted: Transaction | null = null;
        toggleListCommand('task')(nextState, (tr) => { converted = tr; });
        if (!converted) return null;
        let combined = delTr;
        for (const step of (converted as Transaction).steps) combined = combined.step(step);
        const curLi = findAncestor(state.apply(combined), 'list_item');
        if (curLi) combined.setNodeMarkup(curLi.pos, undefined, { ...curLi.node.attrs, checked });
        return combined;
      }),
      listInputRule(/^\s*([-+*])\s$/, 'bullet'),
      listInputRule(/^\s*(\d+)\.\s$/, 'ordered', (m) => Math.max(1, Number(m[1]) || 1)),
      listInputRule(/^\s*a\.\s$/, 'alpha'),
      new InputRule(/^```([A-Za-z0-9_+-]*)\s$/, (state, m, start, end) => {
        const lang = m[1] || '', $p = state.doc.resolve(start);
        const node = lang.toLowerCase() === 'mermaid'
          ? S.nodes.flow_block.create({ content: 'graph LR\n  A[开始] --> B[结束]' })
          : S.nodes.code_block.create({ language: lang, foldId: '' });
        const tr = state.tr.replaceRangeWith($p.before(), end, node);
        return node.type.name === 'code_block' ? tr.setSelection(TextSelection.near(tr.doc.resolve($p.before() + 1))) : tr;
      }),
      new InputRule(/^(?:---|___|\*\*\*)\s$/, (state, _m, start, end) => {
        const $p = state.doc.resolve(start);
        if (!$p.parent.isTextblock || !$p.sameParent(state.doc.resolve(end))) return null;
        const index = $p.index(-1);
        if (!$p.node(-1).canReplaceWith(index, index, S.nodes.horizontal_rule)) return null;
        const tail = $p.parent.content.cut(end - $p.start());
        const tr = state.tr.replaceWith($p.before(), $p.after(), [S.nodes.horizontal_rule.create(), S.nodes.paragraph.create(null, tail)]);
        return tr.setSelection(TextSelection.create(tr.doc, $p.before() + 2));
      }),
      new InputRule(/^\$\$\s$/, (state, _m, start, end) =>
        state.tr.replaceRangeWith(state.doc.resolve(start).before(), end, S.nodes.math_block.create({ content: '' }))),
    ],
  });
}

export interface FindState { query: string; caseSensitive: boolean; index: number; matches: { from: number; to: number }[]; decorations: DecorationSet }
export const findPluginKey = new PluginKey<FindState>('tp-find');

export function computeMatches(source: string | PMNode, query: string, caseSensitive: boolean): FindState['matches'] {
  if (!query) return [];
  // Match against the original UTF-16 string. Lowercasing can change its length (e.g. İ).
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? 'gu' : 'giu');
  const matches: FindState['matches'] = [];
  const scan = (text: string, offset: number) => {
    for (const m of text.matchAll(pattern)) {
      const from = offset + m.index!;
      matches.push({ from, to: from + m[0].length });
    }
  };
  if (typeof source === 'string') scan(source, 0);
  else {
    // Only mark changes have contiguous text positions. Atoms and block boundaries leave gaps.
    let text = '', start = 0;
    source.descendants((node, pos) => {
      if (!node.isText) return;
      if (pos !== start + text.length) {
        if (text) scan(text, start);
        start = pos;
        text = '';
      }
      text += node.text!;
    });
    if (text) scan(text, start);
  }
  return matches;
}

export function nextMatchIndex(matches: FindState['matches'], end: number) {
  return Math.max(0, matches.findIndex(hit => hit.from >= end));
}

export function replaceFindMatches(state: EditorState, replacement: string, all: boolean) {
  const fs = findPluginKey.getState(state);
  if (!fs?.matches.length) return null;
  const tr = closeHistory(state.tr);
  if (all) {
    for (let i = fs.matches.length - 1; i >= 0; i--) {
      const { from, to } = fs.matches[i];
      tr.insertText(replacement, from, to);
    }
    return tr.setMeta(findPluginKey, { index: 0 });
  }
  const { from, to } = fs.matches[fs.index];
  return tr.insertText(replacement, from, to).setMeta(findPluginKey, { resumeAt: from + replacement.length });
}

function buildFindPlugin() {
  return new Plugin<FindState>({
    key: findPluginKey,
    state: {
      init: () => ({ query: '', caseSensitive: false, index: 0, matches: [], decorations: DecorationSet.empty }),
      apply(tr, prev, _old, newState) {
        const meta = tr.getMeta(findPluginKey) as (Partial<FindState> & { resumeAt?: number }) | undefined;
        if (!meta && (!tr.docChanged || !prev.query)) return prev;
        const query = meta?.query ?? prev.query, caseSensitive = meta?.caseSensitive ?? prev.caseSensitive;
        const matches = tr.docChanged || query !== prev.query || caseSensitive !== prev.caseSensitive
          ? computeMatches(newState.doc, query, caseSensitive) : prev.matches;
        const rawIdx = meta?.resumeAt === undefined ? meta?.index ?? prev.index : nextMatchIndex(matches, meta.resumeAt);
        const index = matches.length ? ((rawIdx % matches.length) + matches.length) % matches.length : 0;
        if (matches === prev.matches && index === prev.index) return prev;
        const decorations = DecorationSet.create(newState.doc, matches.map((m, i) =>
          Decoration.inline(m.from, m.to, { class: i === index ? 'tp-find-hit is-current' : 'tp-find-hit' }, { currentHit: i === index })));
        return { query, caseSensitive, matches, index, decorations };
      },
    },
    props: {
      decorations: state => findPluginKey.getState(state)?.decorations ?? DecorationSet.empty,
    },
  });
}

export const isReorderableNode = (node: PMNode): boolean =>
  REORDERABLE_BLOCKS.has(node.type.name) || (node.type.name === 'paragraph' && node.childCount === 1 && node.firstChild?.type.name === 'image');

export function moveBlockByStep(state: EditorState, pos: number, direction: -1 | 1): Transaction | null {
  const $pos = state.doc.resolve(pos), parent = $pos.parent, idx = $pos.index(), target = idx + direction;
  if (target < 0 || target >= parent.childCount) return null;
  const node = parent.child(idx), sibling = parent.child(target);
  let offset = $pos.start();
  for (let i = 0; i < Math.min(idx, target); i++) offset += parent.child(i).nodeSize;
  return state.tr.replaceWith(offset, offset + node.nodeSize + sibling.nodeSize, direction === -1 ? [node, sibling] : [sibling, node]);
}

export function moveBlockToIndex(state: EditorState, pos: number, toIndex: number): Transaction | null {
  const doc = state.doc;
  const $pos = doc.resolve(pos);
  if ($pos.depth !== 0) return null;
  const fromIdx = $pos.index();
  const clamped = Math.max(0, Math.min(doc.childCount, toIndex));
  if (clamped === fromIdx || clamped === fromIdx + 1) return null;
  const node = doc.child(fromIdx);
  let targetOffset = 0;
  for (let i = 0; i < clamped; i++) targetOffset += doc.child(i).nodeSize;
  const tr = state.tr.delete(pos, pos + node.nodeSize);
  const mappedTarget = tr.mapping.map(targetOffset);
  return closeHistory(tr.insert(mappedTarget, node));
}

export function setTableColumnAlign(align: 'left' | 'center' | 'right'): Command {
  return (state, dispatch) => {
    const tableInfo = findAncestor(state, 'table');
    if (!tableInfo) return false;
    const map = TableMap.get(tableInfo.node);
    const tableStart = tableInfo.pos + 1;
    const cols = new Set<number>();
    if (state.selection instanceof CellSelection) {
      state.selection.forEachCell((_cell, cellPos) => {
        const rect = map.findCell(cellPos - tableStart);
        for (let c = rect.left; c < rect.right; c++) cols.add(c);
      });
    } else {
      const cell = findAncestor(state, 'table_cell') || findAncestor(state, 'table_header');
      if (!cell) return false;
      const rect = map.findCell(cell.pos - tableStart);
      for (let c = rect.left; c < rect.right; c++) cols.add(c);
    }
    if (!cols.size) return false;
    if (dispatch) {
      const seen = new Set<number>();
      const tr = state.tr;
      for (let r = 0; r < map.height; r++) {
        for (const c of cols) {
          const relPos = map.map[r * map.width + c];
          if (seen.has(relPos)) continue;
          seen.add(relPos);
          const absPos = tableStart + relPos;
          const cellNode = state.doc.nodeAt(absPos);
          if (cellNode) tr.setNodeMarkup(absPos, undefined, { ...cellNode.attrs, align });
        }
      }
      dispatch(tr);
    }
    return true;
  };
}

export function deleteBlockAt(state: EditorState, pos: number): Transaction | null {
  const node = state.doc.nodeAt(pos);
  if (!node) return null;
  const tr = state.tr.delete(pos, pos + node.nodeSize);
  if (tr.doc.childCount === 0) tr.insert(0, S.nodes.paragraph.create());
  return tr;
}

export function inspectToolbarState(state: EditorState) {
  const { $from, from, to, empty } = state.selection;
  const stored = state.storedMarks || $from.marks();
  const has = (m: MarkType) => (empty ? !!m.isInSet(stored) : state.doc.rangeHasMark(from, to, m));
  const styleMark = S.marks.textStyle.isInSet(stored) || (!empty ? state.doc.nodeAt(from)?.marks.find((m) => m.type === S.marks.textStyle) : undefined);
  const listInfo = collectSelectedListItems(state);
  const list = listInfo ? listKindOf(listInfo.listNode, listInfo.listNode.child(listInfo.firstIdx)) : '';
  return {
    heading: $from.parent.type.name === 'heading' ? `h${$from.parent.attrs.level}` : 'paragraph',
    fontFamily: (styleMark?.attrs.fontFamily as string) || '',
    bold: has(S.marks.strong), italic: has(S.marks.em), strike: has(S.marks.strike), list, inTable: isInTable(state),
  };
}

const CALLOUT_TITLES: Record<string, string> = { NOTE: '说明', TIP: '技巧', IMPORTANT: '重要', WARNING: '注意', CAUTION: '警示' };

const SIMPLE_COMMANDS: Record<string, Command> = {
  undo, redo, bold: toggleMark(S.marks.strong), italic: toggleMark(S.marks.em), strike: toggleMark(S.marks.strike),
  inlinecode: toggleMark(S.marks.code), mark: toggleMark(S.marks.mark), sub: toggleMark(S.marks.sub), sup: toggleMark(S.marks.sup),
  paragraph: setBlockType(S.nodes.paragraph), bullet: toggleListCommand('bullet'),
  ordered: toggleListCommand('ordered'), alpha: toggleListCommand('alpha'), task: toggleListCommand('task'),
  quote: wrapIn(S.nodes.blockquote), indent: indentCommand, outdent: outdentCommand,
  'table-row-before': addRowBefore, 'table-row-after': addRowAfter, 'table-row-del': deleteRow,
  'table-col-before': addColumnBefore, 'table-col-after': addColumnAfter, 'table-col-del': deleteColumn,
  'table-del': deleteTable, 'table-align-left': setTableColumnAlign('left'),
  'table-align-center': setTableColumnAlign('center'), 'table-align-right': setTableColumnAlign('right'),
};

const NODE_INSERTS: Record<string, (text: string) => PMNode> = {
  rule: () => S.nodes.horizontal_rule.create(),
  code: (text) => S.nodes.code_block.create(null, text ? S.text(text) : undefined),
  mermaid: () => S.nodes.flow_block.create({ content: 'graph LR\n  A[记录] --> B[整理]\n  B --> C[回看]' }),
  math: (text) => S.nodes.math_block.create({ content: text || 'E = mc^2' }),
  inlinemath: (text) => S.nodes.math_inline.create({ content: text || 'x^2 + y^2' }),
  html: () => S.nodes.html_block.create({ content: '<details>\n<summary>详情</summary>\n\n</details>' }),
  toc: () => S.nodes.toc.create(),
  break: () => S.nodes.hard_break.create(),
};

function headingCommand(level: number): Command {
  return (state, dispatch) => {
    const tr = state.tr;
    // Limit each lift to one list so a selection starting in a sublist never lifts its unselected parent.
    for (;;) {
      let first = -1;
      tr.doc.nodesBetween(tr.selection.from, tr.selection.to, (node, pos, parent) => {
        if (first >= 0) return false;
        if (node.type === S.nodes.paragraph && parent?.type === S.nodes.list_item) first = pos + 1;
        return node.isBlock;
      });
      if (first < 0) break;
      const start = tr.doc.resolve(first);
      const end = tr.doc.resolve(Math.min(start.end(-2), tr.selection.to));
      const scoped = EditorState.create({ doc: tr.doc, selection: TextSelection.between(start, end) });
      if (!liftListItem(S.nodes.list_item)(scoped, (lift) => {
        for (const step of lift.steps) tr.step(step);
      })) return false;
    }
    tr.setBlockType(tr.selection.from, tr.selection.to, S.nodes.heading, { level });
    if (!tr.docChanged) return false;
    dispatch?.(closeHistory(tr).scrollIntoView());
    return true;
  };
}

export function executeEditorCommand(
  view: EditorView,
  id: string,
  extra?: { style?: string; url?: string; label?: string; tableMd?: string },
): boolean {
  const { state } = view;
  const dispatch = (tr: Transaction) => view.dispatch(tr.scrollIntoView());

  if (SIMPLE_COMMANDS[id]) return SIMPLE_COMMANDS[id](state, dispatch);
  if (/^h[1-6]$/.test(id)) return headingCommand(Number(id[1]))(state, dispatch);
  if (NODE_INSERTS[id]) {
    let text = '';
    if (!state.selection.empty && (id === 'code' || id === 'math' || id === 'inlinemath')) {
      const { from, to } = state.selection;
      text = state.doc.textBetween(from, to, '\n', node => node.type === S.nodes.hard_break ? '\n' : '\uFFFC');
      // Preserve selections containing objects that cannot be converted to plain text.
      if (text.includes('\uFFFC') || (id === 'inlinemath' && text.includes('\n'))) return false;
    }
    dispatch(state.tr.replaceSelectionWith(NODE_INSERTS[id](text)));
    return true;
  }
  if (id.startsWith('callout-')) {
    const type = id.slice(8).toUpperCase();
    dispatch(state.tr.replaceSelectionWith(S.nodes.blockquote.create({ callout: type, calloutTitle: CALLOUT_TITLES[type] || type }, S.nodes.paragraph.create())));
    return true;
  }
  if (id === 'frontmatter') { dispatch(state.tr.insert(0, S.nodes.front_matter.create(null, S.text('title: 新文档\ntags: [笔记]')))); return true; }
  if (id === 'footnote') {
    const used = new Set<string>();
    state.doc.descendants((node) => {
      if (node.type === S.nodes.footnote_ref || node.type === S.nodes.footnote_def) used.add(node.attrs.label);
    });
    let n = 1;
    while (used.has(String(n))) n++;
    const label = String(n);
    const tr = state.tr.replaceSelectionWith(S.nodes.footnote_ref.create({ label }));
    dispatch(tr.insert(tr.doc.content.size, S.nodes.footnote_def.create({ label }, S.text('补充说明。'))));
    return true;
  }
  if (id === 'escape') { dispatch(state.tr.insertText('*原样显示的星号*')); return true; }
  if (id === 'table-insert') {
    const doc = parseMarkdown(extra?.tableMd || tableMarkdown(3, 3));
    if (doc.firstChild) dispatch(state.tr.replaceSelectionWith(doc.firstChild));
    return true;
  }
  if (id === 'link-insert' && extra?.url) {
    const mark = S.marks.link.create({ href: extra.url }), { from, to, empty, $from, $to } = state.selection;
    const label = extra.label || extra.url;
    const selected = state.doc.textBetween(from, to);
    if (empty) dispatch(state.tr.insert(from, S.text(label, [mark])));
    else if (extra.label && $from.sameParent($to) && selected.length === to - from && extra.label !== selected) {
      dispatch(state.tr.insertText(label, from, to).addMark(from, from + label.length, mark));
    } else dispatch(state.tr.addMark(from, to, mark));
    return true;
  }
  if (id === 'image-insert' && extra?.url) {
    dispatch(state.tr.replaceSelectionWith(S.nodes.image.create({ src: extra.url, alt: extra.label || '' })));
    return true;
  }
  if (id === 'style' && extra?.style) {
    const parsed = parseInlineStyle(extra.style), { from, to, empty } = state.selection;
    const prev = S.marks.textStyle.isInSet(state.storedMarks || state.selection.$from.marks())?.attrs || {};
    const mark = S.marks.textStyle.create(sanitizeTextStyle({ color: parsed.color ?? prev.color, fontFamily: parsed.fontFamily ?? prev.fontFamily }));
    dispatch(empty ? state.tr.addStoredMark(mark) : state.tr.removeMark(from, to, S.marks.textStyle).addMark(from, to, mark));
    return true;
  }
  if (id === 'clear-font' || id === 'clear-color') {
    const { from, to, empty } = state.selection;
    const prev = S.marks.textStyle.isInSet(state.storedMarks || state.selection.$from.marks())?.attrs || {};
    const next = sanitizeTextStyle({ color: id === 'clear-color' ? null : prev.color, fontFamily: id === 'clear-font' ? null : prev.fontFamily });
    const tr = empty ? state.tr.removeStoredMark(S.marks.textStyle) : state.tr.removeMark(from, to, S.marks.textStyle);
    if (next.color || next.fontFamily) {
      const m = S.marks.textStyle.create(next);
      if (empty) tr.addStoredMark(m); else tr.addMark(from, to, m);
    }
    dispatch(tr);
    return true;
  }
  if (id === 'clear') {
    const { from, to, empty } = state.selection;
    if (empty) dispatch(state.tr.setStoredMarks([]));
    else {
      let tr = state.tr;
      for (const m of Object.values(S.marks)) tr = tr.removeMark(from, to, m);
      dispatch(tr);
    }
    return true;
  }
  return false;
}

export function buildEditorPlugins(options: {
  onShortcutCommand: (id: string) => void;
  onSlashTrigger: (info: { x: number; y: number; query: string; from: number; to: number } | null) => void;
  onBlockHover: (info: { pos: number; rect: DOMRect } | null) => void;
}) {
  const slashPlugin = new Plugin({
    view: () => ({
      update(view) {
        if (!view.editable || !view.hasFocus()) return;
        const { $from, empty } = view.state.selection;
        if (!empty || $from.parent.type.name === 'code_block') return options.onSlashTrigger(null);
        const m = $from.parent.textBetween(0, $from.parentOffset).match(/(?:^|\s)\/([A-Za-z0-9\u4e00-\u9fa5_-]{0,20})$/);
        if (!m) return options.onSlashTrigger(null);
        const coords = view.coordsAtPos($from.pos);
        options.onSlashTrigger({ x: coords.left, y: coords.bottom + 6, query: m[1], from: $from.pos - m[1].length - 1, to: $from.pos });
      },
    }),
  });

  const blockHoverPlugin = new Plugin({
    props: {
      handleDOMEvents: {
        mousemove(view, event) {
          if (!view.editable) return false;
          const target = event.target as HTMLElement | null;
          if (!target || target.closest('.tp-block-handle')) return false;
          const hit = view.posAtCoords({ left: event.clientX, top: event.clientY });
          if (!hit) return false;
          const $pos = view.state.doc.resolve(hit.pos);
          for (let d = $pos.depth; d >= 0; d--) {
            const node = d === 0 ? view.state.doc.nodeAt(hit.pos) : $pos.node(d);
            const pos = d === 0 ? hit.pos : $pos.before(d);
            if (node && isReorderableNode(node)) {
              const dom = view.nodeDOM(pos) as HTMLElement | null;
              if (dom?.getBoundingClientRect) { options.onBlockHover({ pos, rect: dom.getBoundingClientRect() }); return false; }
            }
          }
          return false;
        },
      },
    },
  });

  const fire = (id: string): Command => () => (options.onShortcutCommand(id), true);
  const headings: Record<string, Command> = {};
  for (let l = 1; l <= 6; l++) headings[`Mod-${l}`] = headingCommand(l);

  return [
    history({ depth: 200, newGroupDelay: 350 }),
    buildInputRules(),
    tableEditing(),
    buildFindPlugin(),
    slashPlugin,
    blockHoverPlugin,
    keymap({
      'Mod-z': undo, 'Mod-Shift-z': redo, 'Mod-y': redo,
      'Mod-b': toggleMark(S.marks.strong), 'Mod-i': toggleMark(S.marks.em),
      'Mod-Shift-`': toggleMark(S.marks.code), 'Ctrl-Shift-`': toggleMark(S.marks.strike),
      'Mod-k': fire('link'), 'Mod-Ctrl-i': fire('image'), 'Mod-0': setBlockType(S.nodes.paragraph), ...headings,
      'Mod-Alt-c': fire('code'), 'Mod-Alt-b': fire('math'), 'Mod-Alt-t': fire('table'),
      'Mod-Alt-q': wrapIn(S.nodes.blockquote), 'Mod-Alt-o': toggleListCommand('ordered'),
      'Mod-Alt-u': toggleListCommand('bullet'),
      'Shift-Enter': chainCommands(exitCode, (s, d) => { d?.(s.tr.replaceSelectionWith(S.nodes.hard_break.create()).scrollIntoView()); return true; }),
      Enter: listEnterCommand, Backspace: listBackspaceCommand,
      Tab: chainCommands(goToNextCell(1), indentCommand), 'Shift-Tab': chainCommands(goToNextCell(-1), outdentCommand),
      'Mod-]': indentCommand, 'Mod-[': outdentCommand,
    }),
    keymap(baseKeymap),
    dropCursor({ color: 'var(--accent)', width: 2 }),
    gapCursor(),
  ];
}

export { NodeSelection };
