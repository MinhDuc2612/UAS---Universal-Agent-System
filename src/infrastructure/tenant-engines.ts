/**
 * UAS — One model engine per org, each pinned to its own GPU(s) (IF-014).
 *
 * The server starts each configured engine (default `ollama serve`) with
 * `CUDA_VISIBLE_DEVICES` set to that org's GPUs only, so the driver itself keeps
 * the org off every other card. All of the org's models run there. An engine
 * that stops is started again (with a growing delay); closing the server stops
 * the engines and the model processes they started.
 *
 * Engines get a minimal environment: the server's own secrets stay out of it.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import type { AuditLog } from '../security/audit-log.js';
import { minimalEnv } from '../security/sandbox.js';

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
}

const MAX_DELAY_MS = 60_000;
const STOP_GRACE_MS = 5_000;

export class TenantEngines {
  private readonly engines = new Map<string, Engine>();
  private closed = false;
  /** Last resort when the server process ends without `close()`. */
  private readonly killAll = (): void => {
    for (const e of this.engines.values()) killGroup(e.child, 'SIGKILL');
  };

  constructor(
    configs: readonly TenantEngineConfig[],
    private readonly o: {
      audit?: AuditLog | undefined;
      log?: ((line: string) => void) | undefined;
      /** First delay before a restart; doubles up to 60 s. */
      retryMs?: number;
    } = {}
  ) {
    for (const config of configs) this.engines.set(config.orgId, { config, delayMs: this.o.retryMs ?? 1000 });
  }

  start(): void {
    process.once('exit', this.killAll);
    for (const e of this.engines.values()) this.launch(e);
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

  async close(): Promise<void> {
    this.closed = true;
    process.off('exit', this.killAll);
    await Promise.all(
      [...this.engines.values()].map(async ({ child, retry }) => {
        clearTimeout(retry);
        if (child === undefined) return;
        const exited = new Promise<void>((r) => child.once('exit', () => r()));
        killGroup(child, 'SIGTERM');
        const force = setTimeout(() => killGroup(child, 'SIGKILL'), STOP_GRACE_MS);
        await exited;
        clearTimeout(force);
      })
    );
  }

  private launch(e: Engine): void {
    const c = e.config;
    const started = Date.now();
    const target = `${c.orgId}:${c.port}`;
    // `detached` gives the engine its own process group, so stopping it also stops the model processes it started.
    const child = spawn(c.command ?? 'ollama', [...(c.args ?? ['serve'])], {
      env: engineEnv(c),
      stdio: ['ignore', 'ignore', 'pipe'],
      detached: true,
    });
    e.child = child;
    let tail = '';
    child.stderr.on('data', (d: Buffer) => (tail = (tail + d.toString('utf8')).slice(-500)));
    const ended = (why: string): void => {
      if (e.child !== child) return; // 'error' and 'exit' can both fire
      e.child = undefined;
      killGroup(child, 'SIGKILL'); // model processes left behind would keep the GPU memory
      if (this.closed) return;
      if (Date.now() - started > MAX_DELAY_MS) e.delayMs = this.o.retryMs ?? 1000;
      this.o.audit?.record({ action: 'tenant.engine.exit', target, outcome: 'failed', context: { reason: why } });
      this.o.log?.(`Engine ${target} stopped (${why}); next start in ${e.delayMs} ms. ${tail.trim()}`);
      e.retry = setTimeout(() => this.launch(e), e.delayMs);
      e.delayMs = Math.min(e.delayMs * 2, MAX_DELAY_MS);
    };
    child.once('error', (err) => ended(err.message));
    child.once('exit', (code, signal) => ended(signal ?? `exit code ${code}`));
    if (child.pid !== undefined) {
      this.o.audit?.record({
        action: 'tenant.engine.start',
        target,
        outcome: 'ok',
        context: { gpus: [...c.gpus], pid: child.pid },
      });
    }
  }
}

function engineEnv(c: TenantEngineConfig): Record<string, string> {
  return minimalEnv({
    ...(process.env.HOME !== undefined ? { HOME: process.env.HOME } : {}),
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
