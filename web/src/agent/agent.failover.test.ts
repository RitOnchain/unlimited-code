import { afterEach, describe, expect, test } from 'vitest';
import type { ErrorClass } from '../contracts';
import { route, tracking } from './testing/harness';

const { make, problems } = tracking();
afterEach(() => expect(problems()).toEqual([]));

const kilo = route({ provider: 'kilo', model: 'k1', providerName: 'Kilo', modelName: 'Kilo One', rank: 90, maxOutput: 32768 });
const groq = route({ provider: 'groq', model: 'g1', providerName: 'Groq', modelName: 'Groq One', rank: 70 });
const third = route({ provider: 'ovh', model: 'o1', providerName: 'OVH', modelName: 'OVH One', rank: 50 });

describe('failover', () => {
  test('a rate limit moves the turn to the next route and says so in plain words', async () => {
    const r = make({
      routes: [kilo, groq],
      steps: [
        { error: 'rate_short', retryAfterMs: 40_000, partial: 'Half an ans', on: kilo.key },
        { text: 'The whole answer.', on: groq.key },
      ],
    });
    await r.agent.send('hello');

    expect(r.notices()).toEqual(['Kilo is rate-limited for 40 s. Switched to Groq: Groq One.']);
    // The half reply of the failed route is gone from the conversation and from the screen.
    expect(r.rows('assistant').map((a) => a.text)).toEqual(['The whole answer.']);
    expect(r.agent.data.messages.map((m) => m.content)).toEqual(['hello', 'The whole answer.']);
    expect(r.hub.failures).toEqual([{ route: kilo.key, cls: 'rate_short' }]);
    expect(r.hub.successes.map((s) => s.route)).toEqual([groq.key]);
    expect(r.of('route').map((e) => `${e.route?.provider} ${e.reason}`)).toEqual(['kilo start', 'groq failover']);
    expect(r.rows('assistant')[0]!.route).toEqual({ provider: 'groq', model: 'g1' });
    expect(r.of('turn_end')[0]!.reason).toBe('done');
  });

  test('the turn stays on the route that works for its next steps', async () => {
    const r = make({
      routes: [kilo, groq],
      files: { 'a.txt': 'a\n' },
      steps: [
        { error: 'overloaded', on: kilo.key },
        { calls: [{ name: 'read_file', args: { path: 'a.txt' } }], on: groq.key },
        { text: 'done', on: groq.key },
      ],
    });
    await r.agent.send('go');
    expect(r.notices()).toEqual(['Kilo is overloaded right now. Switched to Groq: Groq One.']);
    expect(r.hub.picks.at(-1)?.current).toBe(groq.key);
  });

  test('each kind of failure has its own sentence', async () => {
    const cases: [ErrorClass, string][] = [
      ['auth', 'Kilo did not accept the key. Check it in Settings. Switched to Groq: Groq One.'],
      ['payment', 'Kilo asks for payment to use Kilo One. Switched to Groq: Groq One.'],
      ['model_gone', 'That model is not available any more. Switched to Groq: Groq One.'],
      ['server', 'Kilo had a server error. Switched to Groq: Groq One.'],
      ['network', 'Kilo could not be reached. Switched to Groq: Groq One.'],
      ['filtered', 'Kilo blocked the reply with its content filter. Switched to Groq: Groq One.'],
    ];
    for (const [cls, text] of cases) {
      const r = make({ routes: [kilo, groq], steps: [{ error: cls }, { text: 'ok' }] });
      await r.agent.send('hi');
      expect(r.notices()).toEqual([text]);
    }
    const long = make({ routes: [kilo, groq], steps: [{ error: 'rate_long', retryAfterMs: 3 * 3600_000 }, { text: 'ok' }] });
    await long.agent.send('hi');
    expect(long.notices()).toEqual(['Kilo has no free requests left for now. It is back in 3 h. Switched to Groq: Groq One.']);
  });

  test('a pinned route is used first; when it rests for long another one answers', async () => {
    const r = make({
      routes: [kilo, groq],
      steps: [
        { text: 'from groq', on: groq.key },
        { error: 'rate_long', retryAfterMs: 3 * 3600_000, on: groq.key },
        { text: 'from kilo', on: kilo.key },
        { text: 'kilo again', on: kilo.key },
      ],
    });
    r.agent.setPinned(groq.key);
    await r.agent.send('one');
    expect(r.hub.picks[0]!.pinned).toBe(groq.key);
    expect(r.of('route')[0]).toEqual({ type: 'route', route: { provider: 'groq', model: 'g1' }, reason: 'user' });
    await r.agent.send('two');
    expect(r.notices()).toEqual(['Groq has no free requests left for now. It is back in 3 h. Switched to Kilo: Kilo One.']);
    // The next turn does not sit and wait three hours for the pinned model either.
    await r.agent.send('three');
    expect(r.rows('assistant').map((a) => a.text)).toEqual(['from groq', 'from kilo', 'kilo again']);
    expect(r.agent.data.pinned).toBe(groq.key);
  });

  test('a pinned route that rests only a moment is waited for', async () => {
    const r = make({ routes: [kilo, groq], steps: [{ error: 'rate_short', retryAfterMs: 100, on: groq.key }, { text: 'groq is back', on: groq.key }] });
    r.agent.setPinned(groq.key);
    await r.agent.send('one');
    expect(r.rows('assistant').map((a) => a.text)).toEqual(['groq is back']);
    expect(r.of('wait')).toHaveLength(1);
  });
});

