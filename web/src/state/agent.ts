/** The conversation part of the store: the agent of the open project, its events, and the saved conversations. */
import { createAgent } from '../agent';
import type { Agent, AgentDeps, AgentEvent, PermissionDecision, PermissionMode, SessionData, TranscriptItem, Workspace, WsPath } from '../contracts';
import { deleteSession as removeSession, listSessions, loadSession, saveSession, searchWorkspace } from '../workspace';
import { app, attempt, toast } from './app';
import { saveAllTabs } from './files';
import { syncProviders } from './providers';
import { saveSettings } from './settings';
import * as s from './store';

/** A conversation is carried on when the project is reopened this soon after its last message; later, a new one starts. */
const RESUME_WITHIN_MS = 6 * 60 * 60 * 1000;

let off: (() => void) | null = null;
/** the dependencies of the live agent; maxSteps is read from it at the start of every turn */
let deps: AgentDeps | null = null;
let frame = 0;
let latest: TranscriptItem[] | null = null;

function flushTranscript(): void {
  frame = 0;
  if (latest) {
    s.transcript.value = latest;
    latest = null;
  }
}

/** /plan, /ask, /auto and /model change the conversation from inside the agent; keep the settings in step. */
function adoptAgentChoices(agent: Agent): void {
  const now = s.settings.value;
  if (agent.data.mode !== now.mode || agent.data.pinned !== now.pinned) {
    s.settings.value = { ...now, mode: agent.data.mode, pinned: agent.data.pinned };
    saveSettings();
  }
}

function onEvent(agent: Agent, e: AgentEvent): void {
  // an agent that was replaced may still finish a step
  if (app.agent !== agent) return;
  switch (e.type) {
    case 'transcript':
      // the agent sends a fresh list at most every 50 ms; draw it once per frame
      latest = e.items;
      if (frame === 0) frame = requestAnimationFrame(flushTranscript);
      break;
    case 'status':
      s.agentStatus.value = e.status;
      if (e.status !== 'waiting') s.waiting.value = null;
      break;
    case 'route':
      s.route.value = e.route;
      break;
    case 'permission':
      s.permission.value = e.request;
      break;
    case 'wait':
      s.waiting.value = { untilMs: e.untilMs, reason: e.reason };
      break;
    case 'usage':
      syncProviders();
      break;
    case 'todos':
      s.todos.value = e.todos.slice();
      break;
    case 'files_changed':
      s.changes.value = agent.changes();
      break;
    case 'context':
      s.context.value = e.report;
      adoptAgentChoices(agent);
      break;
    case 'turn_end':
      s.changes.value = agent.changes();
      adoptAgentChoices(agent);
      syncProviders();
      if (document.hidden) markDone();
      break;
  }
}

/* ───────── a quiet sign in the tab title when a turn ends while the tab is in the background ───────── */

const DONE_MARK = '● ';
function markDone(): void {
  if (!document.title.startsWith(DONE_MARK)) document.title = DONE_MARK + document.title;
}
export function clearDoneMark(): void {
  if (document.title.startsWith(DONE_MARK)) document.title = document.title.slice(DONE_MARK.length);
}

/* ───────── saving ───────── */

async function persist(data: SessionData): Promise<void> {
  // a conversation nobody has written in is not worth a place in the list
  if (data.messages.length === 0 && data.transcript.length === 0) return;
  await saveSession(data);
  if (app.ws?.id !== data.workspaceId) return;
  const meta = { id: data.id, title: data.title, updated: data.updated };
  const rest = s.sessions.value.filter((m) => m.id !== data.id);
  s.sessions.value = [meta, ...rest];
}

async function refreshSessions(ws: Workspace): Promise<void> {
  try {
    const list = await listSessions(ws.id);
    if (app.ws === ws) s.sessions.value = list;
  } catch {
    // the list is a convenience; the open conversation works without it
  }
}

/* ───────── starting and stopping ───────── */

function resetConversationSignals(): void {
  if (frame !== 0) cancelAnimationFrame(frame);
  frame = 0;
  latest = null;
  s.transcript.value = [];
  s.todos.value = [];
  s.changes.value = [];
  s.context.value = null;
  s.agentStatus.value = 'idle';
  s.permission.value = null;
  s.waiting.value = null;
  s.route.value = null;
  s.sessionId.value = null;
}

function stopAgent(): void {
  const agent = app.agent;
  app.agent = null;
  off?.();
  off = null;
  deps = null;
  agent?.stop();
  resetConversationSignals();
}

