/**
 * UAS — Offline & synchronization (IF-009).
 *
 * UAS is local-first: it never needs a network, an account or a server. This
 * module adds what a local-first app still needs:
 *
 * - **Backup / restore**: one JSON snapshot file with a SHA-256 checksum.
 *   Restore never deletes local data; it adds and overwrites only.
 * - **Sync when connected**: a shared folder (USB drive, NAS, Syncthing,
 *   iCloud Drive, …) holds one snapshot. Each device does a three-way merge
 *   against the state it last synced with that folder. No server, no account.
 *
 * Scope (security): only user data moves — sessions, tasks, orchestration
 * checkpoints and memories (`DATA_PREFIXES`). Trust and evidence state
 * (ecosystem capability trust, risk ledger, audit log) is never written from
 * a file: a tampered backup or sync folder must not be able to activate a
 * capability or rewrite history. Imported memories pass the same validation
 * and secret scan as `MemoryVault.save` (SG-003).
 *
 * Conflicts: when both sides changed a key since the last sync, the value
 * with the later `updatedAt` wins (tie: this device wins), and a change beats
 * a delete. The losing value is kept under `sync/conflicts/` on this device.
 * Memory files are create-only, so they merge by union and never conflict.
 *
 * ponytail: snapshots are held in memory as one JSON document and the folder
 * is trusted like the user's own files (checksum = damage detection, not
 * authentication). Stream + sign/encrypt when snapshots get large or the
 * folder is shared with other people.
 */
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { StorageBackend } from '../../runtime/storage/index.js';
import { checkMemoryImport, type MemoryVault } from '../../runtime/memory/vault.js';

/** Key prefixes that hold user data, mapped to the record field that must equal the key's id. */
export const DATA_PREFIXES: Readonly<Record<string, string>> = Object.freeze({
  'session/': 'id',
  'task/': 'id',
  'vault/': 'id',
  'orchestration/': 'runId',
});

export const SNAPSHOT_FORMAT = 'uas-snapshot';
export const SNAPSHOT_VERSION = 1;
/** The snapshot file inside a sync folder. */
export const SYNC_FILE = 'uas-sync.json';
const LOCK_FILE = 'uas-sync.lock';
const STALE_LOCK_MS = 10 * 60_000;

export interface Snapshot {
  format: typeof SNAPSHOT_FORMAT;
  version: typeof SNAPSHOT_VERSION;
  createdAt: string;
  /** Storage records, user-data prefixes only. */
  entries: Record<string, unknown>;
  /** Raw Markdown of every memory file. */
  memories: string[];
  /** SHA-256 of `{ entries, memories }`. */
  checksum: string;
}

/** What backup and sync need from a runtime. */
export interface DataStores {
  readonly storage: StorageBackend;
  readonly memory: MemoryVault;
}

export interface RestoreReport {
  records: number;
  memoriesAdded: number;
  /** Memories already present locally (the local file is kept). */
  memoriesKept: number;
}

export interface SyncReport {
  /** True when the folder had no snapshot yet. */
  first: boolean;
  /** Keys taken from the folder. */
  received: string[];
  /** Keys changed here and written to the folder. */
  sent: string[];
  /** Keys deleted here because they were deleted on another device. */
  deleted: string[];
  conflicts: Array<{ key: string; kept: 'local' | 'remote' }>;
  memoriesAdded: number;
}

const snapshotSchema = z.object({
  format: z.literal(SNAPSHOT_FORMAT),
  version: z.literal(SNAPSHOT_VERSION),
  createdAt: z.string(),
  entries: z.record(z.string(), z.unknown()),
  memories: z.array(z.string()),
  checksum: z.string().regex(/^[0-9a-f]{64}$/),
});

function hashOf(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function dataPrefix(key: string): string | undefined {
  return Object.keys(DATA_PREFIXES).find((prefix) => key.startsWith(prefix) && key.length > prefix.length);
}

function checkEntry(key: string, value: unknown, label: string): void {
  const prefix = dataPrefix(key);
  if (prefix === undefined) {
    throw new Error(`${label}: "${key}" is not user data; refusing to import it.`);
  }
  const idField = DATA_PREFIXES[prefix] as string;
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    (value as Record<string, unknown>)[idField] !== key.slice(prefix.length)
  ) {
    throw new Error(`${label}: record "${key}" does not match its key.`);
  }
}

/**
 * Capture all user data. Rebuilds the memory index first so every index
 * record is in its portable form and matches the files on disk.
 */
export function takeSnapshot(stores: DataStores, now: () => Date = () => new Date()): Snapshot {
  stores.memory.rebuildIndex();
  const entries: Record<string, unknown> = {};
  for (const prefix of Object.keys(DATA_PREFIXES)) {
    for (const key of stores.storage.keys(prefix)) entries[key] = stores.storage.get(key);
  }
  const memories = stores.memory.exportDocuments();
  return {
    format: SNAPSHOT_FORMAT,
    version: SNAPSHOT_VERSION,
    createdAt: now().toISOString(),
    entries,
    memories,
    checksum: hashOf({ entries, memories }),
  };
}

/**
 * Parse and fully validate a snapshot (schema, checksum, user-data keys,
 * every memory). Throws before anything is applied, so a bad file changes
 * nothing.
 */
