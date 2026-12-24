/**
 * The root of the app. It picks the screen (welcome, or the workbench), lays the workbench out for a desktop or
 * a phone, and owns what belongs to the whole window: the theme, the dialogs, keyboard shortcuts and drag and drop.
 *
 * It reads as few signals as it can. Everything that changes often (the pane on screen, panel sizes, the keyboard)
 * is written straight to the root element by small effects, so a keystroke or a stream chunk never re-renders the tree.
 */
import { useSignalEffect } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import { activeTab, actions, preview, settings, ui, workspace } from '../state/store';
import { ChatPanel } from './chat/ChatPanel';
import { ModelPicker } from './chat/ModelPicker';
import { EditorPane } from './editor/EditorPane';
import { PreviewPane } from './editor/PreviewPane';
import { showingDiff } from './editor/tabs';
import { Toasts } from './kit';
import { HelpDialog } from './settings/HelpDialog';
import { SessionsDialog } from './settings/SessionsDialog';
import { SettingsDialog } from './settings/SettingsDialog';
import { BusyStrip } from './shell/BusyStrip';
import { CommandPalette } from './shell/CommandPalette';
import { Sidebar } from './shell/Sidebar';
import { Splitter } from './shell/Splitter';
import { StatusBar } from './shell/StatusBar';
import { TabBar } from './shell/TabBar';
import { TopBar } from './shell/TopBar';
import { Welcome } from './shell/Welcome';
import { GitHubDialog } from './shell/dialogs/GitHubDialog';
import { NewProjectDialog } from './shell/dialogs/NewProjectDialog';
import { ShellDialogs } from './shell/dialogs/ShellDialogs';
import { carriesFiles, readDrop } from './shell/drop';
import { Glyph } from './shell/glyphs';
import { goToFiles, goToSearch } from './shell/nav';
import { draggingFiles, layoutSizes, notify, shellDialog } from './shell/state';
import { isMac, isPhone, keyboardOpen, watchViewport } from './shell/viewport';
import './shell/app.css';

export function App() {
  useEffect(() => watchViewport(), []);
  useTheme();
  useShortcuts();
  useFileDrop();
  const open = workspace.value !== null;
  return (
    <>
      {open ? <Workbench /> : <Welcome />}
      <AppDialogs />
      <ShellDialogs />
      <DropHint />
      <BusyStrip />
      <Toasts />
    </>
  );
}

/** The dialogs named in the store. Each one draws itself; this only decides which is up. */
function AppDialogs() {
  switch (ui.dialog.value) {
    case 'models':
      return <ModelPicker />;
    case 'settings':
      return <SettingsDialog />;
    case 'sessions':
      return <SessionsDialog />;
    case 'help':
      return <HelpDialog />;
    case 'github':
      return <GitHubDialog />;
    case 'new-project':
      return <NewProjectDialog />;
    case 'palette':
      return <CommandPalette />;
    default:
      return null;
  }
}

function Workbench() {
  const root = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const side = useRef<HTMLDivElement>(null);
  const agent = useRef<HTMLElement>(null);
  const main = useRef<HTMLElement>(null);
  const phone = isPhone.value;

  // Kept off the render path: these change while dragging, typing and switching panes.
  useSignalEffect(() => {
    const el = root.current;
    if (!el) return;
    el.dataset.pane = ui.pane.value;
    el.dataset.side = ui.sidebarOpen.value ? 'open' : 'closed';
    el.dataset.keyboard = keyboardOpen.value ? 'open' : 'closed';
  });
  useSignalEffect(() => {
    const el = root.current;
    if (!el) return;
    const sizes = layoutSizes.value;
    el.style.setProperty('--side-w', `${sizes.sidebar}px`);
    el.style.setProperty('--agent-w', `${sizes.agent}px`);
    el.style.setProperty('--pv-share', String(sizes.preview));
    el.style.setProperty('--pv-console', String(sizes.console));
  });

  const rowWidth = (): number => body.current?.clientWidth ?? window.innerWidth;
  const sizes = layoutSizes.peek();

  return (
    <div
      ref={root}
      class="shell-app"
      data-pane={ui.pane.peek()}
      data-side={ui.sidebarOpen.peek() ? 'open' : 'closed'}
      data-keyboard={keyboardOpen.peek() ? 'open' : 'closed'}
      style={{ '--side-w': `${sizes.sidebar}px`, '--agent-w': `${sizes.agent}px`, '--pv-share': String(sizes.preview), '--pv-console': String(sizes.console) }}
    >
      <TopBar />
      <div class="shell-body" ref={body}>
        <div ref={side} class="shell-side" id="pane-files" role={phone ? 'tabpanel' : 'complementary'} aria-label="Files">
          <Sidebar />
          <Splitter part="sidebar" edge="right" label="Resize the sidebar" measure={() => ({ total: rowWidth(), other: agent.current?.offsetWidth ?? 0 })} />
        </div>
        <main ref={main} class="shell-main">
          <div class="shell-editor" id="pane-editor" role={phone ? 'tabpanel' : undefined} aria-label={phone ? 'Editor' : undefined}>
            <EditorPane />
          </div>
          <PreviewSlot measure={() => ({ total: main.current?.clientWidth ?? 1, other: 0 })} />
        </main>
        <section ref={agent} class="shell-agent" id="pane-chat" role={phone ? 'tabpanel' : undefined} aria-label="Agent">
          <ChatPanel />
          <Splitter part="agent" edge="left" label="Resize the agent panel" measure={() => ({ total: rowWidth(), other: ui.sidebarOpen.peek() ? (side.current?.offsetWidth ?? 0) : 0 })} />
        </section>
      </div>
      <StatusBar />
      <TabBar />
    </div>
  );
}

