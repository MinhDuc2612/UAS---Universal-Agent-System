/**
 * UAS — Memory vault (RT-004).
 *
 * Design:
 * - **Markdown is the source of truth** for memory *content*. Each memory is a
 *   single `.md` file under `<rootDir>/<scope>/<kind>s/<id>.md`.
 * - **SQLite (via `StorageBackend`) is the index** for fast search and for the
 *   mutable *lifecycle status* (active / superseded / rejected). The index is
 *   derived and rebuildable; the Markdown files are not.
 * - **Writes are create-only.** A memory file is created exactly once
 *   (`O_CREAT | O_EXCL`); it is never overwritten. Supersession is therefore
 *   expressed by (a) creating a *new* memory that links to the old one, and
 *   (b) flipping the old memory's *index* status to `superseded`. The old
 *   Markdown file is left untouched.
 * - **Secrets are rejected before any write** (SG-003). `save` scans the
 *   normalized document and throws before a file is created.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { StorageBackend } from '../storage/index.js';
import {
  MEMORY_KINDS,
  MEMORY_SCOPES,
  MEMORY_SCHEMA_VERSION,
  type MemoryDocument,
  type MemoryKind,
  type MemoryScope,
  type MemoryStatus,
  normalizeMemory,
  parseMemoryDocument,
  serializeMemoryDocument,
  validateSlug,
} from './format.js';
import { findPotentialSecrets } from './secret-scanner.js';

const INDEX_PREFIX = 'vault/';

/**
 * Validate a memory document that arrives from outside (backup file, sync
 * peer): parse + schema checks + secret scan (SG-003). Throws on any problem.
 */
export function checkMemoryImport(raw: string): MemoryDocument {
  const memory = parseMemoryDocument(raw, '<imported memory>');
  const secretKinds = findPotentialSecrets(memory);
  if (secretKinds.length > 0) {
    throw new Error(`Refusing to import memory ${memory.id}: suspected secret (${secretKinds.join(', ')}).`);
  }
  return memory;
}

/** A record in the derived SQLite index. */
export interface VaultIndexRecord {
  id: string;
  path: string;
  status: MemoryStatus;
  supersededBy?: string;
  title: string;
  body: string;
  tags: string[];
  kind: MemoryKind;
  scope: MemoryScope;
  sourceHarness: string;
  targetHarnesses: string[];
  createdAt: string;
  updatedAt: string;
}

export interface MemoryVaultOptions {
  /** Root directory for the Markdown source of truth. */
  rootDir: string;
  /** Storage backend used for the derived index. */
  storage: StorageBackend;
  /** Injectable clock returning an ISO-8601 timestamp. Defaults to `Date.now`. */
  now?: () => string;
  /** Injectable id generator. Defaults to a timestamp+random id. */
  idFactory?: () => string;
}

/** Input for creating a memory. `title` and `body` are required. */
export interface SaveMemoryInput {
  title: string;
  body: string;
  kind?: MemoryKind;
  scope?: MemoryScope;
  sourceHarness?: string;
  targetHarnesses?: string[];
  tags?: string[];
  links?: string[];
  /** Explicit id. When omitted, one is generated. */
  id?: string;
}

export interface SearchOptions {
  kinds?: MemoryKind[];
  scope?: MemoryScope;
  targetHarness?: string;
  limit?: number;
}

export interface SearchResult {
  memory: Omit<MemoryDocument, 'body'>;
  score: number;
  excerpt: string;
}

export interface MemoryRead {
  memory: MemoryDocument;
  status: MemoryStatus;
  supersededBy?: string;
}

const MAX_QUERY_CHARS = 512;
const MAX_RESULTS = 100;

function defaultId(now: string): string {
  const day = now.slice(0, 10).replace(/-/g, '');
  const random = randomUUID().replace(/-/g, '').slice(0, 20);
  return `mem_${day}_${random}`;
}

