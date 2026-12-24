/**
 * The read-only diff: the file as it is now, with what the agent removed shown above what it added.
 * It is a chunk of its own, so the merge view is fetched the first time a change is looked at.
 */
import { unifiedMergeView } from '@codemirror/merge';
import { Compartment, EditorState } from '@codemirror/state';
import { EditorView, lineNumbers } from '@codemirror/view';
import { useLayoutEffect, useRef } from 'preact/hooks';
import type { WsPath } from '../../contracts';
import { editorLook } from './cmTheme';
import { languageOf } from './languages';
import { loadLanguage } from './loadLanguage';

const languageSlot = new Compartment();

export function DiffView(props: { path: WsPath; before: string; after: string; wrap: boolean; fontSize: number }) {
  const host = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);

  useLayoutEffect(() => {
    const view = new EditorView({ parent: host.current! });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    let current = true;
    view.setState(
      EditorState.create({
        doc: props.after,
        extensions: [
          lineNumbers(),
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          EditorView.contentAttributes.of({ 'aria-label': `Changes to ${props.path}`, tabindex: '0' }),
          props.wrap ? EditorView.lineWrapping : [],
          editorLook,
          languageSlot.of([]),
          unifiedMergeView({ original: props.before, mergeControls: false, gutter: true, highlightChanges: true, collapseUnchanged: { margin: 3, minSize: 8 } }),
        ],
      }),
    );
    const id = languageOf(props.path);
    if (id) {
      loadLanguage(id).then(
        (extension) => {
          if (current && viewRef.current === view) view.dispatch({ effects: languageSlot.reconfigure(extension) });
        },
        () => {
          // no colours without the grammar; the diff itself is still right
        },
      );
    }
    return () => {
      current = false;
    };
  }, [props.path, props.before, props.after, props.wrap]);

  return <div ref={host} class="ed-code ed-diff-code" style={{ '--ed-font': `${props.fontSize}px` }} />;
}
