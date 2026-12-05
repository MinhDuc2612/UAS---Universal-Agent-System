/**
 * UAS — Hardware detection (M10, memory.md log #41).
 *
 * Reads what the machine really has, for the dashboard Resources card:
 * - memory: unified (Apple Silicon — the GPU shares RAM) or discrete (RAM + VRAM);
 * - GPUs per vendor: NVIDIA (`nvidia-smi`), AMD (`rocm-smi`), Apple (`sysctl`);
 * - CPU model, cores, load, and temperature (Linux hwmon);
 * - the models Ollama has loaded, and how much of each spilled to RAM (`/api/ps`).
 *
 * A missing tool or a failed read means "not detected" — never a guess.
 */
import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { cpus, freemem, loadavg, totalmem } from 'node:os';
import { join } from 'node:path';

export interface GpuInfo {
  readonly vendor: 'nvidia' | 'amd' | 'apple';
  readonly index: number;
  readonly name: string;
  readonly totalBytes?: number;
  readonly usedBytes?: number;
  readonly utilizationPct?: number;
  readonly temperatureC?: number;
}

/** A model Ollama holds in memory: `sizeBytes - vramBytes` runs from RAM (slower). */
export interface LoadedModel {
  readonly name: string;
  readonly sizeBytes: number;
  readonly vramBytes: number;
}

export interface HardwareInfo {
  readonly memory: {
    readonly kind: 'unified' | 'discrete';
    readonly totalBytes: number;
    readonly freeBytes: number;
    /** Unified only: the GPU limit set with `sysctl iogpu.wired_limit_mb` (absent = macOS default). */
    readonly gpuLimitBytes?: number;
  };
  readonly cpu: {
    readonly model: string;
    readonly cores: number;
    readonly load1: number;
    readonly temperatureC?: number;
  };
  /** Empty = no GPU detected. */
  readonly gpus: readonly GpuInfo[];
  /** Models Ollama has in memory; absent when Ollama did not answer. */
  readonly loadedModels?: readonly LoadedModel[];
}

/** Runs a tool and gives its stdout, or undefined when the tool is missing or fails. */
export type RunTool = (cmd: string, args: readonly string[]) => Promise<string | undefined>;

export interface DetectOptions {
  readonly run?: RunTool;
  readonly fetch?: (url: string, init?: { signal?: AbortSignal }) => Promise<Response>;
  /** Ollama base URL; omit to skip loaded-model detection. */
  readonly ollamaUrl?: string;
  readonly platform?: NodeJS.Platform;
  readonly hwmonDir?: string;
}

const MIB = 1024 * 1024;

const runTool: RunTool = (cmd, args) =>
  new Promise((done) => {
    execFile(cmd, [...args], { timeout: 3000 }, (err, stdout) => done(err ? undefined : stdout));
  });

/** A number, or undefined for empty / `[N/A]` / junk. */
function num(value: unknown): number | undefined {
  const text = String(value ?? '').trim();
  const n = Number(text);
  return text !== '' && Number.isFinite(n) ? n : undefined;
}

/** `{ key: value }` when the value is known, else `{}` (no undefined fields). */
function known<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return value === undefined ? {} : ({ [key]: value } as { [P in K]?: V });
}

/** Parse `nvidia-smi --query-gpu=index,name,memory.total,memory.used,utilization.gpu,temperature.gpu --format=csv,noheader,nounits`. */
export function parseNvidiaSmi(csv: string): GpuInfo[] {
  return csv
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const [index, name, total, used, util, temp] = line.split(',').map((s) => s.trim());
      const totalMib = num(total);
      const usedMib = num(used);
      return {
        vendor: 'nvidia' as const,
        index: num(index) ?? 0,
        name: name || 'NVIDIA GPU',
        ...known('totalBytes', totalMib === undefined ? undefined : totalMib * MIB),
        ...known('usedBytes', usedMib === undefined ? undefined : usedMib * MIB),
        ...known('utilizationPct', num(util)),
        ...known('temperatureC', num(temp)),
      };
    });
}

/** Parse `rocm-smi --showproductname --showmeminfo vram --showuse --showtemp --json` (key names vary a little by version). */
export function parseRocmSmi(json: string): GpuInfo[] {
  let data: Record<string, Record<string, unknown>>;
  try {
    data = JSON.parse(json) as Record<string, Record<string, unknown>>;
  } catch {
    return [];
  }
  return Object.entries(data)
    .filter(([card]) => /^card\d+$/.test(card))
    .map(([card, fields]) => {
      const pick = (re: RegExp): unknown => Object.entries(fields).find(([k]) => re.test(k))?.[1];
      const name = pick(/^Card (series|model|SKU)$/i);
      return {
        vendor: 'amd' as const,
        index: Number(card.slice(4)),
        name: typeof name === 'string' && name.trim() !== '' ? name.trim() : card,
        ...known('totalBytes', num(pick(/^VRAM Total Memory \(B\)$/i))),
        ...known('usedBytes', num(pick(/^VRAM Total Used Memory \(B\)$/i))),
        ...known('utilizationPct', num(pick(/^GPU use \(%\)$/i))),
        ...known('temperatureC', num(pick(/^Temperature \(Sensor (edge|junction)\) \(C\)$/i))),
      };
    });
}