/**
 * Where the preview goes. On a desktop it sits beside the editor while ui.previewOpen is set. On a phone it is a
 * pane of its own: it is mounted the first time it is looked at and then kept, so the page in it keeps running.
 */
function PreviewSlot({ measure }: { measure: () => { total: number; other: number } }) {
  const phone = isPhone.value;
  const seen = useRef(false);
  const wanted = phone ? ui.pane.value === 'preview' || preview.value !== null || seen.current : ui.previewOpen.value;
  if (phone && ui.pane.value === 'preview') seen.current = true;
  if (!wanted) return null;
  return (
    <div class="shell-preview" id="pane-preview" role={phone ? 'tabpanel' : undefined} aria-label={phone ? 'Preview' : undefined}>
      <PreviewPane />
      <Splitter part="preview" edge="left" label="Resize the preview" measure={measure} />
    </div>
  );
}

function DropHint() {
  if (!draggingFiles.value) return null;
  return (
    <div class="shell-drop" aria-hidden="true">
      <div class="shell-drop-box">
        <Glyph name="drop" size={32} />
        <strong>Drop to open it as a project</strong>
        <span>A folder or a .zip file. Nothing is uploaded: it stays in this browser.</span>
      </div>
    </div>
  );
}

/** Puts the chosen theme on <html>. "system" follows the device and changes with it. */
function useTheme(): void {
  useSignalEffect(() => {
    const choice = settings.value.theme;
    const light = matchMedia('(prefers-color-scheme: light)');
    const apply = (): void => {
      const html = document.documentElement;
      html.dataset.theme = choice === 'system' ? (light.matches ? 'light' : 'dark') : choice;
      // the browser's own bar on phones takes the colour of the top bar
      const colour = getComputedStyle(html).getPropertyValue('--bg-1').trim();
      if (colour) document.querySelector('meta[name="theme-color"]')?.setAttribute('content', colour);
    };
    apply();
    if (choice !== 'system') return;
    light.addEventListener('change', apply);
    return () => light.removeEventListener('change', apply);
  });
}

/** Opens what was dropped as a project. With a project already open it asks first, since that one gets closed. */
function useFileDrop(): void {
  useEffect(() => {
    let depth = 0;
    const over = (event: DragEvent): void => {
      if (!carriesFiles(event.dataTransfer)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    };
    const enter = (event: DragEvent): void => {
      if (!carriesFiles(event.dataTransfer)) return;
      event.preventDefault();
      depth++;
      draggingFiles.value = true;
    };
    const leave = (event: DragEvent): void => {
      if (!carriesFiles(event.dataTransfer)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) draggingFiles.value = false;
    };
    const drop = (event: DragEvent): void => {
      if (!event.dataTransfer || !carriesFiles(event.dataTransfer)) return;
      // capture phase: keeps the editor from pasting a dropped file's text into the open file
      event.preventDefault();
      event.stopPropagation();
      depth = 0;
      draggingFiles.value = false;
      const reading = readDrop(event.dataTransfer);
      void (async () => {
        const dropped = await reading.catch(() => null);
        if (!dropped) {
          notify('Nothing in that drop could be opened. Drop a folder or a .zip file.', 'warn');
          return;
        }
        if (dropped.truncated) notify('That folder is very large. Only the first 20,000 files were read.', 'warn');
        const open = (): Promise<void> => actions.importFiles(dropped.items);
        if (workspace.peek()) shellDialog.value = { kind: 'open-dropped', label: dropped.label, open };
        else await open();
      })();
    };
    window.addEventListener('dragenter', enter, true);
    window.addEventListener('dragover', over, true);
    window.addEventListener('dragleave', leave, true);
    window.addEventListener('drop', drop, true);
    return () => {
      window.removeEventListener('dragenter', enter, true);
      window.removeEventListener('dragover', over, true);
      window.removeEventListener('dragleave', leave, true);
      window.removeEventListener('drop', drop, true);
    };
  }, []);
}

/**
 * Shortcuts that work anywhere in the window:
 *   Ctrl/Cmd+P, Ctrl/Cmd+K  go to a file or run a command
 *   Ctrl/Cmd+B              show or hide the sidebar
 *   Ctrl/Cmd+S              save the open file
 *   Ctrl/Cmd+Shift+F        search in all files
 *   Ctrl/Cmd+Shift+E        show the file tree
 */
function useShortcuts(): void {
  useEffect(() => {
    const mac = isMac();
    const onKey = (event: KeyboardEvent): void => {
      const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!mod || event.altKey) return;
      const key = event.key.toLowerCase();
      const busy = shellDialog.peek() !== null || (ui.dialog.peek() !== null && ui.dialog.peek() !== 'palette');
      const take = (): void => {
        event.preventDefault();
        event.stopPropagation();
      };

      if (!event.shiftKey && (key === 'p' || key === 'k')) {
        take();
        if (!busy) ui.dialog.value = ui.dialog.peek() === 'palette' ? null : 'palette';
        return;
      }
      if (!event.shiftKey && key === 's') {
        // never let the browser offer to save the page; inside the editor its own key binding does the saving
        event.preventDefault();
        const inEditor = event.target instanceof Element && event.target.closest('.ed-code') !== null;
        const tab = activeTab.peek();
        if (!inEditor && !busy && tab && !tab.readOnly && !showingDiff.peek()) void actions.saveTab(tab.path);
        return;
      }
      if (busy || !workspace.peek()) return;
      if (!event.shiftKey && key === 'b') {
        take();
        if (!isPhone.peek()) ui.sidebarOpen.value = !ui.sidebarOpen.peek();
      } else if (event.shiftKey && key === 'f') {
        take();
        goToSearch();
      } else if (event.shiftKey && key === 'e') {
        take();
        goToFiles();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
}
