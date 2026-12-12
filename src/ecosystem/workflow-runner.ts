/**
 * UAS — Inherited ECC workflow runner (SE-006).
 *
 * ECC workflows (`*.workflow.js`, e.g. `orch-review`) are scripts written for
 * a host workflow API: they read `args`, call `agent(prompt, opts)` to run a
 * sub-agent, fan out with `parallel([...thunks])`, `log(...)` progress, and
 * `return` a result from top level. This runner supplies that API on top of
 * the UAS runtime so the script runs unchanged (EC-007: no rewrite of the
 * imported source beyond dropping `export` keywords).
 *
 * Each `agent()` call is a normal UAS task run — same permission engine,
 * sandbox, budget and traces. `concurrency` caps how many run at once
 * (IN-019 lowers it on low-end hardware).
 *
 * ponytail: `node:vm` gives the script no `require`, `process`, `fs` or
 * network, but it is not a security boundary. Workflows run only when the
 * user asks, only from capabilities that passed the EC-006 scan, and every
 * side effect goes through `agent()` (sandboxed tools). Move to a worker with
 * a locked-down permission model if third-party workflows get untrusted.
 */
import { Script, createContext } from 'node:vm';

export interface WorkflowAgentOptions {
  /** Agent to run as (e.g. `ecc:code-reviewer`). None = the default agent. */
  readonly agentType?: string;
  /** JSON Schema the reply must follow; the reply is parsed as JSON when set. */
  readonly schema?: unknown;
  readonly label?: string;
  readonly phase?: string;
}

export interface WorkflowHost {
  /** Run one sub-agent. Resolves to its result, or null when it produced none. */
  agent(prompt: string, options: WorkflowAgentOptions): Promise<unknown>;
  log?(message: string): void;
  /** Max sub-agents running at once. Default 4. */
  readonly concurrency?: number;
  /** Max milliseconds for the script's synchronous parts. Default 5000. */
  readonly syncTimeoutMs?: number;
}

/** A limiter that hands a finished call's slot straight to the next waiter. */
export function limiter(max: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: Array<() => void> = [];
  return async (fn) => {
    if (active < max) active++;
    else await new Promise<void>((resolve) => queue.push(resolve));
    try {
      return await fn();
    } finally {
      const next = queue.shift();
      if (next !== undefined) next();
      else active--;
    }
  };
}

/** Compile a workflow script without running it. Throws on a syntax error. */
export function compileWorkflow(source: string): Script {
  const body = source.replace(/^export\s+(?=const |let |function |async function )/gm, '');
  return new Script(`(async () => {\n${body}\n})()`, { filename: 'workflow.js' });
}

/** Run a workflow script with `args`. Resolves to what the script returns. */
export async function runWorkflow(source: string, args: unknown, host: WorkflowHost): Promise<unknown> {
  const limit = limiter(Math.max(1, host.concurrency ?? 4));
  const log = (...parts: unknown[]): void => host.log?.(parts.map(String).join(' '));
  const context = createContext({
    args,
    agent: (prompt: unknown, options?: WorkflowAgentOptions) => limit(() => host.agent(String(prompt), options ?? {})),
    parallel: (tasks: readonly unknown[]) =>
      Promise.all(tasks.map((t) => (typeof t === 'function' ? (t as () => unknown)() : t))),
    log,
    console: { log, info: log, warn: log, error: log },
  });
  const script = compileWorkflow(source);
  const result: unknown = await script.runInContext(context, { timeout: host.syncTimeoutMs ?? 5000 });
  // Bring the result out of the script's realm as plain data.
  return result === undefined ? undefined : structuredClone(result);
}

/**
 * Parse an agent reply as the JSON a `schema` asked for: the whole reply, or
 * the last fenced / bare JSON object in it. Undefined when none parses.
 */
export function parseJsonReply(text: string): unknown {
  const candidates = [text.trim()];
  for (const m of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) candidates.push(m[1]!.trim());
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first !== -1 && last > first) candidates.push(text.slice(first, last + 1));
  for (const c of candidates.reverse()) {
    try {
      return JSON.parse(c);
    } catch {
      // try the next candidate
    }
  }
  return undefined;
}
