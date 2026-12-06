/**
 * UAS — hardware detection (M10, log #41). Parsers get real tool output
 * shapes; detectHardware gets a fake tool runner, so no GPU is needed.
 */
import { describe, expect, it } from 'vitest';
import {
  detectHardware,
  parseMthreadsGmi,
  parseNvidiaSmi,
  parseRocmSmi,
  parseVmStat,
  type RunTool,
} from '../../src/infrastructure/resource-cost/hardware.js';

const MIB = 1024 * 1024;

/** A tool runner that knows only the given commands. */
function fakeRun(outputs: Record<string, string>): RunTool {
  return async (cmd) => outputs[cmd];
}

describe('hardware parsers', () => {
  it('reads nvidia-smi CSV, one row per GPU; [N/A] means not known', () => {
    const gpus = parseNvidiaSmi(
      '0, NVIDIA GeForce RTX 3090, 24576, 1024, 7, 45\n1, NVIDIA GeForce RTX 3090, 24576, [N/A], [N/A], 50\n'
    );
    expect(gpus).toHaveLength(2);
    expect(gpus[0]).toEqual({
      vendor: 'nvidia',
      index: 0,
      name: 'NVIDIA GeForce RTX 3090',
      totalBytes: 24576 * MIB,
      usedBytes: 1024 * MIB,
      utilizationPct: 7,
      temperatureC: 45,
    });
    expect(gpus[1]).not.toHaveProperty('usedBytes');
    expect(gpus[1]).not.toHaveProperty('utilizationPct');
  });

  it('reads rocm-smi JSON per card and ignores junk', () => {
    const json = JSON.stringify({
      card0: {
        'Card series': 'Radeon RX 7900 XTX',
        'VRAM Total Memory (B)': '25753026560',
        'VRAM Total Used Memory (B)': '1073741824',
        'GPU use (%)': '3',
        'Temperature (Sensor edge) (C)': '41.0',
      },
      system: { 'Driver version': '6.8' },
    });
    expect(parseRocmSmi(json)).toEqual([
      {
        vendor: 'amd',
        index: 0,
        name: 'Radeon RX 7900 XTX',
        totalBytes: 25753026560,
        usedBytes: 1073741824,
        utilizationPct: 3,
        temperatureC: 41,
      },
    ]);
    expect(parseRocmSmi('not json')).toEqual([]);
  });

  it('reads vm_stat as free + inactive pages', () => {
    const text =
      'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:      100.\nPages active:   500.\nPages inactive:  300.\n';
    expect(parseVmStat(text)).toBe(400 * 16384);
    expect(parseVmStat('garbage')).toBeUndefined();
  });
});

/** Real `mthreads-gmi` output (tool 1.14.0, MTT S80 + its process list). */
const MTHREADS_S80 = `Sat Nov 16 12:00:16 2024
---------------------------------------------------------------
    mthreads-gmi:1.14.0          Driver Version:2.7.0
---------------------------------------------------------------
ID   Name           |PCIe                |%GPU  Mem
     Device Type    |Pcie Lane Width     |Temp  MPC Capable
                                         |      ECC Mode
+-------------------------------------------------------------+
0    MTT S80        |00000000:01:00.0    |98%   1339MiB(16384MiB)
     Physical       |16x(16x)            |56C   YES
                                         |      N/A
---------------------------------------------------------------

---------------------------------------------------------------
Processes:
ID   PID       Process name                         GPU Memory
                                                         Usage
+-------------------------------------------------------------+
0    120       ...ird_party/bin/llama-box/llama-box       2MiB
0    2022      ...ird_party/bin/llama-box/llama-box    1333MiB
---------------------------------------------------------------
`;

/** Real output of the newer tool (2.3.3, MTT S5000): wider table, extra Perf column. */
const MTHREADS_S5000 = `---------------------------------------------------------------------
    mthreads-gmi:2.3.3           Driver Version:3.3.8-server
---------------------------------------------------------------------
ID   Name                 |PCIe                |%GPU  Mem
     Device Type   Perf   |Pcie Lane Width     |Temp  MPC Capable
                                               |      ECC Mode
+-------------------------------------------------------------------+
0    MTT S5000            |00000000:18:00.0    |0%    0MiB(81920MiB)
     Physical      P0     |16x(16x)            |47C   YES
                                               |      On-die, EDC
+-------------------------------------------------------------------+
1    MTT S5000            |00000000:3b:00.0    |37%   4096MiB(81920MiB)
     Physical      P0     |16x(16x)            |51C   YES
                                               |      On-die, EDC
+-------------------------------------------------------------------+
`;