function tokenize(value: string): string[] {
  return value.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? [];
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let offset = 0;
  while (count < 8) {
    const index = haystack.indexOf(needle, offset);
    if (index < 0) break;
    count += 1;
    offset = index + needle.length;
  }
  return count;
}

function scoreMemory(record: VaultIndexRecord, query: string): number {
  const normalizedQuery = query.toLowerCase();
  const tokens = Array.from(new Set(tokenize(query)));
  const title = record.title.toLowerCase();
  const body = record.body.toLowerCase();
  const tags = record.tags.map((t) => t.toLowerCase());
  const metadata = [record.kind, record.scope, record.sourceHarness, ...record.targetHarnesses].join(' ').toLowerCase();
  const phraseScore = title.includes(normalizedQuery) ? 20 : body.includes(normalizedQuery) ? 5 : 0;
  return tokens.reduce(
    (score, token) =>
      score +
      (title.includes(token) ? 8 : 0) +
      (tags.includes(token) ? 6 : 0) +
      (metadata.includes(token) ? 3 : 0) +
      Math.min(countOccurrences(body, token), 5),
    phraseScore
  );
}

function buildExcerpt(body: string, query: string, maxChars = 240): string {
  const normalized = body.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  const tokens = tokenize(query);
  const lower = normalized.toLowerCase();
  const matchIndex = tokens.reduce((best, token) => {
    const index = lower.indexOf(token);
    if (index < 0) return best;
    return best < 0 ? index : Math.min(best, index);
  }, -1);
  const start = Math.max(0, (matchIndex < 0 ? 0 : matchIndex) - 60);
  const prefix = start > 0 ? '…' : '';
  const suffix = start + maxChars < normalized.length ? '…' : '';
  return `${prefix}${normalized.slice(start, start + maxChars)}${suffix}`;
}

export class MemoryVault {
  private readonly rootDir: string;
  private readonly storage: StorageBackend;
  private readonly now: () => string;
  private readonly idFactory: () => string;

  constructor(options: MemoryVaultOptions) {
    this.rootDir = options.rootDir;
    this.storage = options.storage;
    this.now = options.now ?? (() => new Date().toISOString());
    this.idFactory = options.idFactory ?? (() => defaultId(this.now()));
  }

