/**
 * The first screen: what this is, and the ways to get a project open.
 * A phone leads with the ways that work on a phone; a desktop leads with opening a folder when the browser can.
 */
import { useRef, useState } from 'preact/hooks';
import { APP_NAME, APP_REPO, APP_TAGLINE, APP_VERSION } from '../../contracts';
import { CREATOR_PICTURE, FOLLOW_URL } from '../creator';
import { FollowPill } from './FollowPill';
import type { WorkspaceKind } from '../../contracts';
import { actions, recents, support, ui, workspace } from '../../state/store';
import type { RecentWorkspace } from '../../state/store';
import { Icon } from '../icons';
import type { IconName } from '../icons';
import { Logo } from '../Logo';
import { readPicked } from './drop';
import { Glyph } from './glyphs';
import { draggingFiles, shellDialog } from './state';
import { timeAgo } from './time';
import { isPhone } from './viewport';
import './welcome.css';

const KIND: Record<WorkspaceKind, { icon: IconName; text: string }> = {
  local: { icon: 'folder', text: 'Folder on this computer' },
  browser: { icon: 'layers', text: 'Kept in this browser' },
  github: { icon: 'branch', text: 'From GitHub' },
  bridge: { icon: 'terminal', text: 'Through the bridge' },
};

const FACTS: { icon: IconName; lead: string; text: string }[] = [
  { icon: 'bolt', lead: 'Works right now.', text: 'Free models, no key.' },
  { icon: 'refresh', lead: 'Keeps going.', text: 'When one free model hits its limit, the next takes over.' },
  { icon: 'lock', lead: 'Private by design.', text: 'No account, no server of ours. Your code goes only to the model you pick.' },
];

type Way = 'folder' | 'github' | 'new';

