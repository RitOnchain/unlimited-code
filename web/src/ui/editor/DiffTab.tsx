/** The diff tab: one file the agent changed, before against now, with a way to put it back. */
import { useState } from 'preact/hooks';
import type { ChangedFile } from '../../contracts';
import { actions, settings, tabs } from '../../state/store';
import { Icon } from '../icons';
import { basename, dirname } from '../shell/paths';
import { isIOS } from '../shell/viewport';
import { showFile } from './tabs';
import { editorFontPx } from './text';
import { useChunk } from './useChunk';

const WORD: Record<ChangedFile['status'], string> = { added: 'New file', modified: 'Changed', deleted: 'Deleted' };
const loadDiff = () => import('./DiffView');

export function DiffTab({ change }: { change: ChangedFile }) {
  const tab = tabs.value.find((item) => item.path === change.path) ?? null;
  const prefs = settings.value;
  const chunk = useChunk(loadDiff, true);
  const [undoing, setUndoing] = useState(false);
  const deleted = change.status === 'deleted';
  // a deleted file has no text now; any other file is read through its tab, which opens behind this one
  const after = deleted ? '' : tab && tab.placeholder === undefined ? tab.content : null;
  const folder = dirname(change.path);

  const undo = async (): Promise<void> => {
    setUndoing(true);
    await actions.revertChange(change.path);
    setUndoing(false);
  };

  return (
    <div class="ed-diff">
      <header class="ed-diff-head">
        <span class={`tree-mark ${change.status}`}>{change.status === 'added' ? 'A' : deleted ? 'D' : 'M'}</span>
        <span class="ed-diff-name" title={change.path}>
          <strong>{basename(change.path)}</strong>
          {folder ? <span>{folder}</span> : null}
        </span>
        <span class="ed-diff-stat" aria-label={`${WORD[change.status]}: ${change.added} lines added, ${change.removed} removed`}>
          <span class="plus">+{change.added}</span>
          <span class="minus">−{change.removed}</span>
        </span>
        {deleted ? null : (
          <button class="btn ghost ed-diff-btn" aria-label="Open the file" onClick={() => void showFile(change.path)}>
            <Icon name="pencil" size={15} />
            <span>Open file</span>
          </button>
        )}
        <button class="btn ed-diff-btn" aria-label="Undo this file" disabled={undoing} onClick={() => void undo()}>
          {undoing ? <i class="shell-spin" /> : <Icon name="undo" size={15} />}
          <span>Undo this file</span>
        </button>
      </header>
      <div class="ed-diff-body">
        {tab?.placeholder !== undefined && !deleted ? (
          <div class="shell-empty">
            <Icon name="file" size={28} />
            <p>{tab.placeholder}</p>
            <p>This file cannot be shown as text, so there is no line-by-line view of the change.</p>
          </div>
        ) : after === null || !chunk.mod ? (
          <div class="shell-empty">
            {chunk.failed ? (
              <>
                <p>The diff view could not be loaded. Check your connection.</p>
                <button class="btn" onClick={chunk.retry}>
                  Try again
                </button>
              </>
            ) : (
              <i class="shell-spin" />
            )}
          </div>
        ) : (
          <chunk.mod.DiffView path={change.path} before={change.before ?? ''} after={after} wrap={prefs.wordWrap} fontSize={editorFontPx(prefs.editorFontSize, isIOS())} />
        )}
      </div>
    </div>
  );
}
