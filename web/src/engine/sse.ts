/** A server-sent events parser that can be fed a stream in pieces of any size. ENGINE.md section 4. */

export interface SseEvent {
  event: string;
  data: string;
}

export class SseParser {
  /** text received but not yet ended by a line break */
  private pending = '';
  private dataLines: string[] = [];
  private eventName = '';
  /** the last character fed was a CR, so an LF that follows belongs to the same line break */
  private afterCr = false;

  feed(chunk: string): SseEvent[] {
    const out: SseEvent[] = [];
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk.charCodeAt(i);
      if (c === 10) {
        if (this.afterCr) {
          // the LF of a CRLF: the line was already taken at the CR
          this.afterCr = false;
          start = i + 1;
          continue;
        }
        this.line(this.pending + chunk.slice(start, i), out);
        this.pending = '';
        start = i + 1;
      } else if (c === 13) {
        this.line(this.pending + chunk.slice(start, i), out);
        this.pending = '';
        start = i + 1;
        this.afterCr = true;
      } else {
        this.afterCr = false;
      }
    }
    this.pending += chunk.slice(start);
    return out;
  }

  /** Call when the stream ends: gives a last event that was not closed by an empty line. */
  flush(): SseEvent[] {
    const out: SseEvent[] = [];
    if (this.pending !== '') {
      this.line(this.pending, out);
      this.pending = '';
    }
    this.dispatch(out);
    this.afterCr = false;
    return out;
  }

  private line(line: string, out: SseEvent[]): void {
    if (line === '') {
      this.dispatch(out);
      return;
    }
    if (line.charCodeAt(0) === 58) return; // a comment
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.charCodeAt(0) === 32) value = value.slice(1);
    if (field === 'data') this.dataLines.push(value);
    else if (field === 'event') this.eventName = value;
  }

  private dispatch(out: SseEvent[]): void {
    if (this.dataLines.length > 0) {
      out.push({ event: this.eventName === '' ? 'message' : this.eventName, data: this.dataLines.join('\n') });
    }
    this.dataLines = [];
    this.eventName = '';
  }
}
