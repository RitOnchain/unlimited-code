/** Moves between the parts of the workbench. One place for it, so the top bar, the palette, the status bar and the shortcuts agree. */
import { actions, settings, ui } from '../../state/store';
import type { SideTab } from '../../state/store';

function showSideTab(tab: SideTab): void {
  ui.sideTab.value = tab;
  ui.sidebarOpen.value = true;
  ui.pane.value = 'files';
}

/** Opens the search tab of the sidebar and puts the cursor in its field. */
export function goToSearch(): void {
  showSideTab('search');
  requestAnimationFrame(() => document.querySelector<HTMLInputElement>('.shell-search-field input')?.focus());
}

export function goToFiles(): void {
  showSideTab('files');
  requestAnimationFrame(() => document.querySelector<HTMLElement>('.tree-list')?.focus());
}

export function goToChanges(): void {
  showSideTab('changes');
}

/** Builds and shows the preview, or closes it when it is showing. */
export function togglePreview(): void {
  if (ui.previewOpen.peek()) actions.closePreview();
  else void actions.runPreview();
}

/** Switches between dark and light, starting from what is on screen now. */
export function toggleTheme(): void {
  const shown = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  actions.updateSettings({ theme: shown === 'light' ? 'dark' : 'light' });
}

export function themeIsLight(): boolean {
  const choice = settings.value.theme;
  return choice === 'system' ? matchMedia('(prefers-color-scheme: light)').matches : choice === 'light';
}