/**
 * macOS `vm_stat`: free + inactive pages, i.e. memory apps can get quickly.
 * `os.freemem()` on macOS counts only empty pages, so it shows ~0 on a busy Mac.
 */
export function parseVmStat(text: string): number | undefined {
  const pageSize = num(/page size of (\d+) bytes/.exec(text)?.[1]);
  const pages = (label: string): number | undefined => num(new RegExp(`Pages ${label}:\\s+(\\d+)`).exec(text)?.[1]);
  const free = pages('free');
  const inactive = pages('inactive');
  return pageSize !== undefined && free !== undefined && inactive !== undefined
    ? (free + inactive) * pageSize
    : undefined;
}

/** Apple Silicon: chip name + the GPU memory limit, when one is set. */
async function appleSilicon(run: RunTool): Promise<{ name: string; gpuLimitBytes?: number } | undefined> {
  if ((await run('sysctl', ['-n', 'hw.optional.arm64']))?.trim() !== '1') return undefined;
  const name = (await run('sysctl', ['-n', 'machdep.cpu.brand_string']))?.trim() || 'Apple Silicon';
  const limitMib = num(await run('sysctl', ['-n', 'iogpu.wired_limit_mb']));
  // 0 means "macOS default", so no explicit limit.
  return { name, ...known('gpuLimitBytes', limitMib ? limitMib * MIB : undefined) };
}

/** CPU temperature from Linux hwmon (k10temp / coretemp / zenpower / cpu_thermal). */
async function cpuTemperature(hwmonDir: string): Promise<number | undefined> {
  const entries = await readdir(hwmonDir).catch(() => [] as string[]);
  for (const entry of entries) {
    const name = (await readFile(join(hwmonDir, entry, 'name'), 'utf8').catch(() => '')).trim();
    if (!['k10temp', 'coretemp', 'zenpower', 'cpu_thermal'].includes(name)) continue;
    const milli = num(await readFile(join(hwmonDir, entry, 'temp1_input'), 'utf8').catch(() => ''));
    if (milli !== undefined) return milli / 1000;
  }
  return undefined;
}

/** Models Ollama has loaded (`/api/ps`); undefined when Ollama does not answer. */
async function loadedModels(
  ollamaUrl: string,
  fetchFn: NonNullable<DetectOptions['fetch']>
): Promise<LoadedModel[] | undefined> {
  try {
    const res = await fetchFn(`${ollamaUrl.replace(/\/$/, '')}/api/ps`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return undefined;
    const body = (await res.json()) as { models?: Array<{ name?: string; size?: number; size_vram?: number }> };
    return (body.models ?? []).map((m) => ({
      name: m.name ?? '?',
      sizeBytes: m.size ?? 0,
      vramBytes: m.size_vram ?? 0,
    }));
  } catch {
    return undefined;
  }
}

/**
 * Detect the machine's hardware.
 * ponytail: Moore Threads (`mthreads-gmi`) is not read yet; add it when a card
 * is here to check the tool's real output format.
 */
export async function detectHardware(options: DetectOptions = {}): Promise<HardwareInfo> {
  const run = options.run ?? runTool;
  const platform = options.platform ?? process.platform;
  const apple = platform === 'darwin' ? await appleSilicon(run) : undefined;
  const [nvidia, amd, temperatureC, models, vmStat] = await Promise.all([
    apple
      ? undefined
      : run('nvidia-smi', [
          '--query-gpu=index,name,memory.total,memory.used,utilization.gpu,temperature.gpu',
          '--format=csv,noheader,nounits',
        ]),
    apple
      ? undefined
      : run('rocm-smi', ['--showproductname', '--showmeminfo', 'vram', '--showuse', '--showtemp', '--json']),
    platform === 'linux' ? cpuTemperature(options.hwmonDir ?? '/sys/class/hwmon') : undefined,
    options.ollamaUrl !== undefined ? loadedModels(options.ollamaUrl, options.fetch ?? fetch) : undefined,
    platform === 'darwin' ? run('vm_stat', []) : undefined,
  ]);
  const cpuList = cpus();
  return {
    memory: {
      kind: apple ? 'unified' : 'discrete',
      totalBytes: totalmem(),
      freeBytes: (vmStat !== undefined ? parseVmStat(vmStat) : undefined) ?? freemem(),
      ...known('gpuLimitBytes', apple?.gpuLimitBytes),
    },
    cpu: {
      model: cpuList[0]?.model.trim() ?? 'unknown',
      cores: cpuList.length,
      load1: loadavg()[0] ?? 0,
      ...known('temperatureC', temperatureC),
    },
    gpus: apple
      ? [{ vendor: 'apple', index: 0, name: apple.name }]
      : [...(nvidia ? parseNvidiaSmi(nvidia) : []), ...(amd ? parseRocmSmi(amd) : [])],
    ...known('loadedModels', models),
  };
}
