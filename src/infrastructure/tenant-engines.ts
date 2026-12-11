/**
 * UAS — One model engine per org, each pinned to its own GPU(s) (IF-014).
 *
 * The server starts each configured engine (default `ollama serve`) with
 * `CUDA_VISIBLE_DEVICES` set to that org's GPUs only, so the driver itself keeps
 * the org off every other card. All of the org's models run there. An engine
 * that stops is started again (with a growing delay); closing the server stops
 * the engines and the model processes they started, and so does a server that is
 * killed (see `GUARD`).
 *
 * The pin is checked, not assumed: an engine does not start when its GPU does not
 * exist, and one that is seen on another card is stopped until the server restarts.
 *
 * Engines get a minimal environment: the server's own secrets stay out of it.
 * Linux and macOS only (process groups, `/bin/sh`).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AuditLog } from '../security/audit-log.js';
import { minimalEnv } from '../security/sandbox.js';
import { cardFor, gpuCards, gpuProcesses, processes, processTree, seesHostPids } from './resource-cost/hardware.js';

export interface TenantEngineConfig {
  readonly orgId: string;
  /** `GPU-<uuid>` / `MIG-<uuid>` (from `nvidia-smi -L`) or an index. Empty = CPU only. */
  readonly gpus: readonly string[];
  /** The engine listens on 127.0.0.1:<port>. */
  readonly port: number;
  /** Default `ollama`. Another engine must serve the OpenAI API under `/v1` on `port`. */
  readonly command?: string | undefined;
  /** Default `['serve']`. */
  readonly args?: readonly string[] | undefined;
  /** Ollama model folder (`OLLAMA_MODELS`), so orgs do not share model files. */
  readonly modelsDir?: string | undefined;
  /** More variables for the engine (e.g. `HF_HOME`). Cannot change the GPU pin or the address. */
  readonly env?: Readonly<Record<string, string>> | undefined;
}

interface Engine {
  readonly config: TenantEngineConfig;
  child?: ChildProcess | undefined;
  retry?: NodeJS.Timeout | undefined;
  delayMs: number;
  /** Changes when a start in progress is no longer wanted. */
  turn: number;
  /** A start is in progress (checks before the process exists). */
  starting: boolean;
  /** The running process has answered on its port. */
  up: boolean;
  /** Stopped to free memory; the next call starts it. */
  asleep: boolean;
  /** Stopped because it broke its GPU pin; stays stopped. */
  fault?: string | undefined;
}

const MAX_DELAY_MS = 60_000;
const STOP_GRACE_MS = 5_000;

/**
 * Runs the engine ("$@") in place of the shell, next to a guard in the same
 * process group. The guard waits on a pipe (fd 3) whose other end only the server
 * holds: when the server ends in any way, `kill -9` too, the pipe closes and the
 * guard kills the group. Otherwise the engine would keep the port and the GPU.
 */
const GUARD = '(trap "" TERM INT HUP; read -r line; kill -KILL 0) <&3 & exec 3<&-; exec "$@"';

/** The hardware readings used here; tests replace them. */
const HARDWARE = { gpuCards, gpuProcesses, processes, seesHostPids };

export class TenantEngines {
  private readonly engines = new Map<string, Engine>();
  private closed = false;
  private gpuTimer?: NodeJS.Timeout | undefined;
  private gpuCheck?: Promise<void> | undefined;
  /** Processes of others already reported on an org's GPU. */
  private readonly intruders = new Set<number>();
  private readonly hw: typeof HARDWARE;

  constructor(
    configs: readonly TenantEngineConfig[],
    private readonly o: {
      audit?: AuditLog | undefined;
      log?: ((line: string) => void) | undefined;
      /** First delay before a restart; doubles up to 60 s. */
      retryMs?: number;
      /** How long a call waits for an engine that is starting. */
      readyMs?: number;
      /** Time between two checks of which process uses which GPU. */
      gpuCheckMs?: number;
      hardware?: Partial<typeof HARDWARE>;
    } = {}
  ) {
    this.hw = { ...HARDWARE, ...o.hardware };
    const idle = { turn: 0, starting: false, up: false, asleep: false };
    for (const config of configs) this.engines.set(config.orgId, { config, delayMs: this.firstDelay, ...idle });
  }

  private get firstDelay(): number {
    return this.o.retryMs ?? 1000;
  }

  start(): void {
    if (this.engines.size === 0) return;
    for (const e of this.engines.values()) void this.launch(e);
    if ([...this.engines.values()].some((e) => e.config.gpus.length > 0) && !this.hw.seesHostPids()) {
      this.o.log?.(
        'This container cannot see which process uses which GPU: the GPU check and real sizes are off. ' +
          'Start it with --pid=host.'
      );
    }
    this.gpuTimer = setInterval(() => {
      this.gpuCheck ??= this.checkGpus().finally(() => (this.gpuCheck = undefined));
    }, this.o.gpuCheckMs ?? 30_000).unref();
  }

