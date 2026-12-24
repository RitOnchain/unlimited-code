/**
 * The look of every CodeMirror view in the app: the editor and the diff.
 *
 * All colours are CSS variables. The surface colours come from theme.css; the syntax colours (--ed-syn-*) are
 * defined for dark and light in editor.css. One theme therefore serves both: switching the app theme repaints
 * the editor without touching its state.
 */
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { tags as t } from '@lezer/highlight';

const theme = EditorView.theme({
  '&': {
    height: '100%',
    color: 'var(--text)',
    backgroundColor: 'var(--bg)',
    fontSize: 'var(--ed-font, 13px)',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': {
    fontFamily: 'var(--font-mono)',
    lineHeight: '1.55',
    overscrollBehavior: 'contain',
  },
  '.cm-content': {
    padding: '8px 0 40vh',
    caretColor: 'var(--accent)',
  },
  '.cm-line': { padding: '0 16px 0 8px' },
  '.cm-gutters': {
    backgroundColor: 'var(--bg)',
    color: 'var(--ed-gutter)',
    border: 'none',
    borderRight: '1px solid var(--line)',
  },
  '.cm-lineNumbers .cm-gutterElement': {
    minWidth: '3ch',
    padding: '0 8px 0 12px',
    fontVariantNumeric: 'tabular-nums',
  },
  '.cm-foldGutter .cm-gutterElement': {
    padding: '0 4px 0 0',
    cursor: 'pointer',
  },
  '.cm-activeLine': { backgroundColor: 'var(--ed-active-line)' },
  '.cm-activeLineGutter': {
    backgroundColor: 'var(--ed-active-line)',
    color: 'var(--text)',
  },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--accent)', borderLeftWidth: '2px' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground': {
    backgroundColor: 'var(--ed-selection)',
  },
  '.cm-content ::selection': { backgroundColor: 'var(--ed-selection)' },
  '.cm-selectionMatch': { backgroundColor: 'var(--ed-match)' },
  '.cm-searchMatch': {
    backgroundColor: 'var(--ed-match)',
    outline: '1px solid var(--ed-match-line)',
    borderRadius: '2px',
  },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'var(--ed-match-strong)' },
  '&.cm-focused .cm-matchingBracket': {
    backgroundColor: 'var(--ed-match)',
    outline: '1px solid var(--ed-match-line)',
  },
  '&.cm-focused .cm-nonmatchingBracket': { backgroundColor: 'var(--del-bg)' },
  '.cm-foldPlaceholder': {
    backgroundColor: 'var(--bg-3)',
    border: 'none',
    color: 'var(--text-2)',
    padding: '0 6px',
    borderRadius: '4px',
  },
  '.cm-specialChar': { color: 'var(--ed-syn-invalid)' },

  // panels: the search bar
  '.cm-panels': {
    backgroundColor: 'var(--bg-1)',
    color: 'var(--text)',
    fontFamily: 'var(--font-ui)',
  },
  '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--line)' },
  '.cm-panels.cm-panels-bottom': { borderTop: '1px solid var(--line)' },
  '.cm-panel.cm-search': {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '6px',
    padding: '8px 40px 8px 8px',
    fontSize: '13px',
  },
  '.cm-panel.cm-search br': { display: 'none' },
  '.cm-panel.cm-search label': {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    color: 'var(--text-2)',
    fontSize: '12px',
  },
  '.cm-panel.cm-search input[type=checkbox]': { accentColor: 'var(--accent)', margin: '0' },
  '.cm-textfield': {
    minHeight: '30px',
    padding: '4px 8px',
    margin: '0',
    borderRadius: 'var(--r-s)',
    border: '1px solid var(--line)',
    backgroundColor: 'var(--bg-2)',
    color: 'var(--text)',
    fontSize: 'inherit',
    fontFamily: 'var(--font-ui)',
  },
  '.cm-textfield:focus': { outline: 'none', borderColor: 'var(--accent)' },
  '.cm-button': {
    minHeight: '30px',
    padding: '0 10px',
    margin: '0',
    borderRadius: 'var(--r-s)',
    border: '1px solid var(--line)',
    backgroundColor: 'var(--bg-2)',
    backgroundImage: 'none',
    color: 'var(--text)',
    fontSize: 'inherit',
    fontFamily: 'var(--font-ui)',
    cursor: 'pointer',
  },
  '.cm-button:hover': { backgroundColor: 'var(--bg-3)' },
  '.cm-button:active': { backgroundImage: 'none', backgroundColor: 'var(--bg-3)' },
  '.cm-panel.cm-search [name=close]': {
    position: 'absolute',
    top: '6px',
    right: '6px',
    width: '30px',
    height: '30px',
    padding: '0',
    border: 'none',
    borderRadius: 'var(--r-s)',
    background: 'none',
    color: 'var(--text-2)',
    fontSize: '20px',
    lineHeight: '1',
    cursor: 'pointer',
  },
  '.cm-panel.cm-search [name=close]:hover': { backgroundColor: 'var(--bg-3)', color: 'var(--text)' },

  // tooltips: completion
  '.cm-tooltip': {
    backgroundColor: 'var(--bg-2)',
    color: 'var(--text)',
    border: '1px solid var(--line-2)',
    borderRadius: 'var(--r-s)',
    boxShadow: 'var(--shadow)',
    overflow: 'hidden',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul': {
    fontFamily: 'var(--font-mono)',
    maxHeight: '14em',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li': { padding: '3px 8px' },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]': {
    backgroundColor: 'var(--bg-3)',
    color: 'var(--text)',
  },
  '.cm-completionDetail': { color: 'var(--text-2)', fontStyle: 'normal' },
  '.cm-completionMatchedText': { textDecoration: 'none', color: 'var(--ed-syn-keyword)' },
  '.cm-completionIcon': { color: 'var(--text-2)', opacity: '1' },

  // the diff: lines the agent added, and the old text shown above them
  '&.cm-editor.cm-merge-b .cm-changedLine': { backgroundColor: 'var(--add-bg)' },
  '&.cm-editor.cm-merge-b .cm-changedText': { background: 'var(--ed-add-strong)' },
  '&.cm-editor .cm-deletedChunk': { backgroundColor: 'var(--del-bg)', paddingLeft: '8px' },
  '&.cm-editor .cm-deletedChunk .cm-deletedText': { background: 'var(--ed-del-strong)' },
  '&.cm-editor .cm-deletedChunk .cm-deletedLine': { padding: '0 16px 0 0' },
  '&.cm-editor.cm-merge-b .cm-changedLineGutter': { background: 'var(--ok)' },
  '&.cm-editor .cm-deletedLineGutter': { background: 'var(--err)' },
  '&.cm-editor .cm-changeGutter': { width: '3px', paddingLeft: '0' },
  '&.cm-editor .cm-collapsedLines': {
    padding: '4px 12px',
    color: 'var(--text-2)',
    background: 'var(--bg-1)',
    borderTop: '1px solid var(--line)',
    borderBottom: '1px solid var(--line)',
    fontFamily: 'var(--font-ui)',
    fontSize: '12px',
  },
  '&.cm-editor .cm-collapsedLines:before, &.cm-editor .cm-collapsedLines:after': { content: 'none' },
});

