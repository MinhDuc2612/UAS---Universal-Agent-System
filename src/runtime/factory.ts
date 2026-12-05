/**
 * UAS — Runtime composition (M8).
 *
 * A single factory that wires the core runtime together: storage, context
 * manager, tool executor, session/task stores, task lifecycle, and the agent
 * loop. The native API server (IP-004), the CLI (CC-001), and the MCP server
 * (IP-003) all build on this so they share one composition.
 *
 * The inference engine is injected so the runtime works headless with any
 * `InferenceEngine` (a provider adapter, the model router, or a mock in tests).
 * `buildProviderRouter` constructs a real `ModelRouter` from layered config for
 * production use.
 */
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { loadConfig, type UasConfig } from '../infrastructure/config/index.js';
import { createStorage, type StorageBackend } from './storage/index.js';
import { ContextManager, type ContextManagerOptions } from './context-manager.js';
import { ToolExecutor, type Executor } from './tool-executor.js';
import { SessionStore, TaskStore } from './state.js';
import { TaskLifecycle } from './task-lifecycle.js';
import { AgentLoop, type AgentResult, type InferenceEngine, type IterationInfo } from './agent-loop.js';
import { MemoryVault } from './memory/vault.js';
import { PermissionEngine, type PermissionRule } from '../security/permissions.js';
import { Sandbox, type SandboxBackend } from '../security/sandbox.js';
import type { ModelInfo, ProviderAdapter, UasId } from '../intelligence/providers/interface.js';
import { AnthropicAdapter, ModelRouter, OllamaAdapter, OpenAIAdapter } from '../intelligence/providers/index.js';
import { DEFAULT_MODEL } from '../intelligence/providers/router.js';

/** A streaming progress event emitted while a task runs. */
export type RuntimeEvent =
  | {
      readonly type: 'iteration';
      readonly iteration: number;
      readonly toolCalls: readonly string[];
      /** Assistant text produced in this iteration (may be empty). */
      readonly text: string;
    }
  | { readonly type: 'result'; readonly result: AgentResult };

export interface RunTaskOptions {
  /** The task prompt. */
  readonly task: string;
  /** Model id to request. */
  readonly model?: UasId | undefined;
  /** Continue an existing session (created on demand when omitted). */
  readonly sessionId?: UasId | undefined;
  /** Hard cap on loop iterations. */
  readonly maxIterations?: number | undefined;
  /** Streaming progress callback (SSE/WS). */
  readonly onEvent?: ((event: RuntimeEvent) => void) | undefined;
  /**
   * Executor override for this run (e.g. an editor adapter's per-session
   * executor that routes approvals to the editor). Defaults to the runtime's.
   */
  readonly executor?: Executor | undefined;
  /** Cancellation signal; an aborted run stops with `stopReason: 'cancelled'`. */
  readonly signal?: AbortSignal | undefined;
}

/** The composed runtime surface shared by the API, CLI, and MCP server. */
export interface UasRuntime {
  readonly config: UasConfig;
  readonly cwd: string;
  readonly storage: StorageBackend;
  readonly sessions: SessionStore;
  readonly tasks: TaskStore;
  readonly lifecycle: TaskLifecycle;
  readonly executor: ToolExecutor;
  readonly memory: MemoryVault;
  /** Run a task headless through the agent loop. */
  runTask(options: RunTaskOptions): Promise<AgentResult>;
  /** All registered provider ids (in router fallback order). */
  listProviders(): readonly UasId[];
  /** All models across registered providers. */
  listModels(): Promise<readonly ModelInfo[]>;
  /** Close the storage backend and release resources. */
  close(): void;
}

export interface RuntimeOptions {
  /** The inference engine (provider adapter, router, or mock). */
  readonly provider: InferenceEngine;
  /** Working directory / project root. Defaults to `process.cwd()`. */
  readonly cwd?: string;
  /** Layered config. Loaded from `cwd` when omitted. */
  readonly config?: UasConfig;
  /** Storage backend. Built from config when omitted. */
  readonly storage?: StorageBackend;
  /** Tool executor. Built from `cwd` when omitted. */
  readonly executor?: ToolExecutor;
  /** Context manager options (profile, budget). */
  readonly context?: ContextManagerOptions;
  /** Permission rules for the executor. Defaults to an open local policy. */
  readonly permissions?: readonly PermissionRule[];
  /** Sandbox isolation backend for the executor. */
  readonly sandboxBackend?: SandboxBackend;
  /** Memory vault root. Defaults to `<homeDir>/memory`. */
  readonly memoryRoot?: string;
}

/**
 * An open local policy for CLI/API use: file read/write, tool, and command
 * operations are allowed within the project root. The API binds localhost and
 * the CLI runs as the user, so this is the intended trust boundary. (The
 * default-deny `defaultPolicy()` is for untrusted contexts.)
 */
export function openLocalPolicy(): PermissionRule[] {
  return [
    { name: 'allow-files', effect: 'allow', kind: 'file' },
    { name: 'allow-tools', effect: 'allow', kind: 'tool' },
    { name: 'allow-commands', effect: 'allow', kind: 'command' },
  ];
}

/** Absolute UAS home dir from config (`~` expanded). */
export function resolveHomeDir(config: UasConfig): string {
  const dir = config.homeDir;
  if (dir === '~/.uas' || dir.startsWith('~')) return join(homedir(), dir.slice(1));
  return resolve(dir);
}

/** Config route match: `/regex/` or a model id prefix. */
function toMatcher(match: string): RegExp | string {
  if (match.length > 2 && match.startsWith('/') && match.endsWith('/')) {
    try {
      return new RegExp(match.slice(1, -1));
    } catch (err) {
      throw new Error(`Invalid route regex ${match} in config: ${String(err)}`);
    }
  }
  return match;
}

