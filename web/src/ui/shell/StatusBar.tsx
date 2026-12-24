/** The thin bar at the bottom of the desktop layout: what the agent is doing, on which model, with how much context. */
import { useEffect, useState } from 'preact/hooks';
import type { AgentStatus } from '../../contracts';
import { agentStatus, changes, context, route, routes, ui, waiting } from '../../state/store';
import { routeKey } from '../../contracts';
import { cursorInfo, focusChat, showingDiff } from '../editor/tabs';
import { languageName } from '../editor/languages';
import { goToChanges } from './nav';
import { dotState } from './TopBar';
import { isPhone } from './viewport';

const WORDS: Record<AgentStatus, string> = {
  idle: 'Idle',
  thinking: 'Thinking',
  streaming: 'Writing',
  tool: 'Running a tool',
  asking: 'Waiting for you',
  waiting: 'Waiting for a free model',
};

/** 21340 -> "21k", 890 -> "890", 1200000 -> "1.2M" */
export function shortCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1).replace(/\.0$/, '')}M`;
  if (value >= 1000) return `${Math.round(value / 1000)}k`;
  return String(Math.max(0, Math.round(value)));
}

/** 42000 -> "42 s", 125000 -> "2 min 5 s" */
export function countdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  if (total < 60) return `${total} s`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes >= 60) return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  return seconds ? `${minutes} min ${seconds} s` : `${minutes} min`;
}

/** Ticks once a second while there is something to count down, and only this text redraws. */
function Countdown({ until }: { until: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [until]);
  return <span class="tabular">{countdown(until - now)}</span>;
}

export function StatusBar() {
  if (isPhone.value) return null;
  const status = agentStatus.value;
  const rest = waiting.value;
  const current = route.value;
  const info = current ? routes.value.find((item) => item.key === routeKey(current)) : undefined;
  const used = context.value;
  const changed = changes.value.length;
  const cursor = showingDiff.value ? null : cursorInfo.value;

  return (
    <footer class="shell-status">
      <button class="shell-status-item" onClick={focusChat} title={rest?.reason ?? 'Go to the chat'}>
        <i class={`shell-dot ${dotState(status)}`} />
        <span>{WORDS[status]}</span>
        {status === 'waiting' && rest ? <Countdown until={rest.untilMs} /> : null}
      </button>
      {current ? (
        <button class="shell-status-item" onClick={() => (ui.dialog.value = 'models')} title="Choose a model">
          <span>{info ? `${info.providerName} · ${info.modelName}` : `${current.provider} · ${current.model}`}</span>
        </button>
      ) : null}
      {used ? (
        <button class="shell-status-item" onClick={() => (ui.dialog.value = 'settings')} title="Context in use, of what the next request may hold. Open the settings">
          <span class="tabular">
            {shortCount(used.used)} / {shortCount(used.budget)}
          </span>
        </button>
      ) : null}
      {changed ? (
        <button class="shell-status-item" onClick={goToChanges} title="Show what the agent changed">
          <span>{changed === 1 ? '1 file changed' : `${changed} files changed`}</span>
        </button>
      ) : null}
      <span class="shell-status-space" />
      {cursor ? (
        <>
          <span class="shell-status-item tabular">
            Ln {cursor.line}, Col {cursor.column}
            {cursor.selected ? ` (${cursor.selected} selected)` : ''}
          </span>
          <span class="shell-status-item">{languageName(cursor.path)}</span>
        </>
      ) : null}
    </footer>
  );
}