describe('parseMthreadsGmi (Moore Threads)', () => {
  it('reads the GPU rows and skips the header and process lines', () => {
    expect(parseMthreadsGmi(MTHREADS_S80)).toEqual([
      {
        vendor: 'moore-threads',
        index: 0,
        name: 'MTT S80',
        totalBytes: 16384 * MIB,
        usedBytes: 1339 * MIB,
        utilizationPct: 98,
        temperatureC: 56,
      },
    ]);
  });

  it('reads every GPU of the newer, wider table', () => {
    const gpus = parseMthreadsGmi(MTHREADS_S5000);
    expect(gpus.map((g) => [g.index, g.name, g.usedBytes, g.utilizationPct, g.temperatureC])).toEqual([
      [0, 'MTT S5000', 0, 0, 47],
      [1, 'MTT S5000', 4096 * MIB, 37, 51],
    ]);
    expect(gpus[0]?.totalBytes).toBe(81920 * MIB);
  });

  it('returns nothing for a missing tool, an error, or an unknown layout', () => {
    for (const text of ['', 'mthreads-gmi: command not found', 'No devices were found', 'ID Name\n+---+\n'])
      expect(parseMthreadsGmi(text)).toEqual([]);
  });
});

describe('detectHardware', () => {
  it('Apple Silicon: unified memory, the GPU limit, no nvidia/rocm calls', async () => {
    const calls: string[] = [];
    const sysctl: Record<string, string> = {
      'hw.optional.arm64': '1\n',
      'machdep.cpu.brand_string': 'Apple M4\n',
      'iogpu.wired_limit_mb': '20480\n',
    };
    const run: RunTool = async (cmd, args) => {
      calls.push(cmd);
      if (cmd === 'sysctl') return sysctl[args[1] ?? ''];
      if (cmd === 'vm_stat')
        return 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 10.\nPages inactive: 20.\n';
      return undefined;
    };
    const hw = await detectHardware({ run, platform: 'darwin' });
    expect(hw.memory.kind).toBe('unified');
    expect(hw.memory.gpuLimitBytes).toBe(20480 * MIB);
    expect(hw.memory.freeBytes).toBe(30 * 16384);
    expect(hw.gpus).toEqual([{ vendor: 'apple', index: 0, name: 'Apple M4' }]);
    expect(calls).not.toContain('nvidia-smi');
  });

  it('Linux with Moore Threads: the GPU is detected', async () => {
    const hw = await detectHardware({
      run: fakeRun({ 'mthreads-gmi': MTHREADS_S80 }),
      platform: 'linux',
      hwmonDir: '/nonexistent',
    });
    expect(hw.memory.kind).toBe('discrete');
    expect(hw.gpus).toEqual([
      {
        vendor: 'moore-threads',
        index: 0,
        name: 'MTT S80',
        totalBytes: 16384 * MIB,
        usedBytes: 1339 * MIB,
        utilizationPct: 98,
        temperatureC: 56,
      },
    ]);
  });

  it('Linux with NVIDIA: discrete memory and per-GPU data', async () => {
    const hw = await detectHardware({
      run: fakeRun({ 'nvidia-smi': '0, RTX 3090, 24576, 0, 0, 30\n' }),
      platform: 'linux',
      hwmonDir: '/nonexistent',
    });
    expect(hw.memory.kind).toBe('discrete');
    expect(hw.gpus.map((g) => g.name)).toEqual(['RTX 3090']);
    expect(hw.cpu).not.toHaveProperty('temperatureC');
  });

  it('no GPU tool installed: no GPUs, never a guess', async () => {
    const hw = await detectHardware({ run: async () => undefined, platform: 'linux', hwmonDir: '/nonexistent' });
    expect(hw.gpus).toEqual([]);
    expect(hw).not.toHaveProperty('loadedModels');
  });

  it("reads Ollama's loaded models and how much sits in VRAM", async () => {
    const fetch = async (url: string): Promise<Response> => {
      expect(url).toBe('http://127.0.0.1:11434/api/ps');
      return new Response(JSON.stringify({ models: [{ name: 'qwen3:27b', size: 20e9, size_vram: 16e9 }] }));
    };
    const hw = await detectHardware({
      run: async () => undefined,
      platform: 'linux',
      hwmonDir: '/nonexistent',
      ollamaUrl: 'http://127.0.0.1:11434/',
      fetch,
    });
    expect(hw.loadedModels).toEqual([{ name: 'qwen3:27b', sizeBytes: 20e9, vramBytes: 16e9 }]);
  });
});
