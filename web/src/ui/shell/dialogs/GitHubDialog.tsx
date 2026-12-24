/** Imports a repository from GitHub. Public repos need nothing; a token is asked for only for private ones. */
import { useId, useState } from 'preact/hooks';
import { actions, ui, workspace } from '../../../state/store';
import { Icon } from '../../icons';
import { Dialog } from '../../kit';
import { parseRepo } from './repo';
import './dialogs.css';

/** small public repositories that import in a few seconds */
const EXAMPLES = ['octocat/Spoon-Knife', 'octocat/Hello-World', 'developit/mitt'];

export function GitHubDialog() {
  const [text, setText] = useState('');
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const formId = useId();
  const close = (): void => {
    if (!busy) ui.dialog.value = null;
  };

  const start = async (typed: string): Promise<void> => {
    if (busy) return;
    const repo = parseRepo(typed);
    if (!repo) return setError('Type it as owner/repo, or paste a link to the repo on GitHub.');
    setError('');
    const before = workspace.peek()?.id;
    setBusy(`${repo.owner}/${repo.repo}`);
    await actions.importGitHub(typed.trim(), token.trim() || undefined);
    setBusy(null);
    // the store opens the repo when the import worked; if it did not, it has said why
    const now = workspace.peek();
    if (now && now.id !== before && ui.dialog.peek() === 'github') ui.dialog.value = null;
  };

  return (
    <Dialog
      title="Import from GitHub"
      onClose={close}
      width={520}
      footer={
        <>
          <button class="btn ghost" type="button" onClick={close} disabled={!!busy}>
            Cancel
          </button>
          <button class="btn primary" type="submit" form={formId} disabled={!!busy || !text.trim()}>
            {busy ? <i class="shell-spin" /> : <Icon name="download" size={16} />}
            {busy ? 'Importing' : 'Import'}
          </button>
        </>
      }
    >
      <form
        id={formId}
        class="shell-form"
        onSubmit={(event) => {
          event.preventDefault();
          void start(text);
        }}
      >
        <label class="shell-field">
          <span class="shell-label">Repository</span>
          <input
            class="input"
            data-autofocus
            value={text}
            placeholder="owner/repo or a GitHub link"
            inputMode="url"
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
            disabled={!!busy}
            aria-invalid={error ? true : undefined}
            aria-describedby={`${formId}-note`}
            onInput={(event) => {
              setText((event.currentTarget as HTMLInputElement).value);
              setError('');
            }}
          />
        </label>
        <p id={`${formId}-note`} class={`shell-hint${error ? ' bad' : ''}`} role={error ? 'alert' : undefined}>
          {error || 'Public repos need no account and no token. The files are copied into this browser.'}
        </p>

        {busy ? (
          <div class="shell-progress" role="status">
            <div class="shell-progress-bar" />
            <span>Getting the files of {busy} from GitHub</span>
          </div>
        ) : (
          <div class="shell-examples">
            <span class="shell-label">Try one</span>
            <div class="shell-chips">
              {EXAMPLES.map((example) => (
                <button
                  key={example}
                  type="button"
                  class="shell-chip"
                  onClick={() => {
                    setText(example);
                    void start(example);
                  }}
                >
                  {example}
                </button>
              ))}
            </div>
          </div>
        )}

        <details class="shell-more">
          <summary>Private repo?</summary>
          <label class="shell-field">
            <span class="shell-label">Access token</span>
            <input class="input" type="password" value={token} placeholder="github_pat_..." autocomplete="off" autocapitalize="off" spellcheck={false} disabled={!!busy} onInput={(event) => setToken((event.currentTarget as HTMLInputElement).value)} />
          </label>
          <p class="shell-hint">Make a fine-grained token on GitHub with read access to the repo's contents. It is sent only to GitHub.</p>
        </details>
      </form>
    </Dialog>
  );
}
