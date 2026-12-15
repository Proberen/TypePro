import { Compartment, EditorState, Transaction, type Extension } from '@codemirror/state';
import { EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, lineNumbers, placeholder as placeholderExtension } from '@codemirror/view';
import { redo, undo } from '@codemirror/commands';
import { HighlightStyle, StreamLanguage, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { codeBlockExitKeys, codeHighlights, type codeSearchHits, createCodeEditorState, formattedCodeTransaction, replaceMatchesTransaction, setCodeHits } from './code-editor-state';
import './code-editor.css';

export interface CodeEditorOptions {
  value: string;
  language: string;
  ariaLabel?: string;
  lineWrapping?: boolean;
  readOnly?: boolean;
  placeholder?: string;
  onScroll?: () => void;
  onChange?: (value: string) => void;
  onExit?: (side: -1 | 1) => boolean;
  onFormatError?: (message: string) => void;
  onFormatStateChange?: (pending: boolean) => void;
}
export interface CodeEditorHandle {
  getValue(): string;
  setValue(value: string): void;
  setLanguage(language: string): void;
  setReadOnly(readOnly: boolean): void;
  highlight(hits: ReturnType<typeof codeSearchHits>): void;
  focus(): void;
  format(): Promise<boolean>;
  undo(): boolean;
  redo(): boolean;
  getScrollRatio(): number;
  selectRange(from: number, to: number, scrollIntoView?: boolean): void;
  replaceRange(from: number, to: number, insert: string, selectInserted?: boolean): void;
  replaceMatches(matches: { from: number; to: number }[], insert: string): void;
  getSelection(): string;
  getSelectionRange(): { from: number; to: number };
  insertText(text: string): void;
  destroy(): void;
}

const highlight = HighlightStyle.define([
  { tag: [tags.keyword, tags.modifier, tags.bool, tags.null], class: 'cm-code-keyword' },
  { tag: [tags.string, tags.regexp, tags.attributeValue], class: 'cm-code-string' },
  { tag: [tags.number, tags.integer, tags.float], class: 'cm-code-number' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], class: 'cm-code-comment' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.heading], class: 'cm-code-function' },
  { tag: [tags.typeName, tags.className, tags.namespace, tags.tagName], class: 'cm-code-type' },
  { tag: [tags.propertyName, tags.attributeName], class: 'cm-code-property' },
  { tag: [tags.operator, tags.punctuation], class: 'cm-code-punctuation' },
  { tag: [tags.meta, tags.annotation], class: 'cm-code-meta' },
]);

// Mermaid's renderer remains local and separate; this mode only colors its source.
const mermaid = StreamLanguage.define({
  token(stream) {
    if (stream.eatSpace()) return null;
    if (stream.match('%%')) { stream.skipToEnd(); return 'comment'; }
    if (stream.match(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/)) return 'string';
    if (stream.match(/(?:-->|---|==>|-.->|<-->|--|==|:::+)/)) return 'operator';
    if (stream.match(/\b(?:flowchart|graph|subgraph|end|direction|sequenceDiagram|participant|actor|Note|loop|alt|else|opt|par|and|rect|activate|deactivate|classDef|class|style|linkStyle|stateDiagram-v2|state|erDiagram|gantt|journey|pie|mindmap|timeline|gitGraph|LR|RL|TB|BT|TD)\b/)) return 'keyword';
    if (stream.match(/\d+(?:\.\d+)?/)) return 'number';
    if (stream.match(/[\[\]{}()|:;,]/)) return 'punctuation';
    stream.next(); return null;
  },
});
const languageCache = new Map<string, Promise<Extension>>();
async function loadLanguage(language: string): Promise<Extension> {
  const name = language.toLowerCase();
  if (!languageCache.has(name)) languageCache.set(name, (async () => {
    switch (name) {
      case 'js': case 'jsx': case 'javascript': return (await import('@codemirror/lang-javascript')).javascript({ jsx: name === 'jsx' });
      case 'ts': case 'tsx': case 'typescript': return (await import('@codemirror/lang-javascript')).javascript({ typescript: true, jsx: name === 'tsx' });
      case 'py': case 'python': return (await import('@codemirror/lang-python')).python();
      case 'java': return (await import('@codemirror/lang-java')).java();
      case 'json': return (await import('@codemirror/lang-json')).json();
      case 'css': return (await import('@codemirror/lang-css')).css();
      case 'html': case 'htm': return (await import('@codemirror/lang-html')).html();
      case 'xml': return (await import('@codemirror/lang-xml')).xml();
      case 'sql': return (await import('@codemirror/lang-sql')).sql();
      case 'rust': case 'rs': return (await import('@codemirror/lang-rust')).rust();
      case 'md': case 'markdown': return (await import('@codemirror/lang-markdown')).markdown();
      case 'go': return StreamLanguage.define((await import('@codemirror/legacy-modes/mode/go')).go);
      case 'sh': case 'shell': case 'bash': case 'zsh': return StreamLanguage.define((await import('@codemirror/legacy-modes/mode/shell')).shell);
      case 'yaml': case 'yml': return StreamLanguage.define((await import('@codemirror/legacy-modes/mode/yaml')).yaml);
      case 'mermaid': return mermaid;
      default: return [];
    }
  })());
  return languageCache.get(name)!;
}

