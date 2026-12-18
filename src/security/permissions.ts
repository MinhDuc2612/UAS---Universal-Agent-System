/**
 * UAS — Permissions (SG-001).
 *
 * A default-deny policy engine for tool execution and file/command scope.
 *
 * Semantics:
 * - **Default-deny.** Any operation that is not explicitly allowed is denied.
 * - **Deny wins.** A matching `deny` rule overrides a matching `allow` rule.
 * - **Sensitive ops require approval.** An allow rule marked
 *   `requiresApproval` does not auto-grant; the operation only proceeds when an
 *   explicit approval has been granted for that specific operation.
 *
 * Rules are evaluated in order. A matching *specific* deny (one with a `match`
 * glob) is final — deny wins. A *catch-all* deny (no `match`) acts as the
 * default-deny fallback and does not override an explicit allow. Otherwise the
 * first matching `allow` decides (subject to its approval requirement).
 */

/** Kinds of operation a permission rule can govern. */
export type OperationKind = 'tool' | 'file' | 'command' | 'network' | 'config';

/** A single allow/deny rule. */
export interface PermissionRule {
  /** Rule name (for diagnostics). */
  name: string;
  /** Effect: `allow` or `deny`. */
  effect: 'allow' | 'deny';
  /** Operation kind this rule applies to. */
  kind: OperationKind;
  /**
   * Glob-like matcher over the operation's target (tool name, file path,
   * command string, host). Supports `*` (within a segment), `**` (across
   * segments), `?` (single char). When omitted the rule matches all targets
   * of `kind` (and all actions, if `actions` is also omitted).
   */
  match?: string;
  /**
   * Restrict the rule to specific actions (e.g. `['read']`, `['write','delete']`).
   * When omitted the rule applies to all actions of `kind`.
   */
  actions?: readonly string[];
  /**
   * When true on an *allow* rule, the operation still requires an explicit
   * approval before it proceeds. A *deny* rule is always final regardless.
   */
  requiresApproval?: boolean;
  /** SG-013: match only files with one of these classification levels (e.g. `['secret']`). */
  classification?: readonly string[];
}

/** A concrete operation to evaluate. */
export interface Operation {
  kind: OperationKind;
  /** Target: tool name, file path, command string, host, config key, etc. */
  target: string;
  /** Action: e.g. `read`, `write`, `delete`, `execute`. */
  action?: string;
  /** SG-013: the file's classification level, when known. */
  classification?: string;
}

export type PermissionDecision = 'allow' | 'deny' | 'approval-required';

/** What the tool executor needs from a permission engine (PermissionEngine or PolicyEngine). */
export type PermissionChecker = Pick<PermissionEngine, 'evaluate' | 'isAllowed' | 'approve' | 'revoke'>;

export interface PermissionResult {
  decision: PermissionDecision;
  /** The rule that decided (undefined when default-deny applied). */
  rule?: string;
  /** Human-readable reason. */
  reason: string;
}

/** Glob matcher: `*` within a segment, `**` across segments, `?` single char. */
export function matchGlob(pattern: string, value: string): boolean {
  let regex = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern.charAt(i);
    if (ch === '*') {
      if (pattern.charAt(i + 1) === '*') {
        i++;
        if (pattern.charAt(i + 1) === '/') {
          regex += '(?:.*/)?'; // `**/` = zero or more whole dirs (`**/.env` must not match `prod.env`)
          i++;
        } else {
          regex += '.*';
        }
      } else {
        regex += '[^/]*';
      }
    } else if (ch === '?') {
      regex += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  return new RegExp(`^${regex}$`).test(value);
}

/**
 * Lexically normalize a path-like target by collapsing `.` and `..` segments
 * (without a filesystem base). This prevents a target such as
 * `src/../../etc/passwd` from matching a `src/**` allow rule — the `..` would
 * otherwise be invisible to the glob (bug 4). Non-path targets (tool names,
 * commands, hosts) contain no `/` and are returned unchanged.
 */
function normalizeTarget(target: string): string {
  if (!target.includes('/')) return target;
  const absolute = target.startsWith('/');
  const parts = target.split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') {
        out.pop();
      } else if (!absolute) {
        out.push('..'); // relative path: preserve leading `..`
      }
      // absolute path: a leading `..` cannot escape the filesystem root, drop it
    } else {
      out.push(part);
    }
  }
  const normalized = out.join('/');
  return absolute ? `/${normalized}` : normalized;
}

