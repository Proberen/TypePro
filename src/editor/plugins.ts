import { baseKeymap, chainCommands, exitCode, lift, setBlockType, toggleMark, wrapIn } from 'prosemirror-commands';
import { dropCursor } from 'prosemirror-dropcursor';
import { gapCursor } from 'prosemirror-gapcursor';
import { closeHistory, history, redo, undo } from 'prosemirror-history';
import { InputRule, inputRules, textblockTypeInputRule, wrappingInputRule } from 'prosemirror-inputrules';
import { keymap } from 'prosemirror-keymap';
import type { MarkType, Node as PMNode } from 'prosemirror-model';
import { liftListItem, sinkListItem, splitListItem, wrapInList } from 'prosemirror-schema-list';
import { NodeSelection, Plugin, PluginKey, TextSelection, type Command, type EditorState, type Transaction } from 'prosemirror-state';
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

const atomicDispatch = (dispatch?: (tr: Transaction) => void) => (dispatch ? (tr: Transaction) => dispatch(closeHistory(tr)) : undefined);

export const indentCommand: Command = (state, dispatch) => {
  const li = findAncestor(state, 'list_item');
  if (li) {
    if (sinkListItem(S.nodes.list_item)(state, atomicDispatch(dispatch))) return true;
    const next = Math.min(MAX_INDENT, clampIndent(li.node.attrs.indent) + 1);
    if (next !== li.node.attrs.indent) dispatch?.(closeHistory(state.tr.setNodeMarkup(li.pos, undefined, { ...li.node.attrs, indent: next })));
    return true;
  }
  const para = findAncestor(state, 'paragraph');
  if (!para) return false;
  const next = Math.min(MAX_INDENT, clampIndent(para.node.attrs.indent) + 1);
  if (next !== para.node.attrs.indent) dispatch?.(closeHistory(state.tr.setNodeMarkup(para.pos, undefined, { ...para.node.attrs, indent: next })));
  return true;
};

export const outdentCommand: Command = (state, dispatch) => {
  const li = findAncestor(state, 'list_item');
  if (li) {
    const cur = clampIndent(li.node.attrs.indent);
    if (cur > 0) {
      dispatch?.(closeHistory(state.tr.setNodeMarkup(li.pos, undefined, { ...li.node.attrs, indent: cur - 1 })));
      return true;
    }
    return liftListItem(S.nodes.list_item)(state, atomicDispatch(dispatch));
  }
  const para = findAncestor(state, 'paragraph');
  if (para && clampIndent(para.node.attrs.indent) > 0) {
    dispatch?.(closeHistory(state.tr.setNodeMarkup(para.pos, undefined, { ...para.node.attrs, indent: clampIndent(para.node.attrs.indent) - 1 })));
    return true;
  }
  return false;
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
    return liftListItem(S.nodes.list_item)(state, dispatch);
  }
  const indent = clampIndent(li.node.attrs.indent), wasTask = li.node.attrs.checked !== null;
  return splitListItem(S.nodes.list_item)(state, dispatch ? (tr) => {
    const nextLi = findAncestor(state.apply(tr), 'list_item');
    if (nextLi && (indent > 0 || wasTask)) tr.setNodeMarkup(nextLi.pos, undefined, { indent, checked: wasTask ? false : null });
    dispatch(tr);
  } : undefined);
};

export const listBackspaceCommand: Command = (state, dispatch) => {
  if (!state.selection.empty || state.selection.$from.parentOffset !== 0) return false;
  const li = findAncestor(state, 'list_item');
  if (li && li.node.childCount === 1 && li.node.firstChild?.content.size === 0) {
    const indent = clampIndent(li.node.attrs.indent);
    return liftListItem(S.nodes.list_item)(state, dispatch ? (tr) => {
      if (indent > 0) {
        const p = findAncestor(state.apply(tr), 'paragraph');
        if (p) tr.setNodeMarkup(p.pos, undefined, { ...p.node.attrs, indent });
      }
      dispatch(tr);
    } : undefined);
  }
  const para = findAncestor(state, 'paragraph');
  if (para && clampIndent(para.node.attrs.indent) > 0) {
    dispatch?.(state.tr.setNodeMarkup(para.pos, undefined, { ...para.node.attrs, indent: clampIndent(para.node.attrs.indent) - 1 }));
    return true;
  }
  return false;
};

