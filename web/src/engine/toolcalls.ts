/** Putting streamed tool calls back together, and reading their arguments forgivingly. ENGINE.md section 5. */

export interface RawToolCall {
  id: string;
  name: string;
  /** the arguments as the model wrote them: JSON text, not yet parsed */
  arguments: string;
}

interface Slot {
  id: string;
  name: string;
  args: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Collects the `delta.tool_calls` pieces of a streamed reply into whole calls. */
export class ToolCallAssembler {
  private readonly slots: (Slot | undefined)[] = [];

  /** `deltaToolCalls` is the `tool_calls` array of one chunk. Anything else is ignored. */
  add(deltaToolCalls: unknown): void {
    if (!Array.isArray(deltaToolCalls)) return;
    let prev = -1; // the slot the item before this one in the same chunk went to
    for (let pos = 0; pos < deltaToolCalls.length; pos++) {
      const item: unknown = deltaToolCalls[pos];
      if (!isObject(item)) continue;
      const id = typeof item.id === 'string' ? item.id : '';

      let index: number;
      if (typeof item.index === 'number' && item.index >= 0 && item.index < 1000) {
        index = Math.floor(item.index);
      } else if (prev !== -1) {
        // No index, and not the first item of this chunk: every item of one chunk is a call of its own.
        index = prev + 1;
      } else {
        // No index: a new id means a new call, otherwise this is more of the last one.
        const last = this.slots.length - 1;
        const lastSlot = last >= 0 ? this.slots[last] : undefined;
        index = lastSlot === undefined ? pos : id !== '' && lastSlot.id !== '' && lastSlot.id !== id ? last + 1 : last;
      }

      prev = index;
      let slot = this.slots[index];
      if (slot === undefined) {
        slot = { id: '', name: '', args: '' };
        this.slots[index] = slot;
      }
      if (id !== '' && slot.id === '') slot.id = id;

      const fn = item.function;
      if (!isObject(fn)) continue;
      // Some hosts repeat the whole name in every piece; do not double it.
      if (typeof fn.name === 'string' && fn.name !== '' && fn.name !== slot.name) slot.name += fn.name;
      if (typeof fn.arguments === 'string') slot.args += fn.arguments;
      else if (isObject(fn.arguments)) slot.args += JSON.stringify(fn.arguments);
    }
  }

  /** The calls in order. A call with no name is dropped; a missing id becomes call_<index>. */
  finish(): RawToolCall[] {
    const out: RawToolCall[] = [];
    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[i];
      if (slot === undefined || slot.name === '') continue;
      out.push({ id: slot.id === '' ? `call_${i}` : slot.id, name: slot.name, arguments: slot.args });
    }
    return out;
  }
}

/* ───────── repairing JSON ───────── */

interface Frame {
  kind: '{' | '[';
  /** what comes next in this container */
  state: 'key' | 'colon' | 'value' | 'next';
  /** index in the output of a comma that nothing has followed yet, or -1 */
  lastComma: number;
}

const NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;
const WORDS = ['true', 'false', 'null'];
const ESCAPES = '"\\/bfnrt';
const HEX4 = /^[0-9a-fA-F]{4}$/;
const ENDS_TOKEN = ' \n\r\t,:{}[]"\'';

function fixToken(token: string): string {
  if (NUMBER.test(token) || WORDS.includes(token)) return token;
  for (const word of WORDS) {
    if (word.startsWith(token.toLowerCase())) return word;
  }
  // a number cut off in the middle: "12.", "3e", "-"
  let t = token;
  while (t !== '' && !NUMBER.test(t)) t = t.slice(0, -1);
  if (t !== '') return t;
  if (/^[-+.\deE]+$/.test(token)) return '0';
  return JSON.stringify(token);
}

/**
 * Makes cut-off or slightly wrong JSON parseable: closes an open string, drops a dangling backslash and trailing
 * commas, gives a key with no value a null, quotes bare keys, accepts single quotes, and closes every open
 * bracket. Text inside finished strings is never changed.
 */