  /** The org's own engine (OpenAI-compatible base URL), when it has one. */
  endpoint(orgId: string): string | undefined {
    const e = this.engines.get(orgId);
    return e === undefined ? undefined : `http://127.0.0.1:${e.config.port}/v1`;
  }

  /** The process id of the running engine on this port. */
  pid(port: number): number | undefined {
    return [...this.engines.values()].find((e) => e.config.port === port)?.child?.pid;
  }

  /**
   * Resolves when the org's engine answers; starts it when it was stopped to free
   * memory. Throws when it is down, so a call never goes to another program that
   * took the port.
   */
  async ready(orgId: string): Promise<void> {
    const e = this.engines.get(orgId);
    if (e === undefined || e.up) return;
    if (e.asleep && e.fault === undefined && !this.closed) {
      e.asleep = false;
      void this.launch(e);
    }
    const end = Date.now() + (this.o.readyMs ?? MAX_DELAY_MS);
    while ((e.starting || e.child !== undefined) && Date.now() < end) {
      const child = e.child;
      const status = child === undefined ? undefined : await this.status(orgId);
      // A server that still loads its model answers 503 (llama.cpp) or not at all (vLLM).
      if (status !== undefined && status !== 503 && e.child === child) {
        e.up = true;
        return;
      }
      await sleep(100);
    }
    const state = e.child === undefined ? 'down' : 'still starting';
    throw new Error(e.fault ?? `The engine of this org is ${state}; try again soon`);
  }

  private async status(orgId: string): Promise<number | undefined> {
    try {
      const res = await fetch(`${this.endpoint(orgId)}/models`, { signal: AbortSignal.timeout(2000) });
      await res.body?.cancel();
      return res.status;
    } catch {
      return undefined;
    }
  }

