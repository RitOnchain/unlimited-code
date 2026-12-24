/** Slash commands. `send()` hands them here instead of to a model. */
import type { ContextReport, PermissionMode, ProviderHub, SessionData } from '../contracts';
import { clip } from './args';

export interface CommandInfo {
  /** without the slash */
  name: string;
  /** what may follow the name, for the composer's menu */
  args?: string;
  description: string;
}

export const COMMANDS: readonly CommandInfo[] = [
  { name: 'help', description: 'Show what you can type' },
  { name: 'clear', description: 'Forget this conversation. Your files stay as they are.' },
  { name: 'compact', args: '[what to keep]', description: 'Summarize the conversation so far to free up room' },
  { name: 'context', description: 'Show what is using the context' },
  { name: 'init', description: 'Explore the project and write AGENTS.md, a guide for the agent' },
  { name: 'model', args: '[name]', description: 'Use the model whose name contains this text. No name: Auto.' },
  { name: 'usage', description: 'Show the requests and tokens used' },
  { name: 'plan', description: 'Plan mode: look and propose, change nothing' },
  { name: 'ask', description: 'Ask mode: ask before every change' },
  { name: 'auto', description: 'Auto mode: change files without asking' },
  { name: 'undo', description: 'Take back the last turn and put its files back' },
];

export interface Command {
  name: string;
  arg: string;
}

/** A message is a command when it is a slash and one word, alone or followed by text. `/src/app.js is broken` is not. */
export function parseCommand(text: string): Command | null {
  const m = /^\/([A-Za-z][A-Za-z-]*)(?:\s+([\s\S]*))?$/.exec(text.trim());
  return m ? { name: m[1]!.toLowerCase(), arg: (m[2] ?? '').trim() } : null;
}

/** What a command may do. The agent implements it. */
export interface CommandHost {
  hub: ProviderHub;
  data: SessionData;
  busy(): boolean;
  say(text: string, level?: 'info' | 'warn' | 'error'): void;
  report(): ContextReport;
  clear(): Promise<void>;
  compact(focus?: string): Promise<void>;
  setMode(mode: PermissionMode): void;
  setPinned(routeKey: string | null): void;
  /** rewinds the last turn; resolves to the number of files put back, or null when there is no turn */
  undo(): Promise<number | null>;
  /** starts a turn: `text` goes to the model, `shown` is what the transcript shows */
  start(text: string, shown: string): Promise<void>;
  /** the prompt of /init */
  initPrompt: string;
}

const n = (value: number): string => Math.round(value).toLocaleString('en-US');

export function helpText(): string {
  const lines = COMMANDS.map((c) => `/${c.name}${c.args ? ` ${c.args}` : ''}  ${c.description}`);
  return ['Commands:', ...lines, 'Write @ and a file path, like @src/app.js, to attach that file to your message.'].join('\n');
}

export function contextText(r: ContextReport): string {
  const share = r.budget > 0 ? Math.round((r.used / r.budget) * 100) : 0;
  const lines = [
    `Context: ${n(r.used)} of ${n(r.budget)} tokens (${share}%).${r.window > 0 ? ` The model's window is ${n(r.window)}.` : ''}`,
    `Instructions and project: ${n(r.system)}`,
    `Tool definitions: ${n(r.tools)}`,
    `Project notes: ${n(r.notes)}`,
    `Pinned files: ${n(r.pinned)}${r.pinnedFiles.length > 0 ? ` (${r.pinnedFiles.map((f) => `${f.path} ${n(f.tokens)}`).join(', ')})` : ''}`,
    `Conversation: ${n(r.messages)}`,
    `Tool results: ${n(r.toolResults)}`,
  ];
  if (r.compactions > 0) lines.push(`Compacted ${r.compactions === 1 ? 'once' : `${r.compactions} times`} so far.`);
  return lines.join('\n');
}

function span(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 90) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} days`;
}

export function usageText(hub: ProviderHub, data: SessionData): string {
  const names = new Map<string, string>();
  for (const r of hub.routes()) if (!names.has(r.provider)) names.set(r.provider, r.providerName);
  const lines = [`This conversation: ${n(data.totals.input)} tokens sent, ${n(data.totals.output)} received.`];
  const rows = hub.usage().filter((u) => u.day > 0 || u.cooldownMs > 0);
  if (rows.length === 0) lines.push('No requests were made to any provider yet.');
  for (const u of rows) {
    const rest = u.cooldownMs > 0 ? ` Resting for ${span(u.cooldownMs)}.` : '';
    lines.push(
      `${names.get(u.provider) ?? u.provider}: ${n(u.minute)} requests in the last minute, ${n(u.hour)} in the last hour, ${n(u.day)} today; ${n(u.tokensDay)} tokens today.${rest}`,
    );
  }
  return lines.join('\n');
}

const MODE_TEXT: Record<PermissionMode, string> = {
  plan: 'Plan mode is on. I will look at the project and propose a plan, and change nothing.',
  ask: 'Ask mode is on. I will ask before every change.',
  auto: 'Auto mode is on. I will change files without asking. Commands still need your yes.',
};

export async function runCommand(host: CommandHost, command: Command): Promise<void> {
  const { name, arg } = command;
  switch (name) {
    case 'help':
      host.say(helpText());
      return;
    case 'clear':
      await host.clear();
      return;
    case 'compact':
      await host.compact(arg === '' ? undefined : arg);
      return;
    case 'context':
      host.say(contextText(host.report()));
      return;
    case 'usage':
      host.say(usageText(host.hub, host.data));
      return;
    case 'plan':
    case 'ask':
    case 'auto':
      host.setMode(name);
      host.say(MODE_TEXT[name]);
      return;
    case 'init':
      if (host.busy()) {
        host.say('Stop the current task first, then use /init.', 'warn');
        return;
      }
      await host.start(host.initPrompt, '/init');
      return;
    case 'undo': {
      const files = await host.undo();
      if (files === null) host.say('There is nothing to undo.');
      else host.say(files === 0 ? 'The last turn was taken back.' : `The last turn was taken back, and ${files === 1 ? '1 file was' : `${files} files were`} put back.`);
      return;
    }
    case 'model': {
      if (arg === '') {
        host.setPinned(null);
        host.say('Model: Auto. The best free model that is available answers.');
        return;
      }
      const routes = host.hub.routes();
      const q = arg.toLowerCase();
      const hit = (r: (typeof routes)[number]): boolean =>
        [r.providerName, r.modelName, r.provider, r.model].some((part) => part.toLowerCase().includes(q));
      const ready = routes.find((r) => r.ready && hit(r));
      if (ready) {
        host.setPinned(ready.key);
        host.say(`Model: ${ready.providerName}: ${ready.modelName}.`);
        return;
      }
      const other = routes.find(hit);
      if (other) {
        host.say(`${other.providerName} needs a key before ${other.modelName} can be used. Add one in Settings.`, 'warn');
        return;
      }
      const some = routes.filter((r) => r.ready).slice(0, 5).map((r) => `${r.providerName}: ${r.modelName}`);
      host.say(`No model matches "${clip(arg, 60)}".${some.length > 0 ? ` Some that are ready: ${some.join('; ')}.` : ''}`, 'warn');
      return;
    }
    default:
      host.say(`There is no command /${clip(name, 30)}.\n${helpText()}`, 'warn');
  }
}