const highlight = HighlightStyle.define([
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: 'var(--ed-syn-comment)', fontStyle: 'italic' },
  { tag: [t.keyword, t.controlKeyword, t.operatorKeyword, t.definitionKeyword, t.moduleKeyword, t.modifier, t.self], color: 'var(--ed-syn-keyword)' },
  { tag: [t.string, t.docString, t.character, t.attributeValue, t.special(t.string)], color: 'var(--ed-syn-string)' },
  { tag: [t.number, t.integer, t.float, t.bool, t.null, t.atom, t.unit, t.color, t.constant(t.name), t.standard(t.name)], color: 'var(--ed-syn-number)' },
  { tag: [t.regexp, t.escape, t.special(t.variableName)], color: 'var(--ed-syn-special)' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.function(t.variableName)), t.macroName, t.labelName], color: 'var(--ed-syn-function)' },
  { tag: [t.typeName, t.className, t.namespace, t.annotation], color: 'var(--ed-syn-type)' },
  { tag: [t.propertyName, t.attributeName, t.definition(t.propertyName)], color: 'var(--ed-syn-property)' },
  { tag: [t.variableName, t.name, t.definition(t.variableName), t.local(t.variableName)], color: 'var(--text)' },
  { tag: [t.tagName], color: 'var(--ed-syn-keyword)' },
  { tag: [t.operator, t.derefOperator, t.punctuation, t.separator, t.bracket, t.angleBracket], color: 'var(--ed-syn-punct)' },
  { tag: [t.meta, t.documentMeta, t.processingInstruction], color: 'var(--ed-syn-meta)' },
  { tag: t.heading, color: 'var(--text)', fontWeight: '700' },
  { tag: t.strong, fontWeight: '700' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
  { tag: [t.link, t.url], color: 'var(--ed-syn-function)', textDecoration: 'underline' },
  { tag: t.monospace, color: 'var(--ed-syn-string)' },
  { tag: [t.quote, t.list, t.contentSeparator], color: 'var(--ed-syn-punct)' },
  { tag: t.inserted, color: 'var(--ed-syn-string)' },
  { tag: t.deleted, color: 'var(--ed-syn-invalid)' },
  { tag: t.changed, color: 'var(--ed-syn-number)' },
  { tag: t.invalid, color: 'var(--ed-syn-invalid)' },
]);

/** The theme and the syntax colours, ready to put in an editor's extensions. */
export const editorLook: Extension = [theme, syntaxHighlighting(highlight)];
