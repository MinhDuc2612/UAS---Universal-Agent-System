/**
 * UAS — Capability compatibility engine (IP-010).
 *
 * Answers one question across the five dimensions the plan names — **models,
 * providers, editors, runtimes, versions** — and *surfaces the gaps* that keep
 * a combination from working:
 *
 *   Given a model (with its detected capabilities) and an editor/adapter (with
 *   the capabilities it requires), can the current UAS runtime serve that
 *   editor with that model, and if not, exactly what is missing?
 *
 * The engine is pure and offline: it operates on declared capability profiles,
 * never on the network. Model capabilities come from the IN-008 detection
 * tables (`detectProfile`), so the matrix is grounded in the same data the
 * runtime uses at request time.
 *
 * Statuses:
 *   - `compatible`   — every required capability is present.
 *   - `degraded`     — all required capabilities present, but an optional one
 *                      the editor would use is missing (e.g. no streaming → no
 *                      live diffs, the agent loop still runs).
 *   - `incompatible` — a required capability is missing, the adapter is not
 *                      implemented, or the protocol versions do not overlap.
 */
import type { UasId } from '../types/index.js';
import { detectProfile } from '../intelligence/providers/capabilities.js';

/** Capabilities a model declares (mirrors `ModelCapabilities`). */
export interface ModelCaps {
  readonly toolCalling: boolean;
  readonly streaming: boolean;
  readonly multimodal: boolean;
  readonly structuredOutput: boolean;
}

/** Capabilities a runtime offers to editors/adapters. */
export interface RuntimeCaps {
  /** ACP protocol (editor↔agent) surface. */
  readonly acp: boolean;
  /** MCP client + server. */
  readonly mcp: boolean;
  /** Native REST/SSE API. */
  readonly restApi: boolean;
  /** Sandbox isolation for tool calls. */
  readonly sandbox: boolean;
  /** Layered permission/policy engine. */
  readonly permissions: boolean;
  /** Memory vault. */
  readonly memory: boolean;
}

/** A versioned protocol an endpoint speaks (the "versions" dimension). */
export interface ProtocolSupport {
  /** Protocol name (e.g. `acp`). */
  readonly name: string;
  /** Protocol versions this endpoint speaks. */
  readonly versions: readonly number[];
}

/** A model and its detected capability profile. */
export interface ModelProfile {
  readonly id: UasId;
  readonly provider: UasId;
  readonly capabilities: ModelCaps;
  readonly maxContextTokens?: number;
  readonly maxOutputTokens?: number;
}

/**
 * An editor/adapter and what it needs from a model and from the runtime to
 * function. `requires*` are hard requirements (missing → incompatible);
 * `wants*` are optional (missing → degraded).
 */
export interface EditorProfile {
  readonly id: UasId;
  readonly name: string;
  /** The adapter is implemented in UAS. */
  readonly implemented: boolean;
  /** Model capabilities that are required. */
  readonly requiresModel: Partial<ModelCaps>;
  /** Model capabilities that degrade the experience when missing. */
  readonly wantsModel: Partial<ModelCaps>;
  /** Runtime capabilities that are required. */
  readonly requires: Partial<RuntimeCaps>;
  /** Runtime capabilities that degrade the experience when missing. */
  readonly wants: Partial<RuntimeCaps>;
  /** Protocols + versions the editor speaks. */
  readonly protocols: readonly ProtocolSupport[];
}

/** The UAS runtime and what it offers. */
export interface RuntimeProfile {
  readonly id: UasId;
  readonly name: string;
  readonly version: string;
  readonly offers: RuntimeCaps;
  readonly protocols: readonly ProtocolSupport[];
}

/** Which dimension a gap belongs to. */
export type GapDimension = 'model' | 'runtime' | 'protocol' | 'adapter';

/** A single surfaced gap. */
export interface Gap {
  readonly dimension: GapDimension;
  /** The capability/protocol key (or adapter id). */
  readonly key: string;
  /** A required gap makes the combination incompatible. */
  readonly required: boolean;
  /** What was provided (false when the gap is a missing capability). */
  readonly provided: boolean;
  readonly detail: string;
}

export type CompatStatus = 'compatible' | 'degraded' | 'incompatible';

/** The result of checking one (model, editor) combination. */
export interface CompatibilityResult {
  readonly status: CompatStatus;
  readonly model: UasId;
  readonly provider: UasId;
  readonly editor: UasId;
  readonly gaps: readonly Gap[];
}

/** One cell of the compatibility matrix (a model × an editor). */
export type MatrixCell = CompatibilityResult;

/** The full matrix: rows are models, columns are editors. */
export interface CompatibilityMatrix {
  readonly runtime: RuntimeProfile;
  readonly models: readonly ModelProfile[];
  readonly editors: readonly EditorProfile[];
  /** `rows[i][j]` = models[i] × editors[j]. */
  readonly rows: readonly (readonly MatrixCell[])[];
}

/** The engine's inputs. */
export interface CompatibilityEngineOptions {
  readonly models: readonly ModelProfile[];
  readonly editors: readonly EditorProfile[];
  readonly runtime: RuntimeProfile;
}

