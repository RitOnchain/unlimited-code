/** Help: what this is, how it keeps going on free models, the modes, the commands, the shortcuts, self-hosting. */
import { Fragment } from 'preact';
import { APP_NAME, APP_REPO } from '../../contracts';
import { support, ui } from '../../state/store';
import { Icon } from '../icons';
import { Dialog } from '../kit';
import { COMMANDS, MODE_HINTS } from '../chat/commands';
import { openSettings } from '../chat/state';
import { Credit } from './Credit';
import '../chat/base.css';
import './settings.css';

const isApple = (): boolean => typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);

/** Keys as people press them: ["Mod", "Shift", "F"] is Ctrl+Shift+F, or Cmd+Shift+F on a Mac. */
const SHORTCUTS: { keys: string[]; or?: string[]; does: string }[] = [
  { keys: ['Mod', 'P'], or: ['Mod', 'K'], does: 'Open a file or run a command' },
  { keys: ['Mod', 'S'], does: 'Save the file' },
  { keys: ['Mod', 'B'], does: 'Show or hide the sidebar' },
  { keys: ['Mod', 'Shift', 'F'], does: 'Search the project' },
  { keys: ['Mod', 'Shift', 'E'], does: 'Show the files' },
  { keys: ['Enter'], does: 'Send the message' },
  { keys: ['Shift', 'Enter'], does: 'Start a new line' },
  { keys: ['Enter'], or: ['Esc'], does: 'Allow or deny when the agent asks' },
];

function Keys({ keys, mod }: { keys: string[]; mod: string }) {
  return (
    <>
      {keys.map((key, i) => (
        <span key={i}>
          {i > 0 ? ' + ' : ''}
          <kbd>{key === 'Mod' ? mod : key}</kbd>
        </span>
      ))}
    </>
  );
}

export function HelpDialog() {
  const mod = isApple() ? 'Cmd' : 'Ctrl';
  const touch = support.value.touch;
  const close = (): void => void (ui.dialog.value = null);

  return (
    <Dialog title="Help" onClose={close} width={640} tall>
      <div class="set-help">
        <section>
          <h3>What this is</h3>
          <p>
            <strong>{APP_NAME}</strong> is a coding agent that runs in this browser tab. Open a project, say what you want, and it reads the files, edits them and checks its work.
          </p>
          <p>There is no account and no server of ours. The page talks straight to the model provider you choose.</p>
        </section>

        <section>
          <h3>How it keeps going on free models</h3>
          <p>It starts at once on free models that need no key. When one hits its limit, the app moves to the next free one by itself.</p>
          <p>If every model is resting, it waits, shows a countdown and carries on where it stopped. Nothing is lost.</p>
          <p>Free keys from more providers give it more models to switch between. A model on this computer has no provider limit at all.</p>
          <div>
            <button type="button" class="chat-link" onClick={() => openSettings('models')}>
              <Icon name="key" size={15} />
              Add free keys in Settings
            </button>
          </div>
        </section>

        <section>
          <h3>The three modes</h3>
          <dl class="set-deflist keys">
            <dt>Ask</dt>
            <dd>{MODE_HINTS.ask}. You see each edit and each command first.</dd>
            <dt>Auto</dt>
            <dd>{MODE_HINTS.auto}. Every change can still be undone.</dd>
            <dt>Plan</dt>
            <dd>{MODE_HINTS.plan}. Nothing is changed.</dd>
          </dl>
        </section>

        <section>
          <h3>Commands</h3>
          <p>Type a slash at the start of a message. Type @ to mention a file.</p>
          <dl class="set-deflist">
            {COMMANDS.map((command) => (
              <Fragment key={command.name}>
                <dt>/{command.name}</dt>
                <dd>{command.about}.</dd>
              </Fragment>
            ))}
          </dl>
        </section>

        <section>
          <h3>Keyboard shortcuts</h3>
          {touch ? <p>These work when a keyboard is connected. On a touch screen, Enter starts a new line and the arrow button sends.</p> : null}
          <dl class="set-deflist keys">
            {SHORTCUTS.map((shortcut, i) => (
              <Fragment key={i}>
                <dt>
                  <Keys keys={shortcut.keys} mod={mod} />
                  {shortcut.or ? (
                    <>
                      {' or '}
                      <Keys keys={shortcut.or} mod={mod} />
                    </>
                  ) : null}
                </dt>
                <dd>{shortcut.does}</dd>
              </Fragment>
            ))}
          </dl>
        </section>

        <section>
          <h3>Run it on your own computer</h3>
          <ol>
            <li>Download or clone the project.</li>
            <li>Run the bridge on your computer.</li>
            <li>Open the link it prints.</li>
          </ol>
          <p>Self-hosting adds a real shell and reaches the providers that do not answer web pages. The steps are in the project's readme.</p>
          <div>
            <a class="chat-link" href={APP_REPO} target="_blank" rel="noopener noreferrer">
              <Icon name="code" size={15} />
              Source code and self-host guide
              <Icon name="external" size={13} />
            </a>
          </div>
        </section>

        <section>
          <h3>Privacy</h3>
          <p>Your keys, chats and browser projects stay in this browser. Your code goes only to the provider you choose.</p>
          <p>Free hosts may log prompts or use them for training. Keep secrets out of a project you open here.</p>
        </section>

        <div class="set-help-foot">
          <Credit />
          <p class="set-small">Not affiliated with Anthropic.</p>
        </div>
      </div>
    </Dialog>
  );
}
