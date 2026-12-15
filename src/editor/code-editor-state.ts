import { EditorState, Prec, StateEffect, StateField, Transaction, type Extension } from '@codemirror/state';
import { defaultKeymap, history, historyKeymap, indentWithTab, isolateHistory } from '@codemirror/commands';
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { bracketMatching, indentOnInput, indentUnit } from '@codemirror/language';
import { Decoration, EditorView, keymap, type DecorationSet } from '@codemirror/view';
import type { DecorationSource } from 'prosemirror-view';

// Embedded CodeMirror owns its DOM, so ProseMirror cannot paint its inline highlights.
export function codeSearchHits(inner: DecorationSource) {
  const hits: { from: number; to: number; current: boolean }[] = [];
  inner.forEachSet(set => {
    for (const d of set.find(undefined, undefined, spec => spec.currentHit !== undefined)) {
      hits.push({ from: d.from, to: d.to, current: d.spec.currentHit });
    }
  });
  return hits;
}

export const setCodeHits = StateEffect.define<ReturnType<typeof codeSearchHits>>();
export const codeHighlights = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setCodeHits)) {
      return Decoration.set(effect.value.map(({ from, to, current }) =>
        Decoration.mark({ class: current ? 'tp-find-hit is-current' : 'tp-find-hit' }).range(from, to)));
    }
    return tr.docChanged ? Decoration.none : value;
  },
  provide: field => EditorView.decorations.from(field),
});

export function codeBlockExitKeys(exit: (side: -1 | 1) => boolean) {
  const leave = (side: -1 | 1, boundaryOnly: boolean) => (view: EditorView) => {
    const { selection, doc, readOnly } = view.state;
    if (readOnly || view.composing || selection.ranges.length !== 1) return false;
    if (boundaryOnly && (!selection.main.empty || selection.main.head !== (side < 0 ? 0 : doc.length))) return false;
    return exit(side);
  };
  // The default keymap consumes arrows even at the edge, and Mod-Enter inserts a blank line.
  return Prec.highest(keymap.of([
    { key: 'ArrowUp', run: leave(-1, true) },
    { key: 'ArrowDown', run: leave(1, true) },
    { key: 'Mod-Enter', run: leave(1, false) },
    { mac: 'Ctrl-Enter', run: leave(1, false) },
  ]));
}

export function createCodeEditorState(value: string, extensions: Extension = []) {
  return EditorState.create({
    doc: value,
    extensions: [
      history(), EditorState.tabSize.of(2), indentUnit.of('  '),
      indentOnInput(), bracketMatching(), closeBrackets(),
      keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap, indentWithTab]),
      extensions,
    ],
  });
}

export function replaceMatchesTransaction(state: EditorState, matches: { from: number; to: number }[], insert: string) {
  return state.update({
    changes: matches.map(({ from, to }) => ({ from, to, insert })),
    annotations: [Transaction.userEvent.of('input.replace'), isolateHistory.of('full')],
  });
}

/** Formatting is one undo step, separate from typing on either side. */
export function formattedCodeTransaction(state: EditorState, value: string) {
  return state.update({
    changes: { from: 0, to: state.doc.length, insert: value },
    annotations: [Transaction.userEvent.of('input.format'), isolateHistory.of('full')],
  });
}

/** Retain an existing fence unless the edited code would terminate it. */
export function safeCodeFence(code: string, original = '```') {
  const fence = /^(?:`{3,}|~{3,})/.exec(original)?.[0] || '```';
  const character = fence[0];
  const runs = code.match(character === '`' ? /`+/g : /~+/g) || [];
  return character.repeat(Math.max(fence.length, ...runs.map(run => run.length + 1)));
}