const MODEL_CAP_KEYS = ['toolCalling', 'streaming', 'multimodal', 'structuredOutput'] as const;
const RUNTIME_CAP_KEYS = ['acp', 'mcp', 'restApi', 'sandbox', 'permissions', 'memory'] as const;

/**
 * The capability compatibility engine. Pure: given profiles, it computes
 * per-combination results, the full matrix, and the surfaced gaps.
 */
export class CompatibilityEngine {
  private readonly models: readonly ModelProfile[];
  private readonly editors: readonly EditorProfile[];
  private readonly runtime: RuntimeProfile;

  constructor(options: CompatibilityEngineOptions) {
    this.models = [...options.models];
    this.editors = [...options.editors];
    this.runtime = options.runtime;
  }

  /** The runtime profile this engine checks against. */
  get runtimeProfile(): RuntimeProfile {
    return this.runtime;
  }

  /** All registered model profiles. */
  get modelProfiles(): readonly ModelProfile[] {
    return this.models;
  }

  /** All registered editor profiles. */
  get editorProfiles(): readonly EditorProfile[] {
    return this.editors;
  }

  /** Look up a model by id. */
  model(id: UasId): ModelProfile | undefined {
    return this.models.find((m) => m.id === id);
  }

  /** Look up an editor by id. */
  editor(id: UasId): EditorProfile | undefined {
    return this.editors.find((e) => e.id === id);
  }

  /**
   * Check one (model, editor) combination against the runtime. Returns a
   * descriptive error when either id is unknown.
   */
  check(modelId: UasId, editorId: UasId): CompatibilityResult {
    const model = this.model(modelId);
    if (model === undefined) throw new Error(`Unknown model: ${modelId}`);
    const editor = this.editor(editorId);
    if (editor === undefined) throw new Error(`Unknown editor: ${editorId}`);

    const gaps: Gap[] = [];

    // Adapter implemented?
    if (!editor.implemented) {
      gaps.push({
        dimension: 'adapter',
        key: editor.id,
        required: true,
        provided: false,
        detail: `${editor.name} adapter is not implemented in UAS yet`,
      });
    }

    // Model capabilities (required + optional).
    for (const key of MODEL_CAP_KEYS) {
      const required = editor.requiresModel[key] === true;
      const wanted = editor.wantsModel[key] === true;
      if (!required && !wanted) continue;
      const provided = model.capabilities[key];
      if (!provided) {
        gaps.push({
          dimension: 'model',
          key,
          required,
          provided,
          detail: `model ${model.id} does not support ${key}`,
        });
      }
    }

    // Runtime capabilities (required + optional).
    for (const key of RUNTIME_CAP_KEYS) {
      const required = editor.requires[key] === true;
      const wanted = editor.wants[key] === true;
      if (!required && !wanted) continue;
      const provided = this.runtime.offers[key];
      if (!provided) {
        gaps.push({
          dimension: 'runtime',
          key,
          required,
          provided,
          detail: `runtime does not offer ${key}`,
        });
      }
    }

    // Protocol version overlap (the "versions" dimension).
    for (const proto of editor.protocols) {
      const offered = this.runtime.protocols.find((p) => p.name === proto.name);
      const overlap = offered ? proto.versions.filter((v) => offered.versions.includes(v)) : [];
      if (overlap.length === 0) {
        gaps.push({
          dimension: 'protocol',
          key: proto.name,
          required: true,
          provided: false,
          detail: `editor speaks ${proto.name} [${proto.versions.join(', ')}]; runtime offers ${
            offered ? `[${offered.versions.join(', ')}]` : 'nothing'
          }`,
        });
      }
    }

    const status = this.statusFor(gaps);
    return { status, model: model.id, provider: model.provider, editor: editor.id, gaps };
  }

  /** The full matrix: every model × every editor. */
  matrix(): CompatibilityMatrix {
    const rows = this.models.map((m) => this.editors.map((e) => this.check(m.id, e.id)));
    return { runtime: this.runtime, models: this.models, editors: this.editors, rows };
  }

  /**
   * All gaps across the whole matrix, de-duplicated by (model, editor,
   * dimension, key). This is the "gaps surfaced" surface: a flat, sortable
   * list of everything that is missing or degraded.
   */
  gaps(): readonly Gap[] {
    const seen = new Set<string>();
    const out: Gap[] = [];
    for (const row of this.matrix().rows) {
      for (const cell of row) {
        for (const gap of cell.gaps) {
          const k = `${cell.model}|${cell.editor}|${gap.dimension}|${gap.key}`;
          if (seen.has(k)) continue;
          seen.add(k);
          out.push(gap);
        }
      }
    }
    return out;
  }

  /** Count gaps by status across the matrix. */
  summary(): { compatible: number; degraded: number; incompatible: number; total: number } {
    let compatible = 0;
    let degraded = 0;
    let incompatible = 0;
    for (const row of this.matrix().rows) {
      for (const cell of row) {
        if (cell.status === 'compatible') compatible++;
        else if (cell.status === 'degraded') degraded++;
        else incompatible++;
      }
    }
    return { compatible, degraded, incompatible, total: compatible + degraded + incompatible };
  }

