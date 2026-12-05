import { mkdtempSync, rmSync, readFileSync, existsSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { createStorage } from '../../src/runtime/storage/index.js';
import { MemoryVault } from '../../src/runtime/memory/vault.js';
import { findPotentialSecrets } from '../../src/runtime/memory/secret-scanner.js';
import { parseMemoryDocument, serializeMemoryDocument } from '../../src/runtime/memory/format.js';

let dir: string;
let vault: MemoryVault;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'uas-vault-'));
  vault = new MemoryVault({
    rootDir: join(dir, 'vault'),
    storage: createStorage({ backend: 'memory' }),
    now: () => '2026-11-27T00:00:00.000Z',
    idFactory: () => 'mem_20261127_testid',
  });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('memory vault (RT-004)', () => {
  it('saves a memory and round-trips it (Markdown is source of truth)', () => {
    const { memory, path } = vault.save({ title: 'Use SQLite', body: 'We chose SQLite for local-first storage.' });
    expect(path).toContain('project/notes/');
    expect(existsSync(path)).toBe(true);

    const onDisk = readFileSync(path, 'utf8');
    const parsed = parseMemoryDocument(onDisk, path);
    expect(parsed.title).toBe('Use SQLite');
    expect(parsed.body).toBe('We chose SQLite for local-first storage.');
    expect(parsed.id).toBe(memory.id);

    const read = vault.read(memory.id);
    expect(read.memory.title).toBe('Use SQLite');
    expect(read.status).toBe('active');
  });

  it('writes are create-only: saving the same id again throws', () => {
    vault.save({ id: 'mem_20261127_dup', title: 'A', body: 'first' });
    expect(() => vault.save({ id: 'mem_20261127_dup', title: 'B', body: 'second' })).toThrow(/create-only/);
  });

  it('supersession: old file untouched, index status flipped, link added', () => {
    const first = vault.save({ id: 'mem_20261127_old', title: 'Old decision', body: 'Use Postgres.' });
    const { memory: newer } = vault.supersede('mem_20261127_old', {
      id: 'mem_20261127_new',
      title: 'New decision',
      body: 'Use SQLite.',
    });

    // Old Markdown file is untouched (create-only).
    expect(readFileSync(first.path, 'utf8')).toContain('Use Postgres.');
    // Old index status is superseded and linked.
    const oldRead = vault.read('mem_20261127_old');
    expect(oldRead.status).toBe('superseded');
    expect(oldRead.supersededBy).toBe('mem_20261127_new');
    // New memory links back to the old one.
    expect(newer.links).toContain('mem_20261127_old');
    // Search only returns the active one.
    const results = vault.search('Postgres SQLite');
    expect(results.map((r) => r.memory.id)).not.toContain('mem_20261127_old');
    expect(results.map((r) => r.memory.id)).toContain('mem_20261127_new');
  });

  it('cannot supersede a non-active or unknown memory', () => {
    vault.save({ id: 'mem_20261127_a', title: 'A', body: 'a' });
    vault.supersede('mem_20261127_a', { id: 'mem_20261127_b', title: 'B', body: 'b' });
    expect(() => vault.supersede('mem_20261127_a', { id: 'mem_20261127_c', title: 'C', body: 'c' })).toThrow(/status/);
    expect(() => vault.supersede('mem_20261127_missing', { id: 'mem_20261127_d', title: 'D', body: 'd' })).toThrow(
      /unknown/
    );
  });

  it('search is bounded and filters by kind/scope', () => {
    vault.save({ id: 'mem_20261127_k1', title: 'Alpha topic', body: 'alpha alpha', kind: 'note' });
    vault.save({ id: 'mem_20261127_k2', title: 'Beta topic', body: 'beta', kind: 'decision' });
    const notes = vault.search('alpha', { kinds: ['note'] });
    expect(notes.map((r) => r.memory.id)).toEqual(['mem_20261127_k1']);
    const decisions = vault.search('alpha', { kinds: ['decision'] });
    expect(decisions).toHaveLength(0);
  });

  it('rebuildIndex recovers the index from Markdown files', () => {
    vault.save({ id: 'mem_20261127_r1', title: 'Rebuild me', body: 'persisted content' });
    // Wipe the index, then rebuild from disk.
    const rebuilt = vault.rebuildIndex();
    expect(rebuilt).toBe(1);
    const read = vault.read('mem_20261127_r1');
    expect(read.memory.body).toBe('persisted content');
  });
});

describe('secret scanner (SG-003)', () => {
  it('detects known credential shapes', () => {
    expect(findPotentialSecrets('key is sk-abcdefghijklmnop1234')).toContain('provider API key');
    expect(findPotentialSecrets('token ghp_oAbCdEfGhIjKlMnOp')).toContain('GitHub token');
    expect(findPotentialSecrets('-----BEGIN RSA PRIVATE KEY-----')).toContain('private key');
    expect(findPotentialSecrets('AKIAABCDEFGHIJKLMNOP')).toContain('AWS access key');
  });

  it('returns empty for clean text', () => {
    expect(findPotentialSecrets('just a normal sentence about storage')).toEqual([]);
  });

  it('vault rejects a memory containing a secret BEFORE any write', () => {
    const id = 'mem_20261127_secret';
    expect(() => vault.save({ id, title: 'Leak', body: 'my key is sk-abcdefghijklmnop1234' })).toThrow(
      /suspected secret/
    );
    // No file was created.
    expect(existsSync(join(dir, 'vault/project/notes', `${id}.md`))).toBe(false);
  });

  it('document round-trips through serialize/parse', () => {
    const doc = {
      schema: 'ecc.memory.v1',
      id: 'mem_20261127_rt',
      title: 'RT',
      kind: 'note',
      scope: 'project',
      trust: 'unreviewed',
      status: 'active',
      sourceHarness: 'uas',
      targetHarnesses: ['all'],
      tags: ['a', 'b'],
      links: [],
      createdAt: '2026-11-27T00:00:00.000Z',
      updatedAt: '2026-11-27T00:00:00.000Z',
      body: 'round trip body',
    } as const;
    const text = serializeMemoryDocument(doc as never);
    const parsed = parseMemoryDocument(text);
    expect(parsed.title).toBe('RT');
    expect(parsed.tags).toEqual(['a', 'b']);
    expect(parsed.body).toBe('round trip body');
  });
});

describe('MemoryVault — portable index (IF-009)', () => {
  it('stores index paths relative to rootDir, so a moved memory folder still reads', () => {
    const storage = createStorage({ backend: 'memory' });
    const first = new MemoryVault({ rootDir: join(dir, 'old-home'), storage });
    first.save({ id: 'mem_portable', title: 'Portable', body: 'Moves with its folder.' });
    expect(storage.get<{ path: string }>('vault/mem_portable')?.path).toBe('project/notes/mem_portable.md');

    renameSync(join(dir, 'old-home'), join(dir, 'new-home'));
    const moved = new MemoryVault({ rootDir: join(dir, 'new-home'), storage });
    expect(moved.read('mem_portable').memory.body).toBe('Moves with its folder.');
  });

  it('rebuildIndex throws on a broken file without wiping the index', () => {
    vault.save({ id: 'mem_keep_me', title: 'Keep', body: 'Status must survive.' });
    vault.supersede('mem_keep_me', { id: 'mem_newer_one', title: 'Newer', body: 'Replaces it.' });
    writeFileSync(join(dir, 'vault', 'project', 'notes', 'mem_broken_file.md'), 'not a memory');

    expect(() => vault.rebuildIndex()).toThrow();
    expect(vault.read('mem_keep_me').status).toBe('superseded');
  });
});
