import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createStorage, type StorageBackend } from '../../src/runtime/storage/index.js';

function crudRoundtrip(backend: StorageBackend): void {
  expect(backend.get('missing')).toBeUndefined();
  backend.set('a', { n: 1 });
  backend.set('b', 'text');
  backend.set('c', [1, 2, 3]);
  expect(backend.get<{ n: number }>('a')).toEqual({ n: 1 });
  expect(backend.get<string>('b')).toBe('text');
  expect(backend.get<number[]>('c')).toEqual([1, 2, 3]);
  // upsert
  backend.set('a', { n: 2 });
  expect(backend.get<{ n: number }>('a')).toEqual({ n: 2 });
  // delete
  expect(backend.delete('a')).toBe(true);
  expect(backend.delete('a')).toBe(false);
  expect(backend.get('a')).toBeUndefined();
  // keys + prefix
  backend.set('ns/x', 1);
  backend.set('ns/y', 2);
  expect(backend.keys()).toEqual(['b', 'c', 'ns/x', 'ns/y']);
  expect(backend.keys('ns/')).toEqual(['ns/x', 'ns/y']);
  // clear
  backend.clear();
  expect(backend.keys()).toEqual([]);
}

describe('storage abstraction', () => {
  it('in-memory backend: full CRUD + prefix + clear', () => {
    const backend = createStorage({ backend: 'memory' });
    crudRoundtrip(backend);
    backend.close();
  });

  it('sqlite backend: full CRUD + prefix + clear', () => {
    const dir = mkdtempSync(join(tmpdir(), 'uas-storage-'));
    try {
      const backend = createStorage({ backend: 'sqlite', sqlitePath: join(dir, 'test.db') });
      crudRoundtrip(backend);
      backend.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sqlite backend persists across reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'uas-storage-'));
    const path = join(dir, 'persist.db');
    try {
      const first = createStorage({ backend: 'sqlite', sqlitePath: path });
      first.set('kept', { v: 42 });
      first.close();

      const second = createStorage({ backend: 'sqlite', sqlitePath: path });
      expect(second.get<{ v: number }>('kept')).toEqual({ v: 42 });
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sqlite backend creates a missing home dir on first run', () => {
    const dir = mkdtempSync(join(tmpdir(), 'uas-storage-'));
    try {
      const backend = createStorage({ backend: 'sqlite', sqlitePath: join(dir, 'fresh', '.uas', 'uas.sqlite') });
      backend.set('first', true);
      expect(backend.get('first')).toBe(true);
      backend.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('createStorage requires sqlitePath for sqlite backend', () => {
    expect(() => createStorage({ backend: 'sqlite' })).toThrow(/sqlitePath/);
  });

  it('backend is swappable: same contract on both (IN: pluggable)', () => {
    const mem = createStorage({ backend: 'memory' });
    const dir = mkdtempSync(join(tmpdir(), 'uas-storage-'));
    let sqlite: StorageBackend | null = null;
    try {
      sqlite = createStorage({ backend: 'sqlite', sqlitePath: join(dir, 'swap.db') });
      const value = { nested: { list: [1, 2] }, s: 'x' };
      mem.set('same/key', value);
      sqlite.set('same/key', value);
      expect(mem.get('same/key')).toEqual(sqlite.get('same/key'));
      expect(mem.keys('same/')).toEqual(sqlite.keys('same/'));
    } finally {
      sqlite?.close();
      mem.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
