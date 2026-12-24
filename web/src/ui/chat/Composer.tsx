/** Where the message is written: a growing text box, the @ file picker, slash commands, mode and model. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { actions, draft, files, route, settings, support, ui } from '../../state/store';
import { Icon } from '../icons';
import { MODE_HINTS, filterCommands, findCommand } from './commands';
import type { SlashCommand } from './commands';
import { detectTrigger, fuzzyFilter, insertAt, insertCommand, insertFile, markMatches, parseCommand } from './composerLogic';
import type { FileHit } from './composerLogic';
import { ConfirmDialog, Segmented } from './controls';
import { useId } from './hooks';
import { busy, composerFocus, contextOpen, filePaths, lastUserId, routeLabel, routeNames } from './state';
import './base.css';
import './composer.css';

const MODES = (['ask', 'auto', 'plan'] as const).map((value) => ({ value, label: value.charAt(0).toUpperCase() + value.slice(1), hint: MODE_HINTS[value] }));

const MAX_LINES = 8;

/** A match in the file list: folders, then the file name, with the typed letters in bold in both. */
function PickPath({ hit }: { hit: FileHit }) {
  const cut = hit.path.lastIndexOf('/') + 1;
  const marked = (from: number, to: number) =>
    markMatches(hit.path.slice(from, to), hit.positions.filter((p) => p >= from && p < to).map((p) => p - from)).map((part, k) => (part.hit ? <b key={k}>{part.text}</b> : part.text));
  return (
    <span class="chat-pick-path" title={hit.path}>
      {cut > 0 ? <span class="chat-pick-dir">{marked(0, cut)}</span> : null}
      <span class="chat-pick-base">{marked(cut, hit.path.length)}</span>
    </span>
  );
}

