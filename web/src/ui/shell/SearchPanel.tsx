/** Search in every file of the project. Results are grouped by file; a tap opens the file at that line. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { WsPath } from '../../contracts';
import { actions, searchResults, support } from '../../state/store';
import { showFile } from '../editor/tabs';
import { Icon } from '../icons';
import { FileGlyph } from './glyphs';
import { basename, dirname } from './paths';
import { matchRange, patternError, resultSummary, searchRows } from './search';
import { searchUi } from './state';
import { rowWindow } from './tree';
import { isPhone } from './viewport';

/** what was last sent to the store, so coming back to this tab does not run the same search again */
let lastRun = '';

export function SearchPanel() {
  const text = searchUi.text.value;
  const regex = searchUi.regex.value;
  const matchCase = searchUi.matchCase.value;
  const result = searchResults.value;
  const coarse = support.value.touch || isPhone.value;
  const rowHeight = coarse ? 44 : 26;
  const problem = patternError(text, regex);
  const [folded, setFolded] = useState<ReadonlySet<WsPath>>(new Set());

  useEffect(() => {
    if (!text || problem) return;
    const run = `${regex ? 'r' : '-'}${matchCase ? 'c' : '-'}:${text}`;
    if (run === lastRun) return;
    const timer = setTimeout(() => {
      lastRun = run;
      setFolded(new Set());
      void actions.search(text, { regex, caseSensitive: matchCase });
    }, 250);
    return () => clearTimeout(timer);
  }, [text, regex, matchCase, problem]);

  // results for an older query are not shown as if they were for this one
  const current = text !== '' && result.query === text;
  const matches = current ? result.matches : [];
  const { rows, files } = useMemo(() => searchRows(matches, folded), [matches, folded]);

  const scroller = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, height: 0 });
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = (): void => setView({ top: el.scrollTop, height: el.clientHeight });
    measure();
    const watcher = new ResizeObserver(measure);
    watcher.observe(el);
    return () => watcher.disconnect();
  }, []);
  const win = rowWindow(view.top, view.height, rowHeight, rows.length);
  const switches = { regex, matchCase };

  const fold = (path: WsPath): void => {
    const next = new Set(folded);
    if (!next.delete(path)) next.add(path);
    setFolded(next);
  };

  return (
    <div class="shell-search">
      <div class="shell-search-field">
        <Icon name="search" size={16} />
        <input
          class="input"
          type="search"
          value={text}
          placeholder="Search in all files"
          aria-label="Search in all files"
          aria-invalid={problem ? true : undefined}
          autocomplete="off"
          autocapitalize="off"
          spellcheck={false}
          enterkeyhint="search"
          onInput={(event) => (searchUi.text.value = (event.currentTarget as HTMLInputElement).value)}
        />
        <button class={`shell-toggle${matchCase ? ' on' : ''}`} aria-pressed={matchCase} aria-label="Match case" title="Match case" onClick={() => (searchUi.matchCase.value = !matchCase)}>
          Aa
        </button>
        <button class={`shell-toggle${regex ? ' on' : ''}`} aria-pressed={regex} aria-label="Use a regular expression" title="Use a regular expression" onClick={() => (searchUi.regex.value = !regex)}>
          .*
        </button>
      </div>

      <p class="shell-search-note" role="status">
        {problem ? (
          <span class="bad">{problem}</span>
        ) : !text ? (
          'Type a word to find it in every file.'
        ) : !current || result.busy ? (
          <>
            <i class="shell-spin" /> Searching
          </>
        ) : (
          <>
            {resultSummary(matches.length, files)}
            {result.truncated ? `. Showing the first ${matches.length}.` : ''}
          </>
        )}
      </p>

      <div ref={scroller} class="shell-results scroll" style={{ '--tree-row-h': `${rowHeight}px` }} onScroll={(event) => setView({ top: (event.currentTarget as HTMLElement).scrollTop, height: (event.currentTarget as HTMLElement).clientHeight })}>
        <div class="tree-sizer" style={{ height: `${win.total}px` }}>
          <ul class="tree-window shell-result-list" style={{ top: `${win.offset}px` }}>
            {rows.slice(win.start, win.end).map((row) => {
              if (row.kind === 'file') {
                const folder = dirname(row.path);
                return (
                  <li key={`f:${row.path}`}>
                    <button class="shell-result-file" aria-expanded={row.open} onClick={() => fold(row.path)} title={row.path}>
                      <Icon name={row.open ? 'chevron-down' : 'chevron-right'} size={14} class="shell-result-twist" />
                      <FileGlyph path={row.path} />
                      <span class="shell-result-name">{basename(row.path)}</span>
                      {folder ? <span class="shell-result-dir">{folder}</span> : null}
                      <span class="shell-count">{row.count}</span>
                    </button>
                  </li>
                );
              }
              const { match } = row;
              // long lines are shown from a little before the match, so the match is never off the edge
              const range = matchRange(match.text, text, switches);
              const skip = range && range[0] > 24 ? range[0] - 16 : 0;
              const shown = skip ? `…${match.text.slice(skip)}` : match.text;
              const from = range ? range[0] - skip + (skip ? 1 : 0) : -1;
              const to = range ? range[1] - skip + (skip ? 1 : 0) : -1;
              return (
                <li key={`m:${match.path}:${match.line}:${win.start}`}>
                  <button class="shell-result-line" onClick={() => void showFile(match.path, match.line)} aria-label={`${basename(match.path)}, line ${match.line}: ${match.text}`}>
                    <span class="shell-result-no">{match.line}</span>
                    <span class="shell-result-text">
                      {range ? (
                        <>
                          {shown.slice(0, from)}
                          <mark>{shown.slice(from, to)}</mark>
                          {shown.slice(to)}
                        </>
                      ) : (
                        shown
                      )}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </div>
  );
}
