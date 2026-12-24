/** Small fetch helpers shared by the chat client and model discovery. */

/** The part of fetch this folder uses. Injected, so tests and the bridge can stand in for the network. */
export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

/** Calls the platform's fetch at call time, so it is never captured detached from its global. */
export const defaultFetch: FetchFn = (url, init) => fetch(url, init);

/**
 * Reads a response body as text, stopping after `maxChars` characters. The rest of the body is cancelled, so a
 * host that answers with something huge costs neither memory nor time. Never throws: a broken body gives what
 * was read so far.
 */
export async function readText(res: Response, maxChars: number): Promise<string> {
  const body = res.body;
  if (!body) {
    try {
      return (await res.text()).slice(0, maxChars);
    } catch {
      return '';
    }
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    while (text.length < maxChars) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } catch {
    // keep what arrived
  } finally {
    reader.cancel().catch(() => undefined);
  }
  return text.slice(0, maxChars);
}

/** Replaces every occurrence of the key, so text from a provider can be shown or logged. */
export function withoutKey(text: string, key: string | undefined): string {
  return key ? text.split(key).join('[key]') : text;
}
