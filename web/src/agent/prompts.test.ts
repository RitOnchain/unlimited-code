import { describe, expect, test } from 'vitest';
import { APP_NAME, APP_TAGLINE } from '../contracts';
import { estimateTokens } from '../engine';
import { BASE_PROMPT, INIT_PROMPT, PLAN_PROMPT, SUMMARY_INSTRUCTION, SUMMARY_SYSTEM, TEXT_TOOLS_PROMPT, buildSystem, projectSection, type SystemInput } from './prompts';
import { TOOL_NAMES } from './tools';

const project = { name: 'demo', kind: 'browser' as const, caps: { write: true, shell: false, watch: false }, listing: ['src/', 'index.html'], more: 0 };
const input = (over: Partial<SystemInput> = {}): SystemInput => ({ mode: 'ask', textTools: false, project, notes: [], pinned: [], todos: [], ...over });

/**
 * Names that must never appear: the same prompt goes to whichever provider answers. The first one is taken from
 * the tagline, the one place in the code where that product is named.
 */
const rival = /(\w+) Code alternative/.exec(APP_TAGLINE)?.[1] ?? 'none';
const NAMES = new RegExp(`\\b(${rival}|anthropic|openai|chatgpt|gpt|gemini|google|llama|meta|mistral|qwen|deepseek|grok|cursor|copilot|kilo|groq|openrouter)\\b`, 'i');

describe('the system prompt', () => {
  test('is short', () => {
    expect(estimateTokens(BASE_PROMPT)).toBeLessThan(700);
    expect(estimateTokens(BASE_PROMPT) + estimateTokens(PLAN_PROMPT) + estimateTokens(TEXT_TOOLS_PROMPT)).toBeLessThan(700);
  });

  test('names the agent by the product name and no company or model', () => {
    expect(BASE_PROMPT.startsWith(`You are ${APP_NAME}, a coding agent.`)).toBe(true);
    expect(rival.length).toBeGreaterThan(3);
    expect(`made by ${rival}`).toMatch(NAMES);
    for (const text of [BASE_PROMPT, PLAN_PROMPT, TEXT_TOOLS_PROMPT, INIT_PROMPT, SUMMARY_SYSTEM, SUMMARY_INSTRUCTION]) {
      expect(text).not.toMatch(NAMES);
    }
    // The date is left out on purpose: it would change the prompt every day and break provider caching.
    expect(buildSystem(input()).text).not.toMatch(/\b20\d\d\b/);
  });

  test('says each thing the agent has to do', () => {
    for (const rule of [
      'Work step by step',
      'Read a file with read_file before you edit it',
      'Make the smallest change that solves the task',
      'Copy old_string exactly from the read_file output, without the line number and tab',
      'call check_page and fix every error it reports',
      'For a task with 3 or more steps, keep a todo list with todo_write',
      'Never invent file contents, command output or results',
      'answer briefly in plain language: what you changed and in which files',
      'If the request is truly unclear, ask one short question and stop',
    ]) {
      expect(BASE_PROMPT).toContain(rule);
    }
    // It only names tools that exist.
    for (const word of BASE_PROMPT.match(/\b[a-z]+_[a-z]+\b/g) ?? []) {
      if (['old_string', 'in_progress'].includes(word)) continue;
      expect(TOOL_NAMES, word).toContain(word);
    }
  });

  test('the plan and text-tool blocks are separate and only there when needed', () => {
    const plain = buildSystem(input()).text;
    expect(plain).not.toContain('# Plan mode');
    expect(plain).not.toContain('# Calling tools');
    const plan = buildSystem(input({ mode: 'plan' })).text;
    expect(plan).toContain('# Plan mode');
    expect(plan).toContain('Do not change anything');
    expect(plan).toContain('numbered plan');
    const text = buildSystem(input({ textTools: true })).text;
    expect(text).toContain('# Calling tools');
    // The format itself comes from the engine, through the chat client. It is not repeated here.
    expect(text).not.toContain('<tool_call>');
    expect(text).not.toContain('JSON Schema');
  });

  test('describes the project and what it can do', () => {
    const browser = projectSection(project);
    expect(browser).toBe(
      "# Project\nName: demo\nKind: a project kept in the user's browser\nThere is no shell: you cannot run commands, install packages or start a server. Test web pages with check_page and scripts with run_script.\nTop of the project folder:\nsrc/\nindex.html",
    );
    const bridge = projectSection({ ...project, kind: 'bridge', caps: { write: true, shell: true, watch: true }, listing: ['a.txt'], more: 12 });
    expect(bridge).toContain("Kind: a folder on the user's computer");
    expect(bridge).toContain('A shell is available through the bash tool.');
    expect(bridge).toContain('(and 12 more: use list_dir)');
    const readOnly = projectSection({ ...project, kind: 'github', caps: { write: false, shell: false, watch: false }, listing: [] });
    expect(readOnly).toContain('This project is read-only.');
    expect(readOnly).toContain('The project folder is empty.');
  });

  test('puts the parts in a fixed order, the todo list last, and counts each part', () => {
    const sys = buildSystem(
      input({
        notes: [{ path: 'AGENTS.md', text: 'Use tabs.' }],
        pinned: [{ path: 'src/a.js', text: 'const a = 1;', cut: false }, { path: 'src/b.js', text: 'const b = 2;', cut: true }],
        todos: [{ text: 'Read', status: 'done' }, { text: 'Fix', status: 'in_progress' }, { text: 'Test', status: 'pending' }],
      }),
    );
    const order = ['You are ', '# Project', '# Project notes', '# Pinned files', '<file path="src/a.js">', '<file path="src/b.js" cut="true">', '# Todo list'].map((mark) => sys.text.indexOf(mark));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(sys.text.endsWith('[x] Read\n[>] Fix\n[ ] Test')).toBe(true);
    expect(sys.text).toContain('From AGENTS.md:\nUse tabs.');
    expect(sys.text).toContain('<file path="src/a.js">\nconst a = 1;\n</file>');
    expect(sys.text).toContain('too long to show in full: use read_file for the rest');

    expect(sys.pinnedFiles.map((f) => f.path)).toEqual(['src/a.js', 'src/b.js']);
    expect(sys.pinned).toBe(sys.pinnedFiles[0]!.tokens + sys.pinnedFiles[1]!.tokens);
    expect(sys.notes).toBeGreaterThan(0);
    // The three counts cover the whole text, within the rounding of one token per part.
    const whole = estimateTokens(sys.text);
    expect(sys.system + sys.notes + sys.pinned).toBeGreaterThanOrEqual(whole - 12);
    expect(sys.system + sys.notes + sys.pinned).toBeLessThanOrEqual(whole + 12);

    const bare = buildSystem(input());
    expect(bare.notes).toBe(0);
    expect(bare.pinned).toBe(0);
    expect(bare.text).not.toContain('# Todo list');
    expect(bare.text).not.toContain('# Pinned files');
  });

  test('the same input gives the same text, so a provider can cache it', () => {
    const a = buildSystem(input({ todos: [{ text: 'x', status: 'pending' }] })).text;
    const b = buildSystem(input({ todos: [{ text: 'x', status: 'pending' }] })).text;
    expect(a).toBe(b);
  });
});
