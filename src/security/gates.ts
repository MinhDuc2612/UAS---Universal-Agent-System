/**
 * UAS — Security gates (SG-008).
 *
 * A gate is a checkpoint that blocks a class of high-consequence operation
 * until an explicit, recorded approval is given. Gates capture a governance
 * record (who/what/when/why) for every decision, so approvals are auditable.
 *
 * Three gate families:
 * - **Destructive ops** — deletes, force-pushes, drops, overwrites of
 *   non-generated files. Blocked by default.
 * - **Config-file protection** — writes to protected config files (e.g.
 *   `package.json`, `tsconfig.json`, CI config, `.env`) require approval.
 * - **General governance** — any operation can be gated by name.
 *
 * The gate engine is **default-deny**: a gated operation proceeds only after
 * `approve()` is called for that specific operation.
 */

/** A governance record captured for a gate decision. */
export interface GovernanceRecord {
  /** Unique record id. */
  id: string;
  /** Gate name. */
  gate: string;
  /** The operation target (file path, command, etc.). */
  target: string;
  /** Decision that was made. */
  decision: 'allowed' | 'denied';
  /** Reason supplied with the approval/denial. */
  reason: string;
  /** ISO-8601 timestamp of the decision. */
  at: string;
  /** Optional actor identifier. */
  actor?: string;
}

export interface GateOptions {
  /** Injectable clock. Defaults to `Date.now`. */
  now?: () => string;
  /** Injectable id generator. Defaults to a counter. */
  idFactory?: () => string;
}

export class SecurityGates {
  private readonly now: () => string;
  private readonly idFactory: () => string;
  /** Protected config file patterns (glob-like suffixes/paths). */
  private readonly protectedConfigPatterns: readonly string[];
  /** Gated operation names (e.g. `delete`, `force-push`). */
  private readonly gatedOps: ReadonlySet<string>;
  /** Approvals: gate -> set of targets. */
  private readonly approvals = new Map<string, Set<string>>();
  /** Captured governance records. */
  private readonly records: GovernanceRecord[] = [];

  constructor(
    options: GateOptions = {},
    protectedConfigPatterns: readonly string[] = DEFAULT_PROTECTED_CONFIGS,
    gatedOps: readonly string[] = DEFAULT_GATED_OPS
  ) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.idFactory = options.idFactory ?? counterIds();
    this.protectedConfigPatterns = protectedConfigPatterns;
    this.gatedOps = new Set(gatedOps);
  }

  private isApproved(gate: string, target: string): boolean {
    return this.approvals.get(gate)?.has(target) ?? false;
  }

  /** Forget an approval (an "approve once" grant after its one call). */
  revoke(gate: string, target: string): void {
    this.approvals.get(gate)?.delete(target);
  }

  /** Approve a specific operation for a gate, capturing a governance record. */
  approve(gate: string, target: string, reason: string, actor?: string): GovernanceRecord {
    if (!this.approvals.has(gate)) this.approvals.set(gate, new Set());
    this.approvals.get(gate)!.add(target);
    const record: GovernanceRecord = {
      id: this.idFactory(),
      gate,
      target,
      decision: 'allowed',
      reason,
      at: this.now(),
      ...(actor ? { actor } : {}),
    };
    this.records.push(record);
    return record;
  }

  /** Deny a specific operation, capturing a governance record. */
  deny(gate: string, target: string, reason: string, actor?: string): GovernanceRecord {
    const record: GovernanceRecord = {
      id: this.idFactory(),
      gate,
      target,
      decision: 'denied',
      reason,
      at: this.now(),
      ...(actor ? { actor } : {}),
    };
    this.records.push(record);
    return record;
  }

  /**
   * Check whether a destructive operation is permitted. Returns the decision
   * and, when allowed, the governance record.
   */
  checkDestructive(
    op: string,
    target: string
  ): { allowed: boolean; gate: string; reason: string; record?: GovernanceRecord } {
    const gate = 'destructive';
    if (!this.gatedOps.has(op)) {
      return { allowed: true, gate, reason: `Operation "${op}" is not a gated destructive op.` };
    }
    if (this.isApproved(gate, target)) {
      const record = this.records.find((r) => r.gate === gate && r.target === target && r.decision === 'allowed');
      return {
        allowed: true,
        gate,
        reason: `Destructive op "${op}" on "${target}" is approved.`,
        ...(record ? { record } : {}),
      };
    }
    return { allowed: false, gate, reason: `Destructive op "${op}" on "${target}" requires approval.` };
  }

  /**
   * Check whether a write to a config file is permitted. Protected config
   * files require approval; other files pass.
   */
  checkConfigWrite(filePath: string): {
    allowed: boolean;
    protected: boolean;
    gate: string;
    reason: string;
    record?: GovernanceRecord;
  } {
    const gate = 'config';
    const isProtected = this.protectedConfigPatterns.some((pattern) => matchesConfigPattern(pattern, filePath));
    if (!isProtected) {
      return { allowed: true, protected: false, gate, reason: `File "${filePath}" is not a protected config file.` };
    }
    if (this.isApproved(gate, filePath)) {
      const record = this.records.find((r) => r.gate === gate && r.target === filePath && r.decision === 'allowed');
      return {
        allowed: true,
        protected: true,
        gate,
        reason: `Write to protected config "${filePath}" is approved.`,
        ...(record ? { record } : {}),
      };
    }
    return {
      allowed: false,
      protected: true,
      gate,
      reason: `Write to protected config "${filePath}" requires approval.`,
    };
  }

  /** All captured governance records, in order. */
  governanceRecords(): readonly GovernanceRecord[] {
    return this.records;
  }
}

export const DEFAULT_PROTECTED_CONFIGS = [
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  '.env',
  '.env.*',
  'eslint.config.js',
  '.prettierrc',
  'vitest.config.ts',
  '.github/workflows/*',
  'docker-compose.yml',
  'Dockerfile',
];

export const DEFAULT_GATED_OPS = ['delete', 'drop', 'force-push', 'reset-hard', 'overwrite', 'rm'];

/** Match a config pattern (supports trailing `*` glob) against a file path. */
function matchesConfigPattern(pattern: string, filePath: string): boolean {
  const name = filePath.split('/').pop() ?? filePath;
  if (pattern.endsWith('*')) {
    const prefix = pattern.slice(0, -1);
    if (prefix.includes('/')) {
      // Directory glob (e.g. `.github/workflows/*`): matches anything under that
      // directory, also as `./.github/...` or an absolute path.
      const path = filePath.replace(/^(\.\/)+/, '');
      return path.startsWith(prefix) || path.includes(`/${prefix}`);
    }
    return name.startsWith(prefix);
  }
  if (pattern.includes('/')) {
    return filePath.endsWith(pattern) || filePath === pattern;
  }
  return name === pattern;
}

function counterIds(): () => string {
  let n = 0;
  return () => `gov_${String(++n).padStart(6, '0')}`;
}
