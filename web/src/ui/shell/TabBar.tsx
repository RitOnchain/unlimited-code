/** The bar at the bottom of the phone layout: one tab for each pane. */
import { changes, consoleLogs, ui } from '../../state/store';
import type { Pane } from '../../state/store';
import { Icon } from '../icons';
import type { IconName } from '../icons';
import { isPhone } from './viewport';

const TABS: { pane: Pane; label: string; icon: IconName }[] = [
  { pane: 'chat', label: 'Chat', icon: 'chat' },
  { pane: 'files', label: 'Files', icon: 'folder' },
  { pane: 'editor', label: 'Editor', icon: 'code' },
  { pane: 'preview', label: 'Preview', icon: 'eye' },
];

export function TabBar() {
  if (!isPhone.value) return null;
  const pane = ui.pane.value;
  const changed = changes.value.length;
  const errors = consoleLogs.value.some((log) => log.level === 'error');

  const onKeyDown = (event: KeyboardEvent): void => {
    const at = TABS.findIndex((tab) => tab.pane === pane);
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? TABS.length - 1 : step ? (at + step + TABS.length) % TABS.length : -1;
    if (next < 0) return;
    event.preventDefault();
    ui.pane.value = TABS[next]!.pane;
    (event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
  };

  return (
    <nav class="shell-tabbar" role="tablist" aria-label="Panes" onKeyDown={onKeyDown}>
      {TABS.map((tab) => {
        const selected = tab.pane === pane;
        const note = tab.pane === 'files' && changed ? `, ${changed} changed` : tab.pane === 'preview' && errors ? ', errors in the console' : '';
        return (
          <button
            key={tab.pane}
            id={`tab-${tab.pane}`}
            role="tab"
            class="shell-tabbar-item"
            aria-selected={selected}
            aria-controls={`pane-${tab.pane}`}
            aria-label={`${tab.label}${note}`}
            tabIndex={selected ? 0 : -1}
            onClick={() => (ui.pane.value = tab.pane)}
          >
            <span class="shell-tabbar-icon">
              <Icon name={tab.icon} size={22} />
              {tab.pane === 'files' && changed ? <span class="shell-badge">{changed > 99 ? '99+' : changed}</span> : null}
              {tab.pane === 'preview' && errors ? <span class="shell-badge dot" /> : null}
            </span>
            <span>{tab.label}</span>
          </button>
        );
      })}
    </nav>
  );
}
