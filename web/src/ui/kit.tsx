/** Small shared building blocks: Dialog (a sheet on phones), Menu, Toasts. Used by every part of the UI. */
import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Icon } from './icons';
import type { IconName } from './icons';
import { actions, ui } from '../state/store';
import './kit.css';

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

/**
 * A modal dialog. Centered on wide screens, a sheet rising from the bottom on phones.
 * Keeps focus inside, closes on Escape and on a tap outside, and gives focus back when it closes.
 */
export function Dialog(props: {
  title: string;
  onClose: () => void;
  children: ComponentChildren;
  /** buttons at the bottom */
  footer?: ComponentChildren;
  width?: number;
  /** fills the phone screen instead of sizing to its content */
  tall?: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const titleId = useRef(`dlg-${Math.random().toString(36).slice(2, 9)}`).current;

  useLayoutEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const el = box.current;
    const first = el?.querySelector<HTMLElement>('[data-autofocus]') ?? el?.querySelector<HTMLElement>(FOCUSABLE);
    (first ?? el)?.focus({ preventScroll: true });
    return () => before?.focus?.({ preventScroll: true });
  }, []);

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      props.onClose();
      return;
    }
    if (e.key !== 'Tab' || !box.current) return;
    const items = [...box.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((n) => n.offsetParent !== null);
    if (!items.length) return;
    const first = items[0]!;
    const last = items[items.length - 1]!;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  return (
    <div class="dlg-scrim" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <div
        ref={box}
        class={`dlg${props.tall ? ' tall' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        style={props.width ? { '--dlg-w': `${props.width}px` } : undefined}
        onKeyDown={onKey}
      >
        <header class="dlg-head">
          <h2 id={titleId}>{props.title}</h2>
          <button class="icon-btn" aria-label="Close" onClick={props.onClose}>
            <Icon name="close" />
          </button>
        </header>
        <div class="dlg-body scroll">{props.children}</div>
        {props.footer ? <footer class="dlg-foot">{props.footer}</footer> : null}
      </div>
    </div>
  );
}

export interface MenuItem {
  id: string;
  label: string;
  icon?: IconName;
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  checked?: boolean;
}

/** A button that opens a small list of choices under itself. */
export function Menu(props: {
  label: string;
  items: MenuItem[];
  onSelect: (id: string) => void;
  children: ComponentChildren;
  align?: 'left' | 'right';
  class?: string;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('pointerdown', away, true);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('pointerdown', away, true);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);

  return (
    <div class={`menu${props.class ? ` ${props.class}` : ''}`} ref={root}>
      <button class="menu-trigger" aria-haspopup="menu" aria-expanded={open} aria-label={props.label} onClick={() => setOpen(!open)}>
        {props.children}
      </button>
      {open ? (
        <div class={`menu-list ${props.align === 'right' ? 'right' : 'left'}`} role="menu">
          {props.items.map((it) => (
            <button
              key={it.id}
              role="menuitem"
              class={`menu-item${it.danger ? ' danger' : ''}`}
              disabled={it.disabled}
              onClick={() => {
                setOpen(false);
                props.onSelect(it.id);
              }}
            >
              {it.icon ? <Icon name={it.icon} size={16} /> : <span class="menu-gap" />}
              <span class="menu-label">{it.label}</span>
              {it.checked ? <Icon name="check" size={16} /> : it.hint ? <span class="menu-hint">{it.hint}</span> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** Short messages at the edge of the screen. Mounted once by the app shell. */
export function Toasts() {
  const list = ui.toasts.value;
  if (!list.length) return null;
  return (
    <div class="toasts" role="status" aria-live="polite">
      {list.map((t) => (
        <div key={t.id} class={`toast ${t.level}`}>
          <Icon name={t.level === 'info' ? 'info' : 'warn'} size={16} />
          <span>{t.text}</span>
          <button class="icon-btn" aria-label="Dismiss" onClick={() => actions.dismissToast(t.id)}>
            <Icon name="close" size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}

/** A thin determinate bar, e.g. the context meter. `value` and `max` in any unit. */
export function Meter(props: { value: number; max: number; label: string; warnAt?: number }) {
  const ratio = props.max > 0 ? Math.min(1, props.value / props.max) : 0;
  const level = ratio >= 0.95 ? 'full' : ratio >= (props.warnAt ?? 0.8) ? 'high' : 'ok';
  return (
    <div class={`meter ${level}`} role="meter" aria-label={props.label} aria-valuemin={0} aria-valuemax={props.max} aria-valuenow={Math.round(props.value)}>
      <i style={{ width: `${(ratio * 100).toFixed(1)}%` }} />
    </div>
  );
}
