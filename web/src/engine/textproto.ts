/**
 * Tool calls written as text, for models that have no function calling of their own. ENGINE.md section 6.
 *
 *   <tool_call>
 *   {"name": "read_file", "arguments": {"path": "src/app.ts"}}
 *   </tool_call>
 */
import type { ToolSpec } from '../contracts';
import { repairJson } from './toolcalls';
import type { RawToolCall } from './toolcalls';

const OPEN_CALL = '<tool_call>';
const CLOSE_CALL = '</tool_call>';
const OPEN_FN = '<function=';
const CLOSE_FN = '</function>';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const tryParse = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

function stripFence(text: string): string {
  if (!text.startsWith('```')) return text;
  const firstBreak = text.indexOf('\n');
  if (firstBreak === -1) return text;
  let body = text.slice(firstBreak + 1);
  const end = body.lastIndexOf('```');
  if (end !== -1) body = body.slice(0, end);
  return body.trim();
}

/** Reads the inside of a <tool_call> block. Returns the name and the arguments as JSON text. */
function readCallBody(bodyText: string): { name: string; arguments: string } {
  const body = stripFence(bodyText.trim());
  let value = tryParse(body);
  if (value === undefined) value = tryParse(repairJson(body));
  if (isObject(value)) {
    let name: unknown = value.name ?? value.tool ?? value.function;
    let args: unknown = value.arguments ?? value.parameters ?? value.args ?? value.input;
    if (isObject(name)) {
      // {"function": {"name": ..., "arguments": ...}}
      args = args ?? name.arguments ?? name.parameters;
      name = name.name;
    }
    if (typeof name === 'string' && name !== '') {
      if (typeof args === 'string') return { name, arguments: args };
      return { name, arguments: JSON.stringify(isObject(args) ? args : {}) };
    }
  }
  // Not readable as a call. Keep what there is, so the model can be told its arguments were not valid.
  const named = /"(?:name|tool|function)"\s*:\s*"([^"]+)"/.exec(body);
  return { name: named !== null ? named[1]! : 'unknown', arguments: body };
}

/** The longest end of `text` that could be the start of an opening tag. That part is held back until more arrives. */
function heldBack(text: string): number {
  const max = Math.min(text.length, Math.max(OPEN_CALL.length, OPEN_FN.length) - 1);
  for (let n = max; n > 0; n--) {
    const tail = text.slice(text.length - n);
    if (OPEN_CALL.startsWith(tail) || OPEN_FN.startsWith(tail)) return n;
  }
  return 0;
}

export interface TextProtoResult {
  /** the reply with the call blocks taken out */
  text: string;
  calls: RawToolCall[];
}

/** Feed it the reply as it streams. It gives back the text that is safe to show, and at the end the calls. */
export class TextProtoParser {
  private buf = '';
  private state: 'text' | 'call' | 'fn' = 'text';
  private fnName = '';
  private shown = '';
  private readonly calls: RawToolCall[] = [];
  /** how far into `buf` the search for the closing tag has got, and whether that point is inside a JSON string */
  private scanAt = 0;
  private inString = false;
  private escaped = false;

  /** Returns the new text to show (never part of a call block). */
  feed(chunk: string): string {
    this.buf += chunk;
    let visible = '';
    for (;;) {
      if (this.state === 'text') {
        const a = this.buf.indexOf(OPEN_CALL);
        const b = this.buf.indexOf(OPEN_FN);
        const at = a === -1 ? b : b === -1 ? a : Math.min(a, b);
        if (at === -1) {
          const keep = heldBack(this.buf);
          visible += this.buf.slice(0, this.buf.length - keep);
          this.buf = this.buf.slice(this.buf.length - keep);
          break;
        }
        visible += this.buf.slice(0, at);
        if (at === a) {
          this.buf = this.buf.slice(at + OPEN_CALL.length);
          this.state = 'call';
          this.resetScan();
        } else {
          const close = this.buf.indexOf('>', at);
          if (close === -1) {
            this.buf = this.buf.slice(at); // the name is not complete yet
            break;
          }
          this.fnName = this.buf.slice(at + OPEN_FN.length, close).trim();
          this.buf = this.buf.slice(close + 1);
          this.state = 'fn';
          this.resetScan();
        }
      } else {
        const closer = this.state === 'call' ? CLOSE_CALL : CLOSE_FN;
        const end = this.findCloser(closer);
        if (end === -1) break;
        this.take(this.buf.slice(0, end));
        this.buf = this.buf.slice(end + closer.length);
        this.state = 'text';
        this.resetScan();
      }
    }
    this.shown += visible;
    return visible;
  }