function startAgent(ws: Workspace, saved?: SessionData): void {
  const hub = app.hub;
  const runtime = app.runtime;
  if (!hub || !runtime) return;
  stopAgent();
  const set = s.settings.value;
  deps = { workspace: ws, hub, runtime, save: persist, search: searchWorkspace, maxSteps: set.maxSteps, context: { ...set.context } };
  const agent = createAgent(deps, saved);
  app.agent = agent;
  off = agent.on((e) => onEvent(agent, e));
  // the mode and the model are the user's standing choices, not the conversation's
  agent.setMode(set.mode);
  agent.setPinned(set.pinned);

  s.sessionId.value = agent.data.id;
  s.transcript.value = agent.data.transcript.slice();
  s.todos.value = agent.data.todos.slice();
  s.changes.value = agent.changes();
  s.context.value = agent.data.messages.length > 0 ? agent.context() : null;
}

/** Called when a project opens: carries on its latest conversation when that is recent, else starts a new one. */
export async function openConversation(ws: Workspace): Promise<void> {
  let saved: SessionData | null = null;
  try {
    const list = await listSessions(ws.id);
    if (app.ws !== ws) return;
    s.sessions.value = list;
    const newest = list[0];
    if (newest && Date.now() - newest.updated < RESUME_WITHIN_MS) saved = await loadSession(newest.id);
  } catch {
    saved = null;
  }
  if (app.ws !== ws) return;
  startAgent(ws, saved ?? undefined);
}

export function closeConversation(): void {
  stopAgent();
  s.sessions.value = [];
}

/* ───────── actions ───────── */

export async function send(text: string): Promise<void> {
  const agent = app.agent;
  if (!agent) {
    toast('Open a project first, then ask for what you want.', 'info');
    return;
  }
  // the agent reads files from the project, so it must see what is in the editor
  await saveAllTabs();
  await attempt('', () => agent.send(text));
}

export function stop(): void {
  app.agent?.stop();
}

export function resolvePermission(id: string, decision: PermissionDecision): void {
  app.agent?.resolvePermission(id, decision);
}

export function setMode(mode: PermissionMode): void {
  s.settings.value = { ...s.settings.value, mode };
  saveSettings();
  app.agent?.setMode(mode);
}

export function setModel(routeKey: string | null): void {
  s.settings.value = { ...s.settings.value, pinned: routeKey };
  saveSettings();
  app.agent?.setPinned(routeKey);
}

export async function newSession(): Promise<void> {
  const ws = app.ws;
  if (!ws) return;
  startAgent(ws);
  s.ui.pane.value = 'chat';
}

export async function openSession(id: string): Promise<void> {
  const ws = app.ws;
  if (!ws || s.sessionId.value === id) return;
  await attempt('That conversation could not be opened.', async () => {
    const saved = await loadSession(id);
    if (app.ws !== ws) return;
    if (!saved || saved.workspaceId !== ws.id) throw new Error('It is no longer saved in this browser.');
    startAgent(ws, saved);
    s.ui.pane.value = 'chat';
    if (s.ui.dialog.value === 'sessions') s.ui.dialog.value = null;
  });
}

export async function deleteSession(id: string): Promise<void> {
  const ws = app.ws;
  if (!ws) return;
  await attempt('That conversation could not be deleted.', async () => {
    if (s.sessionId.value === id) startAgent(ws);
    await removeSession(id);
    await refreshSessions(ws);
  });
}

export async function rewind(userItemId: string): Promise<void> {
  const agent = app.agent;
  if (!agent) return;
  await attempt('That step could not be undone.', () => agent.rewind(userItemId));
  s.changes.value = agent.changes();
}

export async function compact(focus?: string): Promise<void> {
  const agent = app.agent;
  if (!agent) return;
  await attempt('The conversation could not be made shorter.', () => agent.compact(focus));
}

export async function clearConversation(): Promise<void> {
  const agent = app.agent;
  if (!agent) return;
  await attempt('The conversation could not be cleared.', () => agent.clear());
}

export async function pinFile(path: WsPath): Promise<void> {
  const agent = app.agent;
  if (!agent) return;
  await attempt('That file could not be pinned.', () => agent.pin(path));
  s.context.value = agent.context();
}

export function unpinFile(path: WsPath): void {
  const agent = app.agent;
  if (!agent) return;
  agent.unpin(path);
  s.context.value = agent.context();
}

export async function revertChange(path: WsPath): Promise<void> {
  const agent = app.agent;
  if (!agent) return;
  await attempt(`${path} could not be put back.`, () => agent.revert(path));
  s.changes.value = agent.changes();
}

export async function revertAllChanges(): Promise<void> {
  const agent = app.agent;
  if (!agent) return;
  for (const change of agent.changes()) {
    const ok = await attempt(`${change.path} could not be put back.`, () => agent.revert(change.path));
    if (!ok) break;
  }
  s.changes.value = agent.changes();
}

/** Hands the live agent the settings it obeys. Called whenever they change. */
export function applySettingsToAgent(): void {
  const agent = app.agent;
  const set = s.settings.value;
  if (!agent || !deps) return;
  deps.maxSteps = set.maxSteps;
  agent.setMode(set.mode);
  agent.setPinned(set.pinned);
  agent.setContext({ ...set.context });
  if (agent.data.messages.length > 0) s.context.value = agent.context();
}