export function Welcome() {
  const phone = isPhone.value;
  const can = support.value;
  const list = [...recents.value].sort((a, b) => b.opened - a.opened);
  const [busy, setBusy] = useState<string | null>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const zipInput = useRef<HTMLInputElement>(null);
  const canPickFolder = typeof HTMLInputElement !== 'undefined' && 'webkitdirectory' in HTMLInputElement.prototype && !can.touch;
  const dropping = draggingFiles.value;

  /** Runs one of the ways in and shows it as busy until the store has answered. */
  const run = async (key: string, work: () => Promise<void>): Promise<void> => {
    if (busy) return;
    setBusy(key);
    await work();
    // still on this screen: it did not open, and the store has said why
    if (!workspace.peek()) setBusy(null);
  };

  const picked = (input: HTMLInputElement): void => {
    const chosen = readPicked(input.files);
    input.value = '';
    if (chosen) void run('upload', () => actions.importFiles(chosen.items));
  };

  const forget = (item: RecentWorkspace): void => {
    // a project kept in the browser is deleted with its entry, so that one is asked about first
    if (item.kind === 'browser' || item.kind === 'github') shellDialog.value = { kind: 'forget-recent', id: item.id, name: item.name };
    else void actions.forgetRecent(item.id);
  };

  const ways: Record<Way, { icon: IconName; title: string; text: string; go: () => void }> = {
    folder: { icon: 'folder-open', title: 'Open a folder', text: 'Work on a folder from this computer. The files stay on it.', go: () => void run('folder', () => actions.openLocalFolder()) },
    github: { icon: 'branch', title: 'Import from GitHub', text: 'Paste a repo link. Public repos need no account.', go: () => (ui.dialog.value = 'github') },
    new: { icon: 'plus', title: 'Start a new project', text: 'Begin with a web page or an empty project.', go: () => (ui.dialog.value = 'new-project') },
  };
  const order: Way[] = phone ? ['new', 'github', ...(can.localFolders ? (['folder'] as Way[]) : [])] : can.localFolders ? ['folder', 'github', 'new'] : ['new', 'github'];

  return (
    <div class="shell-welcome scroll">
      <header class="shell-wel-top">
        <div class="shell-brand">
          <Logo size={28} />
          <span class="shell-brand-name">{APP_NAME}</span>
        </div>
        <span class="shell-top-space" />
        <FollowPill />
        <button class="icon-btn" aria-label="Help" title="Help" onClick={() => (ui.dialog.value = 'help')}>
          <Icon name="info" />
        </button>
        <button class="icon-btn" aria-label="Settings" title="Settings" onClick={() => (ui.dialog.value = 'settings')}>
          <Icon name="settings" />
        </button>
      </header>

      <main class="shell-wel-main">
        <section class="shell-wel-hero">
          <h1>
            Code with AI. <span>Free. No sign-up.</span>
          </h1>
          <p>{APP_TAGLINE}</p>
        </section>

        <section class="shell-wel-ways" aria-label="Open a project">
          {order.map((key, index) => {
            const way = ways[key];
            return (
              <button key={key} class={`shell-way${index === 0 ? ' is-main' : ''}`} onClick={way.go} disabled={busy !== null} aria-busy={busy === key}>
                <span class="shell-way-icon">{busy === key ? <i class="shell-spin" /> : <Icon name={way.icon} size={20} />}</span>
                <span class="shell-way-text">
                  <strong>{way.title}</strong>
                  <span>{way.text}</span>
                </span>
                <Icon name="chevron-right" size={16} class="shell-way-go" />
              </button>
            );
          })}

          <div class={`shell-way shell-upload${dropping ? ' is-over' : ''}`}>
            <span class="shell-way-icon">{busy === 'upload' ? <i class="shell-spin" /> : <Glyph name="drop" size={20} />}</span>
            <span class="shell-way-text">
              <strong>{canPickFolder ? 'Upload a folder or .zip' : 'Upload a .zip'}</strong>
              <span>{can.touch ? 'Pick a .zip file from this device.' : 'Drop it anywhere on this page, or choose one.'} Nothing leaves this browser.</span>
            </span>
            <span class="shell-upload-pick">
              {canPickFolder ? (
                <button class="btn" disabled={busy !== null} onClick={() => folderInput.current?.click()}>
                  Choose folder
                </button>
              ) : null}
              <button class="btn" disabled={busy !== null} onClick={() => zipInput.current?.click()}>
                Choose .zip
              </button>
            </span>
            <input ref={folderInput} type="file" hidden multiple {...{ webkitdirectory: true }} aria-label="Choose a folder to upload" onChange={(event) => picked(event.currentTarget as HTMLInputElement)} />
            <input ref={zipInput} type="file" hidden accept=".zip,application/zip,application/x-zip-compressed" aria-label="Choose a .zip file to upload" onChange={(event) => picked(event.currentTarget as HTMLInputElement)} />
          </div>
        </section>

        {list.length ? (
          <section class="shell-wel-recent" aria-labelledby="shell-recent-title">
            <h2 id="shell-recent-title">Recent projects</h2>
            <ul>
              {list.map((item) => (
                <li key={item.id}>
                  <button class="shell-recent-open" disabled={busy !== null} onClick={() => void run(`recent:${item.id}`, () => actions.openRecent(item.id))}>
                    <span class="shell-recent-icon">{busy === `recent:${item.id}` ? <i class="shell-spin" /> : <Icon name={KIND[item.kind].icon} size={18} />}</span>
                    <span class="shell-recent-text">
                      <strong>{item.name}</strong>
                      <span>
                        {KIND[item.kind].text}
                        {item.detail ? ` · ${item.detail}` : ''} · {timeAgo(item.opened, Date.now())}
                      </span>
                    </span>
                  </button>
                  <button class="icon-btn" aria-label={`Remove ${item.name} from recent projects`} title="Remove from this list" onClick={() => forget(item)}>
                    <Icon name="close" size={16} />
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <section class="shell-wel-facts" aria-label="Good to know">
          {FACTS.map((fact) => (
            <div key={fact.lead} class="shell-fact">
              <Icon name={fact.icon} size={18} />
              <p>
                <strong>{fact.lead}</strong> {fact.text}
              </p>
            </div>
          ))}
        </section>
        <p class="shell-wel-note">
          <Icon name="info" size={16} />
          <span>One thing to know: hosts of free models may use what you send them to train their models. Do not paste secrets.</span>
        </p>
      </main>

      <footer class="shell-wel-foot">
        <a class="shell-creator" href={FOLLOW_URL} target="_blank" rel="noopener noreferrer">
          <img src={CREATOR_PICTURE} width={28} height={28} alt="" loading="lazy" decoding="async" />
          <span>
            Built by <strong>@RitOnchain</strong>
          </span>
        </a>
        <a href={APP_REPO} target="_blank" rel="noopener noreferrer">
          Source on GitHub
        </a>
        <span class="shell-wel-small">
          Version {APP_VERSION}. Not affiliated with Anthropic.
        </span>
      </footer>
    </div>
  );
}
