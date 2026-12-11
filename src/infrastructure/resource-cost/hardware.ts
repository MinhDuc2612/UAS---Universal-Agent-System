/**
 * UAS — Hardware detection (M10, memory.md log #41).
 *
 * Reads what the machine really has, for the dashboard Resources card:
 * - memory: unified (Apple Silicon — the GPU shares RAM) or discrete (RAM + VRAM);
 * - GPUs per vendor: NVIDIA (`nvidia-smi`), AMD (`rocm-smi`), Apple (`sysctl`),
 *   Moore Threads (`mthreads-gmi`);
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
  readonly vendor: 'nvidia' | 'amd' | 'apple' | 'moore-threads';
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
 * Parse plain `mthreads-gmi` (Moore Threads). The tool has no CSV or JSON
 * output, so this reads its table. Each GPU is two or three lines:
 *
 * ```
 * ID   Name           |PCIe                |%GPU  Mem
 *      Device Type    |Pcie Lane Width     |Temp  MPC Capable
 * +-------------------------------------------------------------+
 * 0    MTT S80        |00000000:01:00.0    |98%   1339MiB(16384MiB)
 *      Physical       |16x(16x)            |56C   YES
 * ```
 *
 * Column widths differ by model (S80, S4000, S5000) and tool version, so this
 * splits on `|` and never on fixed offsets. A line it cannot read is skipped.
 */
export function parseMthreadsGmi(text: string): GpuInfo[] {
  const lines = text.split('\n');
  const gpus: GpuInfo[] = [];
  for (const [i, line] of lines.entries()) {
    const cells = line.split('|').map((c) => c.trim());
    const head = /^(\d+)\s+(\S.*)$/.exec(cells[0] ?? '');
    // The last cell of a GPU row is "<used>MiB(<total>MiB)" after "<n>%".
    const mem = /^(\d+)%\s+(\d+)MiB\((\d+)MiB\)$/.exec(cells[cells.length - 1] ?? '');
    if (head === null || mem === null || cells.length < 3) continue;
    // Temperature is on the next line, in the same column: "|56C   YES".
    const next = (lines[i + 1] ?? '').split('|');
    const temp = /(\d+)C(\s|$)/.exec(next[next.length - 1] ?? '');
    gpus.push({
      vendor: 'moore-threads' as const,
      index: num(head[1]) ?? 0,
      name: head[2]?.trim() || 'Moore Threads GPU',
      ...known('totalBytes', (num(mem[3]) ?? 0) * MIB),
      ...known('usedBytes', (num(mem[2]) ?? 0) * MIB),
      ...known('utilizationPct', num(mem[1])),
      ...known('temperatureC', temp === null ? undefined : num(temp[1])),
    });
  }
  return gpus;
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

/**
 * RAM (resident) and NVIDIA VRAM held by a process and everything it started:
 * its descendants and its process group. Works for any engine, not only Ollama.
 * Undefined when `ps` cannot say (the process is gone, or there is no `ps`).
 */
export async function processMemory(
  pid: number,
  run: RunTool = runTool
): Promise<{ ramBytes: number; vramBytes: number } | undefined> {
  const [ps, gpu] = await Promise.all([
    run('ps', ['-axo', 'pid=,ppid=,pgid=,rss=']),
    run('nvidia-smi', ['--query-compute-apps=pid,used_memory', '--format=csv,noheader,nounits']),
  ]);
  const rows = (ps ?? '')
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number) as [number, number, number, number]);
  if (!rows.some(([p]) => p === pid)) return undefined;
  const tree = new Set([pid]);
  for (let size = 0; size !== tree.size;) {
    size = tree.size;
    for (const [p, parent, group] of rows) if (tree.has(parent) || group === pid) tree.add(p);
  }
  let ramBytes = 0;
  for (const [p, , , rssKib] of rows) if (tree.has(p)) ramBytes += rssKib * 1024;
  let vramBytes = 0;
  for (const line of (gpu ?? '').split('\n')) {
    const [p, mib] = line.split(',').map(num); // one line per process per GPU
    if (p !== undefined && tree.has(p)) vramBytes += (mib ?? 0) * MIB;
  }
  return { ramBytes, vramBytes };
}

/** The process that listens on a local TCP port (only processes this user may see). */
export async function listeningPid(
  port: number,
  run: RunTool = runTool,
  platform: NodeJS.Platform = process.platform
): Promise<number | undefined> {
  const text =
    platform === 'darwin'
      ? await run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'])
      : /pid=(\d+)/.exec((await run('ss', ['-ltnpH', `sport = :${port}`])) ?? '')?.[1];
  return num(text?.trim().split('\n')[0]);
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
  const [nvidia, amd, moore, temperatureC, models, vmStat] = await Promise.all([
    apple
      ? undefined
      : run('nvidia-smi', [
          '--query-gpu=index,name,memory.total,memory.used,utilization.gpu,temperature.gpu',
          '--format=csv,noheader,nounits',
        ]),
    apple
      ? undefined
      : run('rocm-smi', ['--showproductname', '--showmeminfo', 'vram', '--showuse', '--showtemp', '--json']),
    apple ? undefined : run('mthreads-gmi', []),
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
      : [
          ...(nvidia ? parseNvidiaSmi(nvidia) : []),
          ...(amd ? parseRocmSmi(amd) : []),
          ...(moore ? parseMthreadsGmi(moore) : []),
        ],
    ...known('loadedModels', models),
  };
}
