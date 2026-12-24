/** The slash commands the composer offers, and the words for the three modes. Shared with Settings and Help. */
import type { PermissionMode } from '../../contracts';

/** One line for each mode, shown where the mode is chosen. */
export const MODE_HINTS: Record<PermissionMode, string> = {
  ask: 'Ask before each change',
  auto: 'Apply changes without asking',
  plan: 'Read only: make a plan first',
};

export interface SlashCommand {
  name: string;
  /** one line shown in the picker and in Help */
  about: string;
  /** shown after the name when the command takes words after it */
  hint?: string;
  /**
   * ui: handled by the chat panel itself.
   * agent: sent to the agent as a message, which handles it.
   */
  runs: 'ui' | 'agent';
  /** cannot run while the agent is working */
  needsIdle?: boolean;
}

export const COMMANDS: SlashCommand[] = [
  { name: 'help', about: 'Show what this app can do', runs: 'ui' },
  { name: 'clear', about: 'Forget this conversation. Your files stay as they are', runs: 'ui', needsIdle: true },
  { name: 'compact', about: 'Summarize the conversation to free up space', hint: 'what to keep', runs: 'ui', needsIdle: true },
  { name: 'context', about: 'See what fills the context and change its size', runs: 'ui' },
  { name: 'init', about: 'Write project notes the agent reads every time', runs: 'agent', needsIdle: true },
  { name: 'model', about: 'Choose which free model answers', runs: 'ui' },
  { name: 'usage', about: 'Show how much of the free limits is used', runs: 'agent', needsIdle: true },
  { name: 'plan', about: 'Plan mode. Read only: make a plan first', runs: 'ui' },
  { name: 'ask', about: 'Ask mode. Ask before each change', runs: 'ui' },
  { name: 'auto', about: 'Auto mode. Apply changes without asking', runs: 'ui' },
  { name: 'undo', about: 'Undo the last turn and put the files back', runs: 'ui', needsIdle: true },
];

export function findCommand(name: string): SlashCommand | null {
  return COMMANDS.find((c) => c.name === name.toLowerCase()) ?? null;
}

/** Commands whose name starts with what was typed, then the ones that only contain it. */
export function filterCommands(query: string): SlashCommand[] {
  const q = query.toLowerCase();
  if (q === '') return COMMANDS;
  const starts = COMMANDS.filter((c) => c.name.startsWith(q));
  const contains = COMMANDS.filter((c) => !c.name.startsWith(q) && c.name.includes(q));
  return [...starts, ...contains];
}
