/**
 * UAS — Storage abstraction (D1 runtime).
 *
 * Local-first key-value storage with a pluggable backend interface.
 * SQLite (better-sqlite3) is the default backend; an in-memory backend
 * is provided for tests and ephemeral sessions.
 *
 * Values are JSON-serialized. Keys are opaque strings — use namespaced
 * prefixes (e.g. `vault/`, `ecosystem/`) to avoid collisions.
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';

/** Pluggable storage backend contract. */
export interface StorageBackend {
  readonly name: string;
  /** Open/initialize the backend. Must be idempotent. */
  init(): void;
  /** Close and release resources. */
  close(): void;
  /** Read a value. Returns undefined when the key is absent. */
  get<T>(key: string): T | undefined;
  /** Write (upsert) a value. */
  set(key: string, value: unknown): void;
  /** Delete a key. Returns true when the key existed. */
  delete(key: string): boolean;
  /** List keys, optionally filtered by prefix. Sorted ascending. */
  keys(prefix?: string): string[];
  /** Remove all keys. */
  clear(): void;
}

/** In-memory backend. Used by tests and ephemeral sessions. */
export class InMemoryBackend implements StorageBackend {
  readonly name = 'memory';
  private readonly store = new Map<string, string>();

  init(): void {}

  close(): void {
    this.store.clear();
  }

  get<T>(key: string): T | undefined {
    const raw = this.store.get(key);
    return raw === undefined ? undefined : (JSON.parse(raw) as T);
  }

  set(key: string, value: unknown): void {
    this.store.set(key, JSON.stringify(value));
  }

  delete(key: string): boolean {
    return this.store.delete(key);
  }

  keys(prefix?: string): string[] {
    const out: string[] = [];
    for (const key of this.store.keys()) {
      if (prefix === undefined || key.startsWith(prefix)) out.push(key);
    }
    return out.sort();
  }

  clear(): void {
    this.store.clear();
  }
}

/**
 * IF-007 schema migrations, in order. The database's `user_version` is the
 * number applied. Append only: never edit or reorder a shipped step.
 */
export const MIGRATIONS: readonly ((db: Database.Database) => void)[] = [
  (db) => db.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)'),
];

/** Apply pending migrations, each in its own transaction. A newer database is refused. */
export function migrate(db: Database.Database, steps = MIGRATIONS): number {
  const at = db.pragma('user_version', { simple: true }) as number;
  if (at > steps.length) {
    throw new Error(`Storage schema v${at} is newer than this UAS (v${steps.length}): update UAS first`);
  }
  for (let v = at; v < steps.length; v++) {
    db.transaction(() => {
      steps[v]!(db);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
  return steps.length;
}

/** SQLite backend (default). Synchronous via better-sqlite3. */
export class SqliteBackend implements StorageBackend {
  readonly name = 'sqlite';
  private db: Database.Database | null = null;

  constructor(private readonly path: string) {}

  private get conn(): Database.Database {
    if (this.db === null) throw new Error(`SqliteBackend not initialized (path: ${this.path})`);
    return this.db;
  }

  init(): void {
    if (this.db !== null) return;
    // First run on a fresh machine: the UAS home dir may not exist yet.
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    this.db = new Database(this.path);
    this.db.pragma('journal_mode = WAL');
    migrate(this.db);
  }

  /** The schema version of the open database (IF-007). */
  schemaVersion(): number {
    return this.conn.pragma('user_version', { simple: true }) as number;
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }

  get<T>(key: string): T | undefined {
    const row = this.conn.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
    return row === undefined ? undefined : (JSON.parse(row.value) as T);
  }

  set(key: string, value: unknown): void {
    this.conn
      .prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value));
  }

  delete(key: string): boolean {
    return this.conn.prepare('DELETE FROM kv WHERE key = ?').run(key).changes > 0;
  }

  /**
   * Note: prefix is interpolated into a LIKE pattern, so `%`/`_` in the
   * prefix act as wildcards. Keys are UAS-controlled; this is acceptable.
   */
  keys(prefix?: string): string[] {
    const rows = (
      prefix === undefined
        ? this.conn.prepare('SELECT key FROM kv ORDER BY key').all()
        : this.conn.prepare('SELECT key FROM kv WHERE key LIKE ? ORDER BY key').all(`${prefix}%`)
    ) as Array<{ key: string }>;
    return rows.map((r) => r.key);
  }

  clear(): void {
    this.conn.exec('DELETE FROM kv');
  }
}

export type StorageBackendKind = 'sqlite' | 'memory';

export interface CreateStorageOptions {
  /** Backend to use. Defaults to `sqlite`. */
  backend?: StorageBackendKind;
  /** SQLite file path. Required when backend is `sqlite`. */
  sqlitePath?: string;
}

/** Create and initialize a storage backend. */
export function createStorage(options: CreateStorageOptions = {}): StorageBackend {
  const kind = options.backend ?? 'sqlite';
  if (kind === 'memory') {
    const backend = new InMemoryBackend();
    backend.init();
    return backend;
  }
  const path = options.sqlitePath;
  if (path === undefined) throw new Error('createStorage: sqlitePath is required for the sqlite backend');
  const backend = new SqliteBackend(path);
  backend.init();
  return backend;
}
