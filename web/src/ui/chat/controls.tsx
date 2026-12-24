/** Small form controls and dialog helpers shared by the chat and settings screens. */
import { createPortal } from 'preact';
import type { ComponentChildren } from 'preact';
import { Dialog } from '../kit';
import './base.css';

/** Draws its children at the end of the page, so a dialog opened from inside a panel is never clipped by it. */
export function Portal(props: { children: ComponentChildren }) {
  return createPortal(<>{props.children}</>, document.body);
}

export function Spinner(props: { label?: string }) {
  return <span class="chat-spin" role={props.label ? 'status' : undefined} aria-label={props.label} />;
}

/** An on/off switch. The hit area is the whole 44 px row on touch screens. */
export function Switch(props: { checked: boolean; onChange: (on: boolean) => void; label: string; disabled?: boolean; describedBy?: string }) {
  return (
    <button
      type="button"
      class="chat-switch-hit"
      role="switch"
      aria-checked={props.checked}
      aria-label={props.label}
      aria-describedby={props.describedBy}
      disabled={props.disabled}
      onClick={() => props.onChange(!props.checked)}
    >
      <span class="chat-switch" aria-checked={props.checked} />
    </button>
  );
}

export interface Choice<T extends string | number> {
  value: T;
  label: string;
  /** shown as a tooltip, and read out with the label */
  hint?: string;
}

/** One choice out of a few, as a row of buttons. Arrow keys move the choice, as in a radio group. */
export function Segmented<T extends string | number>(props: { value: T; options: Choice<T>[]; onChange: (value: T) => void; label: string; wide?: boolean; class?: string }) {
  const move = (e: KeyboardEvent, index: number): void => {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = props.options[(index + step + props.options.length) % props.options.length]!;
    props.onChange(next.value);
    const group = (e.currentTarget as HTMLElement).parentElement;
    queueMicrotask(() => group?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus());
  };
  return (
    <div class={`chat-seg${props.wide ? ' wide' : ''}${props.class ? ` ${props.class}` : ''}`} role="radiogroup" aria-label={props.label}>
      {props.options.map((option, index) => (
        <button
          key={option.value}
          type="button"
          class="chat-seg-item"
          role="radio"
          aria-checked={option.value === props.value}
          tabIndex={option.value === props.value ? 0 : -1}
          title={option.hint}
          onClick={() => props.onChange(option.value)}
          onKeyDown={(e) => move(e, index)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** Asks before something that cannot be taken back. Cancel has the focus, so Enter never destroys anything by accident. */
export function ConfirmDialog(props: { title: string; children: ComponentChildren; confirmLabel: string; danger?: boolean; onConfirm: () => void; onCancel: () => void }) {
  return (
    <Portal>
      <Dialog
        title={props.title}
        onClose={props.onCancel}
        width={420}
        footer={
          <>
            <button type="button" class="btn" data-autofocus onClick={props.onCancel}>
              Cancel
            </button>
            <button type="button" class={props.danger ? 'btn danger' : 'btn primary chat-cta'} onClick={props.onConfirm}>
              {props.confirmLabel}
            </button>
          </>
        }
      >
        <div class="chat-confirm">{props.children}</div>
      </Dialog>
    </Portal>
  );
}

/** A file path for a tight row. When it does not fit, the folders are cut short and the file name stays whole. */
export function PathLabel(props: { path: string; class?: string }) {
  const cut = props.path.lastIndexOf('/') + 1;
  return (
    <span class={`chat-path${props.class ? ` ${props.class}` : ''}`} title={props.path}>
      {cut > 0 ? <span class="chat-path-dir">{props.path.slice(0, cut)}</span> : null}
      <span class="chat-path-base">{props.path.slice(cut)}</span>
    </span>
  );
}
