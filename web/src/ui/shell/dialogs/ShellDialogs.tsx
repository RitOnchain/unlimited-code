/**
 * The shell's own small dialogs: naming a new file or folder, renaming, and the questions asked before anything
 * that cannot be taken back. One is up at a time, chosen by the shellDialog signal.
 *
 * Store actions never throw: when one fails, the store shows the reason itself. So each dialog waits for the
 * action, then looks at the store to see whether it worked, and stays open when it did not.
 */
import type { ComponentChildren } from 'preact';
import { useId, useState } from 'preact/hooks';
import type { WsPath } from '../../../contracts';
import { actions, changes, files, tabs, ui, workspace } from '../../../state/store';
import { showFile } from '../../editor/tabs';
import { Dialog } from '../../kit';
import { basename, checkName, dirname } from '../paths';
import { madeFolders, openFolders, shellDialog, treeCursor } from '../state';
import type { ShellDialog } from '../state';
import { withAncestorsOpen } from '../tree';
import './dialogs.css';

const close = (): void => {
  shellDialog.value = null;
};

/** True when the store showed a new error while `work` ran. For actions whose result the store does not list. */
async function failed(work: () => Promise<void>): Promise<boolean> {
  const before = new Set(ui.toasts.peek().map((toast) => toast.id));
  await work();
  return ui.toasts.peek().some((toast) => toast.level === 'error' && !before.has(toast.id));
}

const exists = (path: WsPath): boolean => files.peek().some((file) => file.path === path || file.path.startsWith(`${path}/`)) || madeFolders.peek().includes(path);

function Confirm(props: { title: string; children: ComponentChildren; action: string; danger?: boolean; run: () => Promise<void> | void; extra?: ComponentChildren }) {
  const [busy, setBusy] = useState(false);
  const go = async (): Promise<void> => {
    setBusy(true);
    await props.run();
    close();
  };
  return (
    <Dialog
      title={props.title}
      onClose={close}
      width={440}
      footer={
        <>
          <button class="btn ghost" onClick={close} disabled={busy}>
            Cancel
          </button>
          {props.extra}
          <button class={`btn ${props.danger ? 'danger' : 'primary'}`} data-autofocus onClick={() => void go()} disabled={busy}>
            {busy ? <i class="shell-spin" /> : null}
            {props.action}
          </button>
        </>
      }
    >
      <div class="shell-confirm">{props.children}</div>
    </Dialog>
  );
}

