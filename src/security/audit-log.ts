/**
 * UAS — Complete audit log of every agent action (SG-012).
 *
 * An **append-only** record of every agent action: tool calls, file
 * read/write, command execution, network calls, approval decisions, policy
 * violations, DLP decisions, spending-limit breaches, capability imports,
 * subscription sign-in, and token refresh/revocation. Each entry carries
 * timestamp, actor, action, target, outcome, and context — enough for
 * forensic reconstruction.
 *
 * The log is **append-only**: there is no delete or modify path. Entries are
 * written one JSON object per line to a project-scoped JSONL file (the same
 * on-disk shape as the IF-002 trace, so the log is queryable by any tool and
 * survives restarts). Every payload is secret-scrubbed before it is written
 * (reusing the SG-003/IF-002 scrubber), so the log is safe to keep on disk.
 *
 * This is the durable, cross-run governance record. The IF-002 risk ledger is
 * per-run; the audit log is the long-lived forensic log that downstream
 * requirements (SG-011 DLP, IN-017 residency, SG-010 spending, IF-013 SIEM
 * export, SG-019 compliance reports) build on.
 */
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ensureLocalDir, scrubSecrets } from '../infrastructure/observability/scrub.js';

/** The canonical action types an audit entry can record (SG-012). */
export const AUDIT_ACTION_TYPES = Object.freeze([
  'tool.call',
  'file.read',
  'file.write',
  'command.exec',
  'network.call',
  'approval.decision',
  'policy.violation',
  'dlp.decision',
  'spending.breach',
  'capability.import',
  'subscription.signin',
  'token.refresh',
  'token.revoke',
] as const);

export type AuditActionType = (typeof AUDIT_ACTION_TYPES)[number];

/** A single entry in the append-only audit log. */
export interface AuditEntry {
  /** Monotonic sequence number within the log (starts at 1). */
  readonly seq: number;
  /** ISO-8601 timestamp. */
  readonly ts: string;
  /** The actor (agent id / user / system) that performed the action. */
  readonly actor?: string;
  /** The action. Use an `AuditActionType` for canonical kinds, or a free-form string. */
  readonly action: string;
  /** The target of the action (file path, command, endpoint, tool name, ...). */
  readonly target?: string;
  /** The outcome (e.g. `ok`, `denied`, `blocked`, `redacted`, `approved`). */
  readonly outcome?: string;
  /** Additional secret-scrubbed context for forensic reconstruction. */
  readonly context?: Record<string, unknown>;
}

/** A new audit entry (the log assigns `seq` and `ts`). */
export type NewAuditEntry = Omit<AuditEntry, 'seq' | 'ts'>;

/** Filter for `query`. All provided fields must match (AND). */
export interface AuditQuery {
  /** Inclusive lower bound (ISO-8601). */
  readonly since?: string;
  /** Inclusive upper bound (ISO-8601). */
  readonly until?: string;
  readonly actor?: string | readonly string[];
  readonly action?: string | readonly string[];
  readonly target?: string | readonly string[];
}

export interface AuditLogOptions {
  /**
   * The project-scoped audit directory. The log file is written under
   * `<dir>/audit.jsonl`. Defaults to `<cwd>/.uas/audit`.
   */
  readonly dir?: string;
  /** The actor recorded on entries, when known. */
  readonly actor?: string;
}

/** The default, project-scoped audit directory. */
export function defaultAuditDir(cwd: string = process.cwd()): string {
  return join(resolve(cwd), '.uas', 'audit');
}

function inList(value: string, wanted: string | readonly string[]): boolean {
  return Array.isArray(wanted) ? wanted.includes(value) : value === wanted;
}

/**
 * Append-only audit log of every agent action (SG-012).
 */
export class AuditLog {
  private readonly filePath: string;
  private readonly actor: string | undefined;
  private readonly entries: AuditEntry[];
  private readonly listeners = new Set<(entry: AuditEntry) => void>();
  private seq: number;
  /** The file ends in a half line (a crash or power loss mid-write). */
  private torn = false;

  constructor(options: AuditLogOptions = {}) {
    this.actor = options.actor;
    // The folder is made on the first write, so opening the log leaves no trace.
    this.filePath = join(options.dir ?? defaultAuditDir(), 'audit.jsonl');
    this.entries = this.load();
    this.seq = this.entries.at(-1)?.seq ?? 0; // pruned logs keep counting up
  }