/** A standalone code editor, shared by document blocks and the flow source pane. */
export function mountCodeEditor(host: HTMLElement, options: CodeEditorOptions): CodeEditorHandle {
  const languageSlot = new Compartment();
  const readOnlySlot = new Compartment();
  let language = options.language;
  let readOnly = !!options.readOnly;
  let languageExtension: Extension = [];
  let languageRequest = 0;
  let revision = 0;
  let formatRequest = 0;
  let disposed = false;
  let syncing = false;
  let formatting = false;
  const setFormatting = (pending: boolean) => { formatting = pending; options.onFormatStateChange?.(pending); };
  const readOnlyExt = (ro: boolean): Extension => (ro ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : []);
  const extensions: Extension[] = [
    languageSlot.of(languageExtension),
    readOnlySlot.of(readOnlyExt(readOnly)),
    lineNumbers(), highlightActiveLineGutter(), drawSelection(), highlightActiveLine(),
    syntaxHighlighting(highlight),
    EditorView.contentAttributes.of({ 'aria-label': options.ariaLabel || '代码编辑器', spellcheck: 'false', autocorrect: 'off', autocapitalize: 'off' }),
    EditorView.editorAttributes.of({ class: 'typepro-code-editor' }),
    options.onExit ? [codeBlockExitKeys(options.onExit), codeHighlights] : [],
    EditorView.domEventHandlers({ keydown(event) {
      if (readOnly || event.code !== 'KeyF' || !event.altKey || !event.shiftKey || event.metaKey || event.ctrlKey || event.isComposing) return false;
      event.preventDefault(); void handle.format(); return true;
    } }),
    EditorView.updateListener.of(update => {
      if (!update.docChanged) return;
      revision++;
      if (!syncing) options.onChange?.(update.state.doc.toString());
    }),
  ];
  if (options.lineWrapping) extensions.push(EditorView.lineWrapping);
  if (options.placeholder) extensions.push(placeholderExtension(options.placeholder));
  const view = new EditorView({ parent: host, state: createCodeEditorState(options.value, extensions) });
  const scrollHandler = options.onScroll ? () => options.onScroll?.() : null;
  if (scrollHandler) view.scrollDOM.addEventListener('scroll', scrollHandler, { passive: true });
  async function updateLanguage() {
    const request = ++languageRequest;
    try {
      const extension = await loadLanguage(language);
      if (!disposed && request === languageRequest) {
        languageExtension = extension;
        view.dispatch({ effects: languageSlot.reconfigure(extension) });
      }
    } catch { /* Unsupported or unavailable language parsers retain editable plain text. */ }
  }
  const handle: CodeEditorHandle = {
    getValue: () => view.state.doc.toString(),
    setValue(value) {
      if (disposed || value === handle.getValue()) return;
      formatRequest++;
      if (formatting) setFormatting(false);
      syncing = true;
      try {
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value }, annotations: Transaction.addToHistory.of(false) });
      } finally { syncing = false; }
    },
    setLanguage(value) {
      if (disposed || value === language) return;
      language = value; formatRequest++;
      if (formatting) setFormatting(false);
      void updateLanguage();
    },
    setReadOnly(next) {
      if (disposed || next === readOnly) return;
      readOnly = next;
      view.dispatch({ effects: readOnlySlot.reconfigure(readOnlyExt(next)) });
    },
    focus() { if (!disposed) view.focus(); },
    highlight(hits) {
      if (disposed) return;
      const active = hits.find(hit => hit.current);
      const effects = [setCodeHits.of(hits)];
      view.dispatch({ effects: active ? [...effects, EditorView.scrollIntoView(active.from, { y: 'nearest' })] : effects });
    },
    async format() {
      if (disposed || view.composing || formatting) return false;
      const request = ++formatRequest, version = revision, currentLanguage = language, original = handle.getValue();
      setFormatting(true);
      try {
        const { formatCode } = await import('./code-format/index');
        const next = await formatCode(currentLanguage, original);
        if (disposed || request !== formatRequest || version !== revision || currentLanguage !== language || view.composing) return false;
        if (next !== original) view.dispatch(formattedCodeTransaction(view.state, next));
        return true;
      } catch (error) {
        if (!disposed && request === formatRequest && version === revision) options.onFormatError?.(error instanceof Error ? error.message : String(error));
        return false;
      } finally { if (!disposed && request === formatRequest) setFormatting(false); }
    },
    undo: () => !disposed && undo(view),
    redo: () => !disposed && redo(view),
    getScrollRatio() {
      if (disposed) return 0;
      const max = view.scrollDOM.scrollHeight - view.scrollDOM.clientHeight;
      return max > 0 ? Math.max(0, Math.min(1, view.scrollDOM.scrollTop / max)) : 0;
    },
    selectRange(from, to, scrollIntoView = true) {
      if (disposed) return;
      const len = view.state.doc.length;
      const anchor = Math.max(0, Math.min(len, from));
      const head = Math.max(0, Math.min(len, to));
      view.dispatch({
        selection: { anchor, head },
        effects: scrollIntoView ? EditorView.scrollIntoView(anchor, { y: 'center' }) : undefined,
      });
    },
    replaceMatches(matches, insert) {
      if (!disposed && !readOnly && matches.length) view.dispatch(replaceMatchesTransaction(view.state, matches, insert));
    },
    replaceRange(from, to, insert, selectInserted = false) {
      if (disposed) return;
      const len = view.state.doc.length;
      const safeFrom = Math.max(0, Math.min(len, from));
      const safeTo = Math.max(safeFrom, Math.min(len, to));
      view.dispatch({
        changes: { from: safeFrom, to: safeTo, insert },
        selection: selectInserted ? { anchor: safeFrom, head: safeFrom + insert.length } : { anchor: safeFrom + insert.length },
      });
    },
    getSelection() {
      if (disposed) return '';
      const { from, to } = view.state.selection.main;
      return view.state.sliceDoc(from, to);
    },
    getSelectionRange() {
      if (disposed) return { from: 0, to: 0 };
      const { from, to } = view.state.selection.main;
      return { from, to };
    },
    insertText(text) {
      if (disposed) return;
      const { from, to } = view.state.selection.main;
      view.dispatch({
        changes: { from, to, insert: text },
        selection: { anchor: from + text.length },
      });
    },
    destroy() {
      if (disposed) return;
      disposed = true; formatRequest++; languageRequest++;
      if (scrollHandler) view.scrollDOM.removeEventListener('scroll', scrollHandler);
      view.destroy();
    },
  };
  void updateLanguage();
  return handle;
}