/**
 * Build a real `ModelRouter` from layered config (production path). Registers
 * an adapter for each provider present in `config.providers` or in the
 * environment (ANTHROPIC_API_KEY / OPENAI_API_KEY / Ollama local default).
 *
 * Routing is local-first: config `routes` first, then Claude models to
 * Anthropic and OpenAI models to OpenAI (only when their key is set), and
 * every other model to local Ollama. Tagged ids (`name:tag`) and `gpt-oss`
 * are Ollama models and never leave the machine.
 */
export function buildProviderRouter(config: UasConfig): ModelRouter {
  const router = new ModelRouter({
    rules: [
      ...config.routes.map((route) => ({
        match: toMatcher(route.match),
        provider: route.provider,
        ...(route.fallback !== undefined ? { fallback: route.fallback } : {}),
      })),
      { match: /^claude-[^:]*$/, provider: 'anthropic' },
      { match: /^(gpt-(?!oss)|o\d|chatgpt-)[^:]*$/, provider: 'openai' },
      { match: /^/, provider: 'ollama' },
    ],
    prices: config.prices,
    ...(config.defaultModel !== undefined ? { defaultModel: config.defaultModel } : {}),
  });
  const providers = config.providers as Record<string, Record<string, unknown>>;

  const anthropic = providers['anthropic'] ?? {};
  const anthropicKey = (anthropic['apiKey'] as string | undefined) ?? process.env.ANTHROPIC_API_KEY;
  if (anthropicKey !== undefined) {
    router.register(
      new AnthropicAdapter({
        apiKey: anthropicKey,
        ...(typeof anthropic['baseUrl'] === 'string' ? { baseUrl: anthropic['baseUrl'] } : {}),
      })
    );
  }

  const openai = providers['openai'] ?? {};
  const openaiKey = (openai['apiKey'] as string | undefined) ?? process.env.OPENAI_API_KEY;
  if (openaiKey !== undefined) {
    router.register(
      new OpenAIAdapter({
        apiKey: openaiKey,
        ...(typeof openai['baseUrl'] === 'string' ? { baseUrl: openai['baseUrl'] } : {}),
      })
    );
  }

  // Ollama is local-first and needs no key; register it by default so local
  // models are always available.
  const ollama = providers['ollama'] ?? {};
  router.register(new OllamaAdapter(typeof ollama['baseUrl'] === 'string' ? { baseUrl: ollama['baseUrl'] } : {}));

  return router;
}

/**
 * Compose the core runtime. The inference engine is required; everything else
 * is built from config + cwd when not supplied.
 */
export function createRuntime(options: RuntimeOptions): UasRuntime {
  const cwd = resolve(options.cwd ?? process.cwd());
  const config = options.config ?? loadConfig({ cwd });
  const storage =
    options.storage ??
    createStorage({
      backend: config.storage.backend,
      ...(config.storage.path !== undefined
        ? { sqlitePath: resolve(config.storage.path) }
        : { sqlitePath: join(resolveHomeDir(config), 'uas.sqlite') }),
    });

  const executor =
    options.executor ??
    new ToolExecutor({
      root: cwd,
      sandbox: new Sandbox({ root: cwd, ...(options.sandboxBackend ? { backend: options.sandboxBackend } : {}) }),
      permissions: new PermissionEngine(options.permissions ?? openLocalPolicy()),
    });

  const sessions = new SessionStore(storage);
  const tasks = new TaskStore(storage);
  const lifecycle = new TaskLifecycle(tasks);
  const memoryRoot = options.memoryRoot ?? join(resolveHomeDir(config), 'memory');
  const memory = new MemoryVault({ rootDir: memoryRoot, storage });

  return {
    config,
    cwd,
    storage,
    sessions,
    tasks,
    lifecycle,
    executor,
    memory,
    async runTask(runOptions) {
      const model = runOptions.model ?? DEFAULT_MODEL;
      // Continuing a session: seed the model context with its prior turns so
      // the conversation carries over (CLI chat, API, editor sessions).
      const context = new ContextManager(options.context);
      if (runOptions.sessionId !== undefined) {
        const prior = sessions.getSession(runOptions.sessionId);
        if (prior !== undefined && prior.messages.length > 0) context.setMessages([...prior.messages]);
      }
      const loop = new AgentLoop({
        provider: options.provider,
        executor: runOptions.executor ?? executor,
        context,
        model,
        session: sessions,
        task: lifecycle,
        ...(runOptions.sessionId !== undefined ? { sessionId: runOptions.sessionId } : {}),
        ...(runOptions.maxIterations !== undefined ? { maxIterations: runOptions.maxIterations } : {}),
        ...(runOptions.signal !== undefined ? { signal: runOptions.signal } : {}),
        ...(runOptions.onEvent !== undefined
          ? {
              onIteration: (info: IterationInfo) =>
                runOptions.onEvent?.({
                  type: 'iteration',
                  iteration: info.iteration,
                  toolCalls: info.toolCalls,
                  text: info.text,
                }),
            }
          : {}),
      });
      const result = await loop.run(runOptions.task);
      runOptions.onEvent?.({ type: 'result', result });
      return result;
    },
    listProviders() {
      const p = options.provider;
      if ('providerIds' in p) return (p as ModelRouter).providerIds;
      const id = (p as { id?: UasId }).id;
      return id !== undefined ? [id] : [];
    },
    async listModels() {
      const p = options.provider;
      if ('listModels' in p) return (p as ProviderAdapter).listModels();
      return [];
    },
    close() {
      storage.close();
    },
  };
}
