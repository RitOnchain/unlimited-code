/**
 * The system prompt.
 *
 * It is written for small free models: short sentences, one rule per line, tool names spelled out. The fixed part
 * stays under 700 tokens so there is room left on providers with a small budget. Nothing here names a model or a
 * company, because the same prompt is sent to whichever provider answers.
 */
import { APP_NAME } from '../contracts';
import type { PermissionMode, Todo, WorkspaceCaps, WorkspaceKind, WsPath } from '../contracts';
import { estimateTokens } from '../engine';
import { todoLines } from './tools/todo_write';

export const BASE_PROMPT = `You are ${APP_NAME}, a coding agent. You work inside the user's project: you read, write and check its files with tools, and you finish the task yourself.

# How to work
- Work step by step. Look at the project with the tools before you answer or change anything.
- Never invent file contents, command output or results. If you do not know, read the file or run the check.
- Read a file with read_file before you edit it.
- Make the smallest change that solves the task. Do not rewrite, reformat or rename things you were not asked to change.
- To change part of a file use edit_file. Copy old_string exactly from the read_file output, without the line number and tab at the start of each line. Include enough lines that it matches one place only.
- To create a file, or replace a whole file, use write_file with the complete content. Never write placeholders such as "rest of the code here".
- Paths are relative to the project folder, like src/app.js.
- After you change a web page (its HTML, CSS or scripts), call check_page and fix every error it reports.
- For a task with 3 or more steps, keep a todo list with todo_write. Mark one item in_progress, and mark it done as soon as it is finished.
- When a tool returns an error, read it: it says what to do next. Do not send the same call again unchanged.
- Keep going until the task is done. Do not stop to ask for permission to continue.

# How to answer
- When you are done, answer briefly in plain language: what you changed and in which files. No long recap.
- Do not paste whole files into your answer. The user can see the changes.
- If the request is truly unclear, ask one short question and stop. Otherwise choose the sensible reading and do it.`;

export const PLAN_PROMPT = `# Plan mode
Plan mode is on. Do not change anything. You only have tools that read.
Investigate the project first. Then answer with a numbered plan: for each step, the file and the change you would make. Mention anything you are unsure about. The user will switch plan mode off when they want you to carry it out.`;

/**
 * For a model that has no function calling of its own. The format itself is described by the engine's section,
 * which the chat client adds at the end of the system message under "# Tools"; this only says how to behave.
 */
export const TEXT_TOOLS_PROMPT = `# Calling tools
You call a tool by writing a tool call block in your reply. The exact format is under "Tools" at the end of these instructions.
To act, write the block. Do not only say what you are going to do, and do not put the block inside a code fence.`;

const KIND_WORDS: Record<WorkspaceKind, string> = {
  local: 'a folder on the user\'s computer',
  browser: 'a project kept in the user\'s browser',
  github: 'a copy of a GitHub repository, kept in the user\'s browser',
  bridge: 'a folder on the user\'s computer',
};

export interface ProjectInfo {
  name: string;
  kind: WorkspaceKind;
  caps: WorkspaceCaps;
  /** top-level entries, folders ending with "/" */
  listing: string[];
  /** entries left out of `listing` */
  more: number;
}

export function projectSection(p: ProjectInfo): string {
  const lines = [`# Project`, `Name: ${p.name}`, `Kind: ${KIND_WORDS[p.kind]}`];
  if (!p.caps.write) lines.push('This project is read-only. You cannot change its files: explain what you would change instead.');
  lines.push(
    p.caps.shell
      ? 'A shell is available through the bash tool.'
      : 'There is no shell: you cannot run commands, install packages or start a server. Test web pages with check_page and scripts with run_script.',
  );
  if (p.listing.length === 0) lines.push('The project folder is empty.');
  else {
    lines.push('Top of the project folder:');
    lines.push(...p.listing);
    if (p.more > 0) lines.push(`(and ${p.more} more: use list_dir)`);
  }
  return lines.join('\n');
}

export interface NoteFile {
  path: WsPath;
  text: string;
}