  /** Stop the org's engine to free its memory. The next `ready` starts it again. */
  async stop(orgId: string): Promise<void> {
    const e = this.engines.get(orgId);
    if (e === undefined) return;
    e.asleep = true;
    await this.halt(e);
    this.o.audit?.record({ action: 'tenant.engine.stop', target: name(e), outcome: 'ok' });
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.gpuTimer);
    await Promise.all([...this.engines.values()].map((e) => this.halt(e)));
  }

  private async halt(e: Engine): Promise<void> {
    e.turn++;
    e.starting = false;
    clearTimeout(e.retry);
    const child = e.child;
    if (child === undefined) return;
    const exited = new Promise<void>((r) => child.once('exit', () => r()));
    killGroup(child, 'SIGTERM');
    const force = setTimeout(() => killGroup(child, 'SIGKILL'), STOP_GRACE_MS);
    await exited;
    clearTimeout(force);
  }

  /** Why this engine must not start now. */
  private async obstacle(c: TenantEngineConfig): Promise<string | undefined> {
    if (await answers(c.port)) return `another program uses port ${c.port}`;
    if (c.gpus.length === 0) return undefined;
    const cards = await this.hw.gpuCards();
    if (cards === undefined) return 'nvidia-smi does not work here, so no GPU can be assigned';
    const missing = c.gpus.filter((g) => cardFor(g, cards) === undefined);
    return missing.length > 0 ? `no such GPU: ${missing.join(', ')} (see nvidia-smi -L)` : undefined;
  }

  private async launch(e: Engine): Promise<void> {
    const c = e.config;
    const turn = ++e.turn;
    e.starting = true;
    const why = await this.obstacle(c);
    if (turn !== e.turn) return;
    e.starting = false;
    if (why !== undefined) return this.failed(e, why);
    const started = Date.now();
    // `detached` gives the engine its own process group, so stopping it also stops the model processes it started.
    const child = spawn('/bin/sh', ['-c', GUARD, 'uas-engine', c.command ?? 'ollama', ...(c.args ?? ['serve'])], {
      env: engineEnv(c),
      stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
      detached: true,
    });
    e.child = child;
    let tail = '';
    child.stderr!.on('data', (d: Buffer) => (tail = (tail + d.toString('utf8')).slice(-500)));
    child.stdio[3]?.on('error', () => undefined); // the guard's pipe: it breaks when the engine ends
    const ended = (reason: string): void => {
      if (e.child !== child) return; // 'error' and 'exit' can both fire
      e.child = undefined;
      e.up = false;
      killGroup(child, 'SIGKILL'); // model processes left behind would keep the GPU memory
      if (this.closed || e.asleep || e.fault !== undefined) return;
      if (Date.now() - started > MAX_DELAY_MS) e.delayMs = this.firstDelay;
      // Its last words may still be in the pipe. Not longer: a process that left the group can hold the pipe open.
      const said = new Promise<void>((r) => child.stderr!.once('close', () => r()));
      void Promise.race([said, sleep(500)]).then(() => {
        if (turn === e.turn) this.failed(e, `${reason}. ${tail.trim()}`);
      });
    };
    child.once('error', (err) => ended(err.message));
    child.once('exit', (code, signal) => ended(signal ?? `exit code ${code}`));
    if (child.pid !== undefined) {
      this.o.audit?.record({
        action: 'tenant.engine.start',
        target: name(e),
        outcome: 'ok',
        context: { gpus: [...c.gpus], pid: child.pid },
      });
    }
  }

  private failed(e: Engine, reason: string): void {
    this.o.audit?.record({ action: 'tenant.engine.exit', target: name(e), outcome: 'failed', context: { reason } });
    this.o.log?.(`Engine ${name(e)} stopped: ${reason} Next start in ${e.delayMs} ms.`);
    e.retry = setTimeout(() => void this.launch(e), e.delayMs);
    e.delayMs = Math.min(e.delayMs * 2, MAX_DELAY_MS);
  }

  /**
   * Compare the pins with what the driver reports: an engine on a card that is not
   * its own is stopped; a foreign process on an org's card is reported once.
   */
  private async checkGpus(): Promise<void> {
    if (!this.hw.seesHostPids()) return; // the driver's process ids mean nothing here
    const [apps, cards] = await Promise.all([this.hw.gpuProcesses(), this.hw.gpuCards()]);
    if (apps === undefined || cards === undefined || apps.length === 0) return;
    const rows = await this.hw.processes();
    const alive = new Set(rows.map((r) => r.pid));
    for (const e of this.engines.values()) {
      const pid = e.child?.pid;
      if (pid === undefined) continue;
      const own = new Set(e.config.gpus.map((g) => cardFor(g, cards)?.uuid));
      const tree = processTree(rows, pid);
      const stray = apps.find((a) => tree.has(a.pid) && !own.has(a.gpu));
      if (stray !== undefined) {
        e.fault =
          `The engine of this org ran on GPU ${stray.gpu}, which is not its own, and was stopped. ` +
          'Fix server.engines, then restart the server.';
        const context = { gpu: stray.gpu, pid: stray.pid, pinned: [...e.config.gpus] };
        this.o.audit?.record({ action: 'tenant.engine.gpu', target: name(e), outcome: 'denied', context });
        this.o.log?.(`Engine ${name(e)}: ${e.fault}`);
        await this.halt(e);
        continue;
      }
      // A MIG partition's card is shared on purpose; the driver keeps the partitions apart.
      if (e.config.gpus.some((g) => g.startsWith('MIG-'))) continue;
      for (const a of apps) {
        if (!own.has(a.gpu) || tree.has(a.pid) || !alive.has(a.pid) || this.intruders.has(a.pid)) continue;
        this.intruders.add(a.pid);
        const context = { gpu: a.gpu, pid: a.pid };
        this.o.audit?.record({ action: 'tenant.engine.gpu', target: name(e), outcome: 'shared', context });
        this.o.log?.(`GPU ${a.gpu} belongs to engine ${name(e)}, but process ${a.pid} uses it too.`);
      }
    }
  }
}

const name = (e: Engine): string => `${e.config.orgId}:${e.config.port}`;

/** Does a program listen on this local port? */
function answers(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ port, host: '127.0.0.1' });
    const end = (yes: boolean): void => {
      socket.destroy();
      done(yes);
    };
    socket.once('connect', () => end(true)).once('error', () => end(false));
  });
}

function engineEnv(c: TenantEngineConfig): Record<string, string> {
  return minimalEnv({
    ...(process.env.HOME !== undefined ? { HOME: process.env.HOME } : {}),
    // GPU and engine libraries outside the standard folders.
    ...(process.env.LD_LIBRARY_PATH !== undefined ? { LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH } : {}),
    ...(c.env ?? {}),
    ...(c.modelsDir !== undefined ? { OLLAMA_MODELS: c.modelsDir } : {}),
    OLLAMA_HOST: `127.0.0.1:${c.port}`,
    // Same GPU numbers as `nvidia-smi`; "-1" hides every GPU.
    CUDA_DEVICE_ORDER: 'PCI_BUS_ID',
    CUDA_VISIBLE_DEVICES: c.gpus.length > 0 ? c.gpus.join(',') : '-1',
  });
}

function killGroup(child: ChildProcess | undefined, signal: NodeJS.Signals): void {
  if (child?.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // the group is already gone
  }
}