describe('waiting', () => {
  test('when every route rests, it waits and carries on by itself', async () => {
    const r = make({ routes: [kilo], steps: [{ error: 'rate_short', retryAfterMs: 120 }, { text: 'Back again.' }] });
    const started = Date.now();
    await r.agent.send('hello');

    expect(r.rows('assistant').map((a) => a.text)).toEqual(['Back again.']);
    expect(r.notices()).toEqual(['Kilo is rate-limited for 1 s. Waiting for the next free model.']);
    const waits = r.of('wait');
    expect(waits).toHaveLength(1);
    expect(waits[0]!.reason).toBe('Every free model is resting. Kilo is back first.');
    expect(waits[0]!.untilMs).toBeGreaterThan(started);
    const statuses = r.of('status').map((e) => e.status);
    expect(statuses.indexOf('waiting')).toBeGreaterThan(-1);
    expect(statuses.indexOf('waiting')).toBeLessThan(statuses.lastIndexOf('thinking'));
    expect(r.of('turn_end')[0]!.reason).toBe('done');
  });

  test('it waits as often as it takes', async () => {
    const r = make({ routes: [kilo], steps: [{ text: 'At last.' }] });
    const wait = { kind: 'wait' as const, route: kilo, waitMs: 5 };
    r.hub.forcePick(wait, wait, wait, wait, wait, wait, wait, wait);
    await r.agent.send('hello');
    expect(r.rows('assistant')[0]!.text).toBe('At last.');
    expect(r.hub.picks.length).toBeGreaterThanOrEqual(9);
  });

  test('stop wakes it at once', async () => {
    const r = make({ routes: [kilo] });
    r.hub.forcePick({ kind: 'wait', route: kilo, waitMs: 60_000 });
    const waiting = r.until((e) => e.type === 'wait');
    const done = r.agent.send('hello');
    await waiting;
    const before = Date.now();
    r.agent.stop();
    await done;
    expect(Date.now() - before).toBeLessThan(1000);
    expect(r.of('turn_end')[0]!.reason).toBe('stopped');
    expect(r.hub.requests).toHaveLength(0);
  });
});