  private statusFor(gaps: readonly Gap[]): CompatStatus {
    if (gaps.some((g) => g.required)) return 'incompatible';
    if (gaps.length > 0) return 'degraded';
    return 'compatible';
  }
}

// ---------------------------------------------------------------------------
// Built-in profiles
// ---------------------------------------------------------------------------

/**
 * The UAS runtime profile. All core interop surfaces are offered; ACP is
 * pinned to protocol version 1 (IP-002). The version is the UAS package
 * version.
 */
export function uasRuntimeProfile(version: string): RuntimeProfile {
  return {
    id: 'uas',
    name: 'UAS',
    version,
    offers: { acp: true, mcp: true, restApi: true, sandbox: true, permissions: true, memory: true },
    protocols: [{ name: 'acp', versions: [1] }],
  };
}

/** The built-in editor/adapter profiles (IP-001..IP-009). */
export const EDITORS: readonly EditorProfile[] = [
  {
    id: 'zed',
    name: 'Zed',
    implemented: true,
    requiresModel: { toolCalling: true, streaming: true },
    wantsModel: { multimodal: true, structuredOutput: true },
    requires: { acp: true },
    wants: { mcp: true, restApi: true },
    protocols: [{ name: 'acp', versions: [1] }],
  },
  {
    id: 'cursor',
    name: 'Cursor',
    implemented: false,
    requiresModel: { toolCalling: true, streaming: true },
    wantsModel: { multimodal: true },
    requires: { restApi: true, mcp: true },
    wants: { sandbox: true },
    protocols: [{ name: 'acp', versions: [1] }],
  },
  {
    id: 'vscode',
    name: 'VS Code',
    implemented: false,
    requiresModel: { toolCalling: true, streaming: true },
    wantsModel: { multimodal: true, structuredOutput: true },
    requires: { restApi: true, mcp: true },
    wants: { sandbox: true },
    protocols: [{ name: 'acp', versions: [1] }],
  },
  {
    id: 'claude-code',
    name: 'Claude Code',
    implemented: false,
    requiresModel: { toolCalling: true, streaming: true },
    wantsModel: { multimodal: true, structuredOutput: true },
    requires: { restApi: true },
    wants: { mcp: true },
    protocols: [{ name: 'acp', versions: [1] }],
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    implemented: false,
    requiresModel: { toolCalling: true, streaming: true },
    wantsModel: { multimodal: true },
    requires: { restApi: true, mcp: true },
    wants: { sandbox: true },
    protocols: [{ name: 'acp', versions: [1] }],
  },
  {
    id: 'codex',
    name: 'Codex',
    implemented: false,
    requiresModel: { toolCalling: true, streaming: true },
    wantsModel: { structuredOutput: true },
    requires: { restApi: true },
    wants: { mcp: true },
    protocols: [{ name: 'acp', versions: [1] }],
  },
];

/**
 * A representative, offline model set — one or two per provider family — with
 * capabilities detected from the IN-008 tables. Chosen to span the capability
 * space so the matrix surfaces real gaps (e.g. a small local model without
 * tool calling is incompatible with an editor that requires it).
 */
const DEFAULT_MODEL_SET: readonly (readonly [UasId, UasId])[] = [
  ['anthropic', 'claude-sonnet-4-5'],
  ['openai', 'gpt-4o'],
  ['openai', 'gpt-3.5-turbo'],
  ['ollama', 'llama3.1:8b'],
  ['ollama', 'llama3.2:1b'],
  ['gemini', 'gemini-1.5-pro'],
  ['custom', 'gpt-4o-mini'],
];

/** Build a `ModelProfile` from a provider/model id using the detection tables. */
export function detectModelProfile(provider: UasId, modelId: UasId): ModelProfile {
  const profile = detectProfile(provider, modelId);
  return {
    id: modelId,
    provider,
    capabilities: profile.capabilities,
    ...(profile.maxContextTokens !== undefined ? { maxContextTokens: profile.maxContextTokens } : {}),
    ...(profile.maxOutputTokens !== undefined ? { maxOutputTokens: profile.maxOutputTokens } : {}),
  };
}

/** The default offline model set (see `DEFAULT_MODEL_SET`). */
export function defaultModels(): readonly ModelProfile[] {
  return DEFAULT_MODEL_SET.map(([provider, id]) => detectModelProfile(provider, id));
}

/**
 * Build a ready-to-use engine: the UAS runtime profile, the built-in editors,
 * and (by default) the representative offline model set. Pass `models` to
 * override the model dimension (e.g. with live-discovered models).
 */
export function createCompatibilityEngine(
  options: {
    version: string;
    models?: readonly ModelProfile[];
    editors?: readonly EditorProfile[];
  } = { version: '0.0.0' }
): CompatibilityEngine {
  return new CompatibilityEngine({
    runtime: uasRuntimeProfile(options.version),
    editors: options.editors ?? EDITORS,
    models: options.models ?? defaultModels(),
  });
}