  /**
   * Create a memory. Rejects (throws) if the document contains a known secret
   * shape, or if the id already exists (writes are create-only).
   */
  save(input: SaveMemoryInput): { memory: MemoryDocument; path: string } {
    const now = this.now();
    const id = input.id ?? this.idFactory();
    const memory = normalizeMemory({
      schema: MEMORY_SCHEMA_VERSION,
      id,
      title: input.title,
      kind: input.kind ?? 'note',
      scope: input.scope ?? 'project',
      trust: 'unreviewed',
      status: 'active',
      sourceHarness: input.sourceHarness ?? 'uas',
      targetHarnesses: input.targetHarnesses ?? ['all'],
      tags: input.tags ?? [],
      links: input.links ?? [],
      createdAt: now,
      updatedAt: now,
      body: input.body,
    });

    // SG-003: reject secrets BEFORE any write.
    const secretKinds = findPotentialSecrets(memory);
    if (secretKinds.length > 0) {
      throw new Error(`Refusing to save memory containing a suspected secret (${secretKinds.join(', ')}).`);
    }

    const path = this.filePath(memory.scope, memory.kind, memory.id);
    mkdirSync(join(this.rootDir, memory.scope, `${memory.kind}s`), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(path, serializeMemoryDocument(memory), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error && (error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new Error(`Memory ${memory.id} already exists; writes are create-only.`);
      }
      throw error;
    }

    this.writeIndex(this.toIndexRecord(memory, 'active'));
    return { memory, path };
  }

  /**
   * Create a new memory that supersedes `oldId`. The old memory's Markdown file
   * is left untouched (create-only); its *index* status is flipped to
   * `superseded` and linked to the new id.
   */
  supersede(oldId: string, input: SaveMemoryInput): { memory: MemoryDocument; path: string } {
    const oldRecord = this.readIndex(oldId);
    if (!oldRecord) {
      throw new Error(`Cannot supersede unknown memory ${oldId}.`);
    }
    if (oldRecord.status !== 'active') {
      throw new Error(`Cannot supersede memory ${oldId} (status: ${oldRecord.status}).`);
    }
    const links = input.links && input.links.includes(oldId) ? input.links : [...(input.links ?? []), oldId];
    const saveInput: SaveMemoryInput = { ...input, links };
    if (input.id !== undefined) saveInput.id = input.id;
    const { memory, path } = this.save(saveInput);
    this.writeIndex({ ...this.readIndex(oldId)!, status: 'superseded', supersededBy: memory.id });
    return { memory, path };
  }

  /** Read a memory's content (Markdown source of truth) plus its index status. */
  read(id: string): MemoryRead {
    const record = this.readIndex(id);
    if (!record) throw new Error(`Memory ${id} not found.`);
    // Index paths are relative to rootDir (portable across machines); records
    // written by older versions hold absolute paths, which resolve() keeps.
    const path = resolve(this.rootDir, record.path);
    const memory = parseMemoryDocument(readFileSync(path, 'utf8'), path);
    return { memory, status: record.status, ...(record.supersededBy ? { supersededBy: record.supersededBy } : {}) };
  }

  /** Bounded search over the index. Only `active` memories are returned. */
  search(query: string, options: SearchOptions = {}): SearchResult[] {
    const normalizedQuery = typeof query === 'string' ? query.trim() : '';
    if (normalizedQuery.length > MAX_QUERY_CHARS) {
      throw new Error(`memory search query is too long (maximum ${MAX_QUERY_CHARS} characters).`);
    }
    const kinds = options.kinds;
    const scope = options.scope;
    const targetHarness = options.targetHarness ? validateSlug(options.targetHarness, 'target harness') : undefined;
    const limit = Math.max(1, Math.min(options.limit ?? 20, MAX_RESULTS));

    const results: SearchResult[] = [];
    for (const key of this.storage.keys(INDEX_PREFIX)) {
      const record = this.storage.get<VaultIndexRecord>(key);
      if (!record || record.status !== 'active') continue;
      if (kinds && kinds.length > 0 && !kinds.includes(record.kind)) continue;
      if (scope && record.scope !== scope) continue;
      if (targetHarness && !record.targetHarnesses.includes('all') && !record.targetHarnesses.includes(targetHarness))
        continue;
      const score = normalizedQuery ? scoreMemory(record, normalizedQuery) : 0;
      if (score === 0) continue;
      results.push({
        memory: {
          schema: MEMORY_SCHEMA_VERSION,
          id: record.id,
          title: record.title,
          kind: record.kind,
          scope: record.scope,
          trust: 'unreviewed',
          status: record.status,
          sourceHarness: record.sourceHarness,
          targetHarnesses: record.targetHarnesses,
          tags: record.tags,
          links: [],
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
        },
        score,
        excerpt: buildExcerpt(record.body, normalizedQuery),
      });
    }

    results.sort(
      (a, b) =>
        b.score - a.score ||
        b.memory.updatedAt.localeCompare(a.memory.updatedAt) ||
        a.memory.id.localeCompare(b.memory.id)
    );
    return results.slice(0, limit);
  }

  /** Every indexed memory (any status) without body or path, newest first — for browsing (CC-008). */
  entries(): Omit<VaultIndexRecord, 'body' | 'path'>[] {
    return this.storage
      .keys(INDEX_PREFIX)
      .map((key) => this.storage.get<VaultIndexRecord>(key))
      .filter((r): r is VaultIndexRecord => r !== undefined)
      .map(({ body: _body, path: _path, ...rest }) => rest)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** All indexed memory ids (any status). */
  list(): string[] {
    return this.storage.keys(INDEX_PREFIX).map((key) => key.slice(INDEX_PREFIX.length));
  }

  /**
   * Rebuild the index from the Markdown files on disk (source of truth).
   * Lifecycle status (`superseded`/`rejected`) is index-only — the Markdown
   * does not store it — so the prior index is captured first and each
   * re-indexed memory keeps its previous status (bug 5). Only vault keys are
   * removed; the shared StorageBackend also holds sessions, tasks, and other
   * subsystems' data, so a full `clear()` is never used (bug 6).
   */
  rebuildIndex(): number {
    // Parse every file BEFORE touching the index: one bad file must throw
    // without wiping the existing index (and its lifecycle statuses).
    const documents = this.documents();
    const priorKeys = this.storage.keys(INDEX_PREFIX);
    const prior = new Map<string, VaultIndexRecord>();
    for (const key of priorKeys) {
      const record = this.storage.get<VaultIndexRecord>(key);
      if (record) prior.set(record.id, record);
    }
    for (const key of priorKeys) {
      this.storage.delete(key);
    }
    for (const { memory } of documents) {
      const previous = prior.get(memory.id);
      const status: MemoryStatus = previous?.status ?? 'active';
      const record = this.toIndexRecord(memory, status);
      if (previous?.supersededBy) record.supersededBy = previous.supersededBy;
      this.writeIndex(record);
    }
    return documents.length;
  }

  /** Raw Markdown of every memory file (for backup and sync, IF-009). */
  exportDocuments(): string[] {
    return this.documents().map((d) => d.raw);
  }

  /**
   * Write a memory file received from a backup or a sync peer. Same rules as
   * `save`: validated, secret-scanned (SG-003), create-only. The path comes
   * from the parsed scope/kind/id, never from the sender. Does not touch the
   * index; call `rebuildIndex` after importing. Returns false when the memory
   * already exists (the local file is kept).
   */
  importDocument(raw: string): boolean {
    const memory = checkMemoryImport(raw);
    mkdirSync(join(this.rootDir, memory.scope, `${memory.kind}s`), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(this.filePath(memory.scope, memory.kind, memory.id), raw, {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });
      return true;
    } catch (error) {
      if (error && (error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
  }

  private documents(): Array<{ memory: MemoryDocument; raw: string }> {
    const out: Array<{ memory: MemoryDocument; raw: string }> = [];
    for (const scope of MEMORY_SCOPES) {
      for (const kind of MEMORY_KINDS) {
        const dir = join(this.rootDir, scope, `${kind}s`);
        let files: string[];
        try {
          files = readdirSync(dir);
        } catch {
          continue; // Directory may not exist; that's fine.
        }
        for (const file of files.sort()) {
          if (!file.endsWith('.md')) continue;
          const path = join(dir, file);
          const raw = readFileSync(path, 'utf8');
          out.push({ memory: parseMemoryDocument(raw, path), raw });
        }
      }
    }
    return out;
  }

  private filePath(scope: MemoryScope, kind: MemoryKind, id: string): string {
    return join(this.rootDir, scope, `${kind}s`, `${id}.md`);
  }

  private toIndexRecord(memory: MemoryDocument, status: MemoryStatus): VaultIndexRecord {
    return {
      id: memory.id,
      // Relative + '/'-separated so the record is identical on every machine.
      path: `${memory.scope}/${memory.kind}s/${memory.id}.md`,
      status,
      title: memory.title,
      body: memory.body,
      tags: memory.tags,
      kind: memory.kind,
      scope: memory.scope,
      sourceHarness: memory.sourceHarness,
      targetHarnesses: memory.targetHarnesses,
      createdAt: memory.createdAt,
      updatedAt: memory.updatedAt,
    };
  }

  private writeIndex(record: VaultIndexRecord): void {
    this.storage.set(`${INDEX_PREFIX}${record.id}`, record);
  }

  private readIndex(id: string): VaultIndexRecord | undefined {
    return this.storage.get<VaultIndexRecord>(`${INDEX_PREFIX}${id}`);
  }
}