  private resetScan(): void {
    this.scanAt = 0;
    this.inString = false;
    this.escaped = false;
  }

  /**
   * The closing tag of the block being read, or -1 when it has not arrived. A closing tag written inside a JSON
   * string does not count: a file whose text mentions "</tool_call>" must not end the call that writes it.
   * The scan carries on from where the last one stopped, so a long block is read once, not once per chunk.
   */
  private findCloser(closer: string): number {
    const buf = this.buf;
    let i = this.scanAt;
    for (; i < buf.length; i++) {
      const c = buf.charCodeAt(i);
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (c === 92) this.escaped = true;
        else if (c === 34) this.inString = false;
        continue;
      }
      if (c === 34) {
        this.inString = true;
      } else if (c === 60) {
        if (buf.startsWith(closer, i)) {
          this.scanAt = i;
          return i;
        }
        // the start of a closing tag at the very end: wait for the rest of it
        if (buf.length - i < closer.length && closer.startsWith(buf.slice(i))) break;
      }
    }
    this.scanAt = i;
    return -1;
  }

  /** Call when the reply ends. A block that was never closed still counts as a call. */
  finish(): TextProtoResult {
    // A block whose JSON never closed a quote hides its own closing tag from the scan above. Fall back to the
    // first closing tag as written, so the text and the calls after it are not swallowed.
    while (this.state !== 'text') {
      const closer = this.state === 'call' ? CLOSE_CALL : CLOSE_FN;
      const end = this.buf.indexOf(closer);
      if (end === -1) break;
      const rest = this.buf.slice(end + closer.length);
      this.take(this.buf.slice(0, end));
      this.buf = '';
      this.state = 'text';
      this.resetScan();
      this.feed(rest);
    }
    if (this.state === 'text') {
      this.shown += this.buf;
    } else if (this.buf.trim() !== '' || this.state === 'fn') {
      this.take(this.buf);
    }
    this.buf = '';
    this.state = 'text';
    return { text: this.shown, calls: this.calls.slice() };
  }

  private take(body: string): void {
    const id = `call_t${this.calls.length}`;
    if (this.state === 'fn') {
      const text = stripFence(body.trim());
      this.calls.push({ id, name: this.fnName === '' ? 'unknown' : this.fnName, arguments: text === '' ? '{}' : text });
      return;
    }
    const call = readCallBody(body);
    this.calls.push({ id, name: call.name, arguments: call.arguments });
  }
}

/** Moves <think>…</think> blocks (also one left open at the end) out of the text. */
export function splitThink(text: string): { reasoning: string; text: string } {
  let reasoning = '';
  let out = '';
  let from = 0;
  for (;;) {
    const open = text.indexOf('<think>', from);
    if (open === -1) {
      out += text.slice(from);
      break;
    }
    out += text.slice(from, open);
    const close = text.indexOf('</think>', open);
    if (close === -1) {
      reasoning += text.slice(open + 7);
      break;
    }
    reasoning += text.slice(open + 7, close);
    from = close + 8;
  }
  return { reasoning: reasoning.trim(), text: out };
}

/** A call, the way the model is asked to write it. Used to put the history back into this format. */
export function renderToolCall(call: { name: string; args: Record<string, unknown> }): string {
  return `${OPEN_CALL}\n${JSON.stringify({ name: call.name, arguments: call.args })}\n${CLOSE_CALL}`;
}

/** A tool's answer, as the next user message. */
export function renderToolResult(name: string, content: string, isError = false): string {
  return `<tool_response name="${name}"${isError ? ' error="true"' : ''}>\n${content}\n</tool_response>`;
}

/** The part of the system prompt that teaches the format and lists the tools. */
export function textProtoInstructions(tools: ToolSpec[]): string {
  const lines: string[] = [
    '# Tools',
    '',
    'To use a tool, write a block like this in your reply, and nothing after it:',
    '',
    OPEN_CALL,
    '{"name": "tool_name", "arguments": {"key": "value"}}',
    CLOSE_CALL,
    '',
    'Rules:',
    '- The block holds one JSON object with "name" and "arguments". The JSON must be valid: double quotes, no comments.',
    '- You may write several blocks in one reply. They run in order.',
    '- After your blocks, stop. The results arrive in the next message inside <tool_response> tags.',
    '- Never write a <tool_response> yourself, and never invent a result.',
    '- When you need no tool, just answer.',
    '',
    'The tools:',
  ];
  for (const tool of tools) {
    lines.push('', `## ${tool.name}`, tool.description, `Arguments (JSON Schema): ${JSON.stringify(tool.parameters)}`);
  }
  return lines.join('\n');
}
