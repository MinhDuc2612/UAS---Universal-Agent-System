/**
 * UAS — Status snapshot emitter tests (IF-002).
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StatusEmitter } from '../../../src/infrastructure/observability/status.js';
import { Tracer, readTrace } from '../../../src/infrastructure/observability/tracer.js';

describe('StatusEmitter (IF-002)', () => {
  let dir: string;
  let tracer: Tracer;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'uas-status-'));
    tracer = new Tracer({ runId: 'run-1', dir });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('emits a snapshot and keeps it as the latest', () => {
    const emitter = new StatusEmitter({ runId: 'run-1', tracer });
    expect(emitter.last).toBeUndefined();
    const snap = emitter.emit({ state: 'running', iterations: 1, inputTokens: 10, outputTokens: 5 });
    expect(snap.state).toBe('running');
    expect(snap.iterations).toBe(1);
    expect(emitter.last).toBe(snap);
    expect(emitter.emitted).toBe(1);
  });

  it('records each snapshot as a status trace event', () => {
    const emitter = new StatusEmitter({ runId: 'run-1', tracer });
    emitter.emit({ state: 'running' });
    emitter.emit({ state: 'completed', iterations: 3 });
    const events = readTrace(tracer.path);
    const statusEvents = events.filter((e) => e.kind === 'status');
    expect(statusEvents).toHaveLength(2);
    expect(statusEvents[0]?.data).toEqual({ state: 'running' });
    expect(statusEvents[1]?.data).toEqual({ state: 'completed', iterations: 3 });
  });

  it('omits undefined optional fields from the snapshot', () => {
    const emitter = new StatusEmitter({ runId: 'run-1', tracer });
    const snap = emitter.emit({ state: 'running' });
    expect('iterations' in snap).toBe(false);
    expect('activeTool' in snap).toBe(false);
    expect('note' in snap).toBe(false);
  });

  it('tracks the emitted count across multiple snapshots', () => {
    const emitter = new StatusEmitter({ runId: 'run-1', tracer });
    for (let i = 0; i < 4; i++) emitter.emit({ state: 'running', iterations: i });
    expect(emitter.emitted).toBe(4);
    expect(emitter.last?.iterations).toBe(3);
  });
});
