/** State that belongs to the chat and settings screens only, and a few values worked out from the store. */
import { computed, signal } from '@preact/signals';
import type { RouteRef } from '../../contracts';
import { agentStatus, files, providers, routes, transcript, ui } from '../../state/store';

/** The context panel has no slot in the store's dialog list, so the chat panel opens it itself. */
export const contextOpen = signal(false);

export type SettingsSection = 'models' | 'agent' | 'context' | 'appearance' | 'privacy' | 'about';
export type ProviderFilterId = 'all' | 'ready' | 'needs-key' | 'selfhost' | 'local';

/** Which part of Settings to show when it opens. null means the start: the list on a phone, Models on a desktop. */
export const settingsSection = signal<SettingsSection | null>(null);
/** The quick filter of the provider list; set before opening Settings to land on the right providers. */
export const providerFilter = signal<ProviderFilterId>('all');

export function openSettings(section: SettingsSection | null = null, filter: ProviderFilterId = 'all'): void {
  settingsSection.value = section;
  providerFilter.value = filter;
  ui.dialog.value = 'settings';
}

export const busy = computed(() => agentStatus.value !== 'idle');
export const hasItems = computed(() => transcript.value.length > 0);

/** The id of the newest message the user sent, for "Undo last turn". */
export const lastUserId = computed(() => {
  const items = transcript.value;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.kind === 'user') return item.id;
  }
  return null;
});

export const filePaths = computed(() => files.value.map((f) => f.path));
export const fileSet = computed(() => new Set(filePaths.value));

/** The names to show for a route: "Groq" and "GPT-OSS 120B" instead of ids. Falls back to the ids. */
export function routeNames(ref: RouteRef | null | undefined): { provider: string; model: string } | null {
  if (!ref) return null;
  const known = routes.value.find((r) => r.provider === ref.provider && r.model === ref.model);
  if (known) return { provider: known.providerName, model: known.modelName };
  const view = providers.value.find((p) => p.def.id === ref.provider);
  const model = view?.def.models.find((m) => m.id === ref.model);
  return { provider: view?.def.name ?? ref.provider, model: model?.name ?? ref.model };
}

/** The name of a pinned route for the model chip, or null when the key is not one we know. */
export function routeLabel(key: string | null): string | null {
  if (!key) return null;
  const known = routes.value.find((r) => r.key === key);
  if (known) return known.modelName;
  const cut = key.indexOf('::');
  return cut < 0 ? key : key.slice(cut + 2);
}

/** Bumped to ask the composer to take the focus, e.g. after a suggestion filled it. */
export const composerFocus = signal(0);
