/**
 * UAS — Checkpoint/restore (RT-009).
 *
 * Persists a run's resumable state (which stage to run next + the completed
 * stage records) under a namespaced key in any `StorageBackend`. A run that is
 * interrupted (crash, process exit, explicit stop) can be restored from its
 * last checkpoint and resumed from the next uncompleted stage.
 *
 * Local-first: checkpoints live in the same storage as sessions/tasks, so they
 * survive restarts with no external service.
 */
import type { UasId } from '../../types/index.js';
import type { StorageBackend } from '../storage/index.js';
import type { Checkpoint } from './types.js';

const CHECKPOINT_PREFIX = 'orchestration/';

/**
 * Persists orchestration checkpoints. Backed by any `StorageBackend`.
 */
export class CheckpointStore {
  constructor(private readonly storage: StorageBackend) {}

  private key(runId: UasId): string {
    return CHECKPOINT_PREFIX + runId;
  }

  /** Persist a checkpoint for a run (upsert). */
  save(checkpoint: Checkpoint): Checkpoint {
    const updated: Checkpoint = { ...checkpoint, updatedAt: Date.now() };
    this.storage.set(this.key(checkpoint.runId), updated);
    return updated;
  }

  /** Load a run's checkpoint, or undefined when absent. */
  load(runId: UasId): Checkpoint | undefined {
    return this.storage.get<Checkpoint>(this.key(runId));
  }

  /** Delete a run's checkpoint (e.g. after the run completes). */
  delete(runId: UasId): boolean {
    return this.storage.delete(this.key(runId));
  }

  /** All orchestration checkpoint keys (for inspection/cleanup). */
  keys(): string[] {
    return this.storage.keys(CHECKPOINT_PREFIX);
  }
}
