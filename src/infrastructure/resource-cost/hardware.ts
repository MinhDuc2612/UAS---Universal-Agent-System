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
import { readlinkSync } from 'node:fs';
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

/** A process that computes on an NVIDIA card. */
export interface GpuProcess {
  /** The card's UUID. For a MIG partition: the card it is on. */
  readonly gpu: string;
  readonly pid: number;
  /** Absent when the driver does not say (`[N/A]`). */
  readonly bytes?: number;
}

/** NVIDIA compute processes of the whole machine; undefined when `nvidia-smi` is missing or fails. */
export async function gpuProcesses(run: RunTool = runTool): Promise<GpuProcess[] | undefined> {
  const csv = await run('nvidia-smi', [
    '--query-compute-apps=gpu_uuid,pid,used_memory',
    '--format=csv,noheader,nounits',
  ]);
  return csv?.split('\n').flatMap((line) => {
    const [gpu = '', pid, mib] = line.split(',').map((x) => x.trim());
    const id = num(pid);
    const used = num(mib);
    return id === undefined ? [] : [{ gpu, pid: id, ...known('bytes', used === undefined ? undefined : used * MIB) }];
  });
}

/** An NVIDIA card and its MIG partitions. */
export interface GpuCard {
  readonly index: string;
  readonly uuid: string;
  readonly migs: readonly string[];
}

/** The machine's NVIDIA cards (`nvidia-smi -L`); undefined when the tool is missing or fails. */
export async function gpuCards(run: RunTool = runTool): Promise<GpuCard[] | undefined> {
  const text = await run('nvidia-smi', ['-L']);
  if (text === undefined) return undefined;
  const cards: { index: string; uuid: string; migs: string[] }[] = [];
  for (const line of text.split('\n')) {
    const uuid = /\(UUID: ([^)]+)\)/.exec(line)?.[1];
    if (uuid === undefined) continue;
    const index = /^GPU (\d+):/.exec(line)?.[1];
    if (index !== undefined) cards.push({ index, uuid, migs: [] });
    else cards.at(-1)?.migs.push(uuid);
  }
  return cards;
}

/** The card a `CUDA_VISIBLE_DEVICES` entry names: an index, a card UUID, or a MIG UUID (a short form is allowed). */
export function cardFor(pin: string, cards: readonly GpuCard[]): GpuCard | undefined {
  return cards.find(
    (c) =>
      c.index === pin ||
      c.uuid.startsWith(pin) ||
      c.migs.some((m) => m.startsWith(pin)) ||
      pin.startsWith(`MIG-${c.uuid}/`) // drivers before R470
  );
}

export interface ProcessRow {
  readonly pid: number;
  readonly parent: number;
  readonly group: number;
  readonly ramBytes: number;
}

/** Every process on the machine; empty when there is no `ps`. */
export async function processes(
  run: RunTool = runTool,
  platform: NodeJS.Platform = process.platform
): Promise<ProcessRow[]> {
  const [ps, top] = await Promise.all([
    run('ps', ['-axo', 'pid=,ppid=,pgid=,rss=']),
    // On a Mac, resident memory leaves out what a program holds for the GPU (Metal). `top` counts it.
    platform === 'darwin' ? run('top', ['-l', '1', '-stats', 'pid,mem']) : undefined,
  ]);
  const footprint = new Map<number, number>();
  for (const [, pid, n, unit] of (top ?? '').matchAll(/^(\d+)\*?\s+(\d+)([BKMG])/gm)) {
    footprint.set(Number(pid), Number(n) * 1024 ** 'BKMG'.indexOf(unit!));
  }
  return (ps ?? '')
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter((r) => r.length === 4)
    .map(([pid, parent, group, rssKib]) => ({
      pid: pid!,
      parent: parent!,
      group: group!,
      ramBytes: Math.max(rssKib! * 1024, footprint.get(pid!) ?? 0),
    }));
}

/** A process and everything it started: its descendants and its process group. Empty when it is gone. */
export function processTree(rows: readonly ProcessRow[], pid: number): Set<number> {
  const tree = new Set(rows.filter((r) => r.pid === pid).map((r) => r.pid));
  if (tree.size === 0) return tree;
  for (let size = 0; size !== tree.size;) {
    size = tree.size;
    for (const r of rows) if (tree.has(r.parent) || r.group === pid) tree.add(r.pid);
  }
  return tree;
}