export function parseSnapshot(text: string, label = '<snapshot>'): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${label}: not valid JSON.`);
  }
  const parsed = snapshotSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`${label}: not a UAS snapshot (${parsed.error.issues[0]?.message ?? 'invalid'}).`);
  }
  const snapshot = parsed.data as Snapshot;
  const original = raw as Pick<Snapshot, 'entries' | 'memories'>;
  if (hashOf({ entries: original.entries, memories: original.memories }) !== snapshot.checksum) {
    throw new Error(`${label}: checksum mismatch (the file is damaged or was edited).`);
  }
  for (const [key, value] of Object.entries(snapshot.entries)) checkEntry(key, value, label);
  for (const memory of snapshot.memories) checkMemoryImport(memory);
  return snapshot;
}

export function readSnapshot(path: string): Snapshot {
  return parseSnapshot(readFileSync(path, 'utf8'), path);
}

/** Write a snapshot atomically (temp file + rename), owner-only permissions. */
export function writeSnapshot(path: string, snapshot: Snapshot): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(snapshot)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(temp, path);
}

/**
 * Apply a validated snapshot (from `readSnapshot`/`parseSnapshot`). Adds and
 * overwrites; never deletes local records or memory files.
 */
export function restoreSnapshot(stores: DataStores, snapshot: Snapshot): RestoreReport {
  let memoriesAdded = 0;
  for (const memory of snapshot.memories) {
    if (stores.memory.importDocument(memory)) memoriesAdded += 1;
  }
  for (const [key, value] of Object.entries(snapshot.entries)) stores.storage.set(key, value);
  // Restored index records carry lifecycle status; rebuild fixes paths and
  // indexes any memory file that has no record.
  stores.memory.rebuildIndex();
  return {
    records: Object.keys(snapshot.entries).length,
    memoriesAdded,
    memoriesKept: snapshot.memories.length - memoriesAdded,
  };
}

function updatedAtOf(value: unknown): number {
  const at = (value as { updatedAt?: unknown } | undefined)?.updatedAt;
  if (typeof at === 'number') return at;
  if (typeof at === 'string') {
    const ms = Date.parse(at);
    if (!Number.isNaN(ms)) return ms;
  }
  return Number.NEGATIVE_INFINITY;
}

/** Exclusive lock file in the sync folder; a lock older than 10 min is stale. */
function acquireLock(path: string): () => void {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      closeSync(openSync(path, 'wx', 0o600));
      return () => {
        try {
          unlinkSync(path);
        } catch {
          // Already gone; nothing to release.
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let age: number;
      try {
        age = Date.now() - statSync(path).mtimeMs;
      } catch {
        continue; // Released between our open and stat: retry.
      }
      if (age < STALE_LOCK_MS) break;
      unlinkSync(path); // Left by a crashed sync.
    }
  }
  throw new Error(`Sync folder is busy (${path} exists). Another device may be syncing; try again.`);
}

/**
 * Sync user data with a shared folder. The folder must exist (a missing
 * folder usually means the drive is not connected; it is never created).
 */
export function syncWithFolder(stores: DataStores, folder: string, now: () => Date = () => new Date()): SyncReport {
  if (!existsSync(folder) || !statSync(folder).isDirectory()) {
    throw new Error(`Sync folder not found: ${folder} (is the drive connected?)`);
  }
  const release = acquireLock(join(folder, LOCK_FILE));
  try {
    const hubPath = join(folder, SYNC_FILE);
    const remote = existsSync(hubPath) ? readSnapshot(hubPath) : undefined;
    const baseKey = `sync/base/${hashOf(realpathSync(folder)).slice(0, 16)}`;
    const base = new Map(Object.entries(stores.storage.get<Record<string, string>>(baseKey) ?? {}));
    // Read local state BEFORE importing remote memories, so a new remote
    // memory's index record is received, not mistaken for a local change.
    const local = new Map(Object.entries(takeSnapshot(stores, now).entries));
    const remoteEntries = new Map(Object.entries(remote?.entries ?? {}));

    const report: SyncReport = {
      first: remote === undefined,
      received: [],
      sent: [],
      deleted: [],
      conflicts: [],
      memoriesAdded: 0,
    };
    const stamp = now().toISOString();
    const keys = [...new Set([...base.keys(), ...local.keys(), ...remoteEntries.keys()])].sort();
    for (const key of keys) {
      const localHash = local.has(key) ? hashOf(local.get(key)) : undefined;
      const remoteHash = remoteEntries.has(key) ? hashOf(remoteEntries.get(key)) : undefined;
      const baseHash = base.get(key);
      if (localHash === remoteHash) continue;
      if (localHash === baseHash) {
        // Only the folder changed.
        if (remoteHash === undefined) {
          stores.storage.delete(key);
          report.deleted.push(key);
        } else {
          stores.storage.set(key, remoteEntries.get(key));
          report.received.push(key);
        }
        continue;
      }
      if (remoteHash === baseHash) {
        report.sent.push(key); // Only this device changed; written below.
        continue;
      }
      // Both changed: a change beats a delete, else the later updatedAt wins.
      let kept: 'local' | 'remote';
      if (remoteHash === undefined) kept = 'local';
      else if (localHash === undefined) kept = 'remote';
      else kept = updatedAtOf(remoteEntries.get(key)) > updatedAtOf(local.get(key)) ? 'remote' : 'local';
      const other = kept === 'local' ? remoteEntries.get(key) : local.get(key);
      if (other !== undefined) stores.storage.set(`sync/conflicts/${stamp}/${key}`, { key, kept, other });
      if (kept === 'remote') stores.storage.set(key, remoteEntries.get(key));
      report.conflicts.push({ key, kept });
    }

    for (const memory of remote?.memories ?? []) {
      if (stores.memory.importDocument(memory)) report.memoriesAdded += 1;
    }
    const merged = takeSnapshot(stores, now);
    writeSnapshot(hubPath, merged);
    stores.storage.set(
      baseKey,
      Object.fromEntries(Object.entries(merged.entries).map(([key, value]) => [key, hashOf(value)]))
    );
    return report;
  } finally {
    release();
  }
}