export function Composer() {
  const text = draft.value;
  const working = busy.value;
  const touch = support.value.touch;
  const mode = settings.value.mode;
  const pinned = settings.value.pinned;
  const paths = filePaths.value;
  const focusTick = composerFocus.value;

  const area = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId('chat-picker');
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [hint, setHint] = useState<{ text: string; n: number } | null>(null);
  const [asking, setAsking] = useState<null | 'clear' | 'undo'>(null);
  /** where to put the caret once the new text is in the box */
  const nextCaret = useRef<number | null>(null);

  const trigger = useMemo(() => detectTrigger(text, caret), [text, caret]);
  const triggerKey = trigger ? `${trigger.kind}:${trigger.start}:${trigger.query}` : null;
  const fileHits: FileHit[] = useMemo(() => (trigger?.kind === 'file' ? fuzzyFilter(paths, trigger.query, 40) : []), [trigger?.kind, trigger?.query, paths]);
  const commandHits: SlashCommand[] = useMemo(() => (trigger?.kind === 'command' ? filterCommands(trigger.query) : []), [trigger?.kind, trigger?.query]);
  const count = trigger?.kind === 'file' ? fileHits.length : commandHits.length;
  const open = trigger !== null && dismissed !== triggerKey && (count > 0 || trigger.kind === 'file');
  const at = count ? Math.min(active, count - 1) : 0;

  const say = (words: string): void => setHint((h) => ({ text: words, n: (h?.n ?? 0) + 1 }));

  useEffect(() => {
    if (!hint) return;
    const timer = setTimeout(() => setHint(null), 2800);
    return () => clearTimeout(timer);
  }, [hint?.n]);

  // a new set of matches starts from the top
  useEffect(() => setActive(0), [triggerKey]);

  // keep the active row in view while moving with the arrow keys
  useEffect(() => {
    if (open) list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [at, open]);

  // grow with the text, from one line to eight, then scroll inside
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = 'auto';
    const style = getComputedStyle(el);
    const line = Number.parseFloat(style.lineHeight) || 20;
    const pad = Number.parseFloat(style.paddingTop) + Number.parseFloat(style.paddingBottom);
    const max = line * MAX_LINES + pad;
    el.style.height = `${Math.min(el.scrollHeight, max)}px`;
    el.style.overflowY = el.scrollHeight > max + 1 ? 'auto' : 'hidden';
    if (nextCaret.current !== null) {
      el.setSelectionRange(nextCaret.current, nextCaret.current);
      setCaret(nextCaret.current);
      nextCaret.current = null;
    }
  }, [text]);

  // another part of the app filled the box (a suggestion, a file's "mention" action): take the focus, caret at the end
  useEffect(() => {
    if (focusTick === 0) return;
    const el = area.current;
    if (!el) return;
    el.focus();
    const end = el.value.length;
    el.setSelectionRange(end, end);
    setCaret(end);
  }, [focusTick]);

  const apply = (edit: { text: string; caret: number }): void => {
    nextCaret.current = edit.caret;
    draft.value = edit.text;
    area.current?.focus();
  };

  const runCommand = (name: string, args: string): void => {
    const command = findCommand(name);
    if (!command) return;
    if (command.needsIdle && busy.peek()) {
      say('The agent is working. Stop it first.');
      return;
    }
    draft.value = '';
    switch (name) {
      case 'help':
        ui.dialog.value = 'help';
        break;
      case 'model':
        ui.dialog.value = 'models';
        break;
      case 'context':
        contextOpen.value = true;
        break;
      case 'plan':
      case 'ask':
      case 'auto':
        actions.setMode(name);
        say(`${name.charAt(0).toUpperCase()}${name.slice(1)} mode. ${MODE_HINTS[name]}.`);
        break;
      case 'compact':
        void actions.compact(args || undefined);
        break;
      case 'clear':
        setAsking('clear');
        break;
      case 'undo':
        if (lastUserId.peek()) setAsking('undo');
        else say('There is nothing to undo yet.');
        break;
      default:
        // the agent handles this one itself
        void actions.send(args ? `/${name} ${args}` : `/${name}`);
    }
  };

  const submit = (): void => {
    const value = draft.peek().trim();
    if (!value) return;
    const typed = parseCommand(value);
    if (typed && findCommand(typed.name)) {
      runCommand(typed.name, typed.args);
      return;
    }
    if (busy.peek()) {
      say('The agent is working. Stop it to send this.');
      return;
    }
    draft.value = '';
    if (touch) area.current?.blur();
    void actions.send(value);
  };

  const choose = (index: number, complete = false): void => {
    if (!trigger) return;
    if (trigger.kind === 'file') {
      const hit = fileHits[index];
      if (hit) apply(insertFile(text, trigger, hit.path));
      return;
    }
    const command = commandHits[index];
    if (!command) return;
    if (complete || command.hint) apply(insertCommand(text, trigger, command.name));
    else runCommand(command.name, '');
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.isComposing) return;
    if (open) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setDismissed(triggerKey);
        return;
      }
      if (count > 0) {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          setActive((at + (e.key === 'ArrowDown' ? 1 : count - 1)) % count);
          return;
        }
        if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !touch)) {
          // the list used this key: it must not also answer a permission request further up
          e.preventDefault();
          e.stopPropagation();
          choose(at, e.key === 'Tab');
          return;
        }
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && (!touch || e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      submit();
    }
  };

  const syncCaret = (): void => {
    const el = area.current;
    if (el) setCaret(el.selectionStart);
  };

  const modelName = routeLabel(pinned);
  const answering = routeNames(route.value);
  const canSend = text.trim() !== '';

  return (
    <div class="chat-composer">
      {hint ? (
        <div class="chat-hint" role="status" key={hint.n}>
          {hint.text}
        </div>
      ) : null}

      {open ? (
        <div class="chat-picker scroll" ref={list} id={listId} role="listbox" aria-label={trigger.kind === 'file' ? 'Files' : 'Commands'}>
          {trigger.kind === 'file' && count === 0 ? <div class="chat-picker-none">{files.value.length ? 'No file matches.' : 'This project has no files yet.'}</div> : null}
          {trigger.kind === 'file'
            ? fileHits.map((hit, i) => (
                <div
                  key={hit.path}
                  id={`${listId}-${i}`}
                  class="chat-pick"
                  role="option"
                  aria-selected={i === at}
                  onPointerDown={(e) => e.preventDefault()}
                  onPointerMove={() => i !== at && setActive(i)}
                  onClick={() => choose(i)}
                >
                  <Icon name="file" size={14} />
                  <PickPath hit={hit} />
                </div>
              ))
            : commandHits.map((command, i) => (
                <div
                  key={command.name}
                  id={`${listId}-${i}`}
                  class="chat-pick"
                  role="option"
                  aria-selected={i === at}
                  onPointerDown={(e) => e.preventDefault()}
                  onPointerMove={() => i !== at && setActive(i)}
                  onClick={() => choose(i)}
                >
                  <span class="chat-pick-cmd">
                    /{command.name}
                    {command.hint ? <i> {command.hint}</i> : null}
                  </span>
                  <span class="chat-pick-about">{command.about}</span>
                </div>
              ))}
        </div>
      ) : null}

      <div class="chat-composer-box">
        <div class="chat-composer-top">
          <textarea
            ref={area}
            class="chat-composer-input"
            rows={1}
            value={text}
            placeholder={working ? 'Type your next message' : 'Ask or describe a change'}
            aria-label="Message"
            aria-autocomplete="list"
            aria-haspopup="listbox"
            aria-controls={open ? listId : undefined}
            aria-activedescendant={open && count ? `${listId}-${at}` : undefined}
            enterkeyhint={touch ? 'enter' : 'send'}
            autocapitalize="sentences"
            spellcheck
            onInput={(e) => {
              draft.value = e.currentTarget.value;
              setCaret(e.currentTarget.selectionStart);
            }}
            onKeyDown={onKeyDown}
            onKeyUp={syncCaret}
            onClick={syncCaret}
            onSelect={syncCaret}
          />
          {working ? (
            <button type="button" class="chat-send stop" aria-label="Stop" title="Stop" onClick={() => actions.stop()}>
              <Icon name="stop" size={16} />
            </button>
          ) : (
            <button type="button" class="chat-send" aria-label="Send" title={touch ? 'Send' : 'Send (Enter)'} disabled={!canSend} onClick={submit}>
              <Icon name="send" size={18} />
            </button>
          )}
        </div>
        <div class="chat-composer-tools">
          <Segmented
            class="chat-mode"
            label="Mode"
            value={mode}
            options={MODES}
            onChange={(value) => {
              actions.setMode(value);
              say(`${MODE_HINTS[value]}.`);
            }}
          />
          <button
            type="button"
            class="chat-model"
            title={modelName ? `Model: ${modelName}` : answering ? `Model: Auto. Now using ${answering.model}` : 'Model: Auto'}
            aria-label={`Model: ${modelName ?? 'Auto'}. Change model`}
            onClick={() => (ui.dialog.value = 'models')}
          >
            <Icon name="bolt" size={14} />
            <span>{modelName ?? 'Auto'}</span>
            <Icon name="chevron-down" size={12} />
          </button>
          <button type="button" class="chat-at" aria-label="Mention a file" title="Mention a file" onClick={() => apply(insertAt(text, area.current?.selectionStart ?? text.length))}>
            <Icon name="at" size={16} />
          </button>
        </div>
      </div>

      {asking === 'clear' ? (
        <ConfirmDialog
          title="Clear this conversation?"
          confirmLabel="Clear"
          danger
          onCancel={() => setAsking(null)}
          onConfirm={() => {
            setAsking(null);
            void actions.clearConversation();
          }}
        >
          <p>The agent forgets everything said here. This cannot be undone.</p>
          <p>Your files stay as they are.</p>
        </ConfirmDialog>
      ) : null}
      {asking === 'undo' ? (
        <ConfirmDialog
          title="Undo the last turn?"
          confirmLabel="Undo"
          danger
          onCancel={() => setAsking(null)}
          onConfirm={() => {
            setAsking(null);
            const id = lastUserId.peek();
            if (id) void actions.rewind(id);
          }}
        >
          <p>This removes your last message and everything after it.</p>
          <p>Files the agent changed since then go back to how they were.</p>
        </ConfirmDialog>
      ) : null}
    </div>
  );
}