function buildInputRules() {
  return inputRules({
    rules: [
      textblockTypeInputRule(/^(#{1,6})\s$/, S.nodes.heading, (m) => ({ level: m[1].length })),
      wrappingInputRule(/^\s*>\s$/, S.nodes.blockquote),
      wrappingInputRule(/^\s*([-+*])\s$/, S.nodes.bullet_list),
      wrappingInputRule(/^(\d+)\.\s$/, S.nodes.ordered_list, (m) => ({ start: Number(m[1]), listType: 'decimal' })),
      wrappingInputRule(/^a\.\s$/, S.nodes.ordered_list, () => ({ start: 1, listType: 'alpha' })),
      new InputRule(/^\s*-\s\[([ xX])\]\s$/, (state, m, start, end) => {
        const tr = state.tr.delete(start, end);
        const $p = tr.doc.resolve(start);
        const list = S.nodes.bullet_list.create(null, S.nodes.list_item.create({ indent: 0, checked: m[1].toLowerCase() === 'x' }, S.nodes.paragraph.create()));
        tr.replaceRangeWith($p.before(), $p.after(), list);
        return tr.setSelection(TextSelection.near(tr.doc.resolve($p.before() + 3)));
      }),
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
        return state.tr.replaceWith($p.before(), end, [S.nodes.horizontal_rule.create(), S.nodes.paragraph.create()])
          .setSelection(TextSelection.near(state.doc.resolve($p.before() + 2)));
      }),
      new InputRule(/^\$\$\s$/, (state, _m, start, end) =>
        state.tr.replaceRangeWith(state.doc.resolve(start).before(), end, S.nodes.math_block.create({ content: '' }))),
    ],
  });
}

export interface FindState { query: string; caseSensitive: boolean; index: number; matches: { from: number; to: number }[] }
export const findPluginKey = new PluginKey<FindState>('tp-find');

export function computeMatches(doc: PMNode, query: string, caseSensitive: boolean): { from: number; to: number }[] {
  if (!query) return [];
  const needle = caseSensitive ? query : query.toLowerCase();
  const matches: { from: number; to: number }[] = [];
  doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return;
    const hay = caseSensitive ? node.text : node.text.toLowerCase();
    for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + Math.max(1, needle.length))) {
      matches.push({ from: pos + i, to: pos + i + query.length });
    }
  });
  return matches;
}

