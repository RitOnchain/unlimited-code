/** The provider part of the store: which providers and models there are, keys, tests, and endpoints the user adds. */
import { customProvider } from '../providers';
import { app, attempt, toast } from './app';
import { saveSettings } from './settings';
import * as s from './store';

/** results of "Test" presses, kept for as long as the page is open */
const tests = new Map<string, { ok: boolean; text: string; time: number }>();

let syncQueued = false;

/** Copies the hub's view into the store. Many changes in one tick make one update. */
export function syncProviders(): void {
  if (syncQueued) return;
  syncQueued = true;
  queueMicrotask(() => {
    syncQueued = false;
    const hub = app.hub;
    if (!hub) return;
    s.providers.value = hub.providers().map((p) => {
      const test = tests.get(p.def.id);
      return test ? { ...p, test } : p;
    });
    s.routes.value = hub.routes().filter((r) => r.ready);
  });
}

/** Hands the hub the parts of the settings it obeys. */
export function configureHub(): void {
  const hub = app.hub;
  if (!hub) return;
  hub.setEnabled(s.settings.value.disabledProviders);
  hub.setCustom(s.settings.value.customProviders);
}

export async function setKey(providerId: string, key: string): Promise<void> {
  const hub = app.hub;
  if (!hub) return;
  const ok = await attempt('', () => hub.setKey(providerId, key));
  if (!ok) return;
  tests.delete(providerId);
  syncProviders();
  // a new key usually unlocks a longer model list
  void hub.refreshModels(providerId);
}

export async function clearKey(providerId: string): Promise<void> {
  app.hub?.clearKey(providerId);
  tests.delete(providerId);
  syncProviders();
}

export function setProviderEnabled(providerId: string, on: boolean): void {
  const now = s.settings.value.disabledProviders.filter((id) => id !== providerId);
  if (!on) now.push(providerId);
  s.settings.value = { ...s.settings.value, disabledProviders: now };
  saveSettings();
  configureHub();
  syncProviders();
}

export async function testProvider(providerId: string): Promise<void> {
  const hub = app.hub;
  if (!hub) return;
  let result: { ok: boolean; text: string };
  try {
    result = await hub.test(providerId);
  } catch {
    result = { ok: false, text: 'The test could not be run.' };
  }
  tests.set(providerId, { ...result, time: Date.now() });
  syncProviders();
}

export async function refreshModels(providerId: string): Promise<void> {
  const hub = app.hub;
  if (!hub) return;
  const result = await hub.refreshModels(providerId);
  if (!result.ok) toast(result.text, 'warn');
  syncProviders();
}

export async function addCustomProvider(input: { name: string; baseUrl: string; key?: string; model: string }): Promise<void> {
  const hub = app.hub;
  if (!hub) return;
  const taken = hub.providers().map((p) => p.def.id);
  const def = customProvider({ name: input.name, baseUrl: input.baseUrl, model: input.model }, taken);
  if (!def) {
    toast('That address cannot be used. It must start with https://, or http:// for a server on this computer.', 'error');
    return;
  }
  s.settings.value = { ...s.settings.value, customProviders: [...s.settings.value.customProviders, def] };
  saveSettings();
  configureHub();
  const key = input.key?.trim();
  if (key) await attempt('', () => hub.setKey(def.id, key));
  syncProviders();
  void hub.refreshModels(def.id);
}

export function removeCustomProvider(providerId: string): void {
  s.settings.value = {
    ...s.settings.value,
    customProviders: s.settings.value.customProviders.filter((p) => p.id !== providerId),
    pinned: s.settings.value.pinned?.startsWith(`${providerId}::`) ? null : s.settings.value.pinned,
  };
  saveSettings();
  app.hub?.clearKey(providerId);
  tests.delete(providerId);
  configureHub();
  syncProviders();
}

export function forgetTests(): void {
  tests.clear();
}
