/**
 * UAS — JSONL tracer tests (IF-002).
 */
import { appendFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Tracer, defaultTraceDir, listTraces, readTrace } from '../../../src/infrastructure/observability/tracer.js';

describe('Tracer (IF-002)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'uas-trace-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('appends one JSON line per event, in order', () => {
    const tracer = new Tracer({ runId: 'run-1', dir });
    const e1 = tracer.record('run.start', { note: 'go' });
    const e2 = tracer.record('iteration', { iteration: 1 });
    expect(e1.seq).toBe(1);
    expect(e2.seq).toBe(2);

    const events = readTrace(tracer.path);
    expect(events).toHaveLength(2);
    expect(events[0]?.kind).toBe('run.start');
    expect(events[1]?.kind).toBe('iteration');
    expect(events[0]?.data).toEqual({ note: 'go' });
  });

  it('writes a valid JSONL file on disk', () => {
    const tracer = new Tracer({ runId: 'run-2', dir });
    tracer.record('tool.call', { tool: 'read', input: { path: 'a.txt' } });
    const events = readTrace(tracer.path);
    expect(events[0]).toMatchObject({ runId: 'run-2', kind: 'tool.call' });
  });

  it('scrubs secrets from payloads before writing', () => {
    const tracer = new Tracer({ runId: 'run-3', dir });
    tracer.record('tool.result', { output: 'key sk-abcdef1234567890abcdef' });
    const events = readTrace(tracer.path);
    const data = events[0]?.data as Record<string, string>;
    expect(data.output).toContain('[REDACTED:provider API key]');
    expect(data.output).not.toContain('sk-abcdef1234567890abcdef');
  });

  it('records the actor on every event when provided', () => {
    const tracer = new Tracer({ runId: 'run-4', dir, actor: 'agent-1' });
    tracer.record('decision', {});
    const events = readTrace(tracer.path);
    expect(events[0]?.actor).toBe('agent-1');
  });

  it('skips malformed lines when reading', () => {
    const tracer = new Tracer({ runId: 'run-5', dir });
    tracer.record('run.start', {});
    // Append a malformed line directly.
    appendFileSync(tracer.path, 'not-json\n', 'utf8');
    const events = readTrace(tracer.path);
    expect(events).toHaveLength(1);
  });

  it('readTrace returns [] for a missing file', () => {
    expect(readTrace(join(dir, 'nope.jsonl'))).toEqual([]);
  });

  it('listTraces lists run ids in a directory', () => {
    new Tracer({ runId: 'b', dir });
    new Tracer({ runId: 'a', dir });
    expect(listTraces(dir)).toEqual(['a', 'b']);
  });

  it('listTraces returns [] for a missing directory', () => {
    expect(listTraces(join(dir, 'missing'))).toEqual([]);
  });

  it('defaultTraceDir is scoped under the project .uas/traces', () => {
    expect(defaultTraceDir('/proj')).toBe(join('/proj', '.uas', 'traces'));
  });

  it('a trace event carries an ISO timestamp', () => {
    const tracer = new Tracer({ runId: 'run-6', dir });
    tracer.record('run.start', {});
    const events = readTrace(tracer.path);
    const ts = events[0]?.ts;
    expect(typeof ts).toBe('string');
    if (typeof ts === 'string') expect(new Date(ts).toISOString()).toBe(ts);
  });
});
