import { describe, expect, it } from 'vitest';
import {
  detectHardware,
  estimateFit,
  formatBytes,
  type HardwareInfo,
} from '../../../src/intelligence/model-hub/hardware.js';
import type { CatalogModel } from '../../../src/intelligence/model-hub/types.js';

const GB = 1024 ** 3;

function hw(partial: Partial<HardwareInfo> = {}): HardwareInfo {
  return {
    ramTotalBytes: 32 * GB,
    ramFreeBytes: 16 * GB,
    cpuCores: 8,
    ...partial,
  };
}

function model(sizeBytes?: number): CatalogModel {
  return { id: 'm', name: 'm', source: 'test', ...(sizeBytes !== undefined ? { sizeBytes } : {}) };
}

describe('detectHardware (LMH-005)', () => {
  it('reports RAM + CPU and no GPU when no sampler is given', () => {
    const info = detectHardware();
    expect(info.ramTotalBytes).toBeGreaterThan(0);
    expect(info.cpuCores).toBeGreaterThan(0);
    expect(info.gpu).toBeUndefined();
  });

  it('reports GPU VRAM when a sampler is provided', () => {
    const info = detectHardware(() => ({ name: 'RTX 4090', totalVramBytes: 24 * GB, freeVramBytes: 20 * GB }));
    expect(info.gpu?.name).toBe('RTX 4090');
    expect(info.gpu?.vramTotalBytes).toBe(24 * GB);
  });
});

describe('estimateFit (LMH-005)', () => {
  it('fits a small model into RAM (no GPU)', () => {
    const fit = estimateFit(model(4 * GB), hw());
    expect(fit.fits).toBe(true);
    expect(fit.placement).toBe('cpu');
    expect(fit.reasons).toHaveLength(0);
  });

  it('does not fit when the estimate exceeds RAM', () => {
    const fit = estimateFit(model(40 * GB), hw({ ramTotalBytes: 16 * GB }));
    expect(fit.fits).toBe(false);
    expect(fit.reasons[0]).toMatch(/RAM/);
  });

  it('uses VRAM as the dominant device when a GPU is present', () => {
    const gpuHw = hw({ gpu: { name: 'G', vramTotalBytes: 8 * GB } });
    // 6 GB model fits in 8 GB VRAM.
    expect(estimateFit(model(6 * GB), gpuHw).fits).toBe(true);
    // 7 GB model (×1.25 = 8.75 GB) does not fit 8 GB VRAM.
    const big = estimateFit(model(7 * GB), gpuHw);
    expect(big.fits).toBe(false);
    expect(big.placement).toBe('gpu');
    expect(big.reasons[0]).toMatch(/VRAM/);
  });

  it('is conservative when the size is unknown (never assumes a fit)', () => {
    const fit = estimateFit(model(), hw());
    expect(fit.fits).toBe(false);
    expect(fit.reasons[0]).toMatch(/size unknown/);
  });

  it('applies the overhead multiplier to the estimate', () => {
    const fit = estimateFit(model(4 * GB), hw(), { overhead: 2 });
    expect(fit.estimatedBytes).toBe(8 * GB);
  });
});

describe('formatBytes', () => {
  it('formats common units', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1024)).toBe('1 KB');
    expect(formatBytes(4 * GB)).toBe('4 GB');
    expect(formatBytes(1536)).toBe('1.5 KB');
  });
});
