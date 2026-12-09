/**
 * UAS — Central policy engine (SG-004).
 *
 * The single, local decision point that composes the security subsystems into
 * one enforced policy:
 *
 * - **Permissions** (SG-001) — tool/file/command/network/config allow-deny,
 *   evaluated **per policy layer** and merged **most-restrictive-wins**.
 * - **Resource & cost limits** (IF-008) — quota limits merged by taking the
 *   minimum of each defined limit across layers.
 * - **Security gates** (SG-008) — destructive-op + protected-config gates; a
 *   policy layer may only *add* gates (union), never relax the baseline.
 * - **Delegation** — constraints on how far / how wide an agent may delegate
 *   (max depth, max sub-agents, permission inheritance).
 *
 * **Policy files** are local JSON (no network required):
 * - User (global):  `<globalDir>/policy.json`   (default `~/.uas/policy.json`)
 * - Project:        `<cwd>/.uas/policy.json`
 *
 * **Most-restrictive-wins** is the conflict rule everywhere:
 * - Permissions: each layer is evaluated independently and the *most
 *   restrictive* decision wins (`deny` > `approval-required` > `allow`). A
 *   flat rule-merge is deliberately *not* used, because a layer's catch-all
 *   deny must not be overridden by another layer's allow.
 * - Resource limits: the minimum of each defined limit wins.
 * - Gates: the union wins (only more ops/files can be gated).
 * - Delegation: the tightest constraint wins.
 *
 * Every denied central decision is recorded as a `policy.violation` in the
 * SG-012 audit log (when an `AuditLog` is supplied); approvals are recorded as
 * `approval.decision`.
 *
 * Local-first: pure in-memory evaluation + local file reads. No network, no
 * external service. Offline / local-model operation is unaffected.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';

import {
  ResourceBudget,
  type BudgetAmount,
  type BudgetCheck,
  type BudgetLimits,
  type BudgetUsage,
} from '../infrastructure/resource-cost/budget.js';
import type { AuditLog } from './audit-log.js';
import { CLASSIFICATION_LEVELS } from './classification.js';
import { DEFAULT_GATED_OPS, DEFAULT_PROTECTED_CONFIGS, SecurityGates, type GovernanceRecord } from './gates.js';
import {
  PermissionEngine,
  type Operation,
  type PermissionDecision,
  type PermissionResult,
  type PermissionRule,
} from './permissions.js';

/** A policy file failed to load or validate. */
export class PolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PolicyError';
  }
}

/** The operation kinds a permission rule can govern (mirrors SG-001). */
const OperationKindSchema = z.enum(['tool', 'file', 'command', 'network', 'config']);

/** A single SG-001 permission rule as it appears in a policy file. */
const PermissionRuleSchema = z.object({
  name: z.string(),
  effect: z.enum(['allow', 'deny']),
  kind: OperationKindSchema,
  match: z.string().optional(),
  actions: z.array(z.string()).optional(),
  requiresApproval: z.boolean().optional(),
  /** SG-013: only files at these classification levels. */
  classification: z.array(z.enum(CLASSIFICATION_LEVELS)).optional(),
});

/** SE-011 execution modes, least to most restrictive. */
export const EXEC_MODES = ['permissive', 'standard', 'strict'] as const;
export type ExecMode = (typeof EXEC_MODES)[number];

/** IF-008 quota limits as they appear in a policy file. */
const BudgetLimitsSchema = z.object({
  maxCostUsd: z.number().optional(),
  maxInputTokens: z.number().optional(),
  maxOutputTokens: z.number().optional(),
  maxTotalTokens: z.number().optional(),
  maxCalls: z.number().optional(),
});

/** Delegation constraints. */
const DelegationPolicySchema = z.object({
  /** Maximum number of sub-agents a single agent may spawn. */
  maxSubAgents: z.number().int().positive().optional(),
  /** Maximum delegation depth (0 = no delegation). */
  maxDepth: z.number().int().min(0).optional(),
  /** When true, a sub-agent may not hold broader permissions than its parent. */
  inheritPermissions: z.boolean().optional(),
});

