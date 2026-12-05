/**
 * UAS — Offline & synchronization integration (IF-009).
 *
 * Proves, with temp folders only (no network, no account, no server):
 * - backup → restore moves sessions, tasks and memories to another machine
 * - restore never deletes and refuses damaged, edited or non-user-data files
 * - two devices converge through a shared folder: create, edit, delete
 * - conflicts: later `updatedAt` wins, a change beats a delete, the losing
 *   copy is kept under `sync/conflicts/`
 * - the CLI surface: `uas backup`, `uas restore`, `uas sync`
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createStorage, type StorageBackend } from '../../src/runtime/storage/index.js';
import { MemoryVault } from '../../src/runtime/memory/vault.js';
import { SessionStore } from '../../src/runtime/state.js';
import {
  SYNC_FILE,
  parseSnapshot,
  readSnapshot,
  restoreSnapshot,
  syncWithFolder,
  takeSnapshot,
  writeSnapshot,
  type Snapshot,
} from '../../src/infrastructure/offline-sync/index.js';
import { createRuntime } from '../../src/runtime/factory.js';
import { loadConfig } from '../../src/infrastructure/config/index.js';
import { createCli, type CliContext } from '../../src/control/cli/index.js';
import { mockProvider, textResponse } from '../unit/runtime/mock-provider.js';

interface Device {
  storage: StorageBackend;
  memory: MemoryVault;
  sessions: SessionStore;
}

let root: string;
let hub: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'uas-offline-sync-'));
  hub = join(root, 'usb-drive');
  mkdirSync(hub);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function device(name: string): Device {
  const storage = createStorage({ backend: 'memory' });
  return {
    storage,
    memory: new MemoryVault({ rootDir: join(root, name, 'memory'), storage }),
    sessions: new SessionStore(storage),
  };
}

function say(text: string): { role: 'user'; content: Array<{ type: 'text'; text: string }> } {
  return { role: 'user', content: [{ type: 'text', text }] };
}

/** Re-sign a hand-edited snapshot so only the content checks can reject it. */
function resign(snapshot: Snapshot): string {
  const checksum = createHash('sha256')
    .update(JSON.stringify({ entries: snapshot.entries, memories: snapshot.memories }))
    .digest('hex');
  return JSON.stringify({ ...snapshot, checksum });
}

/** Set a session record with a chosen updatedAt (controls conflict order). */
function writeSession(dev: Device, id: string, text: string, updatedAt: number): void {
  const current = dev.sessions.getSession(id);
  if (current === undefined) throw new Error(`no session ${id}`);
  dev.storage.set(`session/${id}`, { ...current, messages: [say(text)], updatedAt });
}

function lastText(dev: Device, id: string): string | undefined {
  const block = dev.sessions.getSession(id)?.messages.at(-1)?.content[0];
  return block !== undefined && 'text' in block ? block.text : undefined;
}