/**
 * Does this process see the machine's real process ids? Not inside a container
 * (unless it runs with `--pid=host`), while `nvidia-smi` always gives the real
 * ones. The first pid namespace of a Linux machine has a fixed number.
 */
export function seesHostPids(): boolean {
  if (process.platform !== 'linux') return true;
  try {
    return readlinkSync('/proc/self/ns/pid') === 'pid:[4026531836]';
  } catch {
    return false;
  }
}

/** VRAM the processes hold; undefined when it cannot be read (no figure from the driver, or an AMD card). */
async function vramOf(pids: ReadonlySet<number>, run: RunTool): Promise<number | undefined> {
  const apps = await gpuProcesses(run);
  if (apps === undefined) return (await run('rocm-smi', ['--showid'])) === undefined ? 0 : undefined;
  let sum = 0; // one entry per process per card
  for (const a of apps) {
    if (!pids.has(a.pid)) continue;
    if (a.bytes === undefined) return undefined;
    sum += a.bytes;
  }
  return sum;
}

export interface ProcessMemory {
  readonly ramBytes: number;
  readonly vramBytes: number;
}

/**
 * RAM and NVIDIA VRAM held by a process and everything it started. Works for any
 * engine, not only Ollama. Undefined when it cannot be read: a number that leaves
 * memory out would be worse than none.
 */
export async function processMemory(
  pid: number,
  run: RunTool = runTool,
  hostPids: boolean = seesHostPids()
): Promise<ProcessMemory | undefined> {
  const rows = await processes(run);
  const tree = processTree(rows, pid);
  if (tree.size === 0) return undefined;
  // Other pid numbers than `nvidia-smi` uses: its figures cannot be matched.
  if (!hostPids && (await run('nvidia-smi', ['-L'])) !== undefined) return undefined;
  const vramBytes = await vramOf(tree, run);
  if (vramBytes === undefined) return undefined;
  let ramBytes = 0;
  for (const r of rows) if (tree.has(r.pid)) ramBytes += r.ramBytes;
  return { ramBytes, vramBytes };
}

/**
 * RAM and NVIDIA VRAM of the Docker container that publishes a port of this
 * machine; undefined when there is none. `docker top` gives real process ids.
 */
export async function containerMemory(port: number, run: RunTool = runTool): Promise<ProcessMemory | undefined> {
  const id = (await run('docker', ['ps', '-q', '--filter', `publish=${port}`]))?.trim().split('\n')[0];
  if (id === undefined || id === '') return undefined;
  const rows = [...((await run('docker', ['top', id, '-eo', 'pid,rss'])) ?? '').matchAll(/^\s*(\d+)\s+(\d+)\s*$/gm)];
  if (rows.length === 0) return undefined;
  const vramBytes = await vramOf(new Set(rows.map((r) => Number(r[1]))), run);
  if (vramBytes === undefined) return undefined;
  return { ramBytes: rows.reduce((sum, r) => sum + Number(r[2]) * 1024, 0), vramBytes };
}

/** Programs that only pass a port on to a container, a VM, or another machine. Their memory says nothing. */
const FORWARDER =
  /^(docker|com\.docker|rootlessport|slirp4netns|pasta|conmon|podman|gvproxy|vpnkit|limactl|colima|orbstack|ssh)/i;

/** The process that listens on a local TCP port (only processes this user may see), unless it only forwards. */
export async function listeningPid(
  port: number,
  run: RunTool = runTool,
  platform: NodeJS.Platform = process.platform
): Promise<number | undefined> {
  const found =
    platform === 'darwin'
      ? /^p(?<pid>\d+)\nc(?<name>.*)$/m.exec(
          (await run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpc'])) ?? ''
        )
      : /\("(?<name>[^"]*)",pid=(?<pid>\d+)/.exec((await run('ss', ['-ltnpH', `sport = :${port}`])) ?? '');
  return found?.groups === undefined || FORWARDER.test(found.groups['name']!) ? undefined : num(found.groups['pid']);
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
