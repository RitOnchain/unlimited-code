import 'fake-indexeddb/auto';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { APP_NAME, type SessionData } from '../contracts';
import { createBrowserWorkspace, listBrowserWorkspaces, openBrowserWorkspace } from './browser';
import { eraseAll, forceMemoryDb, getAllKeys, kvGet, kvSet } from './db';
import * as api from './index';
import { forgetRecent, forgetWorkspace, listRecents, MAX_RECENTS, rememberWorkspace } from './recents';
import { deleteSession, deleteSessionsOf, listSessions, loadSession, saveSession } from './sessions';
import { TEMPLATES, templateFiles } from './templates';

function session(id: string, workspaceId: string, updated: number, title = `Chat ${id}`): SessionData {
  return {
    id,
    workspaceId,
    title,
    created: updated - 10,
    updated,
    messages: [
      { role: 'system', content: 'You are a coding agent.' },
      { role: 'user', content: 'Add a button' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'call_1', name: 'write_file', args: { path: 'a.txt', content: 'x' } }] },
      { role: 'tool', callId: 'call_1', name: 'write_file', content: 'Wrote a.txt' },
    ],
    transcript: [{ kind: 'user', id: 'u1', text: 'Add a button', time: updated }],
    todos: [{ text: 'Add the button', status: 'in_progress' }],
    mode: 'ask',
    pinned: null,
    pinnedFiles: ['a.txt'],
    compactions: 0,
    totals: { input: 120, output: 30 },
  };
}

describe.each([
  ['IndexedDB', false],
  ['the in-memory fallback', true],
])('saved state on %s', (_name, memory) => {
  beforeEach(async () => {
    forceMemoryDb(memory);
    await eraseAll();
  });
  afterAll(async () => {
    forceMemoryDb(false);
    await eraseAll();
  });

  describe('sessions', () => {
    test('saves and loads a whole conversation', async () => {
      const data = session('s1', 'ws_a', 1000);
      await saveSession(data);
      expect(await loadSession('s1')).toEqual(data);
      expect(await loadSession('missing')).toBeNull();
      await saveSession({ ...data, title: 'Renamed', updated: 2000 });
      expect((await loadSession('s1'))?.title).toBe('Renamed');
      expect(await listSessions('ws_a')).toEqual([{ id: 's1', title: 'Renamed', updated: 2000 }]);
    });

    test('lists the conversations of one workspace, newest first', async () => {
      await saveSession(session('old', 'ws_a', 100));
      await saveSession(session('new', 'ws_a', 300));
      await saveSession(session('mid', 'ws_a', 200));
      await saveSession(session('other', 'ws_b', 999));
      await saveSession(session('near', 'ws_a2', 999));
      expect(await listSessions('ws_a')).toEqual([
        { id: 'new', title: 'Chat new', updated: 300 },
        { id: 'mid', title: 'Chat mid', updated: 200 },
        { id: 'old', title: 'Chat old', updated: 100 },
      ]);
      expect(await listSessions('ws_none')).toEqual([]);
    });

    test('deletes one conversation, or all of a workspace', async () => {
      for (const id of ['a', 'b', 'c']) await saveSession(session(id, 'ws_a', 100));
      await saveSession(session('keep', 'ws_b', 100));
      await deleteSession('b');
      expect((await listSessions('ws_a')).map((s) => s.id).sort()).toEqual(['a', 'c']);
      await deleteSessionsOf('ws_a');
      expect(await listSessions('ws_a')).toEqual([]);
      expect(await loadSession('a')).toBeNull();
      expect((await listSessions('ws_b')).map((s) => s.id)).toEqual(['keep']);
    });

    test('still saves a conversation that holds something a database cannot store', async () => {
      const odd = session('odd', 'ws_a', 50);
      (odd.transcript as unknown[]).push({ kind: 'notice', id: 'n', level: 'info', text: 'hi', extra: () => 1 });
      await saveSession(odd);
      expect((await loadSession('odd'))?.transcript.length).toBe(2);
      expect((await listSessions('ws_a')).map((s) => s.id)).toEqual(['odd']);
    });
  });

  describe('recents', () => {
    test('keeps the newest first and moves a reopened workspace to the top', async () => {
      expect(await listRecents()).toEqual([]);
      await rememberWorkspace({ id: 'a', name: 'Alpha', kind: 'browser' }, 100);
      await rememberWorkspace({ id: 'b', name: 'octo/demo', kind: 'github', detail: 'octo/demo, branch main' }, 200);
      await rememberWorkspace({ id: 'c', name: 'site', kind: 'local' }, 300);
      expect((await listRecents()).map((r) => r.id)).toEqual(['c', 'b', 'a']);
      const list = await rememberWorkspace({ id: 'a', name: 'Alpha renamed', kind: 'browser' }, 400);
      expect(list).toEqual([
        { id: 'a', name: 'Alpha renamed', kind: 'browser', opened: 400 },
        { id: 'c', name: 'site', kind: 'local', opened: 300 },
        { id: 'b', name: 'octo/demo', kind: 'github', opened: 200, detail: 'octo/demo, branch main' },
      ]);
      expect(await listRecents()).toEqual(list);
    });

    test('holds at most 12 and forgets one on request', async () => {
      for (let i = 0; i < 15; i++) await rememberWorkspace({ id: `w${i}`, name: `W${i}`, kind: 'bridge' }, 1000 + i);
      const list = await listRecents();
      expect(list.length).toBe(MAX_RECENTS);
      expect(list[0]?.id).toBe('w14');
      expect(list.at(-1)?.id).toBe('w3');
      expect((await forgetRecent('w10')).map((r) => r.id)).not.toContain('w10');
      expect((await listRecents()).length).toBe(11);
      expect((await forgetRecent('never-there')).length).toBe(11);
    });

    test('forgetWorkspace removes the files, the conversations and the list entry', async () => {
      const ws = await createBrowserWorkspace('Doomed', { 'a.txt': 'x' });
      const keep = await createBrowserWorkspace('Kept', { 'b.txt': 'y' });
      await rememberWorkspace(ws);
      await rememberWorkspace(keep);
      await saveSession(session('s1', ws.id, 100));
      await saveSession(session('s2', keep.id, 100));
      await ws.close();
      await forgetWorkspace(ws.id);
      expect((await listRecents()).map((r) => r.id)).toEqual([keep.id]);
      expect((await listBrowserWorkspaces()).map((r) => r.id)).toEqual([keep.id]);
      expect(await listSessions(ws.id)).toEqual([]);
      expect((await listSessions(keep.id)).length).toBe(1);
      expect((await getAllKeys('files')).length).toBe(1);
      await keep.close();
    });
  });

  test('eraseAll removes every project, conversation, recent entry and setting', async () => {
    const ws = await createBrowserWorkspace('Everything', templateFiles('web', 'Everything'));
    await rememberWorkspace(ws);
    await saveSession(session('s1', ws.id, 100));
    await kvSet('settings', { theme: 'dark' });
    await ws.close();
    await eraseAll();
    expect(await listBrowserWorkspaces()).toEqual([]);
    expect(await listRecents()).toEqual([]);
    expect(await listSessions(ws.id)).toEqual([]);
    expect(await kvGet('settings')).toBeUndefined();
    await expect(openBrowserWorkspace(ws.id)).rejects.toMatchObject({ code: 'not_found' });
    for (const store of ['kv', 'files', 'meta', 'handles', 'sessions'] as const) expect(await getAllKeys(store)).toEqual([]);
  });
});