describe('IF-009 backup and restore', () => {
  it('moves sessions, tasks and memories to another machine', () => {
    const a = device('a');
    a.sessions.createSession({ id: 's1' });
    a.sessions.appendMessage('s1', say('hello from a'));
    a.storage.set('task/t1', { id: 't1', status: 'done', updatedAt: 1 });
    a.memory.save({ id: 'mem_old', title: 'Old rule', body: 'Use tabs.' });
    a.memory.supersede('mem_old', { id: 'mem_new', title: 'New rule', body: 'Use spaces.' });

    const file = join(root, 'backup.json');
    writeSnapshot(file, takeSnapshot(a));

    const b = device('b');
    const report = restoreSnapshot(b, readSnapshot(file));
    expect(report).toEqual({ records: 4, memoriesAdded: 2, memoriesKept: 0 });
    expect(lastText(b, 's1')).toBe('hello from a');
    expect(b.storage.get('task/t1')).toEqual({ id: 't1', status: 'done', updatedAt: 1 });
    expect(b.memory.read('mem_new').memory.body).toBe('Use spaces.');
    expect(b.memory.read('mem_old').status).toBe('superseded');
    // Index paths are portable: nothing points into machine a's folders.
    expect(JSON.stringify(b.storage.get('vault/mem_new'))).not.toContain(join(root, 'a'));
  });

  it('never deletes local data and keeps memory files that already exist', () => {
    const a = device('a');
    a.memory.save({ id: 'mem_shared', title: 'Shared', body: 'From the backup.' });
    const snapshot = takeSnapshot(a);

    const b = device('b');
    b.sessions.createSession({ id: 'local-only' });
    b.memory.save({ id: 'mem_shared', title: 'Shared', body: 'Local copy.' });
    const report = restoreSnapshot(b, parseSnapshot(JSON.stringify(snapshot)));

    expect(report.memoriesKept).toBe(1);
    expect(b.sessions.getSession('local-only')).toBeDefined();
    expect(b.memory.read('mem_shared').memory.body).toBe('Local copy.');
  });

  it('holds user data only and refuses trust or evidence keys', () => {
    const a = device('a');
    a.sessions.createSession({ id: 's1' });
    a.storage.set('ecosystem/capabilities/agent:x', { id: 'agent:x', status: 'activated' });
    a.storage.set('risk/r1', { id: 'r1' });
    const snapshot = takeSnapshot(a);
    expect(Object.keys(snapshot.entries)).toEqual(['session/s1']);

    const tampered = resign({
      ...snapshot,
      entries: { ...snapshot.entries, 'ecosystem/capabilities/evil': { id: 'evil', status: 'activated' } },
    });
    expect(() => parseSnapshot(tampered)).toThrow(/not user data/);
  });

  it('rejects damaged or edited files before changing anything', () => {
    const a = device('a');
    a.sessions.createSession({ id: 's1' });
    a.memory.save({ id: 'mem_note', title: 'Note', body: 'BODY_MARK' });
    const snapshot = takeSnapshot(a);

    const edited = JSON.stringify({ ...snapshot, entries: { 'session/s1': { id: 's1', updatedAt: 9 } } });
    expect(() => parseSnapshot(edited)).toThrow(/checksum mismatch/);
    expect(() => parseSnapshot('{not json')).toThrow(/not valid JSON/);
    expect(() => parseSnapshot(JSON.stringify({ hello: 1 }))).toThrow(/not a UAS snapshot/);
    expect(() => parseSnapshot(resign({ ...snapshot, entries: { 'session/s1': { id: 'other' } } }))).toThrow(
      /does not match its key/
    );
    const token = ['npm', '_', 'x'.repeat(24)].join('');
    const withSecret = { ...snapshot, memories: snapshot.memories.map((m) => m.replace('BODY_MARK', token)) };
    expect(() => parseSnapshot(resign(withSecret))).toThrow(/secret/);
  });
});