function NameDialog({ dialog }: { dialog: Extract<NonNullable<ShellDialog>, { kind: 'new-file' | 'new-folder' | 'rename' }> }) {
  const renaming = dialog.kind === 'rename';
  const dir = renaming ? dirname(dialog.path) : dialog.dir;
  const [name, setName] = useState(renaming ? basename(dialog.path) : '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const formId = useId();
  const what = dialog.kind === 'new-folder' || (renaming && dialog.isDir) ? 'folder' : 'file';
  const title = renaming ? `Rename ${what}` : `New ${what}`;

  const submit = async (event: Event): Promise<void> => {
    event.preventDefault();
    const checked = checkName(dir, name);
    if (!checked.ok) return setError(checked.error);
    const path = checked.path;
    if (renaming && path === dialog.path) return close();
    if (exists(path)) return setError('Something with that name is already there. Pick another name.');
    setError('');
    setBusy(true);

    if (dialog.kind === 'new-file') {
      await actions.createFile(path);
      setBusy(false);
      if (!files.peek().some((file) => file.path === path)) return;
      close();
      void showFile(path);
    } else if (dialog.kind === 'new-folder') {
      const bad = await failed(() => actions.createFolder(path));
      setBusy(false);
      if (bad) return;
      // the store lists files only, so the tree keeps a new empty folder itself until something is in it
      madeFolders.value = [...madeFolders.peek(), path];
      openFolders.value = withAncestorsOpen(new Set([...openFolders.peek(), path]), path);
      treeCursor.value = path;
      close();
    } else {
      const from = dialog.path;
      const bad = await failed(() => actions.renamePath(from, path));
      setBusy(false);
      if (bad || files.peek().some((file) => file.path === from)) return;
      if (dialog.isDir) {
        const open = [...openFolders.peek()].map((item) => (item === from || item.startsWith(`${from}/`) ? path + item.slice(from.length) : item));
        openFolders.value = new Set(open);
        madeFolders.value = madeFolders.peek().map((item) => (item === from || item.startsWith(`${from}/`) ? path + item.slice(from.length) : item));
      }
      treeCursor.value = path;
      close();
    }
  };

  const selectStem = (input: HTMLInputElement | null): void => {
    // renaming usually keeps the extension: start with only the name part selected
    if (!input || !renaming || input.dataset.ready) return;
    input.dataset.ready = '1';
    const dot = name.lastIndexOf('.');
    input.setSelectionRange(0, dot > 0 ? dot : name.length);
  };

  return (
    <Dialog
      title={title}
      onClose={close}
      width={440}
      footer={
        <>
          <button class="btn ghost" type="button" onClick={close} disabled={busy}>
            Cancel
          </button>
          <button class="btn primary" type="submit" form={formId} disabled={busy || !name.trim()}>
            {busy ? <i class="shell-spin" /> : null}
            {renaming ? 'Rename' : 'Create'}
          </button>
        </>
      }
    >
      <form id={formId} class="shell-form" onSubmit={(event) => void submit(event)}>
        <label class="shell-field">
          <span class="shell-label">Name</span>
          <input
            ref={selectStem}
            class="input"
            data-autofocus
            value={name}
            placeholder={what === 'folder' ? 'components' : 'notes.md'}
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
            aria-invalid={error ? true : undefined}
            aria-describedby={`${formId}-hint`}
            onInput={(event) => {
              setName((event.currentTarget as HTMLInputElement).value);
              setError('');
            }}
          />
        </label>
        <p id={`${formId}-hint`} class={`shell-hint${error ? ' bad' : ''}`} role={error ? 'alert' : undefined}>
          {error || (dir ? `It goes in ${dir}/. Add folders with a slash, like lib/${what === 'folder' ? 'util' : 'util.js'}.` : `It goes at the top of the project. Add folders with a slash, like lib/${what === 'folder' ? 'util' : 'util.js'}.`)}
        </p>
      </form>
    </Dialog>
  );
}

export function ShellDialogs() {
  const dialog = shellDialog.value;
  if (!dialog) return null;

  switch (dialog.kind) {
    case 'new-file':
    case 'new-folder':
    case 'rename':
      return <NameDialog key={`${dialog.kind}:${dialog.kind === 'rename' ? dialog.path : dialog.dir}`} dialog={dialog} />;

    case 'delete': {
      const name = basename(dialog.path);
      const inside = dialog.isDir ? files.value.filter((file) => file.path.startsWith(`${dialog.path}/`)).length : 0;
      return (
        <Confirm
          title={dialog.isDir ? 'Delete this folder?' : 'Delete this file?'}
          action="Delete"
          danger
          run={async () => {
            await actions.deletePath(dialog.path);
            madeFolders.value = madeFolders.peek().filter((item) => item !== dialog.path && !item.startsWith(`${dialog.path}/`));
          }}
        >
          <p>
            <strong>{name}</strong>
            {dialog.isDir ? (inside ? ` and the ${inside === 1 ? 'file' : `${inside} files`} in it will be deleted.` : ' will be deleted.') : ' will be deleted.'}
          </p>
          <p>This cannot be undone.</p>
        </Confirm>
      );
    }

    case 'undo-all': {
      const count = changes.value.length;
      return (
        <Confirm title="Undo all changes?" action="Undo all" danger run={() => actions.revertAllChanges()}>
          <p>{count === 1 ? 'The file' : `All ${count} files`} the agent changed in this chat will go back to how they were before. Files it made are removed.</p>
          <p>This cannot be undone.</p>
        </Confirm>
      );
    }

    case 'close-tab': {
      const name = basename(dialog.path);
      return (
        <Confirm
          title="Close without saving?"
          action="Save and close"
          run={async () => {
            await actions.saveTab(dialog.path);
            const tab = tabs.peek().find((item) => item.path === dialog.path);
            if (tab && tab.content === tab.saved) actions.closeTab(dialog.path);
          }}
          extra={
            <button
              class="btn danger"
              onClick={() => {
                actions.closeTab(dialog.path);
                close();
              }}
            >
              Discard
            </button>
          }
        >
          <p>
            <strong>{name}</strong> has edits that are not saved.
          </p>
        </Confirm>
      );
    }

    case 'close-project': {
      const unsaved = tabs.value.filter((tab) => tab.content !== tab.saved).length;
      return (
        <Confirm title="Close the project?" action="Close without saving" danger run={() => actions.closeWorkspace()}>
          <p>{unsaved === 1 ? 'One open file has edits' : `${unsaved} open files have edits`} that are not saved. Closing the project discards them.</p>
        </Confirm>
      );
    }

    case 'open-dropped':
      return (
        <Confirm title="Open it as a new project?" action="Open" run={dialog.open}>
          <p>
            <strong>{dialog.label}</strong> will open as a project of its own.
          </p>
          <p>{workspace.value ? `${workspace.value.name} is closed first. Its saved files stay as they are.` : ''}</p>
        </Confirm>
      );

    case 'forget-recent':
      return (
        <Confirm title="Delete this project?" action="Delete" danger run={() => actions.forgetRecent(dialog.id)}>
          <p>
            <strong>{dialog.name}</strong> is kept in this browser only. Removing it from the list deletes its files.
          </p>
          <p>This cannot be undone. To keep a copy, open the project and download it as a .zip first.</p>
        </Confirm>
      );
  }
}
