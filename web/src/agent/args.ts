/**
 * Reading a model's tool arguments.
 *
 * Free models get the argument names and types wrong in small ways: `file_path` for `path`, `"true"` for `true`, an
 * object where file text was wanted, the whole thing wrapped in `{"arguments": ...}`. Each of those is fixed here,
 * so a call that is clear in meaning runs. What cannot be fixed gets one sentence that names the argument and shows
 * a correct call.
 */
import { normalizePath } from '../engine';
import type { ToolSpec } from '../contracts';
import type { Args, Param } from './tools/types';

export type ArgsResult = { ok: true; args: Args } | { ok: false; error: string };

/** `file_path`, `filePath` and `File-Path` are the same name. */
const squash = (key: string): string => key.toLowerCase().replace(/[^a-z0-9]/g, '');

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

const WRAPPERS = ['arguments', 'args', 'input', 'parameters', 'params'];

/** JSON Schema for a tool's parameters, built from the same list that reads them. */
export function schemaOf(params: Param[]): ToolSpec['parameters'] {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const p of params) {
    if (p.hidden) continue;
    properties[p.name] = {
      type: p.type === 'number' ? 'integer' : p.type,
      description: p.description,
      ...(p.items ? { items: p.items } : {}),
    };
    if (p.required) required.push(p.name);
  }
  return { type: 'object', properties, required };
}

function lookup(params: Param[]): Map<string, Param> {
  const map = new Map<string, Param>();
  // Real names first, so an alias can never shadow another parameter's own name.
  for (const p of params) map.set(squash(p.name), p);
  for (const p of params) for (const a of p.aliases ?? []) if (!map.has(squash(a))) map.set(squash(a), p);
  return map;
}

function unwrap(raw: Record<string, unknown>, known: Map<string, Param>): Record<string, unknown> {
  const keys = Object.keys(raw);
  if (keys.length !== 1) return raw;
  const only = keys[0]!;
  if (known.has(squash(only)) || !WRAPPERS.includes(squash(only))) return raw;
  const inner = raw[only];
  if (isPlainObject(inner)) return inner;
  if (typeof inner === 'string') {
    try {
      const parsed: unknown = JSON.parse(inner);
      if (isPlainObject(parsed)) return parsed;
    } catch {
      return raw;
    }
  }
  return raw;
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'a list';
  if (typeof value === 'object') return 'an object';
  if (typeof value === 'string') return 'text';
  return `a ${typeof value}`;
}

type Coerced = { ok: true; value: unknown } | { ok: false; want: string };

function coerce(p: Param, value: unknown): Coerced {
  switch (p.type) {
    case 'string': {
      if (typeof value === 'string') return { ok: true, value };
      if (typeof value === 'number' || typeof value === 'boolean') return { ok: true, value: String(value) };
      // A model writing a JSON file often passes the data itself instead of its text.
      if (p.role === 'body' && value !== null && typeof value === 'object') {
        return { ok: true, value: `${JSON.stringify(value, null, 2)}\n` };
      }
      return { ok: false, want: 'text' };
    }
    case 'number': {
      if (typeof value === 'number' && Number.isFinite(value)) return { ok: true, value: Math.trunc(value) };
      if (typeof value === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(value)) return { ok: true, value: Math.trunc(Number(value)) };
      return { ok: false, want: 'a whole number' };
    }
    case 'boolean': {
      if (typeof value === 'boolean') return { ok: true, value };
      if (value === 1 || value === 0) return { ok: true, value: value === 1 };
      if (typeof value === 'string') {
        const s = value.trim().toLowerCase();
        if (s === 'true' || s === 'yes' || s === '1') return { ok: true, value: true };
        if (s === 'false' || s === 'no' || s === '0' || s === '') return { ok: true, value: false };
      }
      return { ok: false, want: 'true or false' };
    }
    case 'array': {
      if (Array.isArray(value)) return { ok: true, value };
      if (typeof value === 'string') {
        try {
          const parsed: unknown = JSON.parse(value);
          if (Array.isArray(parsed)) return { ok: true, value: parsed };
        } catch {
          return { ok: false, want: 'a list' };
        }
      }
      return { ok: false, want: 'a list' };
    }
  }
}

/**
 * Turns what the model sent into the tool's own argument names and types. Paths come back normalized. Arguments the
 * tool does not know are dropped.
 */
export function readArgs(tool: string, params: Param[], example: string, raw: unknown): ArgsResult {
  const fail = (problem: string): ArgsResult => ({ ok: false, error: `${problem} Example: ${example}` });
  if (!isPlainObject(raw)) return fail(`${tool} needs its arguments as a JSON object, but got ${describe(raw)}.`);

  const known = lookup(params);
  const source = unwrap(raw, known);
  const args: Args = {};
  const fromAlias = new Set<string>();

  for (const [key, value] of Object.entries(source)) {
    if (value === null || value === undefined) continue;
    const p = known.get(squash(key));
    if (!p) continue;
    const exact = squash(key) === squash(p.name);
    // The tool's own name for an argument wins over an alias, whichever came first.
    if (p.name in args && !(exact && fromAlias.has(p.name))) continue;
    const c = coerce(p, value);
    if (!c.ok) return fail(`${tool}: "${p.name}" must be ${c.want}, but got ${describe(value)}.`);
    args[p.name] = c.value;
    if (exact) fromAlias.delete(p.name);
    else fromAlias.add(p.name);
  }

  const missing = params.filter((p) => p.required && !(p.name in args)).map((p) => `"${p.name}"`);
  if (missing.length > 0) {
    return fail(`${tool} needs ${missing.join(' and ')}.`);
  }

  for (const p of params) {
    if (p.role !== 'path' || !(p.name in args)) continue;
    const given = String(args[p.name]);
    const n = normalizePath(unquote(given.trim()));
    if (!n.ok) {
      return {
        ok: false,
        error: `"${clip(given, 120)}" is not a path in this project: ${n.error}. Paths are relative to the project folder, like src/app.js.`,
      };
    }
    args[p.name] = n.path;
  }
  return { ok: true, args };
}

/** Models sometimes copy a path with the quotes or backticks it was shown in. */
function unquote(path: string): string {
  const m = /^(["'`])(.*)\1$/.exec(path);
  return m ? m[2]!.trim() : path;
}

export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export const str = (args: Args, name: string): string => (typeof args[name] === 'string' ? (args[name] as string) : '');
export const num = (args: Args, name: string): number | undefined => (typeof args[name] === 'number' ? (args[name] as number) : undefined);
export const bool = (args: Args, name: string): boolean => args[name] === true;

/** JSON with sorted keys, so two calls with the same arguments in a different order compare equal. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