function buildFindPlugin() {
  return new Plugin<FindState>({
    key: findPluginKey,
    state: {
      init: () => ({ query: '', caseSensitive: false, index: 0, matches: [] }),
      apply(tr, prev, _old, newState) {
        const meta = tr.getMeta(findPluginKey) as Partial<FindState> | undefined;
        const query = meta?.query ?? prev.query, caseSensitive = meta?.caseSensitive ?? prev.caseSensitive;
        const matches = tr.docChanged || meta?.query !== undefined || meta?.caseSensitive !== undefined
          ? computeMatches(newState.doc, query, caseSensitive) : prev.matches;
        const rawIdx = meta?.index ?? prev.index;
        return { query, caseSensitive, matches, index: matches.length ? ((rawIdx % matches.length) + matches.length) % matches.length : 0 };
      },
    },
    props: {
      decorations(state) {
        const fs = findPluginKey.getState(state);
        if (!fs?.matches.length) return DecorationSet.empty;
        return DecorationSet.create(state.doc, fs.matches.map((m, i) =>
          Decoration.inline(m.from, m.to, { class: i === fs.index ? 'tp-find-hit is-current' : 'tp-find-hit' })));
      },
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
  return {
    heading: $from.parent.type.name === 'heading' ? `h${$from.parent.attrs.level}` : 'paragraph',
    fontFamily: (styleMark?.attrs.fontFamily as string) || '',
    bold: has(S.marks.strong), italic: has(S.marks.em), strike: has(S.marks.strike), inTable: isInTable(state),
  };
}

const CALLOUT_TITLES: Record<string, string> = { NOTE: '说明', TIP: '技巧', IMPORTANT: '重要', WARNING: '注意', CAUTION: '警示' };

const SIMPLE_COMMANDS: Record<string, Command> = {
  undo, redo, bold: toggleMark(S.marks.strong), italic: toggleMark(S.marks.em), strike: toggleMark(S.marks.strike),
  inlinecode: toggleMark(S.marks.code), mark: toggleMark(S.marks.mark), sub: toggleMark(S.marks.sub), sup: toggleMark(S.marks.sup),
  paragraph: setBlockType(S.nodes.paragraph), bullet: wrapInList(S.nodes.bullet_list),
  ordered: wrapInList(S.nodes.ordered_list, { start: 1, listType: 'decimal' }),
  alpha: wrapInList(S.nodes.ordered_list, { start: 1, listType: 'alpha' }),
  quote: wrapIn(S.nodes.blockquote), indent: indentCommand, outdent: outdentCommand,
  'table-row-before': addRowBefore, 'table-row-after': addRowAfter, 'table-row-del': deleteRow,
  'table-col-before': addColumnBefore, 'table-col-after': addColumnAfter, 'table-col-del': deleteColumn,
  'table-del': deleteTable, 'table-align-left': setTableColumnAlign('left'),
  'table-align-center': setTableColumnAlign('center'), 'table-align-right': setTableColumnAlign('right'),
};

const NODE_INSERTS: Record<string, () => PMNode> = {
  task: () => S.nodes.bullet_list.create(null, S.nodes.list_item.create({ indent: 0, checked: false }, S.nodes.paragraph.create())),
  rule: () => S.nodes.horizontal_rule.create(),
  code: () => S.nodes.code_block.create({ language: '', foldId: '' }),
  mermaid: () => S.nodes.flow_block.create({ content: 'graph LR\n  A[记录] --> B[整理]\n  B --> C[回看]' }),
  math: () => S.nodes.math_block.create({ content: 'E = mc^2' }),
  inlinemath: () => S.nodes.math_inline.create({ content: 'x^2 + y^2' }),
  html: () => S.nodes.html_block.create({ content: '<details>\n<summary>详情</summary>\n\n</details>' }),
  toc: () => S.nodes.toc.create(),
  break: () => S.nodes.hard_break.create(),
};

export function executeEditorCommand(
  view: EditorView,
  id: string,
  extra?: { style?: string; url?: string; label?: string; tableMd?: string },
): boolean {
  const { state } = view;
  const dispatch = (tr: Transaction) => view.dispatch(tr.scrollIntoView());

  if (SIMPLE_COMMANDS[id]) return SIMPLE_COMMANDS[id](state, dispatch);
  if (/^h[1-6]$/.test(id)) return setBlockType(S.nodes.heading, { level: Number(id[1]) })(state, dispatch);
  if (NODE_INSERTS[id]) { dispatch(state.tr.replaceSelectionWith(NODE_INSERTS[id]())); return true; }
  if (id.startsWith('callout-')) {
    const type = id.slice(8).toUpperCase();
    dispatch(state.tr.replaceSelectionWith(S.nodes.blockquote.create({ callout: type, calloutTitle: CALLOUT_TITLES[type] || type }, S.nodes.paragraph.create())));
    return true;
  }
  if (id === 'frontmatter') { dispatch(state.tr.insert(0, S.nodes.front_matter.create(null, S.text('title: 新文档\ntags: [笔记]')))); return true; }
  if (id === 'footnote') {
    const tr = state.tr.replaceSelectionWith(S.nodes.footnote_ref.create({ label: '1' }));
    dispatch(tr.insert(tr.doc.content.size, S.nodes.footnote_def.create({ label: '1' }, S.text('补充说明。'))));
    return true;
  }
  if (id === 'escape') { dispatch(state.tr.insertText('*原样显示的星号*')); return true; }
  if (id === 'table-insert') {
    const doc = parseMarkdown(extra?.tableMd || tableMarkdown(3, 3));
    if (doc.firstChild) dispatch(state.tr.replaceSelectionWith(doc.firstChild));
    return true;
  }
  if (id === 'link-insert' && extra?.url) {
    const mark = S.marks.link.create({ href: extra.url }), { from, to, empty } = state.selection;
    dispatch(empty ? state.tr.insert(from, S.text(extra.label || extra.url, [mark])) : state.tr.addMark(from, to, mark));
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
  for (let l = 1; l <= 6; l++) headings[`Mod-${l}`] = setBlockType(S.nodes.heading, { level: l });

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
      'Mod-Alt-q': wrapIn(S.nodes.blockquote), 'Mod-Alt-o': wrapInList(S.nodes.ordered_list, { start: 1, listType: 'decimal' }),
      'Mod-Alt-u': wrapInList(S.nodes.bullet_list),
      'Shift-Enter': chainCommands(exitCode, (s, d) => { d?.(s.tr.replaceSelectionWith(S.nodes.hard_break.create()).scrollIntoView()); return true; }),
      Enter: listEnterCommand, Backspace: listBackspaceCommand,
      Tab: chainCommands(goToNextCell(1), indentCommand), 'Shift-Tab': chainCommands(goToNextCell(-1), outdentCommand),
      'Mod-[': lift,
    }),
    keymap(baseKeymap),
    dropCursor({ color: 'var(--accent)', width: 2 }),
    gapCursor(),
  ];
}

export { NodeSelection };
