/**
 * UAS — JSONL tracer (IF-002).
 *
 * `Tracer` appends one JSON object per line to a per-run trace file. The trace
 * directory is scoped to a project (local-first: no network, no external
 * service). Every payload is secret-scrubbed before it is written, so the file
 * is safe to keep on disk.
 *
 * The tracer is synchronous (JSONL append) so it never loses an event to an
 * async race and is trivially testable. `readTrace` / `listTraces` provide the
 * query side: a trace is a plain JSONL file, so it is queryable by any tool.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { UasId } from '../../types/index.js';
import { scrubSecrets } from './scrub.js';
import type { TraceEvent, TraceEventKind } from './types.js';

export interface TracerOptions {
  /** The run this tracer records. */
  readonly runId: UasId;
  /**
   * The project-scoped trace directory. Trace files are written under
   * `<dir>/<runId>.jsonl`. Defaults to `<cwd>/.uas/traces`.
   */
  readonly dir?: string;
  /** The actor (agent id) recorded on every event, when known. */
  readonly actor?: string;
}

/** The default, project-scoped trace directory. */
export function defaultTraceDir(cwd: string = process.cwd()): string {
  return join(resolve(cwd), '.uas', 'traces');
}

/**
 * Append-only JSONL trace writer (IF-002).
 */
export class Tracer {
  private readonly runId: UasId;
  private readonly filePath: string;
  private readonly actor: string | undefined;
  private seq = 0;

  constructor(options: TracerOptions) {
    this.runId = options.runId;
    this.actor = options.actor;
    const dir = options.dir ?? defaultTraceDir();
    this.filePath = join(dir, `${options.runId}.jsonl`);
    // Ensure the project-scoped directory exists before the first write.
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    // Start the file fresh for this run (a new run = a new trace file).
    writeFileSync(this.filePath, '');
  }

  /** The path of the trace file on disk. */
  get path(): string {
    return this.filePath;
  }

  /**
   * Record an event. The payload is secret-scrubbed, a `seq` and `ts` are
   * assigned, and the event is appended as a single JSON line.
   */
  record(kind: TraceEventKind, data: Record<string, unknown> = {}): TraceEvent {
    const event: TraceEvent = {
      seq: ++this.seq,
      ts: new Date().toISOString(),
      runId: this.runId,
      kind,
      ...(this.actor !== undefined ? { actor: this.actor } : {}),
      data: scrubSecrets(data) as Record<string, unknown>,
    };
    appendFileSync(this.filePath, `${JSON.stringify(event)}\n`, 'utf8');
    return event;
  }
}

/** Parse a JSONL trace file into events. Malformed lines are skipped. */
export function readTrace(path: string): TraceEvent[] {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, 'utf8');
  const events: TraceEvent[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      events.push(JSON.parse(trimmed) as TraceEvent);
    } catch {
      // A malformed line must not break the whole trace.
    }
  }
  return events;
}

/** List the trace file names (without the `.jsonl` extension) in a directory. */
export function listTraces(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.jsonl'))
    .map((name) => name.slice(0, -'.jsonl'.length))
    .sort();
}