describe('nothing to ask', () => {
  test('with no model set up the turn ends with the reason', async () => {
    const r = make({ routes: [route({ ready: false })] });
    await r.agent.send('hello');
    expect(r.notices()).toEqual(['No model is set up. Add a free key or start a local model.']);
    expect(r.rows('notice')[0]!.level).toBe('error');
    expect(r.of('turn_end')[0]!.reason).toBe('error');
    expect(r.hub.requests).toHaveLength(0);
    // The next message still has something to follow.
    expect(r.agent.data.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
  });

  test('the user can try again once a model is there', async () => {
    const r = make({ routes: [route({ ready: false })], steps: [{ text: 'Hello!' }] });
    await r.agent.send('hello');
    r.hub.setRoutes([route()]);
    await r.agent.send('try again');
    expect(r.rows('assistant').map((a) => a.text)).toEqual(['Hello!']);
    expect(r.hub.requests[0]!.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
  });
});

describe('requests that keep failing', () => {
  test('three rejected requests in a row, on different routes, end the turn', async () => {
    const r = make({
      routes: [kilo, groq, third],
      steps: [
        { error: 'bad_request', on: kilo.key },
        { error: 'bad_request', on: groq.key },
        { error: 'bad_request', on: third.key, detail: 'messages: roles must alternate' },
      ],
    });
    await r.agent.send('hello');
    expect(r.notices()).toEqual([
      'Kilo rejected the request. Switched to Groq: Groq One.',
      'Groq rejected the request. Switched to OVH: OVH One.',
      'Three requests in a row were rejected, so I stopped. The last answer was: messages: roles must alternate Try another model, or start a new conversation.',
    ]);
    expect(r.of('turn_end')[0]!.reason).toBe('error');
  });

  test('a success between them starts the count again', async () => {
    const r = make({
      routes: [kilo, groq, third],
      files: { 'a.txt': 'a\n' },
      steps: [
        { error: 'bad_request' },
        { error: 'bad_request' },
        { calls: [{ name: 'read_file', args: { path: 'a.txt' } }] },
        { error: 'bad_request' },
        { text: 'done' },
      ],
    });
    r.hub.setRoutes([kilo, groq, third, route({ provider: 'x', model: 'x1', providerName: 'X', modelName: 'X One', rank: 10 })]);
    await r.agent.send('hello');
    expect(r.of('turn_end')[0]!.reason).toBe('done');
    expect(r.rows('assistant').at(-1)?.text).toBe('done');
  });

  test('"too long" makes the conversation shorter and asks again; twice in a row leaves that route', async () => {
    const r = make({
      routes: [kilo, groq],
      steps: [{ error: 'context', on: kilo.key }, { error: 'context', on: kilo.key }, { text: 'fits here', on: groq.key }],
    });
    await r.agent.send('hello');
    expect(r.notices()).toEqual([
      'The conversation is too long for Kilo One. Making it shorter. Trying again.',
      'The conversation is still too long for Kilo One. Switched to Groq: Groq One.',
    ]);
    // The second try was built for a smaller budget than the first.
    expect(r.hub.picks[1]!.inputTokens).toBeLessThanOrEqual(r.hub.picks[0]!.inputTokens);
    expect(r.rows('assistant')[0]!.text).toBe('fits here');
  });

  test('when every route has failed the turn says so, not that nothing is set up', async () => {
    const r = make({ routes: [kilo], steps: [{ error: 'filtered' }] });
    await r.agent.send('hello');
    expect(r.notices().at(-1)).toBe(
      'Every model that is set up failed on this request, so I stopped. Kilo blocked the reply with its content filter. Try again in a moment, or add another free key in Settings.',
    );
    expect(r.of('turn_end')[0]!.reason).toBe('error');
  });

  test('an error that is not a provider answer rests the route and moves on', async () => {
    const r = make({ routes: [kilo, groq], steps: [{ crash: 'reader is locked' }, { text: 'ok' }] });
    await r.agent.send('hello');
    expect(r.notices()).toEqual(['The request to Kilo failed (reader is locked). Switched to Groq: Groq One.']);
    expect(r.hub.failures).toEqual([{ route: kilo.key, cls: 'server' }]);
  });
});

describe('empty replies', () => {
  test('an empty reply is asked for again with more room, on the same route', async () => {
    const r = make({ routes: [kilo, groq], steps: [{ reasoning: 'thinking a lot', finish: 'length', on: kilo.key }, { text: 'Here it is.', on: kilo.key }] });
    await r.agent.send('hello');
    expect(r.hub.requests.map((q) => q.maxOutputTokens)).toEqual([8192, 16384]);
    expect(r.rows('assistant').map((a) => a.text)).toEqual(['Here it is.']);
    expect(r.notices()).toEqual([]);
  });

  test('empty twice counts as a failure of that route for the turn', async () => {
    const r = make({
      routes: [kilo, groq],
      steps: [{ on: kilo.key }, { on: kilo.key }, { text: 'From the other one.', on: groq.key }],
    });
    await r.agent.send('hello');
    expect(r.notices()).toEqual(['Kilo gave an empty reply twice. Switched to Groq: Groq One.']);
    expect(r.hub.picks.at(-1)?.exclude).toEqual([kilo.key]);
    expect(r.rows('assistant').map((a) => a.text)).toEqual(['From the other one.']);
  });

  test('a reply cut off by the length limit is kept, with a way to go on', async () => {
    const r = make({ steps: [{ text: 'The first half of a long', finish: 'length' }] });
    await r.agent.send('hello');
    expect(r.rows('assistant')[0]!.text).toBe('The first half of a long');
    expect(r.notices()).toEqual(['The reply was cut off by the length limit of the model. Type "continue" to let it carry on.']);
  });

  test('usage is estimated when the host reports none', async () => {
    const r = make({ steps: [{ text: 'four', noUsage: true }] });
    await r.agent.send('hello');
    const usage = r.of('usage')[0]!.usage;
    expect(usage.input).toBeGreaterThan(100);
    expect(usage.output).toBe(1);
    expect(r.agent.data.totals).toEqual(usage);
  });
});
