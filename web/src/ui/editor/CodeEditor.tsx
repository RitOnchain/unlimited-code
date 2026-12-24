/**
 * The CodeMirror editor. This file and everything it imports load only when the first file is opened.
 *
 * There is one EditorView. Each tab has its own EditorState, kept in `entries`, so undo history, the cursor and
 * the scroll position of a tab survive switching away and back. Text flows two ways:
 *   typing        -> actions.editTab(path, text)
 *   the store     -> when a tab's revision changes (the agent rewrote the file), the document is replaced by
 *                    the smallest change that gets there, which keeps the scroll position.
 * The store echoes every edit back as a new tab object; `entry.text` remembers what was last exchanged, so an
 * echo is seen for what it is and never touches the document.
 */
import { autocompletion, closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentLess, indentMore, redo, redoDepth, temporarilySetTabFocusMode, undo, undoDepth } from '@codemirror/commands';
import { bracketMatching, foldGutter, foldKeymap, indentOnInput, indentUnit } from '@codemirror/language';
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from '@codemirror/search';
import { Annotation, Compartment, EditorSelection, EditorState, Transaction } from '@codemirror/state';
import type { Extension, StateEffect } from '@codemirror/state';
import { EditorView, crosshairCursor, drawSelection, dropCursor, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers, rectangularSelection } from '@codemirror/view';
import type { Command } from '@codemirror/view';
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import type { WsPath } from '../../contracts';
import { actions, activeTab, reveal, settings, support, ui, workspace } from '../../state/store';
import type { Tab } from '../../state/store';
import { isIOS, isPhone } from '../shell/viewport';
import { editorLook } from './cmTheme';
import { languageOf } from './languages';
import { loadLanguage } from './loadLanguage';
import { cursorInfo, editorCommand, historyInfo, tabHeads } from './tabs';
import type { EditorCommand } from './tabs';
import { defaultIndent, detectIndent, editorFontPx, minimalChange } from './text';

interface Entry {
  /** the state as it was when the tab was last left; the live tab's truth is view.state */
  state: EditorState;
  /** the store revision the document is in step with */
  revision: number;
  /** the text last exchanged with the store, in either direction */
  text: string;
  scroll: StateEffect<unknown> | null;
  wrap: boolean;
  readOnly: boolean;
}

const entries = new Map<WsPath, Entry>();
let live: { view: EditorView; path: WsPath | null } | null = null;

/** marks a change that came from the store, so it is not sent back as an edit */
const fromStore = Annotation.define<boolean>();
const languageSlot = new Compartment();
const wrapSlot = new Compartment();
const writeSlot = new Compartment();

const wrapping = (on: boolean): Extension => (on ? EditorView.lineWrapping : []);
const writing = (readOnly: boolean): Extension => [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)];

/** Tab puts the cursor at the next indent stop, or indents the lines of a selection. */
const insertIndent: Command = (view) => {
  const { state } = view;
  if (state.readOnly) return false;
  if (state.selection.ranges.some((range) => !range.empty)) return indentMore(view);
  const unit = state.facet(indentUnit);
  view.dispatch(
    state.update(
      state.changeByRange((range) => {
        const column = range.head - state.doc.lineAt(range.head).from;
        const insert = unit === '\t' ? unit : ' '.repeat(unit.length - (column % unit.length));
        return { changes: { from: range.head, insert }, range: EditorSelection.cursor(range.head + insert.length) };
      }),
      { scrollIntoView: true, userEvent: 'input' },
    ),
  );
  return true;
};

function save(path: WsPath): void {
  void actions.saveTab(path);
}

function publish(view: EditorView, path: WsPath): void {
  const { state } = view;
  const main = state.selection.main;
  const line = state.doc.lineAt(main.head);
  cursorInfo.value = { path, line: line.number, column: main.head - line.from + 1, selected: state.selection.ranges.reduce((sum, range) => sum + (range.to - range.from), 0) };
  const can = { undo: undoDepth(state) > 0, redo: redoDepth(state) > 0 };
  const was = historyInfo.peek();
  if (was.undo !== can.undo || was.redo !== can.redo) historyInfo.value = can;
}

