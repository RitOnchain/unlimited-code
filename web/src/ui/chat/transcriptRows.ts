/** Folds runs of finished read steps into one row, so a turn that read ten files does not fill the screen. Pure. */
import type { TranscriptItem } from '../../contracts';

type ToolItem = Extract<TranscriptItem, { kind: 'tool' }>;

export type Row = { kind: 'item'; key: string; item: TranscriptItem } | { kind: 'group'; key: string; items: ToolItem[] };

/** Only read steps that finished well are folded. A running step and a failed one stay in plain sight. */
const folds = (item: TranscriptItem): item is ToolItem => item.kind === 'tool' && item.toolKind === 'read' && item.status === 'done';

export function groupRows(items: readonly TranscriptItem[]): Row[] {
  const rows: Row[] = [];
  let run: ToolItem[] = [];
  const flush = (): void => {
    if (run.length === 1) rows.push({ kind: 'item', key: run[0]!.id, item: run[0]! });
    // the key is the first step's, so the row stays the same row while the run grows
    else if (run.length > 1) rows.push({ kind: 'group', key: `group:${run[0]!.id}`, items: run });
    run = [];
  };
  for (const item of items) {
    if (folds(item)) {
      run.push(item);
    } else {
      flush();
      rows.push({ kind: 'item', key: item.id, item });
    }
  }
  flush();
  return rows;
}

/** A reply as a screen reader should say it: no Markdown marks, no code, and not the whole of a long one. */
export function spokenText(markdown: string, max = 400): string {
  const plain = markdown
    .replace(/```[\s\S]*?(?:```|$)/g, ' (code) ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*_#>|~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > max ? `${plain.slice(0, max).trimEnd()}…` : plain;
}
