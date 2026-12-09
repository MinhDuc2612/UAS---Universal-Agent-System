/**
 * UAS — Resource-aware low-end hardware mode (IN-019).
 *
 * On a small machine UAS degrades instead of running out of memory:
 *   - picks the largest local model that fits a memory budget (never below
 *     4-bit quantization: lower bits lose too much quality),
 *   - runs one agent call at a time (workflow concurrency 1),
 *   - caps the context window (the KV cache grows with context).
 *
 * Detection uses LMH-005 `HardwareInfo`. Config `lowEnd`: `auto` (detect),
 * `on` (force), `off` (never).
 */
import { DEFAULT_FIT_OVERHEAD, formatBytes, type HardwareInfo } from './hardware.js';
import type { CatalogModel } from './types.js';

export type LowEndMode = 'auto' | 'on' | 'off';

export interface LowEndProfile {
  readonly lowEnd: boolean;
  /** Why the mode is on or off (shown to the user). */
  readonly reason: string;
  /** Largest model file to pick, in bytes (memory budget / fit overhead). */
  readonly maxModelBytes: number;
  /** Parallel agent calls (workflows). */
  readonly concurrency: number;
  /** Context window cap in tokens. Only set in low-end mode. */
  readonly maxContextTokens?: number;
}

const GIB = 1024 ** 3;
/** At or below this much RAM the machine is low-end. */
export const LOW_END_RAM_BYTES = 8 * GIB;
/** At or below this many CPU threads the machine is low-end. */
export const LOW_END_CPU_CORES = 2;
/** Lowest quantization UAS picks. */
export const MIN_QUANT_BITS = 4;
/** Context cap in low-end mode. */
export const LOW_END_CONTEXT_TOKENS = 8192;
const DEFAULT_CONCURRENCY = 4;
/** Share of RAM a CPU-resident model may use in low-end mode (the OS, UAS and tools need the rest). */
const LOW_END_RAM_SHARE = 0.5;

/** Decide the low-end profile for this machine. */
export function lowEndProfile(hw: HardwareInfo, mode: LowEndMode = 'auto'): LowEndProfile {
  const smallRam = hw.ramTotalBytes <= LOW_END_RAM_BYTES;
  const fewCores = hw.cpuCores <= LOW_END_CPU_CORES;
  const lowEnd = mode === 'on' || (mode === 'auto' && (smallRam || fewCores));

  const vram = hw.gpu?.vramTotalBytes ?? 0;
  const memory = vram > 0 ? vram : lowEnd ? hw.ramTotalBytes * LOW_END_RAM_SHARE : hw.ramTotalBytes;
  const maxModelBytes = Math.floor(memory / DEFAULT_FIT_OVERHEAD);

  const machine = `${formatBytes(hw.ramTotalBytes)} RAM, ${hw.cpuCores} CPU threads${vram > 0 ? `, ${formatBytes(vram)} VRAM` : ''}`;
  const why =
    mode === 'on'
      ? 'forced on (config "lowEnd": "on")'
      : mode === 'off'
        ? 'off (config "lowEnd": "off")'
        : lowEnd
          ? `detected (${smallRam ? `≤ ${formatBytes(LOW_END_RAM_BYTES)} RAM` : `≤ ${LOW_END_CPU_CORES} CPU threads`})`
          : 'not needed';
  return {
    lowEnd,
    reason: `${why}: ${machine}`,
    maxModelBytes,
    concurrency: lowEnd ? 1 : DEFAULT_CONCURRENCY,
    ...(lowEnd ? { maxContextTokens: LOW_END_CONTEXT_TOKENS } : {}),
  };
}

/** True when the model's size is known and within the budget, and it is not quantized below 4 bits. */
export function fitsProfile(model: Pick<CatalogModel, 'sizeBytes' | 'quantization'>, profile: LowEndProfile): boolean {
  const bits = model.quantization?.bits;
  if (bits !== undefined && bits < MIN_QUANT_BITS) return false;
  return model.sizeBytes !== undefined && model.sizeBytes > 0 && model.sizeBytes <= profile.maxModelBytes;
}

/** The largest model that fits the profile (best quality within budget), or undefined. */
export function pickModel<T extends Pick<CatalogModel, 'id' | 'sizeBytes' | 'quantization'>>(
  models: readonly T[],
  profile: LowEndProfile
): T | undefined {
  return models
    .filter((m) => fitsProfile(m, profile))
    .reduce<T | undefined>(
      (best, m) => (best === undefined || (m.sizeBytes ?? 0) > (best.sizeBytes ?? 0) ? m : best),
      undefined
    );
}