  /** The path of the audit log file on disk. */
  get path(): string {
    return this.filePath;
  }

  /** All recorded entries, in append order. */
  get all(): readonly AuditEntry[] {
    return this.entries;
  }

  /** The number of recorded entries. */
  get size(): number {
    return this.entries.length;
  }

  /**
   * Append an audit entry. Assigns `seq` and `ts`, scrubs the payload, and
   * appends it as a single JSON line. Returns the recorded entry.
   */
  record(entry: NewAuditEntry): AuditEntry {
    const actor = entry.actor ?? this.actor;
    const recorded: AuditEntry = {
      seq: ++this.seq,
      ts: new Date().toISOString(),
      ...(actor !== undefined ? { actor } : {}),
      action: entry.action,
      ...(entry.target !== undefined ? { target: entry.target } : {}),
      ...(entry.outcome !== undefined ? { outcome: entry.outcome } : {}),
      ...(entry.context !== undefined ? { context: scrubSecrets(entry.context) as Record<string, unknown> } : {}),
    };
    this.entries.push(recorded);
    ensureLocalDir(dirname(this.filePath));
    // After a torn last line, start a new line, else this entry is glued to it and lost.
    appendFileSync(this.filePath, `${this.torn ? '\n' : ''}${JSON.stringify(recorded)}\n`, 'utf8');
    this.torn = false;
    // Listeners (SG-015 alerts, IF-013 SIEM) see the entry after it is on disk.
    // A failing listener must never stop the audit trail.
    for (const listener of this.listeners) {
      try {
        listener(recorded);
      } catch {
        // ignored: the entry is already recorded
      }
    }
    return recorded;
  }

  /** Follow new entries as they are recorded. Returns an unsubscribe function. */
  subscribe(listener: (entry: AuditEntry) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /**
   * Convenience: record a canonical action type with a standard outcome.
   * `AUDIT_ACTION_TYPES` values are accepted; the type is erased to a plain
   * string on the stored entry so free-form actions remain possible.
   */
  recordAction(
    action: AuditActionType,
    info: {
      readonly actor?: string;
      readonly target?: string;
      readonly outcome?: string;
      readonly context?: Record<string, unknown>;
    } = {}
  ): AuditEntry {
    return this.record({
      ...(info.actor !== undefined ? { actor: info.actor } : {}),
      action,
      ...(info.target !== undefined ? { target: info.target } : {}),
      ...(info.outcome !== undefined ? { outcome: info.outcome } : {}),
      ...(info.context !== undefined ? { context: info.context } : {}),
    });
  }

  /** Query entries by time range / actor / action / target. All fields AND. */
  query(filter: AuditQuery = {}): AuditEntry[] {
    return this.entries.filter((e) => {
      if (filter.since !== undefined && e.ts < filter.since) return false;
      if (filter.until !== undefined && e.ts > filter.until) return false;
      if (filter.actor !== undefined && (e.actor === undefined || !inList(e.actor, filter.actor))) return false;
      if (filter.action !== undefined && !inList(e.action, filter.action)) return false;
      if (filter.target !== undefined && (e.target === undefined || !inList(e.target, filter.target))) return false;
      return true;
    });
  }

  /**
   * SG-007 retention: drop entries older than `before` (ISO time) from the log
   * file and memory. Kept entries keep their `seq`. The caller records a
   * `retention.purge` entry so the cut itself stays on record.
   */
  prune(before: string): number {
    const keep = this.entries.filter((e) => e.ts >= before);
    const removed = this.entries.length - keep.length;
    if (removed === 0) return 0;
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, keep.map((e) => `${JSON.stringify(e)}\n`).join(''), { mode: 0o600 });
    renameSync(tmp, this.filePath);
    this.torn = false;
    this.entries.splice(0, this.entries.length, ...keep);
    return removed;
  }

  private load(): AuditEntry[] {
    if (!existsSync(this.filePath)) return [];
    const raw = readFileSync(this.filePath, 'utf8');
    this.torn = raw !== '' && !raw.endsWith('\n');
    return readAuditLog(this.filePath);
  }
}

/** Parse a JSONL audit log file into entries. Malformed lines are skipped. */
export function readAuditLog(path: string): AuditEntry[] {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, 'utf8');
  const out: AuditEntry[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      out.push(JSON.parse(trimmed) as AuditEntry);
    } catch {
      // A malformed line must not break the whole log.
    }
  }
  return out;
}
