/** The choices that set how much context is used. Shared by the context panel and by Settings. */
import { actions, settings } from '../../state/store';
import { CONTEXT_SIZES, COMPACT_MAX, COMPACT_MIN, COMPACT_STEP, patchContext } from './contextMath';
import { Segmented, Switch } from './controls';
import { formatTokens, percent } from './format';
import { useId } from './hooks';
import type { ContextOptions } from '../../contracts';
import './base.css';
import './context.css';

const SIZE_CHOICES = CONTEXT_SIZES.map((s) => ({ value: s.cap, label: s.label, hint: s.cap === 0 ? 'Fit the model that answers' : `${formatTokens(s.cap)} tokens at most` }));

export function ContextControls() {
  const options = settings.value.context;
  const rangeId = useId('chat-compact');
  const noteId = useId('chat-compact-note');
  const set = (patch: Partial<ContextOptions>): void => actions.updateSettings({ context: patchContext(options, patch) });
  const custom = !CONTEXT_SIZES.some((s) => s.cap === options.cap);

  return (
    <div class="chat-ctx-controls">
      <div class="chat-ctx-field">
        <div class="chat-row-title">Context size</div>
        <Segmented class="chat-ctx-sizes" label="Context size" value={options.cap} options={SIZE_CHOICES} onChange={(cap) => set({ cap })} />
        <p class="chat-row-note">
          {custom ? `Now set to ${formatTokens(options.cap)} tokens. ` : options.cap === 0 ? 'Auto fits the model that is answering, up to 60k tokens. ' : ''}
          A bigger size remembers more, but replies are slower and free limits run out sooner.
        </p>
      </div>

      <div class="chat-row">
        <div class="chat-row-text">
          <div class="chat-row-title">Auto-compact</div>
          <div class="chat-row-note" id={noteId}>
            Summarize the older part of the conversation when the context fills up.
          </div>
        </div>
        <Switch label="Auto-compact" describedBy={noteId} checked={options.autoCompact} onChange={(autoCompact) => set({ autoCompact })} />
      </div>

      <div class={`chat-ctx-field${options.autoCompact ? '' : ' off'}`}>
        <div class="chat-ctx-range-head">
          <label class="chat-row-title" for={rangeId}>
            Compact at
          </label>
          <output for={rangeId}>{percent(options.compactAt)} full</output>
        </div>
        <input
          id={rangeId}
          class="chat-range"
          type="range"
          min={COMPACT_MIN * 100}
          max={COMPACT_MAX * 100}
          step={COMPACT_STEP * 100}
          value={Math.round(options.compactAt * 100)}
          disabled={!options.autoCompact}
          aria-valuetext={`${percent(options.compactAt)} full`}
          onInput={(e) => set({ compactAt: Number(e.currentTarget.value) / 100 })}
        />
        <div class="chat-ctx-range-ends" aria-hidden="true">
          <span>50%</span>
          <span>95%</span>
        </div>
      </div>
    </div>
  );
}
