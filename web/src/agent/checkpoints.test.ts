import { describe, expect, test } from 'vitest';
import { Checkpoints, MAX_CHECKPOINT_CHARS } from './checkpoints';
import { emptyExtra, readExtra } from './session';
import { MemoryWorkspace } from './testing/harness';

function setup(files: Record<string, string | Uint8Array> = { 'a.txt': 'one\ntwo\n', 'b.txt': 'bee\n' }) {
  const ws = new MemoryWorkspace(files);
  const lost: string[] = [];
  const cp = new Checkpoints({ workspace: ws, lost: (p) => lost.push(p) });
  /** changes a file the way the agent does: remember, change, record */
  const change = async (path: string, content: string | null): Promise<void> => {
    await cp.capture(path);
    if (content === null) await ws.remove(path);
    else await ws.writeText(path, content);
    cp.commit(path, content);
  };
  return { ws, cp, lost, change };
}
const noSeen = new Map<string, string>();

describe('Checkpoints', () => {
  test('keeps each file as it was before the first change', async () => {
    const { cp, change } = setup();
    cp.beginTurn('u1', 0, [], noSeen);
    await change('a.txt', 'one\n2\n');
    await change('a.txt', 'one\n2\n3\n');
    await change('new.txt', 'n\n');
    await change('b.txt', null);
    expect(cp.changes()).toEqual([
      { path: 'a.txt', status: 'modified', added: 2, removed: 1, before: 'one\ntwo\n' },
      { path: 'b.txt', status: 'deleted', added: 0, removed: 1, before: 'bee\n' },
      { path: 'new.txt', status: 'added', added: 1, removed: 0, before: null },
    ]);
  });

  test('revert puts one file back; a new file is removed', async () => {
    const { cp, ws, change } = setup();
    cp.beginTurn('u1', 0, [], noSeen);
    await change('a.txt', 'changed\n');
    await change('new.txt', 'n\n');
    await change('b.txt', null);
    expect(await cp.revert('a.txt')).toBe(true);
    expect(await cp.revert('new.txt')).toBe(true);
    expect(await cp.revert('b.txt')).toBe(true);
    expect(await cp.revert('a.txt')).toBe(false);
    expect(await cp.revert('never.txt')).toBe(false);
    expect(ws.text('a.txt')).toBe('one\ntwo\n');
    expect(ws.has('new.txt')).toBe(false);
    expect(ws.text('b.txt')).toBe('bee\n');
    expect(cp.changes()).toEqual([]);
  });

  test('a file that ends up as it started is not a change', async () => {
    const { cp, change } = setup();
    cp.beginTurn('u1', 0, [], noSeen);
    await change('a.txt', 'x\n');
    await change('a.txt', 'one\ntwo\n');
    await change('tmp.txt', 't\n');
    await change('tmp.txt', null);
    expect(cp.changes()).toEqual([]);
  });

  test('rewind puts back the files of that turn and the turns after it', async () => {
    const { cp, ws, change } = setup();
    cp.beginTurn('u1', 0, [], noSeen);
    await change('a.txt', 'turn 1\n');
    cp.endTurn();
    cp.beginTurn('u2', 2, [{ text: 'todo of turn 2', status: 'pending' }], new Map([['a.txt', 'mark']]));
    await change('a.txt', 'turn 2\n');
    await change('new.txt', 'n\n');
    cp.endTurn();
    cp.beginTurn('u3', 4, [], noSeen);
    await change('a.txt', 'turn 3\n');
    await change('b.txt', null);
    cp.endTurn();

    const back = await cp.rewind('u2');
    expect(back?.at).toBe(2);
    expect(back?.todos).toEqual([{ text: 'todo of turn 2', status: 'pending' }]);
    expect([...(back?.seen ?? [])]).toEqual([['a.txt', 'mark']]);
    expect(back?.restored.sort()).toEqual(['a.txt', 'b.txt', 'new.txt']);
    expect(back?.failed).toEqual([]);
    expect(ws.text('a.txt')).toBe('turn 1\n');
    expect(ws.has('new.txt')).toBe(false);
    expect(ws.text('b.txt')).toBe('bee\n');
    expect(cp.hasTurn('u1')).toBe(true);
    expect(cp.hasTurn('u2')).toBe(false);
    expect(cp.hasTurn('u3')).toBe(false);
    // What is still changed is what turn 1 did.
    expect(cp.changes()).toEqual([{ path: 'a.txt', status: 'modified', added: 1, removed: 2, before: 'one\ntwo\n' }]);
    expect(await cp.rewind('u2')).toBeNull();
  });

  test('a rewind after a revert still knows what the session started from', async () => {
    const { cp, ws, change } = setup();
    cp.beginTurn('u1', 0, [], noSeen);
    await change('a.txt', 'turn 1\n');
    cp.endTurn();
    cp.beginTurn('u2', 2, [], noSeen);
    await change('a.txt', 'turn 2\n');
    cp.endTurn();
    await cp.revert('a.txt');
    expect(ws.text('a.txt')).toBe('one\ntwo\n');
    await cp.rewind('u2');
    expect(ws.text('a.txt')).toBe('turn 1\n');
    expect(cp.changes()).toEqual([{ path: 'a.txt', status: 'modified', added: 1, removed: 2, before: 'one\ntwo\n' }]);
  });

  test('a file that is too large, or not text, is reported and not kept', async () => {
    const { cp, lost, ws, change } = setup({ 'big.txt': 'x'.repeat(MAX_CHECKPOINT_CHARS + 1), 'pic.png': new Uint8Array([0, 1]), 'ok.txt': 'x'.repeat(MAX_CHECKPOINT_CHARS) });
    cp.beginTurn('u1', 0, [], noSeen);
    expect(await cp.capture('big.txt')).toBe(false);
    expect(await cp.capture('pic.png')).toBe(false);
    expect(await cp.capture('ok.txt')).toBe(true);
    expect(lost).toEqual(['big.txt', 'pic.png']);
    // Later, small content must not be mistaken for how the file started.
    await ws.writeText('big.txt', 'small now\n');
    cp.commit('big.txt', 'small now\n');
    cp.endTurn();
    cp.beginTurn('u2', 2, [], noSeen);
    await change('big.txt', 'smaller\n');
    expect(cp.changes()).toEqual([]);
    // The second turn could keep it, so that turn can be rewound.
    await cp.rewind('u2');
    expect(ws.text('big.txt')).toBe('small now\n');
  });

  test('shift follows the messages when the older ones are replaced by a summary', async () => {
    const { cp } = setup();
    cp.beginTurn('u1', 0, [], noSeen);
    cp.endTurn();
    cp.beginTurn('u2', 4, [], noSeen);
    cp.endTurn();
    cp.beginTurn('u3', 9, [], noSeen);
    cp.endTurn();
    // The first six messages became two.
    cp.shift(6, 2);
    expect(cp.save().turns.map((t) => t.at)).toEqual([null, null, 5]);
    cp.place(new Map([['u1', 0], ['u2', 3]]));
    expect(cp.save().turns.map((t) => t.at)).toEqual([0, 3, null]);
    cp.clearTurns();
    expect(cp.save().turns).toEqual([]);
  });

  test('what is saved brings everything back', async () => {
    const a = setup();
    a.cp.beginTurn('u1', 0, [{ text: 't', status: 'done' }], new Map([['a.txt', 'm']]));
    await a.change('a.txt', 'changed\n');
    await a.change('__proto__', 'odd name\n');
    a.cp.endTurn();
    const saved = readExtra(JSON.parse(JSON.stringify({ ...emptyExtra(), ...a.cp.save() })));

    const cp = new Checkpoints({ workspace: a.ws, lost: () => undefined }, saved);
    expect(cp.changes().map((c) => c.path)).toEqual(['__proto__', 'a.txt']);
    expect(cp.hasTurn('u1')).toBe(true);
    const back = await cp.rewind('u1');
    expect(back?.todos).toEqual([{ text: 't', status: 'done' }]);
    expect(a.ws.text('a.txt')).toBe('one\ntwo\n');
    expect(a.ws.has('__proto__')).toBe(false);
    expect(cp.changes()).toEqual([]);
  });

  test('a file that cannot be written back is reported as failed', async () => {
    const { cp, ws, change } = setup();
    cp.beginTurn('u1', 0, [], noSeen);
    await change('a.txt', 'changed\n');
    await change('b.txt', 'changed too\n');
    cp.endTurn();
    ws.broken.add('a.txt');
    const back = await cp.rewind('u1');
    expect(back?.failed).toEqual(['a.txt']);
    expect(back?.restored).toEqual(['b.txt']);
    expect(ws.text('b.txt')).toBe('bee\n');
  });
});