export function notesSection(notes: NoteFile[]): string {
  if (notes.length === 0) return '';
  const blocks = notes.map((n) => `From ${n.path}:\n${n.text.trim()}`);
  return `# Project notes\nThe project keeps these instructions for coding agents. Follow them.\n\n${blocks.join('\n\n')}`;
}

export interface PinnedFile {
  path: WsPath;
  text: string;
  /** the file did not fit and was cut */
  cut: boolean;
}

export function pinnedBlock(f: PinnedFile): string {
  const note = f.cut ? ' (too long to show in full: use read_file for the rest)' : '';
  return `<file path="${f.path}"${note ? ' cut="true"' : ''}>\n${f.text}\n</file>${note ? `\n${note.trim()}` : ''}`;
}

export const PINNED_INTRO =
  '# Pinned files\nThe user pinned these files. This is their current content, so you do not need to read them again before editing.';

export function todoSection(todos: Todo[]): string {
  if (todos.length === 0) return '';
  return `# Todo list\nYour current todo list ([x] done, [>] in progress, [ ] pending). Update it with todo_write.\n${todoLines(todos)}`;
}

export interface SystemInput {
  mode: PermissionMode;
  /** the route has no function calling: tool calls are written in the reply */
  textTools: boolean;
  project: ProjectInfo;
  notes: NoteFile[];
  pinned: PinnedFile[];
  todos: Todo[];
}

export interface SystemPrompt {
  text: string;
  /** estimated tokens of the instructions and the project description */
  system: number;
  notes: number;
  pinned: number;
  pinnedFiles: { path: WsPath; tokens: number }[];
}

/**
 * Builds the system message. The order runs from what never changes to what changes most (the todo list last), so
 * a provider that caches by prefix keeps as much as it can.
 */
export function buildSystem(input: SystemInput): SystemPrompt {
  const fixed: string[] = [BASE_PROMPT];
  if (input.mode === 'plan') fixed.push(PLAN_PROMPT);
  if (input.textTools) fixed.push(TEXT_TOOLS_PROMPT);
  fixed.push(projectSection(input.project));

  const notes = notesSection(input.notes);
  const blocks = input.pinned.map((f) => ({ path: f.path, text: pinnedBlock(f) }));
  const todos = todoSection(input.todos);

  const parts = [...fixed];
  if (notes) parts.push(notes);
  if (blocks.length > 0) parts.push(PINNED_INTRO, ...blocks.map((b) => b.text));
  if (todos) parts.push(todos);

  const pinnedFiles = blocks.map((b) => ({ path: b.path, tokens: estimateTokens(b.text) }));
  const system =
    fixed.reduce((sum, s) => sum + estimateTokens(s), 0) + (blocks.length > 0 ? estimateTokens(PINNED_INTRO) : 0) + (todos ? estimateTokens(todos) : 0);
  return {
    text: parts.join('\n\n'),
    system,
    notes: notes ? estimateTokens(notes) : 0,
    pinned: pinnedFiles.reduce((sum, f) => sum + f.tokens, 0),
    pinnedFiles,
  };
}

/** Asks the model to write the project notes file. Sent as the user's message by /init. */
export const INIT_PROMPT = `Explore this project and write an AGENTS.md file at the top of the project folder. It is a short guide for coding agents who work here later.

Steps:
1. Look at the project: list the folder, and read the README, the package or build files, and a few main source files.
2. Write AGENTS.md with write_file. If one exists already, read it first and improve it instead of starting over.

Put in it only what you found in the files:
- what the project is, in one or two sentences
- how it is laid out: the main folders and files and what each is for
- how to run, build and test it, with the exact commands when the project has them
- the conventions the code follows: language, style, naming

Keep it under 60 lines. Do not guess: leave out anything you could not confirm.`;

export const SUMMARY_SYSTEM =
  'You are a coding agent in the middle of a task. Your memory of the conversation is about to be cleared, and the summary you write now is all you will have. Reply with the summary only.';

export const SUMMARY_INSTRUCTION =
  'Summarize the conversation so far for yourself: the user\'s goal, decisions made, files changed and why, what is left to do. Be specific. No preamble.';

export const SUMMARY_HEAD = '[Summary of the earlier conversation]';
export const SUMMARY_ACK = 'Understood. I will continue from this summary.';
