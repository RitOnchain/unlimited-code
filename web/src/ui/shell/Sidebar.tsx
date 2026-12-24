/** The left panel on a desktop and the Files pane on a phone: the file tree, search, and what the agent changed. */
import { changes, ui } from '../../state/store';
import type { SideTab } from '../../state/store';
import { Icon } from '../icons';
import type { IconName } from '../icons';
import { ChangesPanel } from './ChangesPanel';
import { FileTree } from './FileTree';
import { SearchPanel } from './SearchPanel';
import './sidebar.css';

const TABS: { id: SideTab; label: string; icon: IconName }[] = [
  { id: 'files', label: 'Files', icon: 'folder' },
  { id: 'search', label: 'Search', icon: 'search' },
  { id: 'changes', label: 'Changes', icon: 'changes' },
];

export function Sidebar() {
  const tab = ui.sideTab.value;
  const changed = changes.value.length;

  const onKeyDown = (event: KeyboardEvent): void => {
    const at = TABS.findIndex((item) => item.id === tab);
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? TABS.length - 1 : step ? (at + step + TABS.length) % TABS.length : -1;
    if (next < 0) return;
    event.preventDefault();
    ui.sideTab.value = TABS[next]!.id;
    (event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
  };

  return (
    <>
      <div class="shell-side-tabs" role="tablist" aria-label="Sidebar" onKeyDown={onKeyDown}>
        {TABS.map((item) => (
          <button key={item.id} id={`side-tab-${item.id}`} role="tab" class="shell-side-tab" aria-selected={item.id === tab} aria-controls="side-panel" tabIndex={item.id === tab ? 0 : -1} onClick={() => (ui.sideTab.value = item.id)}>
            <Icon name={item.icon} size={16} />
            <span>{item.label}</span>
            {item.id === 'changes' && changed ? <span class="shell-count">{changed > 99 ? '99+' : changed}</span> : null}
          </button>
        ))}
      </div>
      <div class="shell-side-panel" id="side-panel" role="tabpanel" aria-labelledby={`side-tab-${tab}`}>
        {tab === 'files' ? <FileTree /> : tab === 'search' ? <SearchPanel /> : <ChangesPanel />}
      </div>
    </>
  );
}
