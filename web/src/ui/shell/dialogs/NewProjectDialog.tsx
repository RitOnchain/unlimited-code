/** Starts a project that lives in the browser: a name and a starting point. */
import { useId, useState } from 'preact/hooks';
import { actions, support, ui, workspace } from '../../../state/store';
import { Icon } from '../../icons';
import type { IconName } from '../../icons';
import { Dialog } from '../../kit';
import './dialogs.css';

const TEMPLATES: { id: 'web' | 'blank' | 'node' | 'python'; name: string; text: string; icon: IconName }[] = [
  { id: 'web', name: 'Web page', text: 'HTML, CSS and JavaScript. Shows in the live preview.', icon: 'globe' },
  { id: 'blank', name: 'Blank', text: 'An empty project. Tell the agent what to build.', icon: 'file' },
  { id: 'node', name: 'Node', text: 'A JavaScript project with a package.json.', icon: 'terminal' },
  { id: 'python', name: 'Python', text: 'A Python script to build on.', icon: 'code' },
];

export function NewProjectDialog() {
  const [name, setName] = useState('my-project');
  const [template, setTemplate] = useState<(typeof TEMPLATES)[number]['id']>('web');
  const [busy, setBusy] = useState(false);
  const formId = useId();
  const close = (): void => {
    if (!busy) ui.dialog.value = null;
  };
  const clean = name.trim();

  const submit = async (event: Event): Promise<void> => {
    event.preventDefault();
    if (!clean || busy) return;
    const before = workspace.peek()?.id;
    setBusy(true);
    await actions.newProject(clean, template);
    setBusy(false);
    // the store opens the new project when it worked; if it did not, it has said why
    const now = workspace.peek();
    if (now && now.id !== before && ui.dialog.peek() === 'new-project') ui.dialog.value = null;
  };

  return (
    <Dialog
      title="Start a new project"
      onClose={close}
      width={520}
      footer={
        <>
          <button class="btn ghost" type="button" onClick={close} disabled={busy}>
            Cancel
          </button>
          <button class="btn primary" type="submit" form={formId} disabled={busy || !clean}>
            {busy ? <i class="shell-spin" /> : null}
            {busy ? 'Creating' : 'Create project'}
          </button>
        </>
      }
    >
      <form id={formId} class="shell-form" onSubmit={(event) => void submit(event)}>
        <label class="shell-field">
          <span class="shell-label">Name</span>
          <input
            class="input"
            // on a phone the keyboard would cover the choices below, so the field waits for a tap there
            data-autofocus={support.value.touch ? undefined : true}
            value={name}
            maxLength={60}
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
            onFocus={(event) => (event.currentTarget as HTMLInputElement).select()}
            onInput={(event) => setName((event.currentTarget as HTMLInputElement).value)}
          />
        </label>

        <fieldset class="shell-templates">
          <legend class="shell-label">Start from</legend>
          {TEMPLATES.map((item) => (
            <label key={item.id} class={`shell-template${template === item.id ? ' is-on' : ''}`}>
              <input type="radio" name="template" class="sr-only" value={item.id} checked={template === item.id} onChange={() => setTemplate(item.id)} />
              <Icon name={item.icon} size={20} />
              <span class="shell-template-text">
                <strong>{item.name}</strong>
                <span>{item.text}</span>
              </span>
              <Icon name="check" size={16} class="shell-template-check" />
            </label>
          ))}
        </fieldset>
        <p class="shell-hint">The project is kept in this browser. You can download it as a .zip at any time.</p>
      </form>
    </Dialog>
  );
}
