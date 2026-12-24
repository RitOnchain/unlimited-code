/** How full the context is, always in view: a small ring and "21k / 60k". Opens the context panel. */
import { context, settings } from '../../state/store';
import { contextBar, meterLevel } from './contextMath';
import { formatTokens } from './format';
import { contextOpen } from './state';
import './base.css';
import './context.css';

const RADIUS = 7;
const AROUND = 2 * Math.PI * RADIUS;

export function ContextMeter() {
  const bar = contextBar(context.value);
  const budget = bar.budget || settings.value.context.cap;
  const level = meterLevel(bar.used, budget);
  const ratio = budget > 0 ? Math.min(1, bar.used / budget) : 0;
  const label = `${formatTokens(bar.used)} / ${budget > 0 ? formatTokens(budget) : 'Auto'}`;
  const state = level === 'full' ? 'Nearly full. ' : level === 'warn' ? 'Getting full. ' : '';
  return (
    <button type="button" class={`chat-meter ${level}`} title="Context in use. Tap for details" aria-label={`Context: ${label} tokens. ${state}Open the context panel`} onClick={() => (contextOpen.value = true)}>
      <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true" focusable="false">
        <circle class="chat-meter-track" cx="10" cy="10" r={RADIUS} />
        <circle class="chat-meter-arc" cx="10" cy="10" r={RADIUS} stroke-dasharray={`${(AROUND * ratio).toFixed(2)} ${AROUND.toFixed(2)}`} transform="rotate(-90 10 10)" />
      </svg>
      <span>{label}</span>
    </button>
  );
}