describe('templates', () => {
  test('offers the four starters', () => {
    expect(TEMPLATES.map((t) => t.id)).toEqual(['blank', 'web', 'node', 'python']);
    for (const t of TEMPLATES) {
      expect(t.name).not.toBe('');
      expect(t.description.endsWith('.')).toBe(true);
    }
  });

  test('each starter has the files it promises', () => {
    expect(Object.keys(templateFiles('blank', 'Notes'))).toEqual(['README.md']);
    expect(Object.keys(templateFiles('web', 'Site')).sort()).toEqual(['index.html', 'script.js', 'style.css']);
    expect(Object.keys(templateFiles('node', 'Tool')).sort()).toEqual(['README.md', 'package.json', 'src/index.js', 'src/numbers.js']);
    expect(Object.keys(templateFiles('python', 'Script')).sort()).toEqual(['README.md', 'main.py']);
    expect(templateFiles('no-such-template', 'X')).toEqual(templateFiles('blank', 'X'));
  });

  test('uses the project name safely', () => {
    const files = templateFiles('web', '  Tom & "Jerry" <b>  ');
    expect(files['index.html']).toContain('<title>Tom &amp; &quot;Jerry&quot; &lt;b&gt;</title>');
    expect(files['index.html']).not.toContain('<b>');
    const pkg = JSON.parse(templateFiles('node', 'My Cool App!')['package.json'] as string) as { name: string; type: string };
    expect(pkg).toMatchObject({ name: 'my-cool-app', type: 'module' });
    expect((JSON.parse(templateFiles('node', '???')['package.json'] as string) as { name: string }).name).toBe('my-project');
    expect(templateFiles('blank', '')['README.md']).toContain('# My project');
  });

  test('the web starter links its own files and nothing from the network', () => {
    const files = templateFiles('web', 'Site');
    expect(files['index.html']).toContain('href="style.css"');
    expect(files['index.html']).toContain('src="script.js"');
    for (const content of Object.values(files)) expect(content).not.toMatch(/https?:\/\//);
  });

  test('names no product other than this one', () => {
    for (const t of TEMPLATES) {
      const all = Object.values(templateFiles(t.id, 'Project')).join('\n');
      expect(all).not.toMatch(/claude|copilot|chatgpt|openai|anthropic|vscode|replit/i);
    }
    expect(templateFiles('python', 'P')['README.md']).toContain(APP_NAME);
  });

  test('every starter can become a project', async () => {
    forceMemoryDb(false);
    for (const t of TEMPLATES) {
      const ws = await createBrowserWorkspace(t.name, templateFiles(t.id, t.name));
      expect((await ws.tree()).length).toBe(Object.keys(templateFiles(t.id, t.name)).length);
      await ws.close();
    }
    await eraseAll();
  });
});

describe('the public surface', () => {
  test('exports what the app is told to call', () => {
    const names = [
      'isLocalSupported', 'pickLocalFolder', 'openLocalFolder', 'reopenLocalFolder', 'forgetLocalFolder',
      'TEMPLATES', 'templateFiles', 'createBrowserWorkspace', 'openBrowserWorkspace', 'deleteBrowserWorkspace', 'listBrowserWorkspaces',
      'importGitHub', 'importZip', 'importFileList', 'importDirectoryHandle', 'describeImport', 'ImportError', 'exportZip', 'exportZipBlob',
      'readBridgeToken', 'connectBridge', 'bridgeProxy', 'searchWorkspace', 'findFiles', 'rankPaths', 'fuzzyMatch',
      'listRecents', 'rememberWorkspace', 'forgetRecent', 'forgetWorkspace',
      'saveSession', 'loadSession', 'listSessions', 'deleteSession', 'deleteSessionsOf',
      'kvGet', 'kvSet', 'kvDel', 'isPersistent', 'requestPersistentStorage', 'eraseAll',
    ];
    for (const name of names) expect(api, name).toHaveProperty(name);
  });
});
