import { TextSelection, type EditorState } from 'prosemirror-state';

/** At a block boundary, reuse the adjacent paragraph or create one without entering another code view. */
export function paragraphAtBoundary(state: EditorState, pos: number, side: -1 | 1, emptyOnly = false) {
  const $pos = state.doc.resolve(pos);
  const neighbor = side < 0 ? $pos.nodeBefore : $pos.nodeAfter;
  const paragraph = state.schema.nodes.paragraph;
  const tr = state.tr;
  let cursor = pos + side;
  if (neighbor?.type !== paragraph || (emptyOnly && neighbor.content.size)) {
    if (!$pos.parent.canReplaceWith($pos.index(), $pos.index(), paragraph)) return null;
    tr.insert(pos, paragraph.create());
    cursor = pos + 1;
  }
  return tr.setSelection(TextSelection.create(tr.doc, cursor)).scrollIntoView();
}