describe('IF-009 sync through a shared folder', () => {
  it('two devices converge: create, edit, delete', () => {
    const a = device('a');
    const b = device('b');
    a.sessions.createSession({ id: 's1' });
    a.memory.save({ id: 'mem_from_a', title: 'From a', body: 'Written on a.' });
    a.memory.supersede('mem_from_a', { id: 'mem_from_a_v2', title: 'From a v2', body: 'Second take.' });

    const first = syncWithFolder(a, hub);
    expect(first.first).toBe(true);
    expect(first.sent).toContain('session/s1');
    expect(existsSync(join(hub, SYNC_FILE))).toBe(true);

    const pulled = syncWithFolder(b, hub);
    expect(pulled.received).toEqual(expect.arrayContaining(['session/s1', 'vault/mem_from_a']));
    expect(pulled.memoriesAdded).toBe(2);
    expect(pulled.conflicts).toEqual([]);
    expect(b.memory.read('mem_from_a').memory.body).toBe('Written on a.');
    expect(b.memory.read('mem_from_a').status).toBe('superseded');

    b.sessions.appendMessage('s1', say('edited on b'));
    b.sessions.createSession({ id: 's2' });
    syncWithFolder(b, hub);
    const back = syncWithFolder(a, hub);
    expect(back.received).toEqual(['session/s1', 'session/s2']);
    expect(lastText(a, 's1')).toBe('edited on b');

    a.sessions.deleteSession('s2');
    syncWithFolder(a, hub);
    const gone = syncWithFolder(b, hub);
    expect(gone.deleted).toEqual(['session/s2']);
    expect(b.sessions.getSession('s2')).toBeUndefined();

    // Nothing changed since: a further sync is a no-op on both sides.
    expect(syncWithFolder(a, hub)).toMatchObject({ received: [], sent: [], deleted: [], conflicts: [] });
  });

  it('conflict: the later updatedAt wins and the other copy is kept', () => {
    const a = device('a');
    const b = device('b');
    a.sessions.createSession({ id: 's1' });
    syncWithFolder(a, hub);
    syncWithFolder(b, hub);

    writeSession(a, 's1', 'older edit on a', 1_000);
    writeSession(b, 's1', 'newer edit on b', 2_000);
    syncWithFolder(a, hub);
    const report = syncWithFolder(b, hub);
    expect(report.conflicts).toEqual([{ key: 'session/s1', kept: 'local' }]);

    const saved = b.storage.keys('sync/conflicts/').map((k) => b.storage.get<{ other: { updatedAt: number } }>(k));
    expect(saved.map((c) => c?.other.updatedAt)).toEqual([1_000]);

    syncWithFolder(a, hub);
    expect(lastText(a, 's1')).toBe('newer edit on b');
    expect(lastText(b, 's1')).toBe('newer edit on b');
  });

  it('a change beats a delete', () => {
    const a = device('a');
    const b = device('b');
    a.sessions.createSession({ id: 's1' });
    syncWithFolder(a, hub);
    syncWithFolder(b, hub);

    a.sessions.deleteSession('s1');
    writeSession(b, 's1', 'kept on b', 5_000);
    syncWithFolder(a, hub);
    expect(syncWithFolder(b, hub).conflicts).toEqual([{ key: 'session/s1', kept: 'local' }]);
    syncWithFolder(a, hub);
    expect(lastText(a, 's1')).toBe('kept on b');
  });

  it('a missing folder fails; a busy folder is refused until its lock goes stale', () => {
    const a = device('a');
    const missing = join(root, 'not-mounted');
    expect(() => syncWithFolder(a, missing)).toThrow(/not found/);
    expect(existsSync(missing)).toBe(false);

    const lock = join(hub, 'uas-sync.lock');
    writeFileSync(lock, '');
    expect(() => syncWithFolder(a, hub)).toThrow(/busy/);
    const old = new Date(Date.now() - 11 * 60_000);
    utimesSync(lock, old, old);
    expect(syncWithFolder(a, hub).first).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });

  it('a tampered folder changes nothing and releases the lock', () => {
    const a = device('a');
    a.sessions.createSession({ id: 's1' });
    syncWithFolder(a, hub);
    const snapshot = readSnapshot(join(hub, SYNC_FILE));
    writeFileSync(
      join(hub, SYNC_FILE),
      resign({ ...snapshot, entries: { ...snapshot.entries, 'risk/r1': { id: 'r1' } } })
    );

    const b = device('b');
    expect(() => syncWithFolder(b, hub)).toThrow(/not user data/);
    expect(b.storage.keys()).toEqual([]);
    expect(readdirSync(hub)).toEqual([SYNC_FILE]);
  });
});

describe('IF-009 CLI: uas backup / restore / sync', () => {
  it('backs up, refuses to overwrite, restores with a safety copy, and syncs', async () => {
    const project = join(root, 'project');
    mkdirSync(project);
    const home = join(root, 'home');
    const runtime = createRuntime({
      provider: mockProvider({ responses: [textResponse('unused')] }),
      cwd: project,
      storage: createStorage({ backend: 'memory' }),
      memoryRoot: join(home, 'memory'),
    });
    runtime.sessions.createSession({ id: 'cli-session' });
    const out: string[] = [];
    const err: string[] = [];
    const ctx: CliContext = {
      cwd: project,
      config: { ...loadConfig({ cwd: project }), homeDir: home },
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      runtime,
    };
    const cli = createCli();

    expect(await cli.execute('backup', ['data.json'], ctx)).toBe(0);
    expect(out[0]).toContain('Backup written');
    expect(await cli.execute('backup', ['data.json'], ctx)).toBe(1);
    expect(err.at(-1)).toContain('--force');

    expect(await cli.execute('restore', ['data.json'], ctx)).toBe(0);
    expect(readdirSync(join(home, 'backups'))).toHaveLength(1);

    writeFileSync(join(project, 'bad.json'), '{}');
    expect(await cli.execute('restore', ['bad.json'], ctx)).toBe(1);
    expect(err.at(-1)).toContain('not a UAS snapshot');

    expect(await cli.execute('sync', [hub], ctx)).toBe(0);
    expect(out.at(-1)).toContain('(first sync)');
    expect(await cli.execute('sync', [], ctx)).toBe(2);
    runtime.close();
  });
});
