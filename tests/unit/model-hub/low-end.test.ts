/**
 * IN-019 — low-end hardware mode: detection, model choice (never below
 * 4-bit), concurrency and context caps, and the runtime swap/refusal.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { LOW_END_CONTEXT_TOKENS, lowEndProfile, pickModel } from '../../../src/intelligence/model-hub/low-end.js';
import type { HardwareInfo } from '../../../src/intelligence/model-hub/hardware.js';
import { UasConfigSchema } from '../../../src/infrastructure/config/index.js';
import { createRuntime } from '../../../src/runtime/factory.js';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { mockProvider, textResponse } from '../runtime/mock-provider.js';
import type { ChatRequest } from '../../../src/intelligence/providers/interface.js';

const GIB = 1024 ** 3;
const hw = (ram: number, cores: number, vram?: number): HardwareInfo => ({
  ramTotalBytes: ram * GIB,
  ramFreeBytes: ram * GIB,
  cpuCores: cores,
  ...(vram !== undefined ? { gpu: { vramTotalBytes: vram * GIB } } : {}),
});

describe('IN-019 lowEndProfile', () => {
  it('detects a small machine and cuts concurrency, context and model budget', () => {
    const p = lowEndProfile(hw(8, 4));
    expect(p).toMatchObject({ lowEnd: true, concurrency: 1, maxContextTokens: LOW_END_CONTEXT_TOKENS });
    expect(p.maxModelBytes).toBe(Math.floor((4 * GIB) / 1.25)); // half the RAM, over the fit overhead
    expect(p.reason).toMatch(/^detected/);
    expect(lowEndProfile(hw(32, 2)).lowEnd).toBe(true); // few cores
  });

  it('leaves a normal machine alone, and obeys on/off', () => {
    const p = lowEndProfile(hw(32, 12));
    expect(p).toMatchObject({ lowEnd: false, concurrency: 4 });
    expect(p.maxContextTokens).toBeUndefined();
    expect(lowEndProfile(hw(32, 12), 'on').lowEnd).toBe(true);
    expect(lowEndProfile(hw(4, 2), 'off').lowEnd).toBe(false);
  });

  it('uses VRAM as the budget when a GPU reports it', () => {
    expect(lowEndProfile(hw(8, 4, 6)).maxModelBytes).toBe(Math.floor((6 * GIB) / 1.25));
  });
});

describe('IN-019 pickModel', () => {
  const profile = lowEndProfile(hw(8, 4)); // budget ≈ 3.2 GiB
  it('picks the largest model that fits, never below 4-bit, never an unknown size', () => {
    const models = [
      { id: 'big-q4', sizeBytes: 5 * GIB, quantization: { label: 'Q4_K_M', bits: 4 } },
      { id: 'mid-q4', sizeBytes: 2.5 * GIB, quantization: { label: 'Q4_K_M', bits: 4 } },
      { id: 'mid-q3', sizeBytes: 3 * GIB, quantization: { label: 'Q3_K_M', bits: 3 } },
      { id: 'small', sizeBytes: 1 * GIB },
      { id: 'unknown' },
    ];
    expect(pickModel(models, profile)?.id).toBe('mid-q4');
    expect(pickModel([{ id: 'big', sizeBytes: 9 * GIB }], profile)).toBeUndefined();
  });
});

describe('IN-019 in the runtime', () => {
  const root = mkdtempSync(join(tmpdir(), 'uas-lowend-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  function runtimeWith(requests: ChatRequest[]) {
    const runtime = createRuntime({
      provider: mockProvider({ responses: [textResponse('ok'), textResponse('ok')], onCall: (r) => requests.push(r) }),
      cwd: root,
      config: UasConfigSchema.parse({
        homeDir: join(root, 'home'),
        lowEnd: 'on',
        storage: { backend: 'memory' },
        providers: { ollama: { baseUrl: 'http://127.0.0.1:9' } }, // no engine: only the hub's own store counts
      }),
      storage: createStorage({ backend: 'memory' }),
      memoryRoot: join(root, 'memory'),
    });
    const budget = runtime.lowEnd.maxModelBytes;
    const add = (id: string, sizeBytes: number) =>
      runtime.modelHub.register({ id, name: id, source: 'ollama', sizeBytes }, join(root, id));
    return { runtime, budget, add };
  }

  it('swaps a too-big local model for the largest one that fits, and caps workflows at 1', async () => {
    const requests: ChatRequest[] = [];
    const { runtime, budget, add } = runtimeWith(requests);
    add('huge:70b', budget * 3);
    add('fits:4b', Math.floor(budget * 0.8));
    add('tiny:1b', Math.floor(budget * 0.2));
    try {
      expect(runtime.lowEnd.concurrency).toBe(1);
      await runtime.runTask({ task: 'hi', model: 'huge:70b' });
      expect(requests[0]?.model).toBe('fits:4b');
      await runtime.runTask({ task: 'hi' }); // no model, no default: best local fit
      expect(requests[1]?.model).toBe('fits:4b');
    } finally {
      runtime.close();
    }
  });

  it('refuses a model that cannot fit instead of running out of memory', async () => {
    const { runtime, budget, add } = runtimeWith([]);
    add('huge:70b', budget * 3);
    try {
      await expect(runtime.runTask({ task: 'hi', model: 'huge:70b' })).rejects.toThrow(/low-end mode allows .*4-bit/);
    } finally {
      runtime.close();
    }
  });
});