/** A policy file (user-level or project-level). */
export const PolicyFileSchema = z.object({
  /** SG-001 permission rules contributed by this layer. */
  permissions: z.array(PermissionRuleSchema).default([]),
  /** IF-008 resource/cost quota limits contributed by this layer. */
  resourceLimits: BudgetLimitsSchema.optional(),
  /** SG-008 additional protected config patterns (union with the defaults). */
  protectedConfigs: z.array(z.string()).optional(),
  /** SG-008 additional gated ops (union with the defaults). */
  gatedOps: z.array(z.string()).optional(),
  /** Delegation constraints. */
  delegation: DelegationPolicySchema.optional(),
  /**
   * SE-011 execution mode. permissive = rules only; standard = every command
   * needs approval; strict = commands and file writes/deletes need approval,
   * no network, short sandbox timeout, no env passthrough.
   */
  mode: z.enum(EXEC_MODES).optional(),
});

export type PolicyFile = z.infer<typeof PolicyFileSchema>;
export type DelegationPolicy = z.infer<typeof DelegationPolicySchema>;

/** A named policy layer (e.g. `user`, `project`, `org`, `session`). */
export interface PolicyLayer {
  /** Layer name (for diagnostics). */
  readonly name: string;
  /** The parsed policy for this layer. */
  readonly policy: PolicyFile;
}

/** The fully-merged, most-restrictive policy. */
export interface EffectivePolicy {
  /** Per-layer permission rules (kept separate for most-restrictive-wins). */
  readonly layers: readonly { readonly name: string; readonly rules: readonly PermissionRule[] }[];
  /** Merged IF-008 resource limits (min of each defined limit). */
  readonly resourceLimits: BudgetLimits;
  /** Merged SG-008 protected config patterns (union with defaults). */
  readonly protectedConfigs: readonly string[];
  /** Merged SG-008 gated ops (union with defaults). */
  readonly gatedOps: readonly string[];
  /** Merged delegation constraints (tightest wins). */
  readonly delegation: DelegationPolicy;
  /** SE-011: the most restrictive execution mode of any layer (default permissive). */
  readonly mode: ExecMode;
}

/** The result of a central permission evaluation (most-restrictive-wins). */
export interface PolicyPermissionResult extends PermissionResult {
  /** The layer that produced the deciding (most restrictive) result. */
  readonly layer?: string;
}

/** The result of the central `checkOperation`. */
export interface PolicyVerdict {
  /** `true` only when every composed check passed. */
  readonly allowed: boolean;
  /** The merged permission decision. */
  readonly permission: PolicyPermissionResult;
  /** The resource-budget check (when an amount was provided). */
  readonly resource?: BudgetCheck;
  /** The gate decision (for destructive / config-write ops). */
  readonly gate?: { readonly allowed: boolean; readonly reason: string };
  /** The delegation decision (when a delegation context was provided). */
  readonly delegation?: { readonly allowed: boolean; readonly reason: string };
  /** Human-readable reasons the operation is not allowed (empty when allowed). */
  readonly reasons: readonly string[];
}

/** Context for a central `checkOperation`. */
export interface OperationContext {
  /** A prospective resource amount to check against the merged budget. */
  readonly amount?: BudgetAmount;
  /** The delegating agent id (for delegation checks). */
  readonly agentId?: string;
  /** The requested delegation depth. */
  readonly depth?: number;
  /** The agent's current sub-agent count (defaults to the tracked count). */
  readonly subAgentCount?: number;
}

/** The rank of a permission decision (higher = more restrictive). */
const modeKey = (op: Operation): string => `${op.kind}\u0000${op.action ?? ''}\u0000${op.target}`;

const DECISION_RANK: Record<PermissionDecision, number> = {
  allow: 0,
  'approval-required': 1,
  deny: 2,
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Convert a zod-inferred rule into an SG-001 `PermissionRule` (strips `undefined`). */
function toPermissionRule(rule: z.infer<typeof PermissionRuleSchema>): PermissionRule {
  return {
    name: rule.name,
    effect: rule.effect,
    kind: rule.kind,
    ...(rule.match !== undefined ? { match: rule.match } : {}),
    ...(rule.actions !== undefined ? { actions: rule.actions } : {}),
    ...(rule.requiresApproval !== undefined ? { requiresApproval: rule.requiresApproval } : {}),
    ...(rule.classification !== undefined ? { classification: rule.classification } : {}),
  };
}

/** Read + validate a local policy file. Absent → undefined; invalid → PolicyError. */
function readPolicyFile(path: string): PolicyFile | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new PolicyError(`Invalid JSON in policy file: ${path} (${String(err)})`);
  }
  if (!isPlainObject(parsed)) {
    throw new PolicyError(`Policy file must be a JSON object: ${path}`);
  }
  const result = PolicyFileSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new PolicyError(`Invalid policy file ${path}: ${issues}`);
  }
  return result.data;
}