function ruleMatches(rule: PermissionRule, op: Operation): boolean {
  if (rule.kind !== op.kind) return false;
  // An action-restricted rule only matches an op that carries a matching
  // action. An op with no action must NOT match an action-restricted allow
  // rule (bug 3) — otherwise an unqualified op would inherit a restricted
  // grant.
  if (rule.actions && rule.actions.length > 0 && (op.action === undefined || !rule.actions.includes(op.action)))
    return false;
  // A URL is not a file path: path clean-up would turn `https://` into `https:/`.
  const target = op.kind === 'network' ? op.target : normalizeTarget(op.target);
  if (rule.match !== undefined && !matchGlob(rule.match, target)) return false;
  // A classification-scoped rule matches only ops whose level is known and listed.
  if (rule.classification && rule.classification.length > 0) {
    if (op.classification === undefined || !rule.classification.includes(op.classification)) return false;
  }
  return true;
}

export class PermissionEngine {
  private readonly rules: readonly PermissionRule[];
  /** Approvals granted for specific operations (keyed by kind:action:target). */
  private readonly approvals = new Set<string>();

  constructor(rules: readonly PermissionRule[] = []) {
    this.rules = rules;
  }

  /** Grant an explicit approval for a specific operation. */
  approve(kind: OperationKind, target: string, action?: string): void {
    this.approvals.add(`${kind}:${action ?? ''}:${normalizeTarget(target)}`);
  }

  /** Revoke a previously granted approval. */
  revoke(kind: OperationKind, target: string, action?: string): void {
    this.approvals.delete(`${kind}:${action ?? ''}:${normalizeTarget(target)}`);
  }

  private isApproved(op: Operation): boolean {
    return this.approvals.has(`${op.kind}:${op.action ?? ''}:${normalizeTarget(op.target)}`);
  }

  /**
   * Evaluate an operation against the policy.
   * Returns `allow`, `deny`, or `approval-required`.
   */
  evaluate(op: Operation): PermissionResult {
    let matchedAllow: PermissionRule | undefined;
    let catchAllDeny: PermissionRule | undefined;

    for (const rule of this.rules) {
      if (!ruleMatches(rule, op)) continue;
      if (rule.effect === 'deny') {
        if (rule.match !== undefined || (rule.classification?.length ?? 0) > 0) {
          // A specific deny is always final (deny wins).
          return { decision: 'deny', rule: rule.name, reason: `Denied by rule "${rule.name}".` };
        }
        // A catch-all deny is the default-deny fallback; it does not override
        // an explicit allow.
        catchAllDeny = catchAllDeny ?? rule;
        continue;
      }
      matchedAllow = matchedAllow ?? rule;
    }

    // No allow rule matched → default-deny (via an explicit catch-all deny if
    // one exists, otherwise the engine default).
    if (!matchedAllow) {
      if (catchAllDeny) {
        return { decision: 'deny', rule: catchAllDeny.name, reason: `Denied by rule "${catchAllDeny.name}".` };
      }
      return { decision: 'deny', reason: `Default-deny: no allow rule for ${op.kind} "${op.target}".` };
    }

    // Sensitive operations require explicit approval even when allowed.
    if (matchedAllow.requiresApproval === true) {
      if (this.isApproved(op)) {
        return {
          decision: 'allow',
          rule: matchedAllow.name,
          reason: `Allowed by rule "${matchedAllow.name}" with explicit approval.`,
        };
      }
      return {
        decision: 'approval-required',
        rule: matchedAllow.name,
        reason: `Sensitive ${op.kind} "${op.target}" requires explicit approval.`,
      };
    }

    return { decision: 'allow', rule: matchedAllow.name, reason: `Allowed by rule "${matchedAllow.name}".` };
  }

  /** Convenience: true only when the operation is fully allowed (no approval pending). */
  isAllowed(op: Operation): boolean {
    return this.evaluate(op).decision === 'allow';
  }
}

/**
 * A sensible default policy: allow read-only file and tool operations, deny
 * everything else by default, and require approval for writes, deletes,
 * shell, and network.
 */
export function defaultPolicy(): PermissionRule[] {
  return [
    { name: 'allow-read-files', effect: 'allow', kind: 'file', actions: ['read'], match: '**' },
    { name: 'deny-file-mutations', effect: 'deny', kind: 'file', actions: ['write', 'delete'] },
    { name: 'allow-read-tools', effect: 'allow', kind: 'tool', match: 'read*' },
    { name: 'deny-all-other-tools', effect: 'deny', kind: 'tool' },
    { name: 'deny-commands', effect: 'deny', kind: 'command' },
    { name: 'deny-network', effect: 'deny', kind: 'network' },
    { name: 'deny-config', effect: 'deny', kind: 'config' },
  ];
}
