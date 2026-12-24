/** What the agent changed in this conversation. A tap shows the change as a diff; each file can be put back. */
import { useState } from 'preact/hooks';
import type { ChangedFile, WsPath } from '../../contracts';
import { actions, changes } from '../../state/store';
import { diffPath, openDiff, showingDiff } from '../editor/tabs';
import { Icon } from '../icons';
import { basename, dirname } from './paths';
import { shellDialog } from './state';

const LETTER: Record<ChangedFile['status'], string> = { added: 'A', modified: 'M', deleted: 'D' };
const WORD: Record<ChangedFile['status'], string> = { added: 'added', modified: 'changed', deleted: 'deleted' };

export function ChangesPanel() {
  const list = changes.value;
  const shown = showingDiff.value ? diffPath.value : null;
  const [undoing, setUndoing] = useState<WsPath | null>(null);

  if (!list.length) {
    return (
      <div class="shell-empty">
        <Icon name="changes" size={28} />
        <p>The agent has not changed anything yet.</p>
      </div>
    );
  }

  const added = list.reduce((sum, change) => sum + change.added, 0);
  const removed = list.reduce((sum, change) => sum + change.removed, 0);
  const undo = async (path: WsPath): Promise<void> => {
    setUndoing(path);
    await actions.revertChange(path);
    setUndoing(null);
  };

  return (
    <div class="shell-changes">
      <div class="shell-changes-head">
        <span class="shell-changes-sum">
          {list.length === 1 ? '1 file' : `${list.length} files`}
          <span class="plus">+{added}</span>
          <span class="minus">−{removed}</span>
        </span>
        <button class="btn ghost shell-small" onClick={() => (shellDialog.value = { kind: 'undo-all' })}>
          <Icon name="undo" size={15} />
          Undo all
        </button>
      </div>
      <ul class="shell-change-list scroll">
        {list.map((change) => {
          const folder = dirname(change.path);
          return (
            <li key={change.path} class={`shell-change${shown === change.path ? ' is-active' : ''}`}>
              <button class="shell-change-open" onClick={() => void openDiff(change.path)} title={change.path} aria-label={`${change.path}, ${WORD[change.status]}, ${change.added} added, ${change.removed} removed. Show the changes`}>
                <span class={`tree-mark ${change.status}`}>{LETTER[change.status]}</span>
                <span class="shell-change-name">
                  <span class={change.status === 'deleted' ? 'gone' : undefined}>{basename(change.path)}</span>
                  {folder ? <span class="shell-result-dir">{folder}</span> : null}
                </span>
                <span class="shell-change-stat">
                  {change.added ? <span class="plus">+{change.added}</span> : null}
                  {change.removed ? <span class="minus">−{change.removed}</span> : null}
                </span>
              </button>
              <button class="icon-btn" aria-label={`Undo the changes to ${change.path}`} title="Undo this file" disabled={undoing === change.path} onClick={() => void undo(change.path)}>
                {undoing === change.path ? <i class="shell-spin" /> : <Icon name="undo" size={16} />}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
