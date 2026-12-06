/**
 * UAS — Central policy engine tests (SG-004).
 *
 * Verifies:
 * - Policy files load from local JSON (user + project); absent → undefined;
 *   invalid JSON / invalid schema → PolicyError.
 * - `mergePolicies` is most-restrictive-wins: resource limits take the min,
 *   gates take the union (with SG-008 defaults), delegation takes the tightest,
 *   and permissions are kept per-layer.
 * - `PolicyEngine.evaluate` is most-restrictive-wins across layers
 *   (`deny` > `approval-required` > `allow`); a layer's catch-all deny is not
 *   overridden by another layer's allow (the reason a flat rule-merge is wrong).
 * - `checkOperation` composes permissions + resource limits + gates + delegation
 *   into one verdict, and records `policy.violation` / `spending.breach` /
 *   `approval.decision` to the SG-012 audit log.
 * - Delegation is constrained (max depth, max sub-agents).
 * - `createPolicyEngine` builds an engine from local policy files.
 *
 * NO network, NO live keys.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, readAuditLog } from '../../../src/security/audit-log.js';
import {
  PolicyEngine,
  PolicyError,
  createPolicyEngine,
  loadPolicyFiles,
  mergePolicies,
  type PolicyFile,
  type PolicyLayer,
} from '../../../src/security/policy-engine.js';

describe('SG-004 policy file loading', () => {
  let cwd: string;
  let globalDir: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'uas-pol-cwd-'));
    globalDir = await mkdtemp(join(tmpdir(), 'uas-pol-global-'));
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
    await rm(globalDir, { recursive: true, force: true });
  });

  it('returns undefined for absent policy files', () => {
    const { user, project } = loadPolicyFiles({ cwd, globalDir });
    expect(user).toBeUndefined();
    expect(project).toBeUndefined();
  });

  it('loads a valid project policy file', async () => {
    const policy: PolicyFile = {
      permissions: [{ name: 'deny-network', effect: 'deny', kind: 'network' }],
      resourceLimits: { maxCostUsd: 10 },
    };
    await mkdir(join(cwd, '.uas'), { recursive: true });
    await writeFile(join(cwd, '.uas', 'policy.json'), JSON.stringify(policy));
    const { project } = loadPolicyFiles({ cwd, globalDir });
    expect(project?.permissions).toHaveLength(1);
    expect(project?.resourceLimits?.maxCostUsd).toBe(10);
  });

  it('loads a valid user (global) policy file', async () => {
    const policy: PolicyFile = { permissions: [], delegation: { maxDepth: 2 } };
    await writeFile(join(globalDir, 'policy.json'), JSON.stringify(policy));
    const { user } = loadPolicyFiles({ cwd, globalDir });
    expect(user?.delegation?.maxDepth).toBe(2);
  });

  it('throws PolicyError on invalid JSON', async () => {
    await mkdir(join(cwd, '.uas'), { recursive: true });
    await writeFile(join(cwd, '.uas', 'policy.json'), '{ not json');
    expect(() => loadPolicyFiles({ cwd, globalDir })).toThrow(PolicyError);
  });

  it('throws PolicyError on a non-object JSON value', async () => {
    await mkdir(join(cwd, '.uas'), { recursive: true });
    await writeFile(join(cwd, '.uas', 'policy.json'), '[1,2,3]');
    expect(() => loadPolicyFiles({ cwd, globalDir })).toThrow(PolicyError);
  });

  it('throws PolicyError on a schema-invalid policy', async () => {
    await mkdir(join(cwd, '.uas'), { recursive: true });
    await writeFile(
      join(cwd, '.uas', 'policy.json'),
      JSON.stringify({ permissions: [{ name: 'x', effect: 'maybe', kind: 'tool' }] })
    );
    expect(() => loadPolicyFiles({ cwd, globalDir })).toThrow(PolicyError);
  });
});

describe('SG-004 mergePolicies (most-restrictive-wins)', () => {
  it('takes the minimum of each defined resource limit', () => {
    const layers: PolicyLayer[] = [
      { name: 'user', policy: { permissions: [], resourceLimits: { maxCostUsd: 100, maxCalls: 1000 } } },
      { name: 'project', policy: { permissions: [], resourceLimits: { maxCostUsd: 50, maxTotalTokens: 1_000_000 } } },
    ];
    const merged = mergePolicies(layers);
    expect(merged.resourceLimits.maxCostUsd).toBe(50);
    expect(merged.resourceLimits.maxCalls).toBe(1000);
    expect(merged.resourceLimits.maxTotalTokens).toBe(1_000_000);
    expect(merged.resourceLimits.maxInputTokens).toBeUndefined();
  });

  it('unions gates with the SG-008 defaults (only adds restrictions)', () => {
    const layers: PolicyLayer[] = [
      { name: 'user', policy: { permissions: [], gatedOps: ['deploy'], protectedConfigs: ['secrets.env'] } },
      { name: 'project', policy: { permissions: [] } },
    ];
    const merged = mergePolicies(layers);
    expect(merged.gatedOps).toContain('deploy');
    expect(merged.gatedOps).toContain('delete'); // default preserved
    expect(merged.protectedConfigs).toContain('secrets.env');
    expect(merged.protectedConfigs).toContain('package.json'); // default preserved
  });

  it('takes the tightest delegation constraint', () => {
    const layers: PolicyLayer[] = [
      { name: 'user', policy: { permissions: [], delegation: { maxDepth: 5, maxSubAgents: 10 } } },
      { name: 'project', policy: { permissions: [], delegation: { maxDepth: 2, maxSubAgents: 4 } } },
    ];
    const merged = mergePolicies(layers);
    expect(merged.delegation.maxDepth).toBe(2);
    expect(merged.delegation.maxSubAgents).toBe(4);
  });

  it('ANDs inheritPermissions (a layer can only tighten it to false)', () => {
    const layers: PolicyLayer[] = [
      { name: 'user', policy: { permissions: [], delegation: { inheritPermissions: true } } },
      { name: 'project', policy: { permissions: [], delegation: { inheritPermissions: false } } },
    ];
    expect(mergePolicies(layers).delegation.inheritPermissions).toBe(false);
  });

  it('keeps permission rules per-layer (not flattened)', () => {
    const layers: PolicyLayer[] = [
      {
        name: 'user',
        policy: { permissions: [{ name: 'a', effect: 'allow', kind: 'file', actions: ['read'], match: '**' }] },
      },
      {
        name: 'project',
        policy: { permissions: [{ name: 'b', effect: 'deny', kind: 'file', actions: ['read'], match: 'secrets/**' }] },
      },
    ];
    const merged = mergePolicies(layers);
    expect(merged.layers).toHaveLength(2);
    expect(merged.layers[0]?.name).toBe('user');
    expect(merged.layers[1]?.name).toBe('project');
  });
});

describe('SG-004 PolicyEngine.evaluate (most-restrictive-wins)', () => {
  function engine(layers: PolicyLayer[]): PolicyEngine {
    return new PolicyEngine({ policy: mergePolicies(layers) });
  }

  const userAllowsRead: PolicyLayer = {
    name: 'user',
    policy: { permissions: [{ name: 'allow-read', effect: 'allow', kind: 'file', actions: ['read'], match: '**' }] },
  };
  const projectDeniesSecrets: PolicyLayer = {
    name: 'project',
    policy: {
      permissions: [{ name: 'deny-secrets', effect: 'deny', kind: 'file', actions: ['read'], match: 'secrets/**' }],
    },
  };

  it('denies when one layer denies and another allows (deny wins)', () => {
    const e = engine([userAllowsRead, projectDeniesSecrets]);
    const result = e.evaluate({ kind: 'file', action: 'read', target: 'secrets/a.txt' });
    expect(result.decision).toBe('deny');
    expect(result.layer).toBe('project');
  });

  it('a layer with no rule for the op has no opinion', () => {
    const e = engine([userAllowsRead, projectDeniesSecrets]);
    const result = e.evaluate({ kind: 'file', action: 'read', target: 'src/a.ts' });
    // project layer has no rule for src → silent → the user allow decides
    expect(result.decision).toBe('allow');
    expect(result.layer).toBe('user');
    // no layer has a rule → default-deny
    expect(e.evaluate({ kind: 'command', target: 'ls' }).decision).toBe('deny');
  });

  it('a layer catch-all deny is NOT overridden by another layer allow (flat-merge trap)', () => {
    // A flat rule-merge would let `allow-read **` win over the default-deny.
    // Per-layer most-restrictive-wins correctly denies.
    const e = engine([userAllowsRead]);
    // user layer allows read of anything; a single layer → allow.
    expect(e.evaluate({ kind: 'file', action: 'read', target: 'anything.txt' }).decision).toBe('allow');
    // A project layer with an explicit catch-all deny wins over the user allow.
    const e2 = engine([
      userAllowsRead,
      {
        name: 'project',
        policy: { permissions: [{ name: 'deny-all-files', effect: 'deny', kind: 'file' }] },
      },
    ]);
    expect(e2.evaluate({ kind: 'file', action: 'read', target: 'anything.txt' }).decision).toBe('deny');
  });

  it('a write to a protected config file needs approval, then passes', () => {
    const e = engine([{ name: 'user', policy: { permissions: [{ name: 'files', effect: 'allow', kind: 'file' }] } }]);
    for (const target of ['package.json', 'sub/.env', './.github/workflows/ci.yml', '/abs/.github/workflows/x.yml']) {
      expect(e.evaluate({ kind: 'file', action: 'write', target }).decision).toBe('approval-required');
    }
    expect(e.evaluate({ kind: 'file', action: 'write', target: 'src/a.ts' }).decision).toBe('allow');
    expect(e.evaluate({ kind: 'file', action: 'read', target: '.env' }).decision).toBe('allow');
    e.approve('file', 'package.json', 'write', 'add a script');
    expect(e.evaluate({ kind: 'file', action: 'write', target: 'package.json' }).decision).toBe('allow');
    // Revoke clears the config gate too (needed for "approve once").
    e.revoke('file', 'package.json', 'write');
    expect(e.evaluate({ kind: 'file', action: 'write', target: 'package.json' }).decision).toBe('approval-required');
  });

  it('ranks approval-required above allow', () => {
    const e = engine([
      { name: 'user', policy: { permissions: [{ name: 'allow-cmd', effect: 'allow', kind: 'command' }] } },
      {
        name: 'project',
        policy: { permissions: [{ name: 'approve-cmd', effect: 'allow', kind: 'command', requiresApproval: true }] },
      },
    ]);
    const result = e.evaluate({ kind: 'command', action: 'execute', target: 'rm -rf /' });
    expect(result.decision).toBe('approval-required');
    expect(result.layer).toBe('project');
  });

  it('default-denies when no policy layers are configured', () => {
    const e = engine([]);
    expect(e.evaluate({ kind: 'file', action: 'read', target: 'a.txt' }).decision).toBe('deny');
  });
});

describe('SG-004 PolicyEngine.checkOperation (composed verdict)', () => {
  let dir: string;
  let audit: AuditLog;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'uas-pol-audit-'));
    audit = new AuditLog({ dir: join(dir, 'audit') });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('allows a read within limits and records no violation', () => {
    const e = new PolicyEngine({
      audit,
      policy: mergePolicies([
        {
          name: 'user',
          policy: {
            permissions: [{ name: 'allow-read', effect: 'allow', kind: 'file', actions: ['read'], match: '**' }],
          },
        },
      ]),
    });
    const verdict = e.checkOperation({ kind: 'file', action: 'read', target: 'src/a.ts' });
    expect(verdict.allowed).toBe(true);
    expect(verdict.reasons).toHaveLength(0);
    expect(readAuditLog(audit.path).some((entry) => entry.action === 'policy.violation')).toBe(false);
  });

  it('denies and records a policy.violation when a layer denies', () => {
    const e = new PolicyEngine({
      audit,
      policy: mergePolicies([
        {
          name: 'user',
          policy: {
            permissions: [{ name: 'allow-read', effect: 'allow', kind: 'file', actions: ['read'], match: '**' }],
          },
        },
        {
          name: 'project',
          policy: {
            permissions: [
              { name: 'deny-secrets', effect: 'deny', kind: 'file', actions: ['read'], match: 'secrets/**' },
            ],
          },
        },
      ]),
    });
    const verdict = e.checkOperation({ kind: 'file', action: 'read', target: 'secrets/a.txt' });
    expect(verdict.allowed).toBe(false);
    expect(verdict.permission.decision).toBe('deny');
    const violations = readAuditLog(audit.path).filter((entry) => entry.action === 'policy.violation');
    expect(violations).toHaveLength(1);
    expect(violations[0]?.target).toBe('secrets/a.txt');
    expect(violations[0]?.outcome).toBe('denied');
  });

  it('blocks a call that exceeds the merged resource limit and records a breach', () => {
    const e = new PolicyEngine({
      audit,
      policy: mergePolicies([
        {
          name: 'user',
          policy: {
            permissions: [{ name: 'allow-tool', effect: 'allow', kind: 'tool', match: '**' }],
            resourceLimits: { maxCostUsd: 100 },
          },
        },
        {
          name: 'project',
          policy: {
            permissions: [{ name: 'allow-tool', effect: 'allow', kind: 'tool', match: '**' }],
            resourceLimits: { maxCostUsd: 50 },
          },
        },
      ]),
    });
    // Merged maxCostUsd = 50. A $60 call is blocked.
    const verdict = e.checkOperation({ kind: 'tool', action: 'execute', target: 'bash' }, { amount: { costUsd: 60 } });
    expect(verdict.allowed).toBe(false);
    expect(verdict.resource?.allowed).toBe(false);
    expect(verdict.reasons.some((r) => r.includes('[resource]'))).toBe(true);
  });

  it('allows a call within the merged resource limit', () => {
    const e = new PolicyEngine({
      policy: mergePolicies([
        {
          name: 'user',
          policy: {
            permissions: [{ name: 'allow-tool', effect: 'allow', kind: 'tool', match: '**' }],
            resourceLimits: { maxCostUsd: 100 },
          },
        },
        {
          name: 'project',
          policy: {
            permissions: [{ name: 'allow-tool', effect: 'allow', kind: 'tool', match: '**' }],
            resourceLimits: { maxCostUsd: 50 },
          },
        },
      ]),
    });
    const verdict = e.checkOperation({ kind: 'tool', action: 'execute', target: 'bash' }, { amount: { costUsd: 10 } });
    expect(verdict.allowed).toBe(true);
    expect(verdict.resource?.allowed).toBe(true);
  });

  it('gates a destructive delete (SG-008) and blocks it without approval', () => {
    const e = new PolicyEngine({
      policy: mergePolicies([
        {
          name: 'user',
          policy: {
            permissions: [{ name: 'allow-delete', effect: 'allow', kind: 'file', actions: ['delete'], match: '**' }],
          },
        },
      ]),
    });
    const verdict = e.checkOperation({ kind: 'file', action: 'delete', target: 'data.txt' });
    expect(verdict.allowed).toBe(false);
    expect(verdict.gate?.allowed).toBe(false);
    // After approval, the same op is allowed.
    e.approveGate('destructive', 'data.txt', 'user confirmed');
    const after = e.checkOperation({ kind: 'file', action: 'delete', target: 'data.txt' });
    expect(after.allowed).toBe(true);
  });

  it('gates a protected config write (SG-008)', () => {
    const e = new PolicyEngine({
      policy: mergePolicies([
        {
          name: 'user',
          policy: {
            permissions: [{ name: 'allow-config', effect: 'allow', kind: 'config', actions: ['write'], match: '**' }],
          },
        },
      ]),
    });
    const verdict = e.checkOperation({ kind: 'config', action: 'write', target: 'package.json' });
    expect(verdict.allowed).toBe(false);
    expect(verdict.gate?.allowed).toBe(false);
  });

  it('constrains delegation by max depth', () => {
    const e = new PolicyEngine({
      policy: mergePolicies([
        {
          name: 'user',
          policy: {
            permissions: [{ name: 'allow-tool', effect: 'allow', kind: 'tool', match: '**' }],
            delegation: { maxDepth: 2 },
          },
        },
      ]),
    });
    expect(e.canDelegate('agent-1', 2).allowed).toBe(true);
    expect(e.canDelegate('agent-1', 3).allowed).toBe(false);
    const verdict = e.checkOperation(
      { kind: 'tool', action: 'execute', target: 'spawn' },
      { agentId: 'agent-1', depth: 3 }
    );
    expect(verdict.allowed).toBe(false);
    expect(verdict.delegation?.allowed).toBe(false);
  });

  it('constrains delegation by max sub-agents', () => {
    const e = new PolicyEngine({
      policy: mergePolicies([
        {
          name: 'user',
          policy: {
            permissions: [{ name: 'allow-tool', effect: 'allow', kind: 'tool', match: '**' }],
            delegation: { maxSubAgents: 2 },
          },
        },
      ]),
    });
    e.recordDelegation('agent-1', 1);
    e.recordDelegation('agent-1', 1);
    expect(e.canDelegate('agent-1', 1).allowed).toBe(false);
    // A fresh agent is unconstrained.
    expect(e.canDelegate('agent-2', 1).allowed).toBe(true);
  });

  it('records an approval.decision when an approval is granted', () => {
    const e = new PolicyEngine({
      audit,
      policy: mergePolicies([
        {
          name: 'user',
          policy: {
            permissions: [
              {
                name: 'approve-write',
                effect: 'allow',
                kind: 'file',
                actions: ['write'],
                requiresApproval: true,
                match: '**',
              },
            ],
          },
        },
      ]),
    });
    expect(e.evaluate({ kind: 'file', action: 'write', target: 'a.txt' }).decision).toBe('approval-required');
    e.approve('file', 'a.txt', 'write', 'user confirmed');
    expect(e.evaluate({ kind: 'file', action: 'write', target: 'a.txt' }).decision).toBe('allow');
    const approvals = readAuditLog(audit.path).filter((entry) => entry.action === 'approval.decision');
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.outcome).toBe('approved');
  });
});

describe('SG-004 createPolicyEngine (from local files)', () => {
  let cwd: string;
  let globalDir: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'uas-pol-ce-'));
    globalDir = await mkdtemp(join(tmpdir(), 'uas-pol-ce-global-'));
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
    await rm(globalDir, { recursive: true, force: true });
  });

  it('builds an engine that enforces the merged file policy', async () => {
    const userPolicy: PolicyFile = {
      permissions: [{ name: 'allow-read', effect: 'allow', kind: 'file', actions: ['read'], match: '**' }],
      resourceLimits: { maxCostUsd: 100 },
    };
    const projectPolicy: PolicyFile = {
      permissions: [{ name: 'deny-secrets', effect: 'deny', kind: 'file', actions: ['read'], match: 'secrets/**' }],
      resourceLimits: { maxCostUsd: 50 },
    };
    await writeFile(join(globalDir, 'policy.json'), JSON.stringify(userPolicy));
    await mkdir(join(cwd, '.uas'), { recursive: true });
    await writeFile(join(cwd, '.uas', 'policy.json'), JSON.stringify(projectPolicy));

    const e = createPolicyEngine({ cwd, globalDir });
    // Most-restrictive-wins: project denies secrets.
    expect(e.evaluate({ kind: 'file', action: 'read', target: 'secrets/a.txt' }).decision).toBe('deny');
    // Merged resource limit is the min (50).
    expect(e.resourceLimits.maxCostUsd).toBe(50);
    // A $60 call is blocked.
    expect(
      e.checkOperation({ kind: 'file', action: 'read', target: 'src/a.ts' }, { amount: { costUsd: 60 } }).allowed
    ).toBe(false);
  });

  it('works with no policy files (default-deny, no limits)', () => {
    const e = createPolicyEngine({ cwd, globalDir });
    expect(e.evaluate({ kind: 'file', action: 'read', target: 'a.txt' }).decision).toBe('deny');
    // No resource limits → any amount is within budget.
    expect(
      e.checkOperation({ kind: 'file', action: 'read', target: 'a.txt' }, { amount: { costUsd: 1e9 } }).resource
        ?.allowed
    ).toBe(true);
  });
});
