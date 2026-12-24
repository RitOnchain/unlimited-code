import type { Todo } from '../../contracts';
import { clip } from '../args';
import { defineTool } from './define';
import { fail, plural } from './util';

const MAX_TODOS = 40;
const MAX_TEXT = 200;

const STATUS = new Map<string, Todo['status']>(Object.entries({
  pending: 'pending',
  todo: 'pending',
  open: 'pending',
  notstarted: 'pending',
  waiting: 'pending',
  inprogress: 'in_progress',
  doing: 'in_progress',
  active: 'in_progress',
  started: 'in_progress',
  current: 'in_progress',
  working: 'in_progress',
  done: 'done',
  completed: 'done',
  complete: 'done',
  finished: 'done',
  closed: 'done',
} satisfies Record<string, Todo['status']>));

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Reads one item in whatever shape the model used: a plain sentence, or an object with its own names for the fields. */
export function readTodo(item: unknown): Todo | null {
  if (typeof item === 'string') {
    const text = item.trim();
    return text === '' ? null : { text: clip(text, MAX_TEXT), status: 'pending' };
  }
  if (!isObject(item)) return null;
  const raw = item.text ?? item.content ?? item.title ?? item.task ?? item.description ?? item.name ?? item.todo;
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  let status: Todo['status'] = 'pending';
  if (typeof item.status === 'string') status = STATUS.get(item.status.toLowerCase().replace(/[^a-z]/g, '')) ?? 'pending';
  else if (item.done === true || item.completed === true) status = 'done';
  return { text: clip(raw.trim(), MAX_TEXT), status };
}

export function todoLines(todos: Todo[]): string {
  return todos.map((t) => `${t.status === 'done' ? '[x]' : t.status === 'in_progress' ? '[>]' : '[ ]'} ${t.text}`).join('\n');
}

export const todoWrite = defineTool({
  name: 'todo_write',
  description:
    'Save your todo list for this task. Send the whole list every time: it replaces the old one. Use it for tasks with 3 or more steps. Mark one item in_progress while you work on it and done as soon as it is finished.',
  kind: 'meta',
  params: [
    {
      name: 'todos',
      type: 'array',
      required: true,
      description: 'The whole list, in order',
      aliases: ['items', 'tasks', 'list', 'todo_list', 'todo'],
      items: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'What to do, in a few words' },
          status: { type: 'string', enum: ['pending', 'in_progress', 'done'] },
        },
        required: ['text', 'status'],
      },
    },
  ],
  example: '{"todos": [{"text": "Read the page", "status": "done"}, {"text": "Fix the button", "status": "in_progress"}]}',
  title: () => 'Update the todo list',

  async run(args, ctx) {
    const list = Array.isArray(args.todos) ? args.todos : [];
    const todos: Todo[] = [];
    let skipped = 0;
    for (const item of list) {
      const todo = readTodo(item);
      if (todo) todos.push(todo);
      else skipped += 1;
    }
    if (list.length > 0 && todos.length === 0) {
      return fail('No todo could be read from the list. Each item needs "text" and "status", like {"text": "Fix the button", "status": "pending"}.');
    }
    const kept = todos.slice(0, MAX_TODOS);
    ctx.setTodos(kept);

    const count = (s: Todo['status']): number => kept.filter((t) => t.status === s).length;
    const notes: string[] = [];
    if (kept.length === 0) notes.push('The todo list is now empty.');
    else notes.push(`Todo list saved: ${count('done')} done, ${count('in_progress')} in progress, ${count('pending')} pending.`);
    if (count('in_progress') > 1) notes.push('Keep only one item in progress at a time.');
    if (skipped > 0) notes.push(`${plural(skipped, 'item')} could not be read and ${skipped === 1 ? 'was' : 'were'} left out.`);
    if (todos.length > kept.length) notes.push(`Only the first ${MAX_TODOS} items were kept.`);
    if (kept.length > 0 && count('pending') === 0 && count('in_progress') === 0) notes.push('Every item is done.');
    return { content: notes.join(' '), display: { kind: 'todos', todos: kept } };
  },
});