export interface LoadPolicyFilesOptions {
  /** Project directory. Defaults to `process.cwd()`. */
  cwd?: string;
  /** Global (user) policy directory. Defaults to `~/.uas`. */
  globalDir?: string;
}

/**
 * Load the local policy files: the user (global) layer and the project layer.
 * A missing file yields `undefined` for that layer (no policy contributed).
 */
export function loadPolicyFiles(options: LoadPolicyFilesOptions = {}): {
  user: PolicyFile | undefined;
  project: PolicyFile | undefined;
} {
  const cwd = options.cwd ?? process.cwd();
  const globalDir = options.globalDir ?? join(homedir(), '.uas');
  return {
    user: readPolicyFile(join(globalDir, 'policy.json')),
    project: readPolicyFile(join(resolve(cwd), '.uas', 'policy.json')),
  };
}

/**
 * Merge policy layers into a single most-restrictive `EffectivePolicy`.
 *
 * - Permissions: kept per-layer (evaluated independently, most-restrictive-wins).
 * - Resource limits: the minimum of each defined limit.
 * - Gates: the union with the SG-008 defaults (only more restrictive).
 * - Delegation: the tightest constraint.
 */
export function mergePolicies(layers: readonly PolicyLayer[]): EffectivePolicy {
  const permissionLayers = layers.map((l) => ({ name: l.name, rules: l.policy.permissions.map(toPermissionRule) }));

  // Resource limits: min of each defined field.
  let maxCostUsd: number | undefined;
  let maxInputTokens: number | undefined;
  let maxOutputTokens: number | undefined;
  let maxTotalTokens: number | undefined;
  let maxCalls: number | undefined;
  for (const layer of layers) {
    const limits = layer.policy.resourceLimits;
    if (!limits) continue;
    maxCostUsd = minDefined(maxCostUsd, limits.maxCostUsd);
    maxInputTokens = minDefined(maxInputTokens, limits.maxInputTokens);
    maxOutputTokens = minDefined(maxOutputTokens, limits.maxOutputTokens);
    maxTotalTokens = minDefined(maxTotalTokens, limits.maxTotalTokens);
    maxCalls = minDefined(maxCalls, limits.maxCalls);
  }

  // Gates: union with the SG-008 defaults (policies only add restrictions).
  const protectedConfigs = new Set<string>(DEFAULT_PROTECTED_CONFIGS);
  const gatedOps = new Set<string>(DEFAULT_GATED_OPS);
  for (const layer of layers) {
    for (const p of layer.policy.protectedConfigs ?? []) protectedConfigs.add(p);
    for (const g of layer.policy.gatedOps ?? []) gatedOps.add(g);
  }

  // Delegation: tightest wins.
  let maxSubAgents: number | undefined;
  let maxDepth: number | undefined;
  let inheritPermissions: boolean | undefined;
  for (const layer of layers) {
    const d = layer.policy.delegation;
    if (!d) continue;
    maxSubAgents = minDefined(maxSubAgents, d.maxSubAgents);
    maxDepth = minDefined(maxDepth, d.maxDepth);
    if (d.inheritPermissions !== undefined) {
      inheritPermissions = (inheritPermissions ?? true) && d.inheritPermissions;
    }
  }
  const delegation: DelegationPolicy = {
    ...(maxSubAgents !== undefined ? { maxSubAgents } : {}),
    ...(maxDepth !== undefined ? { maxDepth } : {}),
    ...(inheritPermissions !== undefined ? { inheritPermissions } : {}),
  };

  // SE-011: most restrictive mode wins (a project can tighten, never loosen).
  let mode: ExecMode = 'permissive';
  for (const layer of layers) {
    const m = layer.policy.mode;
    if (m !== undefined && EXEC_MODES.indexOf(m) > EXEC_MODES.indexOf(mode)) mode = m;
  }

  return {
    mode,
    layers: permissionLayers,
    resourceLimits: {
      ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
      ...(maxInputTokens !== undefined ? { maxInputTokens } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(maxTotalTokens !== undefined ? { maxTotalTokens } : {}),
      ...(maxCalls !== undefined ? { maxCalls } : {}),
    },
    protectedConfigs: [...protectedConfigs],
    gatedOps: [...gatedOps],
    delegation,
  };
}

function minDefined(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

export interface PolicyEngineOptions {
  /** The merged, effective policy. */
  readonly policy: EffectivePolicy;
  /** The SG-012 audit log for `policy.violation` / `approval.decision`. */
  readonly audit?: AuditLog;
  /** The actor recorded on audit entries, when known. */
  readonly actor?: string;
  /** SG-013: a file's classification level, so rules can match on it. */
  readonly classify?: (path: string) => string;
}

/**
 * Central policy engine (SG-004). Composes the merged policy into SG-001
 * permissions (most-restrictive-wins), IF-008 resource limits, SG-008 gates,
 * and delegation constraints, and records denials to the SG-012 audit log.
 */
export class PolicyEngine {
  private policy: EffectivePolicy;
  private layers: readonly { readonly name: string; readonly engine: PermissionEngine }[];
  private readonly budget: ResourceBudget;
  private gates: SecurityGates;
  private delegation: DelegationPolicy;
  private readonly audit: AuditLog | undefined;
  private readonly actor: string | undefined;
  private readonly classify: ((path: string) => string) | undefined;
  /** SE-011: ops an approver allowed for the run ("always"); the mode gate skips them. */
  private readonly modeApprovals = new Set<string>();
  /** Per-agent delegation state. */
  private readonly delegations = new Map<string, { depth: number; subAgents: number }>();

  constructor(options: PolicyEngineOptions) {
    this.policy = options.policy;
    this.layers = options.policy.layers.map((l) => ({ name: l.name, engine: new PermissionEngine(l.rules) }));
    this.budget = new ResourceBudget(options.policy.resourceLimits);
    this.gates = new SecurityGates({}, options.policy.protectedConfigs, options.policy.gatedOps);
    this.delegation = options.policy.delegation;
    this.audit = options.audit;
    this.actor = options.actor;
    this.classify = options.classify;
  }

  /**
   * Swap in a newly merged policy (e.g. a new org policy, SG-017) without a
   * restart. Resource usage so far is kept; earlier approvals are cleared (asked again); resource limits
   * stay as started (ponytail: re-read limits too if org policies start setting budgets).
   */
  reload(policy: EffectivePolicy): void {
    this.policy = policy;
    this.layers = policy.layers.map((l) => ({ name: l.name, engine: new PermissionEngine(l.rules) }));
    this.gates = new SecurityGates({}, policy.protectedConfigs, policy.gatedOps);
    this.delegation = policy.delegation;
  }

  /** The merged policy this engine enforces (read-only view for the dashboard). */
  get effective(): EffectivePolicy {
    return this.policy;
  }

  /** The merged resource limits in effect. */
  get resourceLimits(): BudgetLimits {
    return this.budget.limits;
  }

  /** Calls, tokens and cost consumed so far. */
  get resourceUsage(): BudgetUsage {
    return this.budget.usage();
  }

  /** The merged delegation constraints in effect. */
  get delegationPolicy(): DelegationPolicy {
    return this.delegation;
  }

  /**
   * Evaluate an operation against every policy layer and return the
   * most-restrictive decision (`deny` > `approval-required` > `allow`).
   */
  evaluate(operation: Operation): PolicyPermissionResult {
    // SG-013: rules may match on a file's classification level.
    const op =
      operation.kind === 'file' && operation.classification === undefined && this.classify !== undefined
        ? { ...operation, classification: this.classify(operation.target) }
        : operation;
    let best: { rank: number; result: PermissionResult; layer: string } | undefined;
    for (const { name, engine } of this.layers) {
      const result = engine.evaluate(op);
      // A layer with no rule for this op has no opinion (so a policy file can
      // hold just one deny rule). Every layer silent → default-deny below.
      if (result.rule === undefined && result.decision === 'deny') continue;
      const rank = DECISION_RANK[result.decision];
      if (!best || rank > best.rank) best = { rank, result, layer: name };
    }
    if (!best) {
      return { decision: 'deny', reason: `Default-deny: no policy rule for ${op.kind} "${op.target}".` };
    }
    const gated = best.result.decision === 'allow' ? this.modeGate(op) : undefined;
    if (gated !== undefined) return gated;
    // SG-008: a write to a protected config file (.env, package.json, CI
    // workflows, ...) needs an explicit approval even when the rules allow it.
    if (best.result.decision === 'allow' && op.kind === 'file' && op.action === 'write') {
      const gate = this.gates.checkConfigWrite(op.target);
      if (!gate.allowed) return { decision: 'approval-required', reason: gate.reason, layer: 'gates' };
    }
    return { ...best.result, layer: best.layer };
  }

  /** SE-011: what the execution mode adds on top of an allow. */
  private modeGate(op: Operation): PolicyPermissionResult | undefined {
    const mode = this.policy.mode;
    if (mode === 'permissive') return undefined;
    if (mode === 'strict' && op.kind === 'network') {
      return { decision: 'deny', reason: 'Execution mode "strict": no network access', layer: 'mode' };
    }
    const writes = op.kind === 'file' && (op.action === 'write' || op.action === 'delete');
    if (op.kind !== 'command' && !(mode === 'strict' && writes)) return undefined;
    if (this.modeApprovals.has(modeKey(op))) return undefined;
    return {
      decision: 'approval-required',
      reason: `Execution mode "${mode}": ${op.kind} ${op.action ?? ''} "${op.target}" needs approval`,
      layer: 'mode',
    };
  }

  /** Convenience: `true` only when the operation is fully allowed. */
  isAllowed(op: Operation): boolean {
    return this.evaluate(op).decision === 'allow';
  }

  /** Grant an explicit approval for a specific operation (all layers). */
  approve(kind: Operation['kind'], target: string, action?: string, reason?: string): void {
    for (const { engine } of this.layers) engine.approve(kind, target, action);
    this.modeApprovals.add(modeKey({ kind, target, ...(action !== undefined ? { action } : {}) }));
    if (kind === 'file' && action === 'write') this.gates.approve('config', target, reason ?? 'approved', this.actor);
    this.audit?.recordAction('approval.decision', {
      ...(this.actor !== undefined ? { actor: this.actor } : {}),
      target: `${kind}:${action ?? ''}:${target}`,
      outcome: 'approved',
      ...(reason !== undefined ? { context: { reason } } : {}),
    });
  }

  /** Revoke a previously granted approval (all layers). */
  revoke(kind: Operation['kind'], target: string, action?: string): void {
    for (const { engine } of this.layers) engine.revoke(kind, target, action);
    this.modeApprovals.delete(modeKey({ kind, target, ...(action !== undefined ? { action } : {}) }));
    if (kind === 'file' && action === 'write') this.gates.revoke('config', target);
  }

  /** Check a prospective resource amount against the merged budget (no consume). */
  checkResource(amount: BudgetAmount): BudgetCheck {
    return this.budget.check(amount);
  }

  /** Consume a resource amount from the merged budget and return the check. */
  consumeResource(amount: BudgetAmount): BudgetCheck {
    const check = this.budget.consume(amount);
    if (!check.allowed) {
      this.audit?.recordAction('spending.breach', {
        ...(this.actor !== undefined ? { actor: this.actor } : {}),
        target: 'resource-budget',
        outcome: 'breached',
        context: { reasons: [...check.reasons], usage: check.usage },
      });
    }
    return check;
  }

  /** Check a destructive op against the merged SG-008 gates. */
  checkDestructive(
    op: string,
    target: string
  ): { allowed: boolean; gate: string; reason: string; record?: GovernanceRecord } {
    return this.gates.checkDestructive(op, target);
  }

  /** Check a config-file write against the merged SG-008 gates. */
  checkConfigWrite(filePath: string): {
    allowed: boolean;
    protected: boolean;
    gate: string;
    reason: string;
    record?: GovernanceRecord;
  } {
    return this.gates.checkConfigWrite(filePath);
  }

  /** Approve a gated operation, capturing a governance record. */
  approveGate(gate: string, target: string, reason: string, actor?: string): GovernanceRecord {
    return this.gates.approve(gate, target, reason, actor ?? this.actor);
  }

  /** Deny a gated operation, capturing a governance record. */
  denyGate(gate: string, target: string, reason: string, actor?: string): GovernanceRecord {
    return this.gates.deny(gate, target, reason, actor ?? this.actor);
  }

  /**
   * Check whether an agent may delegate at a requested depth. Uses the agent's
   * tracked sub-agent count unless `currentSubAgents` is supplied.
   */
  canDelegate(
    agentId: string,
    requestedDepth: number,
    currentSubAgents?: number
  ): { allowed: boolean; reason: string } {
    const state = this.delegations.get(agentId) ?? { depth: 0, subAgents: 0 };
    const subAgents = currentSubAgents ?? state.subAgents;
    if (this.delegation.maxDepth !== undefined && requestedDepth > this.delegation.maxDepth) {
      return { allowed: false, reason: `Delegation depth ${requestedDepth} exceeds max ${this.delegation.maxDepth}.` };
    }
    if (this.delegation.maxSubAgents !== undefined && subAgents >= this.delegation.maxSubAgents) {
      return {
        allowed: false,
        reason: `Agent "${agentId}" has reached the max sub-agent count (${this.delegation.maxSubAgents}).`,
      };
    }
    return { allowed: true, reason: 'Delegation permitted.' };
  }

  /** Record that an agent delegated (increments its sub-agent count). */
  recordDelegation(agentId: string, depth: number): void {
    const state = this.delegations.get(agentId) ?? { depth: 0, subAgents: 0 };
    this.delegations.set(agentId, { depth, subAgents: state.subAgents + 1 });
  }

  /**
   * The central decision: compose permissions + resource limits + gates +
   * delegation into one verdict. A denied result is recorded as a
   * `policy.violation` in the SG-012 audit log (when an `AuditLog` is set).
   */
  checkOperation(op: Operation, context: OperationContext = {}): PolicyVerdict {
    const permission = this.evaluate(op);
    const reasons: string[] = [];
    let allowed = permission.decision === 'allow';
    if (permission.decision !== 'allow') reasons.push(permission.reason);

    let resource: BudgetCheck | undefined;
    if (context.amount !== undefined) {
      resource = this.checkResource(context.amount);
      if (!resource.allowed) {
        allowed = false;
        for (const r of resource.reasons) reasons.push(`[resource] ${r}`);
      }
    }

    let gate: { allowed: boolean; reason: string } | undefined;
    if (op.kind === 'file' && op.action === 'delete') {
      const g = this.checkDestructive('delete', op.target);
      gate = { allowed: g.allowed, reason: g.reason };
      if (!g.allowed) {
        allowed = false;
        reasons.push(`[gate] ${g.reason}`);
      }
    } else if (op.kind === 'config' && op.action === 'write') {
      const g = this.checkConfigWrite(op.target);
      gate = { allowed: g.allowed, reason: g.reason };
      if (!g.allowed) {
        allowed = false;
        reasons.push(`[gate] ${g.reason}`);
      }
    }

    let delegation: { allowed: boolean; reason: string } | undefined;
    if (context.agentId !== undefined && context.depth !== undefined) {
      delegation = this.canDelegate(context.agentId, context.depth, context.subAgentCount);
      if (!delegation.allowed) {
        allowed = false;
        reasons.push(`[delegation] ${delegation.reason}`);
      }
    }

    if (!allowed) {
      this.audit?.recordAction('policy.violation', {
        ...(this.actor !== undefined ? { actor: this.actor } : {}),
        target: op.target,
        outcome: 'denied',
        context: { kind: op.kind, ...(op.action !== undefined ? { action: op.action } : {}), reasons: [...reasons] },
      });
    }

    return {
      allowed,
      permission,
      ...(resource !== undefined ? { resource } : {}),
      ...(gate !== undefined ? { gate } : {}),
      ...(delegation !== undefined ? { delegation } : {}),
      reasons,
    };
  }
}

/**
 * Build a `PolicyEngine` from the local user + project policy files (and any
 * extra layers), merged most-restrictive-wins.
 */
export function createPolicyEngine(
  options: {
    cwd?: string;
    globalDir?: string;
    /** Extra layers (e.g. org, session) merged after user + project. */
    layers?: readonly PolicyLayer[];
    audit?: AuditLog;
    actor?: string;
    classify?: (path: string) => string;
  } = {}
): PolicyEngine {
  const { user, project } = loadPolicyFiles({
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.globalDir !== undefined ? { globalDir: options.globalDir } : {}),
  });
  const layers: PolicyLayer[] = [];
  if (user) layers.push({ name: 'user', policy: user });
  if (project) layers.push({ name: 'project', policy: project });
  for (const layer of options.layers ?? []) layers.push(layer);
  return new PolicyEngine({
    policy: mergePolicies(layers),
    ...(options.audit !== undefined ? { audit: options.audit } : {}),
    ...(options.actor !== undefined ? { actor: options.actor } : {}),
    ...(options.classify !== undefined ? { classify: options.classify } : {}),
  });
}