export function repairJson(input: string): string {
  let out = '';
  const stack: Frame[] = [];
  let quote = ''; // the quote character of the string we are inside, or ''
  let stringIsKey = false;
  const n = input.length;
  let i = 0;

  const top = (): Frame | undefined => stack[stack.length - 1];
  const valueDone = (): void => {
    const t = top();
    if (t !== undefined) t.state = 'next';
  };
  const starting = (): void => {
    const t = top();
    if (t !== undefined) t.lastComma = -1;
  };
  const closeFrame = (frame: Frame): void => {
    const afterComma = frame.lastComma !== -1 && (frame.state === 'key' || (frame.kind === '[' && frame.state === 'value'));
    if (afterComma) out = out.slice(0, frame.lastComma) + out.slice(frame.lastComma + 1);
    else if (frame.kind === '{' && frame.state === 'colon') out += ':null';
    else if (frame.kind === '{' && frame.state === 'value') out += 'null';
    out += frame.kind === '{' ? '}' : ']';
  };

  while (i < n) {
    const ch = input[i]!;

    if (quote !== '') {
      if (ch === '\\') {
        if (i + 1 >= n) {
          i++; // a backslash with nothing after it
          continue;
        }
        const next = input[i + 1]!;
        if (next === 'u') {
          if (HEX4.test(input.slice(i + 2, i + 6))) {
            out += input.slice(i, i + 6);
            i += 6;
          } else if (i + 6 > n) {
            i = n; // cut off inside \uXXXX
          } else {
            out += '\\\\';
            i++;
          }
        } else if (ESCAPES.includes(next)) {
          out += ch + next;
          i += 2;
        } else if (next === "'") {
          out += "'";
          i += 2;
        } else {
          // not a JSON escape, like \d in a pattern: keep the backslash as a character
          out += '\\\\';
          i++;
        }
        continue;
      }
      if (ch === quote) {
        out += '"';
        quote = '';
        i++;
        const t = top();
        if (stringIsKey && t !== undefined) t.state = 'colon';
        else valueDone();
        continue;
      }
      if (ch === '"') out += '\\"'; // a double quote inside a single-quoted string
      else if (ch === '\n') out += '\\n';
      else if (ch === '\r') out += '\\r';
      else if (ch === '\t') out += '\\t';
      else if (ch.charCodeAt(0) < 32) out += `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
      else out += ch;
      i++;
      continue;
    }

    if (ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t') {
      out += ch;
      i++;
      continue;
    }
    const t = top();
    if (ch === '"' || ch === "'") {
      quote = ch;
      stringIsKey = t !== undefined && t.kind === '{' && t.state === 'key';
      starting();
      out += '"';
      i++;
      continue;
    }
    if (ch === '{' || ch === '[') {
      starting();
      stack.push({ kind: ch, state: ch === '{' ? 'key' : 'value', lastComma: -1 });
      out += ch;
      i++;
      continue;
    }
    if (ch === '}' || ch === ']') {
      i++;
      if (t === undefined) continue; // a closer with nothing open
      stack.pop();
      closeFrame(t);
      valueDone();
      continue;
    }
    if (ch === ',') {
      i++;
      if (t !== undefined && t.state === 'next') {
        t.lastComma = out.length;
        out += ',';
        t.state = t.kind === '{' ? 'key' : 'value';
      }
      continue;
    }
    if (ch === ':') {
      i++;
      if (t !== undefined && t.kind === '{' && t.state === 'colon') {
        out += ':';
        t.state = 'value';
      }
      continue;
    }

    let j = i;
    while (j < n && !ENDS_TOKEN.includes(input[j]!)) j++;
    const token = input.slice(i, j);
    i = j;
    starting();
    if (t !== undefined && t.kind === '{' && t.state === 'key') {
      out += JSON.stringify(token); // a bare key
      t.state = 'colon';
    } else {
      out += fixToken(token);
      valueDone();
    }
  }

  if (quote !== '') {
    out += '"';
    const t = top();
    if (stringIsKey && t !== undefined) t.state = 'colon';
    else valueDone();
  }
  while (stack.length > 0) {
    const frame = stack.pop()!;
    closeFrame(frame);
    valueDone();
  }
  return out;
}

export type ArgsResult = { ok: true; value: Record<string, unknown> } | { ok: false; error: string };

function stripFence(text: string): string {
  if (!text.startsWith('```')) return text;
  const firstBreak = text.indexOf('\n');
  if (firstBreak === -1) return text;
  let body = text.slice(firstBreak + 1);
  const end = body.lastIndexOf('```');
  if (end !== -1) body = body.slice(0, end);
  return body.trim();
}

const tryParse = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

/** Reads tool arguments. Accepts what models really send: fenced JSON, cut-off JSON, JSON inside a JSON string. */
export function parseArgs(raw: string): ArgsResult {
  const text = stripFence(raw.trim());
  if (text === '') return { ok: true, value: {} };
  let value = tryParse(text);
  if (value === undefined) value = tryParse(repairJson(text));
  if (typeof value === 'string') {
    const inner = tryParse(value.trim());
    if (isObject(inner)) value = inner;
  }
  if (isObject(value)) return { ok: true, value };
  if (value === undefined) return { ok: false, error: 'The arguments are not valid JSON.' };
  return { ok: false, error: 'The arguments must be a JSON object, like {"path": "src/app.js"}.' };
}
