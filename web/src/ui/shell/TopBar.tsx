/** The bar at the top of the workbench: the mark, the project menu, the model in use, and the way to help and settings. */
import { APP_NAME, routeKey } from '../../contracts';
import { actions, agentStatus, route, routes, settings, tabs, ui, workspace } from '../../state/store';
import type { AgentStatus } from '../../contracts';
import { Icon } from '../icons';
import { Menu } from '../kit';
import type { MenuItem } from '../kit';
import { Logo } from '../Logo';
import { FollowPill } from './FollowPill';
import { menuKeys } from './menuKeys';
import { togglePreview } from './nav';
import { shellDialog } from './state';
import { isPhone, shortcutLabel } from './viewport';
import './topbar.css';

export type DotState = 'idle' | 'working' | 'waiting';

/** The three things the little dot can say. Asking the user and resting between free models both read as waiting. */
export function dotState(status: AgentStatus): DotState {
  if (status === 'idle') return 'idle';
  return status === 'waiting' || status === 'asking' ? 'waiting' : 'working';
}

const DOT_WORDS: Record<AgentStatus, string> = {
  idle: 'Idle',
  thinking: 'Working',
  streaming: 'Working',
  tool: 'Working',
  asking: 'Waiting for you',
  waiting: 'Waiting for a free model',
};

/** "Auto", or the name of the model the user pinned. */
export function modelLabel(pinned: string | null, known: { key: string; modelName: string }[]): string {
  if (!pinned) return 'Auto';
  const found = known.find((item) => item.key === pinned);
  if (found) return found.modelName;
  const id = pinned.slice(pinned.indexOf('::') + 2);
  return id.slice(id.lastIndexOf('/') + 1) || 'Model';
}

const PROJECT_MENU: MenuItem[] = [
  { id: 'new-chat', label: 'New chat', icon: 'plus' },
  { id: 'history', label: 'Chat history', icon: 'history' },
  { id: 'zip', label: 'Download as .zip', icon: 'download' },
  { id: 'refresh', label: 'Refresh files', icon: 'refresh' },
  { id: 'close', label: 'Close project', icon: 'close' },
];

function onProjectMenu(id: string): void {
  if (id === 'new-chat') void actions.newSession();
  else if (id === 'history') ui.dialog.value = 'sessions';
  else if (id === 'zip') void actions.exportZip();
  else if (id === 'refresh') void actions.refreshFiles();
  else if (id === 'close') {
    // unsaved edits would be lost with the project: ask first
    if (tabs.peek().some((tab) => tab.content !== tab.saved)) shellDialog.value = { kind: 'close-project' };
    else void actions.closeWorkspace();
  }
}

export function TopBar() {
  const project = workspace.value;
  const phone = isPhone.value;
  const status = agentStatus.value;
  const pinned = settings.value.pinned;
  const label = modelLabel(pinned, routes.value);
  const answering = route.value;
  const now = !pinned && answering ? routes.value.find((item) => item.key === routeKey(answering)) : undefined;
  const previewOn = ui.previewOpen.value;

  return (
    <header class="shell-top">
      <div class="shell-brand">
        <Logo size={26} />
        <span class="shell-brand-name">{APP_NAME}</span>
      </div>

      {project ? (
        <span class="shell-project" onKeyDown={menuKeys}>
          <Menu label={`Project ${project.name}. Open the project menu`} items={PROJECT_MENU} onSelect={onProjectMenu}>
            <span class="shell-project-name">{project.name}</span>
            <Icon name="chevron-down" size={14} />
          </Menu>
        </span>
      ) : null}

      {phone ? null : (
        <button class="shell-find" onClick={() => (ui.dialog.value = 'palette')}>
          <Icon name="search" size={15} />
          <span>Go to file or run a command</span>
          <kbd class="shell-kbd">{shortcutLabel('p')}</kbd>
        </button>
      )}
      <span class="shell-top-space" />
      <FollowPill />

      <button
        class="shell-model"
        onClick={() => (ui.dialog.value = 'models')}
        aria-label={`Model: ${label}${now ? `, now ${now.modelName}` : ''}. ${DOT_WORDS[status]}. Choose a model`}
        title={now ? `Auto, now ${now.providerName}: ${now.modelName}` : 'Choose a model'}
      >
        <span class="shell-model-pill">
          <i class={`shell-dot ${dotState(status)}`} />
          <span class="shell-model-name">{label}</span>
          <Icon name="chevron-down" size={14} />
        </span>
      </button>

      {phone ? null : (
        <button class={`icon-btn${previewOn ? ' on' : ''}`} aria-label={previewOn ? 'Hide the preview' : 'Show the preview'} aria-pressed={previewOn} title="Preview" onClick={togglePreview}>
          <Icon name="split" />
        </button>
      )}
      <button class="icon-btn" aria-label="Help" title="Help" onClick={() => (ui.dialog.value = 'help')}>
        <Icon name="info" />
      </button>
      <button class="icon-btn" aria-label="Settings" title="Settings" onClick={() => (ui.dialog.value = 'settings')}>
        <Icon name="settings" />
      </button>
    </header>
  );
}
