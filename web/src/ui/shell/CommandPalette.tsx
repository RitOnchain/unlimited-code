/**
 * Quick open: type a few letters of a file name to go to it, or pick a command.
 * Starting with ">" lists only commands. Arrow keys and Enter work; so does a tap.
 */
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { WsPath } from '../../contracts';
import { actions, activeTab, files, settings, support, tabs, ui, workspace } from '../../state/store';
import { showFile } from '../editor/tabs';
import { Icon } from '../icons';
import type { IconName } from '../icons';
import { Dialog } from '../kit';
import { fuzzyIndex, fuzzyMatch, fuzzyRank, highlightRuns } from './fuzzy';
import type { FuzzyHit } from './fuzzy';
import { FileGlyph } from './glyphs';
import { goToChanges, goToFiles, goToSearch, togglePreview, toggleTheme } from './nav';
import { basename, dirname } from './paths';
import { shellDialog } from './state';
import { isPhone, shortcutLabel } from './viewport';
import './palette.css';

interface Command {
  id: string;
  label: string;
  icon: IconName;
  hint?: string;
  run: () => void;
}

type Item = { kind: 'file'; hit: FuzzyHit } | { kind: 'command'; command: Command; positions: number[] };

const MAX_FILES = 50;

function commands(): Command[] {
  const open = workspace.peek() !== null;
  const phone = isPhone.peek();
  const light = document.documentElement.dataset.theme === 'light';
  const tab = activeTab.peek();
  const dialog = (name: NonNullable<typeof ui.dialog.value>) => () => (ui.dialog.value = name);
  const list: Command[] = [];
  if (open) {
    list.push({ id: 'new-chat', label: 'New chat', icon: 'plus', run: () => void actions.newSession() });
    list.push({ id: 'history', label: 'Chat history', icon: 'history', run: dialog('sessions') });
    list.push({ id: 'preview', label: ui.previewOpen.peek() ? 'Hide the preview' : 'Show the preview', icon: 'split', run: phone ? () => (ui.pane.value = 'preview') : togglePreview });
    if (!phone) list.push({ id: 'sidebar', label: ui.sidebarOpen.peek() ? 'Hide the sidebar' : 'Show the sidebar', icon: 'sidebar', hint: shortcutLabel('b'), run: () => (ui.sidebarOpen.value = !ui.sidebarOpen.peek()) });
    list.push({ id: 'files', label: 'Show the files', icon: 'folder', hint: shortcutLabel('e', { shift: true }), run: goToFiles });
    list.push({ id: 'search', label: 'Search in all files', icon: 'search', hint: shortcutLabel('f', { shift: true }), run: goToSearch });
    list.push({ id: 'changes', label: 'Show what the agent changed', icon: 'changes', run: goToChanges });
    if (tab && !tab.readOnly && tab.content !== tab.saved) list.push({ id: 'save', label: `Save ${basename(tab.path)}`, icon: 'check', hint: shortcutLabel('s'), run: () => void actions.saveTab(tab.path) });
    if (workspace.peek()?.caps.write !== false) {
      list.push({ id: 'new-file', label: 'New file', icon: 'file', run: () => (shellDialog.value = { kind: 'new-file', dir: '' }) });
      list.push({ id: 'new-folder', label: 'New folder', icon: 'folder', run: () => (shellDialog.value = { kind: 'new-folder', dir: '' }) });
    }
    list.push({ id: 'zip', label: 'Download the project as .zip', icon: 'download', run: () => void actions.exportZip() });
    list.push({ id: 'refresh', label: 'Refresh files', icon: 'refresh', run: () => void actions.refreshFiles() });
  } else {
    list.push({ id: 'new-project', label: 'Start a new project', icon: 'plus', run: dialog('new-project') });
    list.push({ id: 'github', label: 'Import from GitHub', icon: 'branch', run: dialog('github') });
    if (support.peek().localFolders) list.push({ id: 'folder', label: 'Open a folder', icon: 'folder-open', run: () => void actions.openLocalFolder() });
  }
  list.push({ id: 'model', label: 'Choose a model', icon: 'chip', run: dialog('models') });
  list.push({ id: 'settings', label: 'Settings', icon: 'settings', run: dialog('settings') });
  list.push({ id: 'theme', label: light ? 'Switch to the dark theme' : 'Switch to the light theme', icon: light ? 'moon' : 'sun', run: toggleTheme });
  list.push({ id: 'wrap', label: settings.peek().wordWrap ? 'Turn word wrap off' : 'Turn word wrap on', icon: 'list', run: () => actions.updateSettings({ wordWrap: !settings.peek().wordWrap }) });
  list.push({ id: 'help', label: 'Help', icon: 'info', run: dialog('help') });
  if (open) {
    list.push({
      id: 'close',
      label: 'Close project',
      icon: 'close',
      run: () => {
        if (tabs.peek().some((item) => item.content !== item.saved)) shellDialog.value = { kind: 'close-project' };
        else void actions.closeWorkspace();
      },
    });
  }
  return list;
}

function Marked({ text, positions, offset = 0 }: { text: string; positions: readonly number[]; offset?: number }) {
  return (
    <>
      {highlightRuns(text, positions, offset).map((run, index) => (run.hit ? <b key={index}>{run.text}</b> : run.text))}
    </>
  );
}

