/**
 * The tools the agent offers a model. The set is small on purpose: every extra tool is one more thing a weak model
 * can pick wrongly.
 */
import type { PermissionMode, ToolKind, ToolSpec, Workspace } from '../../contracts';
import { bash } from './bash';
import { checkPage } from './check_page';
import { deleteFile } from './delete_file';
import { editFile } from './edit_file';
import { glob } from './glob';
import { grep } from './grep';
import { listDir } from './list_dir';
import { moveFile } from './move_file';
import { readFile } from './read_file';
import { runScript } from './run_script';
import { todoWrite } from './todo_write';
import type { Tool } from './types';
import { writeFile } from './write_file';

export const TOOLS: readonly Tool[] = [readFile, writeFile, editFile, listDir, glob, grep, deleteFile, moveFile, todoWrite, checkPage, runScript, bash];

/** For the help screen. */
export const TOOL_LIST: readonly { name: string; kind: ToolKind; description: string }[] = TOOLS.map((t) => ({
  name: t.spec.name,
  kind: t.kind,
  description: t.spec.description,
}));

export const TOOL_NAMES: readonly string[] = TOOLS.map((t) => t.spec.name);

const squash = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Names models use for these tools, learned from other products. Keys are lower case without separators. */
const ALIASES = new Map<string, string>(Object.entries({
  read: 'read_file',
  cat: 'read_file',
  view: 'read_file',
  viewfile: 'read_file',
  openfile: 'read_file',
  getfile: 'read_file',
  readfilecontent: 'read_file',
  write: 'write_file',
  create: 'write_file',
  createfile: 'write_file',
  writetofile: 'write_file',
  savefile: 'write_file',
  newfile: 'write_file',
  edit: 'edit_file',
  strreplace: 'edit_file',
  strreplaceeditor: 'edit_file',
  strreplacebasededittool: 'edit_file',
  replaceinfile: 'edit_file',
  searchreplace: 'edit_file',
  searchandreplace: 'edit_file',
  applydiff: 'edit_file',
  updatefile: 'edit_file',
  modifyfile: 'edit_file',
  patchfile: 'edit_file',
  ls: 'list_dir',
  list: 'list_dir',
  listfiles: 'list_dir',
  listdirectory: 'list_dir',
  listfolder: 'list_dir',
  dir: 'list_dir',
  find: 'glob',
  findfiles: 'glob',
  filesearch: 'glob',
  globfilesearch: 'glob',
  search: 'grep',
  searchfiles: 'grep',
  grepsearch: 'grep',
  codesearch: 'grep',
  searchcode: 'grep',
  findinfiles: 'grep',
  ripgrep: 'grep',
  rg: 'grep',
  delete: 'delete_file',
  remove: 'delete_file',
  removefile: 'delete_file',
  rm: 'delete_file',
  move: 'move_file',
  rename: 'move_file',
  renamefile: 'move_file',
  mv: 'move_file',
  todo: 'todo_write',
  todos: 'todo_write',
  todowrite: 'todo_write',
  updatetodos: 'todo_write',
  updatetodolist: 'todo_write',
  writetodos: 'todo_write',
  plan: 'todo_write',
  check: 'check_page',
  preview: 'check_page',
  previewpage: 'check_page',
  openpage: 'check_page',
  testpage: 'check_page',
  runjs: 'run_script',
  runfile: 'run_script',
  executescript: 'run_script',
  node: 'run_script',
  shell: 'bash',
  sh: 'bash',
  terminal: 'bash',
  exec: 'bash',
  execute: 'bash',
  executecommand: 'bash',
  runcommand: 'bash',
  runterminalcmd: 'bash',
  runshellcommand: 'bash',
  command: 'bash',
}));

const BY_NAME = new Map<string, Tool>(TOOLS.map((t) => [squash(t.spec.name), t]));

/**
 * The tool a model meant. Accepts the exact name, a different spelling of it (`readFile`, `functions.read_file`),
 * and the names other products give the same tool.
 */
export function findTool(name: string): Tool | undefined {
  // "functions.read_file" and "default_api:read_file": some hosts put a namespace in front.
  const bare = name.trim().replace(/^.*[.:/]/, '');
  const key = squash(bare);
  const direct = BY_NAME.get(key);
  if (direct) return direct;
  // A Map, not a plain object: a model can send any name, "constructor" included.
  const alias = ALIASES.get(key);
  return alias ? BY_NAME.get(squash(alias)) : undefined;
}

/** The tools a model is offered: those this project supports, and in plan mode only the ones that change nothing. */
export function toolsFor(ws: Pick<Workspace, 'caps' | 'exec'>, mode: PermissionMode): Tool[] {
  return TOOLS.filter((t) => (t.available ? t.available(ws) : true) && (mode !== 'plan' || t.kind === 'read' || t.kind === 'meta'));
}

export const specsOf = (tools: readonly Tool[]): ToolSpec[] => tools.map((t) => t.spec);

export type { Args, Param, ReadWorkspace, Tool, ToolContext, ToolEffect, ToolFiles, ToolOutcome } from './types';
