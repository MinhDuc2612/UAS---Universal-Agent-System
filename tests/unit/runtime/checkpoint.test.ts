/**
 * UAS — Checkpoint/restore tests (RT-009).
 */
import { describe, expect, it } from 'vitest';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { CheckpointStore } from '../../../src/runtime/orchestration/checkpoint.js';
import type { Checkpoint, StageRecord } from '../../../src/runtime/orchestration/types.js';

function sampleCheckpoint(runId: string, nextStageIndex: number): Checkpoint {
  // One completed record per stage index (up to nextStageIndex).
  const completed: StageRecord[] = Array.from({ length: nextStageIndex }, (_, i) => ({
    stageId: `stage-${i}`,
    kind: 'fanOut' as const,
    result: { ok: true, results: [{ ok: true, output: `done-${i}` }] },
  }));
  return {
    runId,
    nextStageIndex,
    completed,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

describe('CheckpointStore (RT-009)', () => {
  it('saves and loads a checkpoint', () => {
    const storage = createStorage({ backend: 'memory' });
    const store = new CheckpointStore(storage);
    store.save(sampleCheckpoint('run-1', 1));
    const loaded = store.load('run-1');
    expect(loaded).toBeDefined();
    expect(loaded?.runId).toBe('run-1');
    expect(loaded?.nextStageIndex).toBe(1);
    expect(loaded?.completed).toHaveLength(1);
    storage.close();
  });

  it('returns undefined for an absent checkpoint', () => {
    const storage = createStorage({ backend: 'memory' });
    const store = new CheckpointStore(storage);
    expect(store.load('nope')).toBeUndefined();
    storage.close();
  });

  it('upserts (overwrites) an existing checkpoint', () => {
    const storage = createStorage({ backend: 'memory' });
    const store = new CheckpointStore(storage);
    store.save(sampleCheckpoint('run-1', 1));
    store.save(sampleCheckpoint('run-1', 2));
    const loaded = store.load('run-1');
    expect(loaded?.nextStageIndex).toBe(2);
    expect(loaded?.completed).toHaveLength(2);
    storage.close();
  });

  it('deletes a checkpoint', () => {
    const storage = createStorage({ backend: 'memory' });
    const store = new CheckpointStore(storage);
    store.save(sampleCheckpoint('run-1', 1));
    expect(store.delete('run-1')).toBe(true);
    expect(store.load('run-1')).toBeUndefined();
    expect(store.delete('run-1')).toBe(false);
    storage.close();
  });

  it('lists checkpoint keys under the orchestration prefix', () => {
    const storage = createStorage({ backend: 'memory' });
    const store = new CheckpointStore(storage);
    store.save(sampleCheckpoint('run-1', 1));
    store.save(sampleCheckpoint('run-2', 1));
    const keys = store.keys();
    expect(keys).toContain('orchestration/run-1');
    expect(keys).toContain('orchestration/run-2');
    storage.close();
  });

  it('does not clobber non-orchestration keys on save/delete', () => {
    const storage = createStorage({ backend: 'memory' });
    // A session key (from RT-005) coexists with checkpoints.
    storage.set('session/abc', { id: 'abc' });
    const store = new CheckpointStore(storage);
    store.save(sampleCheckpoint('run-1', 1));
    expect(storage.get('session/abc')).toBeDefined();
    store.delete('run-1');
    // The session key is untouched.
    expect(storage.get('session/abc')).toBeDefined();
    storage.close();
  });
});
