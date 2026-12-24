/** A compact unified diff: numbered lines, added and removed rows, long unchanged runs folded away. */
import { useMemo, useState } from 'preact/hooks';
import type { ToolDisplay } from '../../contracts';
import { actions } from '../../state/store';
import { Icon } from '../icons';
import { PathLabel } from './controls';
import { buildDiffRows, numberWidth, rowNumber } from './diffRows';
import { plural } from './format';
import './base.css';
import './diff.css';

type DiffDisplay = Extract<ToolDisplay, { kind: 'diff' }>;

const SIGN = { add: '+', del: '\u2212', ctx: ' ' } as const;
const WORD = { add: 'added', del: 'removed', ctx: '' } as const;

/** `limit` rows are drawn at first; a button shows the rest, so a huge new file does not flood the chat. */
export function DiffBlock(props: { display: DiffDisplay; limit?: number }) {
  const { path, before, after, created } = props.display;
  const [open, setOpen] = useState<ReadonlySet<number>>(() => new Set());
  const [all, setAll] = useState(false);
  const view = useMemo(() => buildDiffRows(before, after, open), [before, after, open]);
  const limit = props.limit ?? 160;
  const rows = all ? view.rows : view.rows.slice(0, limit);
  const hidden = view.rows.length - rows.length;

  return (
    <div class="chat-diff">
      <div class="chat-diff-head">
        <button type="button" class="chat-diff-path" title={`Open ${path}`} onClick={() => void actions.openFile(path)}>
          <Icon name="file" size={14} />
          <PathLabel path={path} />
        </button>
        {created ? <span class="chat-diff-new">New file</span> : null}
        <span class="chat-diff-stat" aria-label={`${plural(view.added, 'line')} added, ${view.removed} removed`}>
          <span class="add">+{view.added}</span>
          <span class="del">
            {SIGN.del}
            {view.removed}
          </span>
        </span>
      </div>
      {view.rows.length === 0 ? (
        <div class="chat-diff-none">No lines changed.</div>
      ) : (
        <div class="chat-diff-scroll" tabIndex={0} role="group" aria-label={`Changes to ${path}`}>
          <div class="chat-diff-rows" style={{ '--chat-num': `${numberWidth(view.rows)}ch` }}>
            {rows.map((row, i) =>
              row.kind === 'fold' ? (
                <button type="button" key={i} class="chat-diff-fold" onClick={() => setOpen(new Set([...open, row.gap]))}>
                  <span>
                    <Icon name="chevron-down" size={12} />
                    Show {plural(row.count, 'unchanged line')}
                  </span>
                </button>
              ) : (
                <div key={i} class={`chat-diff-row ${row.kind}`}>
                  <span class="chat-diff-num">{rowNumber(row)}</span>
                  <span class="chat-diff-sign">
                    {SIGN[row.kind]}
                    {WORD[row.kind] ? <span class="chat-sr">{WORD[row.kind]}</span> : null}
                  </span>
                  <span class="chat-diff-text">{row.text}</span>
                </div>
              ),
            )}
          </div>
        </div>
      )}
      {hidden > 0 ? (
        <button type="button" class="chat-diff-more" onClick={() => setAll(true)}>
          Show {plural(hidden, 'more line')}
        </button>
      ) : null}
    </div>
  );
}
