/**
 * UAS — Hardware detection + resource estimation (LMH-005).
 *
 * Detects CPU / RAM / GPU (VRAM) and estimates whether a model fits before it
 * is loaded. Local-first: RAM + CPU come from `node:os`; GPU is **pluggable**
 * (no standard Node API) — pass a `GpuSampler` (the same shape IF-008 uses) to
 * report VRAM. Without one, the estimate falls back to RAM and reports the GPU
 * as "not detected" — it never guesses VRAM.
 *
 * The estimate is conservative by design: it uses the model's file size as a
 * lower bound on resident memory (weights + KV cache + runtime overhead) and
 * compares it against the dominant device (VRAM when a GPU is present,
 * otherwise RAM).
 */
import { cpus, freemem, totalmem } from 'node:os';
import type { CatalogModel, FitEstimate } from './types.js';
import type { GpuUsage } from '../../infrastructure/resource-cost/resource-monitor.js';

/** A point-in-time view of the machine's relevant resources. */
export interface HardwareInfo {
  readonly ramTotalBytes: number;
  readonly ramFreeBytes: number;
  readonly cpuCores: number;
  /** Present only when a GPU sampler reported a GPU. */
  readonly gpu?: {
    readonly name?: string;
    readonly vramTotalBytes?: number;
    readonly vramFreeBytes?: number;
  };
}

/** Supplies a GPU sample (same shape as IF-008's `GpuSampler`). */
export type GpuSampler = () => GpuUsage;

/**
 * Detect the machine's CPU / RAM / GPU.
 *
 * @param gpu  Optional GPU sampler. Omit to leave `gpu` undefined (not
 *             detected) — the estimate then uses RAM only.
 */
export function detectHardware(gpu?: GpuSampler): HardwareInfo {
  const ramTotalBytes = totalmem();
  const ramFreeBytes = freemem();
  const cpuCores = cpus().length;
  const sample = gpu?.();
  const hasGpu = sample !== undefined && (sample.totalVramBytes !== undefined || sample.name !== undefined);
  return {
    ramTotalBytes,
    ramFreeBytes,
    cpuCores,
    ...(hasGpu
      ? {
          gpu: {
            ...(sample.name !== undefined ? { name: sample.name } : {}),
            ...(sample.totalVramBytes !== undefined ? { vramTotalBytes: sample.totalVramBytes } : {}),
            ...(sample.freeVramBytes !== undefined ? { vramFreeBytes: sample.freeVramBytes } : {}),
          },
        }
      : {}),
  };
}

/**
 * Multiplier applied to a model's file size to estimate resident memory.
 * Weights are the bulk, but the KV cache, CUDA/allocator overhead, and runtime
 * add on top. 1.25 is a conservative default; callers may override.
 */
export const DEFAULT_FIT_OVERHEAD = 1.25;

export interface FitOptions {
  /** Resident-memory multiplier over the model file size. Defaults to 1.25. */
  readonly overhead?: number;
}

/**
 * Estimate whether a model fits on the given hardware (LMH-005).
 *
 * The dominant device is VRAM when a GPU with known VRAM is present, otherwise
 * RAM. `fits` is true when the estimated resident memory is within the
 * dominant device's capacity.
 */
export function estimateFit(model: CatalogModel, hardware: HardwareInfo, options: FitOptions = {}): FitEstimate {
  const overhead = options.overhead ?? DEFAULT_FIT_OVERHEAD;
  const sizeBytes = model.sizeBytes ?? 0;
  const estimatedBytes = Math.ceil(sizeBytes * overhead);

  const gpu = hardware.gpu;
  const vramTotal = gpu?.vramTotalBytes;
  const dominant = vramTotal !== undefined && vramTotal > 0 ? 'gpu' : 'cpu';
  const capacity = dominant === 'gpu' ? (vramTotal as number) : hardware.ramTotalBytes;

  const reasons: string[] = [];
  let fits: boolean;
  if (sizeBytes === 0) {
    // No size reported: we cannot estimate, so be conservative (do not claim a
    // fit) and say why — the hub never assumes.
    fits = false;
    reasons.push('model size unknown — cannot estimate fit');
  } else if (estimatedBytes > capacity) {
    fits = false;
    const device = dominant === 'gpu' ? 'VRAM' : 'RAM';
    reasons.push(`estimated ${formatBytes(estimatedBytes)} > ${device} capacity ${formatBytes(capacity)}`);
  } else {
    fits = true;
  }

  return {
    fits,
    estimatedBytes,
    placement: dominant === 'gpu' ? 'gpu' : 'cpu',
    reasons,
  };
}

/** Format a byte count for humans (e.g. `4.2 GB`). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${Number.isInteger(value) || value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}
