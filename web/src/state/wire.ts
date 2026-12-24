/**
 * Connects the real modules to the store. This is the only file that knows all of them:
 * providers (the hub), workspace, runtime and agent on one side, the signals and actions of store.ts on the other.
 */
import type { Settings } from '../contracts';
import { createHub } from '../providers';
import { createRuntime } from '../runtime';
import { bridgeProxy, connectBridge, eraseAll, isLocalSupported, isPersistent, readBridgeToken } from '../workspace';
import * as agent from './agent';
import { app, attempt, dismissToast, toast } from './app';
import * as files from './files';
import * as preview from './preview';
import * as providers from './providers';
import { applyTheme, loadSettings, readSettings, saveSettings, watchSystemTheme } from './settings';
import * as s from './store';

/** how long the first paint waits for the last project to reopen before showing the welcome screen instead */
const RESUME_WAIT_MS = 1200;

/** localStorage, or a stand-in that forgets, for browsers that refuse storage to this page. */
function safeStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  try {
    const probe = 'uc.probe';
    localStorage.setItem(probe, '1');
    localStorage.removeItem(probe);
    return localStorage;
  } catch {
    const memory = new Map<string, string>();
    return {
      getItem: (key) => memory.get(key) ?? null,
      setItem: (key, value) => void memory.set(key, value),
      removeItem: (key) => void memory.delete(key),
    };
  }
}

const servedLocally = (): boolean => ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) || location.hostname.endsWith('.localhost');

function updateSettings(patch: Partial<Settings>): void {
  const before = s.settings.value;
  const next = readSettings({ ...before, ...patch });
  s.settings.value = next;
  saveSettings();
  if (next.theme !== before.theme) applyTheme();
  if (next.disabledProviders !== before.disabledProviders || next.customProviders !== before.customProviders) {
    providers.configureHub();
    providers.syncProviders();
  }
  agent.applySettingsToAgent();
}

async function eraseEverything(): Promise<void> {
  await attempt('Not everything could be erased.', async () => {
    await files.closeWorkspace();
    app.hub?.eraseAll();
    providers.forgetTests();
    await eraseAll();
    try {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith('uc.')) localStorage.removeItem(key);
      }
    } catch {
      // storage is blocked, so there was nothing of ours in it
    }
    s.settings.value = readSettings(null);
    applyTheme();
    providers.configureHub();
    providers.syncProviders();
    s.recents.value = [];
    s.sessions.value = [];
    s.ui.dialog.value = null;
    toast('Everything this page kept in this browser was erased.', 'info');
  });
}

/** When the page was opened from the self-host bridge, the project is the folder the bridge serves. */
async function openFromBridge(token: string): Promise<void> {
  const origin = location.origin;
  app.bridge = { origin, token };
  await attempt('The bridge on this computer did not answer.', async () => {
    const ws = await connectBridge(origin, token);
    if (ws.info.caps.proxy) app.hub?.setBridgeProxy(bridgeProxy(origin, token), ws.info.proxyHosts);
    await files.useWorkspace(ws);
  });
}

export async function wire(): Promise<void> {
  s.support.value = { localFolders: isLocalSupported(), touch: matchMedia('(pointer: coarse)').matches };
  await loadSettings();
  watchSystemTheme();

  const hub = createHub({ storage: safeStorage(), getSettings: () => s.settings.value });
  app.hub = hub;
  app.runtime = createRuntime();
  hub.onChange(providers.syncProviders);
  providers.configureHub();
  providers.syncProviders();
  // refreshes old model lists in the background; the page does not wait for it.
  // Only a page served from this computer looks for local models by itself: from a public page the browser
  // would greet every visitor with a "reach your local network" question.
  void hub.start({ local: servedLocally() });

  files.hooks.opened = agent.openConversation;
  files.hooks.closing = async () => agent.closeConversation();

  s.wireActions({
    openLocalFolder: files.openLocalFolder,
    newProject: files.newProject,
    importGitHub: files.importGitHub,
    importFiles: files.importFiles,
    openRecent: files.openRecent,
    forgetRecent: files.forgetRecent,
    closeWorkspace: files.closeWorkspace,
    exportZip: files.exportZip,
    refreshFiles: () => files.refreshFiles(true),

    openFile: files.openFile,
    closeTab: files.closeTab,
    editTab: files.editTab,
    saveTab: files.saveTab,
    createFile: files.createFile,
    createFolder: files.createFolder,
    renamePath: files.renamePath,
    deletePath: files.deletePath,
    search: files.search,

    send: agent.send,
    stop: agent.stop,
    resolvePermission: agent.resolvePermission,
    setMode: agent.setMode,
    setModel: agent.setModel,
    newSession: agent.newSession,
    openSession: agent.openSession,
    deleteSession: agent.deleteSession,
    rewind: agent.rewind,
    compact: agent.compact,
    clearConversation: agent.clearConversation,
    pinFile: agent.pinFile,
    unpinFile: agent.unpinFile,
    revertChange: agent.revertChange,
    revertAllChanges: agent.revertAllChanges,

    setKey: providers.setKey,
    clearKey: providers.clearKey,
    setProviderEnabled: providers.setProviderEnabled,
    testProvider: providers.testProvider,
    refreshModels: providers.refreshModels,
    addCustomProvider: providers.addCustomProvider,
    removeCustomProvider: providers.removeCustomProvider,

    runPreview: preview.runPreview,
    closePreview: preview.closePreview,
    previewMessage: preview.previewMessage,
    clearConsole: preview.clearConsole,

    updateSettings,
    toast,
    dismissToast,
    eraseEverything,
  });

  window.addEventListener('pagehide', () => {
    hub.flush();
    void files.saveAllTabs();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    agent.clearDoneMark();
    // a folder on disk may have been changed by another program while this tab was in the background
    if (app.ws?.kind === 'local' && !app.agent?.busy()) void files.refreshFiles(true);
    providers.syncProviders();
  });
  window.addEventListener('beforeunload', (event) => {
    // leaving in the middle of a turn loses the step that is running
    if (app.agent?.busy()) event.preventDefault();
  });

  await files.loadRecents();

  const token = readBridgeToken();
  if (token) {
    await openFromBridge(token);
  } else {
    // show the project at once when it reopens quickly; otherwise show the welcome screen and switch when it is ready
    const resumed = files.resumeLast();
    await Promise.race([resumed, new Promise((done) => setTimeout(done, RESUME_WAIT_MS))]);
  }

  void isPersistent().then((kept) => {
    if (!kept) toast('This browser is not letting the page save anything (a private window?). Export your project as a zip before you close the tab.', 'warn');
  });
}