function createState(tab: Tab, want: { wrap: boolean; readOnly: boolean }): EditorState {
  const path = tab.path;
  const touch = support.peek().touch;
  const language = languageOf(path);
  return EditorState.create({
    doc: tab.content,
    extensions: [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      history(),
      // a phone has no room for a fold column, and its own selection handles work better than drawn ones
      isPhone.peek() ? [] : foldGutter(),
      touch ? [] : [drawSelection(), dropCursor(), rectangularSelection(), crosshairCursor(), EditorState.allowMultipleSelections.of(true)],
      indentOnInput(),
      bracketMatching(),
      closeBrackets(),
      autocompletion(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      search({ top: true }),
      indentUnit.of(detectIndent(tab.content, defaultIndent(language))),
      keymap.of([
        { key: 'Mod-s', preventDefault: true, run: () => (save(path), true) },
        { key: 'Tab', run: insertIndent, shift: indentLess },
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...foldKeymap,
        // Escape, then Tab, leaves the editor: Tab alone indents, and nobody should be stuck in here
        { key: 'Escape', run: temporarilySetTabFocusMode },
      ]),
      editorLook,
      languageSlot.of([]),
      wrapSlot.of(wrapping(want.wrap)),
      writeSlot.of(writing(want.readOnly)),
      EditorView.contentAttributes.of({ 'aria-label': `Editor, ${path}` }),
      EditorView.updateListener.of((update) => {
        const entry = entries.get(path);
        if (entry && update.transactions.some((tr) => tr.docChanged && !tr.annotation(fromStore))) {
          const text = update.state.doc.toString();
          entry.text = text;
          actions.editTab(path, text);
        }
        if (update.docChanged || update.selectionSet || update.focusChanged) publish(update.view, path);
      }),
    ],
  });
}

function fetchLanguage(path: WsPath): void {
  const id = languageOf(path);
  if (!id) return;
  loadLanguage(id).then(
    (extension) => {
      const entry = entries.get(path);
      if (!entry) return;
      const effects = languageSlot.reconfigure(extension);
      if (live?.path === path) live.view.dispatch({ effects });
      else entry.state = entry.state.update({ effects }).state;
    },
    () => {
      // offline or a failed fetch: the file is still shown, just without colours
    },
  );
}

/** Keeps the live tab's state and scroll position for when it comes back. */
function stash(): void {
  if (!live?.path) return;
  const entry = entries.get(live.path);
  if (!entry) return;
  entry.state = live.view.state;
  entry.scroll = live.view.scrollSnapshot();
}

/** Makes the view show `tab` and brings it in step with the store and the settings. */
function show(tab: Tab | null, want: { wrap: boolean; readOnly: boolean }): void {
  if (!live) return;
  const { view } = live;
  if (!tab || tab.placeholder !== undefined) {
    stash();
    live.path = null;
    return;
  }
  let entry = entries.get(tab.path);
  if (live.path !== tab.path) {
    stash();
    if (!entry) {
      entry = { state: createState(tab, want), revision: tab.revision, text: tab.content, scroll: null, wrap: want.wrap, readOnly: want.readOnly };
      entries.set(tab.path, entry);
      fetchLanguage(tab.path);
    }
    view.setState(entry.state);
    live.path = tab.path;
    if (entry.scroll) view.dispatch({ effects: entry.scroll });
    publish(view, tab.path);
  }
  if (!entry) return;

  if (tab.revision !== entry.revision || tab.content !== entry.text) {
    const change = minimalChange(view.state.doc.toString(), tab.content);
    if (change) view.dispatch({ changes: change, annotations: [fromStore.of(true), Transaction.addToHistory.of(false)] });
    entry.revision = tab.revision;
    entry.text = tab.content;
  }

  const effects: StateEffect<unknown>[] = [];
  if (entry.wrap !== want.wrap) {
    effects.push(wrapSlot.reconfigure(wrapping(want.wrap)));
    entry.wrap = want.wrap;
  }
  if (entry.readOnly !== want.readOnly) {
    effects.push(writeSlot.reconfigure(writing(want.readOnly)));
    entry.readOnly = want.readOnly;
  }
  if (effects.length) view.dispatch({ effects });
}

function run(name: EditorCommand): void {
  if (!live?.path) return;
  const { view, path } = live;
  if (name === 'undo') undo(view);
  else if (name === 'redo') redo(view);
  else if (name === 'tab') insertIndent(view);
  else if (name === 'save') save(path);
  else if (name === 'find') openSearchPanel(view);
  else if (name === 'focus') view.focus();
}

export function CodeEditor() {
  const host = useRef<HTMLDivElement>(null);
  const tab = activeTab.value;
  const prefs = settings.value;
  const target = reveal.value;
  const fontSize = editorFontPx(prefs.editorFontSize, isIOS());
  const readOnly = tab ? tab.readOnly || workspace.value?.caps.write === false : true;
  // read here so the editor is looked at again when its pane comes on screen
  const onScreen = !isPhone.value || ui.pane.value === 'editor';
  const open = tabHeads.value;

  useLayoutEffect(() => {
    const view = new EditorView({ parent: host.current!, state: EditorState.create({ extensions: [editorLook, writing(true)] }) });
    live = { view, path: null };
    editorCommand.run = run;
    return () => {
      stash();
      view.destroy();
      live = null;
      editorCommand.run = null;
      cursorInfo.value = null;
    };
  }, []);

  useLayoutEffect(() => {
    show(tab, { wrap: prefs.wordWrap, readOnly });
    if (!live || !tab || live.path !== tab.path) return;
    const { view } = live;
    // a hidden editor cannot scroll; the place to go to is kept until it is on screen
    if (target && target.path === tab.path && onScreen && host.current?.offsetParent) {
      const doc = view.state.doc;
      const line = doc.line(Math.min(Math.max(1, Math.round(target.line)), doc.lines));
      view.dispatch({ selection: { anchor: line.from, head: line.to }, effects: EditorView.scrollIntoView(line.from, { y: 'center' }) });
      reveal.value = null;
      if (!support.peek().touch) view.focus();
    }
  });

  // forget the state of tabs that were closed
  useEffect(() => {
    const paths = new Set(open.map((head) => head.path));
    for (const path of entries.keys()) if (!paths.has(path) && live?.path !== path) entries.delete(path);
  }, [open]);

  useEffect(() => {
    live?.view.requestMeasure();
  }, [fontSize, onScreen]);

  return <div ref={host} class="ed-code" style={{ '--ed-font': `${fontSize}px` }} />;
}