export function CommandPalette() {
  const [query, setQuery] = useState('');
  const [at, setAt] = useState(0);
  const list = useRef<HTMLUListElement>(null);
  const all = files.value;
  const index = useMemo(() => fuzzyIndex(all.map((file) => file.path)), [all]);
  const known = useMemo(commands, []);
  const close = (): void => {
    if (ui.dialog.peek() === 'palette') ui.dialog.value = null;
  };

  const items = useMemo<Item[]>(() => {
    const onlyCommands = query.trimStart().startsWith('>');
    const text = onlyCommands ? query.trimStart().slice(1).trim() : query.trim();
    const matched: Item[] = [];
    for (const command of known) {
      const hit = fuzzyMatch(text, { path: command.label, lower: command.label.toLowerCase(), nameStart: 0 });
      if (hit) matched.push({ kind: 'command', command, positions: hit.positions });
    }
    if (onlyCommands) return matched;
    if (!text) {
      // nothing typed: the files that are open, then every command
      const open = tabs.peek().map((tab): Item => ({ kind: 'file', hit: { path: tab.path, score: 0, positions: [] } }));
      return [...open, ...matched];
    }
    const found = fuzzyRank(text, index, MAX_FILES).map((hit): Item => ({ kind: 'file', hit }));
    return [...found, ...matched];
  }, [query, index, known]);

  const picked = Math.min(at, Math.max(0, items.length - 1));
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [picked, items]);

  const choose = (item: Item | undefined): void => {
    if (!item) return;
    close();
    if (item.kind === 'file') void showFile(item.hit.path);
    else item.command.run();
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    const last = items.length - 1;
    if (event.key === 'ArrowDown') setAt(picked >= last ? 0 : picked + 1);
    else if (event.key === 'ArrowUp') setAt(picked <= 0 ? last : picked - 1);
    else if (event.key === 'PageDown') setAt(Math.min(last, picked + 8));
    else if (event.key === 'PageUp') setAt(Math.max(0, picked - 8));
    else if (event.key === 'Enter') choose(items[picked]);
    else return;
    event.preventDefault();
  };

  const firstCommand = items.findIndex((item) => item.kind === 'command');
  const fileCount = firstCommand < 0 ? items.length : firstCommand;

  return (
    <Dialog title="Go to a file or run a command" onClose={close} width={600} tall>
      <div class="shell-pal">
        <div class="shell-pal-field">
          <Icon name="search" size={18} />
          <input
            class="input"
            data-autofocus
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="shell-pal-list"
            aria-activedescendant={items.length ? `shell-pal-${picked}` : undefined}
            aria-label="File name or command"
            placeholder={workspace.value ? 'Type a file name, or > for commands' : 'Type a command'}
            value={query}
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
            enterkeyhint="go"
            onInput={(event) => {
              setQuery((event.currentTarget as HTMLInputElement).value);
              setAt(0);
            }}
            onKeyDown={onKeyDown}
          />
        </div>

        <ul ref={list} id="shell-pal-list" class="shell-pal-list scroll" role="listbox" aria-label="Results">
          {items.map((item, i) => {
            const selected = i === picked;
            const heading = i === 0 && fileCount > 0 ? (query.trim() ? 'Files' : 'Open files') : i === firstCommand ? 'Commands' : null;
            return (
              <>
                {heading ? (
                  <li key={`h:${heading}`} class="shell-pal-head" role="presentation">
                    {heading}
                  </li>
                ) : null}
                <li
                  key={item.kind === 'file' ? `f:${item.hit.path}` : `c:${item.command.id}`}
                  id={`shell-pal-${i}`}
                  role="option"
                  aria-selected={selected}
                  class="shell-pal-item"
                  onClick={() => choose(item)}
                  onPointerMove={() => {
                    if (!selected) setAt(i);
                  }}
                >
                  {item.kind === 'file' ? <FileRow path={item.hit.path} positions={item.hit.positions} /> : <CommandRow command={item.command} positions={item.positions} />}
                </li>
              </>
            );
          })}
          {!items.length ? (
            <li class="shell-pal-none" role="presentation">
              Nothing matches. Try fewer letters.
            </li>
          ) : null}
        </ul>
      </div>
    </Dialog>
  );
}

function FileRow({ path, positions }: { path: WsPath; positions: readonly number[] }) {
  const name = basename(path);
  const folder = dirname(path);
  return (
    <>
      <FileGlyph path={path} />
      <span class="shell-pal-name">
        <Marked text={name} positions={positions} offset={path.length - name.length} />
      </span>
      {folder ? (
        <span class="shell-pal-dir">
          <Marked text={folder} positions={positions} />
        </span>
      ) : null}
    </>
  );
}

function CommandRow({ command, positions }: { command: Command; positions: readonly number[] }) {
  return (
    <>
      <Icon name={command.icon} size={16} class="shell-pal-icon" />
      <span class="shell-pal-name">
        <Marked text={command.label} positions={positions} />
      </span>
      <span class="shell-pal-dir" />
      {command.hint ? <kbd class="shell-kbd">{command.hint}</kbd> : null}
    </>
  );
}
