/**
 * UAS — Resource monitoring (IF-008, resource half).
 *
 * A point-in-time snapshot of the machine's resources — memory (RAM), CPU,
 * storage, and (optionally) GPU — plus a `ResourceQuota` that flags a snapshot
 * when it exceeds configured limits.
 *
 * Local-first: the default sampler reads the local process host via `node:os`
 * (RAM + CPU) and an injected storage/GPU provider. There is no network and no
 * external service. GPU has no standard Node API, so it is **pluggable**: pass
 * a `GpuSampler` to report GPU usage; without one the snapshot reports
 * `gpu: undefined` (conservatively "not detected"). This keeps the module
 * testable on any machine (tests inject synthetic samplers) and honest about
 * what it can and cannot measure.
 */
import { cpus, freemem, loadavg, totalmem } from 'node:os';

/** A point-in-time view of one resource's usage. Bytes for memory/storage. */
export interface ResourceUsage {
  readonly total: number;
  readonly free: number;
  readonly used: number;
}

/** CPU view: core count + 1/5/15-min load averages. */
export interface CpuUsage {
  readonly cores: number;
  readonly loadAvg: readonly [number, number, number];
}

/** GPU view (only present when a `GpuSampler` is provided). */
export interface GpuUsage {
  readonly name?: string;
  /** Total VRAM in bytes, when known. */
  readonly totalVramBytes?: number;
  /** Free VRAM in bytes, when known. */
  readonly freeVramBytes?: number;
}

/** A full point-in-time resource snapshot. */
export interface ResourceSnapshot {
  /** Epoch milliseconds. */
  readonly at: number;
  readonly memory: ResourceUsage;
  readonly cpu: CpuUsage;
  /** Present only when a storage sampler was provided. */
  readonly storage?: ResourceUsage;
  /** Present only when a GPU sampler was provided. */
  readonly gpu?: GpuUsage;
}

/** Supplies a storage usage sample (total/free bytes). */
export type StorageSampler = () => { readonly total: number; readonly free: number };

/** Supplies a GPU usage sample. */
export type GpuSampler = () => GpuUsage;

export interface ResourceMonitorOptions {
  /** Supplies storage usage. Omit to leave `storage` undefined. */
  readonly storage?: StorageSampler;
  /** Supplies GPU usage. Omit to leave `gpu` undefined (not detected). */
  readonly gpu?: GpuSampler;
  /** Injectable clock (defaults to `Date.now`) for deterministic tests. */
  readonly now?: () => number;
}

/**
 * Produces point-in-time resource snapshots (IF-008).
 */
export class ResourceMonitor {
  constructor(private readonly options: ResourceMonitorOptions = {}) {}

  /** Take a snapshot of the current machine resources. */
  sample(): ResourceSnapshot {
    const total = totalmem();
    const free = freemem();
    const cpuList = cpus();
    const la = loadavg();
    const storage = this.options.storage ? this.options.storage() : undefined;
    const gpu = this.options.gpu ? this.options.gpu() : undefined;
    return {
      at: (this.options.now ?? Date.now)(),
      memory: { total, free, used: total - free },
      cpu: { cores: cpuList.length, loadAvg: [la[0] ?? 0, la[1] ?? 0, la[2] ?? 0] },
      ...(storage !== undefined
        ? { storage: { total: storage.total, free: storage.free, used: storage.total - storage.free } }
        : {}),
      ...(gpu !== undefined ? { gpu } : {}),
    };
  }
}

/** Optional per-resource limits. Any field left undefined is unbounded. */
export interface ResourceQuotaLimits {
  /** Max used RAM (bytes). */
  readonly maxMemoryBytes?: number;
  /** Max used storage (bytes). */
  readonly maxStorageBytes?: number;
  /** Max CPU load average (1-min). */
  readonly maxLoadAvg?: number;
}

/** The result of checking a snapshot against the quota limits. */
export interface ResourceQuotaCheck {
  readonly ok: boolean;
  /** One human-readable reason per exceeded limit (empty when ok). */
  readonly reasons: readonly string[];
}

/**
 * Flags a resource snapshot when it exceeds configured limits (IF-008).
 */
export class ResourceQuota {
  constructor(private readonly limits: ResourceQuotaLimits = {}) {}

  /** Check a snapshot against the limits. */
  check(snapshot: ResourceSnapshot): ResourceQuotaCheck {
    const reasons: string[] = [];
    if (this.limits.maxMemoryBytes !== undefined && snapshot.memory.used > this.limits.maxMemoryBytes) {
      reasons.push(`memory ${snapshot.memory.used} B > limit ${this.limits.maxMemoryBytes} B`);
    }
    if (
      this.limits.maxStorageBytes !== undefined &&
      snapshot.storage &&
      snapshot.storage.used > this.limits.maxStorageBytes
    ) {
      reasons.push(`storage ${snapshot.storage.used} B > limit ${this.limits.maxStorageBytes} B`);
    }
    if (this.limits.maxLoadAvg !== undefined && snapshot.cpu.loadAvg[0] > this.limits.maxLoadAvg) {
      reasons.push(`load avg ${snapshot.cpu.loadAvg[0]} > limit ${this.limits.maxLoadAvg}`);
    }
    return { ok: reasons.length === 0, reasons };
  }
}
