/**
 * UAS — Server-mode admin + identity API (SG-006, SG-018, CC-012).
 *
 *   GET  /api/v1/me                          — who am I: user, role, workspaces
 *   GET  /api/v1/admin/orgs | POST           — orgs
 *   GET  /api/v1/admin/users | POST          — users ({name, email?, role, orgId?, kind?})
 *   POST /api/v1/admin/users/:id             — {role?, disabled?}
 *   GET  /api/v1/admin/teams | POST          — teams ({name, orgId?})
 *   POST /api/v1/admin/teams/:id/members     — {userId, member: boolean}
 *   GET  /api/v1/admin/workspaces | POST     — shared projects ({name, projectDir?, orgId?})
 *   POST /api/v1/admin/workspaces/:id/members — {kind: user|team, id, role|null}
 *   GET  /api/v1/admin/apikeys?userId= | POST {userId, expiresAt?} — key shown once
 *   DELETE /api/v1/admin/apikeys/:id         — revoke
 *   GET  /api/v1/admin/audit?since&until&actor&action&limit — audit log viewer
 *   GET/POST /api/v1/admin/killswitch {engaged?: false, reason?} — emergency stop (SG-016)
 *
 * Every route here needs the `admin` permission (checked by the server before
 * dispatch, see `requiredPermission`), except `/api/v1/me` and
 * `GET /api/v1/org/policy` (read: every member pulls the org policy, SG-017).
 */
import { resolveHomeDir, type UasRuntime } from '../../runtime/factory.js';
import { IdentityError, isRole, type IdentityStore, type Principal, type User } from '../../security/identity.js';
import { OrgPolicyError, installOrgPolicy, storedOrgPolicy } from '../../security/org-policy.js';
import { applyRetention, buildAuditReport, renderReportPdf } from '../../security/compliance.js';
import { listLicenseScans, scanLicenses, type FindingKind } from '../../security/license-scan.js';
import { queryProvenance } from '../../engineering/provenance.js';
import { ReviewBlocked } from '../../engineering/review.js';

export interface Reply {
  readonly status: number;
  readonly body: unknown;
  /** Non-JSON reply (e.g. a PDF report). */
  readonly raw?: { readonly type: string; readonly data: Buffer };
}

/** Extra admin handlers registered by other subsystems (kill switch, org policy, ...). */
export type AdminHandler = (
  method: string,
  path: string,
  url: URL,
  ctx: AdminContext
) => Promise<Reply | undefined> | Reply | undefined;

export interface AdminContext {
  readonly runtime: UasRuntime;
  readonly principal: Principal;
  /** Server mode only. */
  readonly identity?: IdentityStore;
  readonly body: () => Promise<Record<string, unknown>>;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);

function needIdentity(ctx: AdminContext): IdentityStore {
  if (ctx.identity === undefined)
    throw new IdentityError('Users and teams exist in server mode only (uas serve --server)', 404);
  return ctx.identity;
}

/** The org a new object goes in: the given one, else the caller's, else the only org. */
function orgFor(ctx: AdminContext, identity: IdentityStore, given: unknown): string {
  const orgId = str(given) ?? (ctx.principal.user.orgId !== '' ? ctx.principal.user.orgId : identity.orgs()[0]?.id);
  if (orgId === undefined) throw new IdentityError('Create an org first (POST /api/v1/admin/orgs)');
  if (!inScope(ctx, orgId)) throw new IdentityError(`No org "${orgId}"`, 404);
  return orgId;
}

/**
 * IF-014: an org admin sees and changes only their own org. The bootstrap
 * key (a principal with no org) is the server operator and acts on every org.
 * Out-of-scope ids answer "not found", so other orgs stay invisible.
 */
function inScope(ctx: AdminContext, orgId: string | undefined): boolean {
  const mine = ctx.principal.user.orgId;
  return mine === '' || (orgId !== undefined && orgId === mine);
}

function scopedUser(ctx: AdminContext, identity: IdentityStore, id: string): User {
  const user = identity.user(id);
  if (user === undefined || !inScope(ctx, user.orgId)) throw new IdentityError(`No user "${id}"`, 404);
  return user;
}

/**
 * True for the server operator (bootstrap key, no org), and for any admin on a
 * server with one org: that admin runs the whole server.
 */
function serverWide(ctx: AdminContext): boolean {
  return ctx.principal.user.orgId === '' || (ctx.identity?.orgs().length ?? 0) <= 1;
}

/** Kill switch, org policy, and retention act on the whole server: with several orgs, operator only. */
function requireOperator(ctx: AdminContext): void {
  if (!serverWide(ctx)) {
    throw new IdentityError('On a server with several orgs, only the server operator can do this', 403);
  }
}

/**
 * Audit entries the caller may see. With several orgs, an org admin sees only
 * entries by their own org's users (system and CLI entries may concern any org).
 */
function visibleEntries<T extends { actor?: string }>(ctx: AdminContext, all: readonly T[]): readonly T[] {
  if (serverWide(ctx)) return all;
  return all.filter((e) => inScope(ctx, e.actor !== undefined ? ctx.identity?.user(e.actor)?.orgId : undefined));
}

function scopedTeam(ctx: AdminContext, identity: IdentityStore, id: string): void {
  const team = identity.team(id);
  if (team === undefined || !inScope(ctx, team.orgId)) throw new IdentityError(`No team "${id}"`, 404);
}

/** Handle `/api/v1/me` and the identity/audit admin routes. Undefined = not an admin route. */
export async function adminRoute(
  method: string,
  path: string,
  url: URL,
  ctx: AdminContext
): Promise<Reply | undefined> {
  const actor = ctx.principal.user.id;

  if (path === '/api/v1/me' && method === 'GET') {
    const { user, via } = ctx.principal;
    const workspaces =
      ctx.identity
        ?.workspaces()
        .map((w) => ({ id: w.id, name: w.name, role: ctx.identity!.workspaceRole(user, w.id) }))
        .filter((w) => w.role !== undefined) ?? [];
    return { status: 200, body: { user, via, workspaces } };
  }

  if (path === '/api/v1/admin/audit' && method === 'GET') {
    const p = url.searchParams;
    const limit = Math.min(Number(p.get('limit') ?? 200) || 200, 5000);
    const all = ctx.runtime.audit.query({
      ...(p.get('since') !== null ? { since: p.get('since')! } : {}),
      ...(p.get('until') !== null ? { until: p.get('until')! } : {}),
      ...(p.get('actor') !== null ? { actor: p.get('actor')! } : {}),
      ...(p.get('action') !== null ? { action: p.get('action')!.split(',') } : {}),
    });
    // An org admin sees the entries of their own org's users only.
    const entries = visibleEntries(ctx, all);
    return { status: 200, body: { total: entries.length, entries: entries.slice(-limit).reverse() } };
  }

  // SG-019: audit report for a time range (JSON, or PDF with ?format=pdf). Read-only on the log.
  if (path === '/api/v1/admin/report' && method === 'GET') {
    const p = url.searchParams;
    const report = buildAuditReport(visibleEntries(ctx, ctx.runtime.audit.all), {
      ...(p.get('since') !== null ? { since: p.get('since')! } : {}),
      ...(p.get('until') !== null ? { until: p.get('until')! } : {}),
      ...(p.get('actor') !== null ? { actor: p.get('actor')! } : {}),
    });
    if (p.get('format') === 'pdf') {
      return { status: 200, body: undefined, raw: { type: 'application/pdf', data: renderReportPdf(report) } };
    }
    return { status: 200, body: report };
  }

  // SG-020: who/what wrote a file or commit.
  if (path === '/api/v1/admin/provenance' && method === 'GET') {
    const filter = Object.fromEntries(
      ['file', 'commit', 'model', 'agent', 'session']
        .map((k) => [k, url.searchParams.get(k)] as const)
        .filter((e): e is readonly [string, string] => e[1] !== null)
    );
    return { status: 200, body: await queryProvenance(ctx.runtime.cwd, filter) };
  }

  // SE-008: versioned artifacts (latest of each, or every version of one).
  if (path === '/api/v1/admin/artifacts' && method === 'GET') {
    const name = url.searchParams.get('name');
    return { status: 200, body: { artifacts: ctx.runtime.artifacts.list(name ?? undefined) } };
  }

  // RT-008 / SG-023: agent worktrees kept after a blocked merge; admins merge them (override needs a reason).
  if (path === '/api/v1/admin/worktrees' && method === 'GET') {
    return { status: 200, body: { worktrees: await ctx.runtime.worktrees.list() } };
  }
  const wtMerge = /^\/api\/v1\/admin\/worktrees\/([A-Za-z0-9._-]+)\/merge$/.exec(path);
  if (wtMerge && method === 'POST') {
    const reason = str(((await ctx.body()) as Record<string, unknown> | undefined)?.['override']);
    try {
      const commit = await ctx.runtime.worktrees.merge(wtMerge[1]!, {
        gate: ctx.runtime.reviewGate,
        actor,
        ...(reason !== undefined ? { override: { actor, role: ctx.principal.user.role, reason } } : {}),
      });
      return { status: 200, body: { merged: true, commit } };
    } catch (err) {
      return { status: err instanceof ReviewBlocked ? 409 : 400, body: { error: (err as Error).message } };
    }
  }

  // SG-007: enforce retention now (also runs daily under `uas serve`).
  if (path === '/api/v1/admin/retention' && method === 'POST') {
    requireOperator(ctx);
    const result = applyRetention(ctx.runtime.config.retention, ctx.runtime, Date.now(), actor);
    return { status: 200, body: result };
  }

  // SG-021: run a license scan / list past scans.
  if (path === '/api/v1/admin/license-scans') {
    if (method === 'POST')
      return { status: 201, body: scanLicenses(ctx.runtime.cwd, { audit: ctx.runtime.audit, actor }) };
    if (method === 'GET') {
      const kind = url.searchParams.get('kind');
      const since = url.searchParams.get('since');
      const scans = listLicenseScans(ctx.runtime.cwd, {
        ...(since !== null ? { since } : {}),
        ...(kind !== null ? { kind: kind as FindingKind } : {}),
      });
      return { status: 200, body: { scans } };
    }
  }

  // SG-017: members pull the signed org policy; admins publish a new signed version.
  if (path === '/api/v1/org/policy' && method === 'GET') {
    const bundle = storedOrgPolicy(resolveHomeDir(ctx.runtime.config));
    return bundle !== undefined
      ? { status: 200, body: bundle }
      : { status: 404, body: { error: 'No org policy published' } };
  }
  if (path === '/api/v1/admin/org-policy' && method === 'POST') {
    requireOperator(ctx);
    const publicKey = ctx.runtime.config.orgPolicy.publicKey;
    if (publicKey === undefined) {
      return { status: 409, body: { error: 'Set orgPolicy.publicKey in the server config first' } };
    }
    try {
      const result = installOrgPolicy(await ctx.body(), {
        homeDir: resolveHomeDir(ctx.runtime.config),
        publicKey,
        audit: ctx.runtime.audit,
        actor,
        source: 'api',
      });
      if (result.installed) ctx.runtime.reloadPolicy();
      return { status: result.installed ? 201 : 200, body: result };
    } catch (err) {
      if (err instanceof OrgPolicyError) return { status: 400, body: { error: err.message } };
      throw err;
    }
  }

  // SG-016: emergency stop for every agent on this machine (all users, all projects).
  if (path === '/api/v1/admin/killswitch') {
    const ks = ctx.runtime.killSwitch;
    if (method === 'GET') return { status: 200, body: ks.state() };
    if (method === 'POST') {
      requireOperator(ctx);
      const body = await ctx.body();
      if (body['engaged'] === false) {
        ks.release(actor);
        return { status: 200, body: ks.state() };
      }
      return { status: 200, body: ks.engage(actor, typeof body['reason'] === 'string' ? body['reason'] : undefined) };
    }
  }

  if (path === '/api/v1/admin/orgs') {
    const identity = needIdentity(ctx);
    if (method === 'GET') return { status: 200, body: { orgs: identity.orgs().filter((o) => inScope(ctx, o.id)) } };
    if (method === 'POST') {
      if (ctx.principal.user.orgId !== '') throw new IdentityError('Only the server operator can create orgs', 403);
      const body = await ctx.body();
      return { status: 201, body: { org: identity.createOrg(str(body['name']) ?? '', actor) } };
    }
  }

  if (path === '/api/v1/admin/users') {
    const identity = needIdentity(ctx);
    if (method === 'GET')
      return { status: 200, body: { users: identity.users().filter((u) => inScope(ctx, u.orgId)) } };
    if (method === 'POST') {
      const body = await ctx.body();
      const role = body['role'] ?? 'developer';
      if (!isRole(role)) throw new IdentityError(`Bad role "${String(role)}"`);
      const orgId = orgFor(ctx, identity, body['orgId']);
      const user =
        body['kind'] === 'service'
          ? identity.createServiceAccount(str(body['name']) ?? '', orgId, actor)
          : identity.createUser(
              {
                name: str(body['name']) ?? '',
                ...(str(body['email']) ? { email: str(body['email'])! } : {}),
                role,
                orgId,
              },
              actor
            );
      return { status: 201, body: { user } };
    }
  }

  const userMatch = path.match(/^\/api\/v1\/admin\/users\/([^/]+)$/);
  if (userMatch && method === 'POST') {
    const identity = needIdentity(ctx);
    const id = decodeURIComponent(userMatch[1]!);
    const body = await ctx.body();
    let user = scopedUser(ctx, identity, id);
    if (body['role'] !== undefined) {
      if (!isRole(body['role'])) throw new IdentityError(`Bad role "${String(body['role'])}"`);
      if (id === actor && body['role'] !== 'admin')
        throw new IdentityError('You cannot remove your own admin role', 409);
      user = identity.setRole(id, body['role'], actor);
    }
    if (typeof body['disabled'] === 'boolean') {
      if (id === actor && body['disabled']) throw new IdentityError('You cannot disable yourself', 409);
      user = identity.setDisabled(id, body['disabled'], actor);
    }
    return { status: 200, body: { user } };
  }

  if (path === '/api/v1/admin/teams') {
    const identity = needIdentity(ctx);
    if (method === 'GET')
      return { status: 200, body: { teams: identity.teams().filter((t) => inScope(ctx, t.orgId)) } };
    if (method === 'POST') {
      const body = await ctx.body();
      return {
        status: 201,
        body: { team: identity.createTeam(orgFor(ctx, identity, body['orgId']), str(body['name']) ?? '', actor) },
      };
    }
  }

  const teamMatch = path.match(/^\/api\/v1\/admin\/teams\/([^/]+)\/members$/);
  if (teamMatch && method === 'POST') {
    const identity = needIdentity(ctx);
    const body = await ctx.body();
    const userId = str(body['userId']);
    if (userId === undefined) throw new IdentityError('`userId` is required');
    scopedTeam(ctx, identity, decodeURIComponent(teamMatch[1]!));
    scopedUser(ctx, identity, userId);
    const team = identity.setTeamMember(decodeURIComponent(teamMatch[1]!), userId, body['member'] !== false, actor);
    return { status: 200, body: { team } };
  }

  if (path === '/api/v1/admin/workspaces') {
    const identity = needIdentity(ctx);
    if (method === 'GET') {
      return { status: 200, body: { workspaces: identity.workspaces().filter((w) => inScope(ctx, w.orgId)) } };
    }
    if (method === 'POST') {
      const body = await ctx.body();
      const projectDir = str(body['projectDir']);
      const workspace = identity.createWorkspace(
        {
          orgId: orgFor(ctx, identity, body['orgId']),
          name: str(body['name']) ?? '',
          ...(projectDir ? { projectDir } : {}),
        },
        actor
      );
      return { status: 201, body: { workspace } };
    }
  }

  const wsMatch = path.match(/^\/api\/v1\/admin\/workspaces\/([^/]+)\/members$/);
  if (wsMatch && method === 'POST') {
    const identity = needIdentity(ctx);
    const body = await ctx.body();
    const kind = body['kind'] === 'team' ? 'team' : 'user';
    const id = str(body['id']);
    if (id === undefined) throw new IdentityError('`id` is required');
    const role = body['role'];
    if (role !== null && role !== undefined && !isRole(role)) throw new IdentityError(`Bad role "${String(role)}"`);
    const wsId = decodeURIComponent(wsMatch[1]!);
    if (!inScope(ctx, identity.workspace(wsId)?.orgId)) throw new IdentityError(`No workspace "${wsId}"`, 404);
    if (kind === 'team') scopedTeam(ctx, identity, id);
    else scopedUser(ctx, identity, id);
    const workspace = identity.share(
      decodeURIComponent(wsMatch[1]!),
      { kind, id, ...(isRole(role) ? { role } : {}) },
      actor
    );
    return { status: 200, body: { workspace } };
  }

  if (path === '/api/v1/admin/apikeys') {
    const identity = needIdentity(ctx);
    if (method === 'GET') {
      const keys = identity.apiKeys(url.searchParams.get('userId') ?? undefined);
      return { status: 200, body: { keys: keys.filter((k) => inScope(ctx, identity.user(k.userId)?.orgId)) } };
    }
    if (method === 'POST') {
      const body = await ctx.body();
      const userId = str(body['userId']);
      if (userId === undefined) throw new IdentityError('`userId` is required');
      scopedUser(ctx, identity, userId); // never mint a key for another org's user
      const expiresAt = str(body['expiresAt']);
      const created = identity.createApiKey(userId, expiresAt !== undefined ? { expiresAt } : {}, actor);
      return { status: 201, body: { ...created, note: 'Store this key now: it is not shown again.' } };
    }
  }

  const keyMatch = path.match(/^\/api\/v1\/admin\/apikeys\/([^/]+)$/);
  if (keyMatch && method === 'DELETE') {
    const identity = needIdentity(ctx);
    const id = decodeURIComponent(keyMatch[1]!);
    const key = identity.apiKeys().find((k) => k.id === id);
    const done =
      key !== undefined && inScope(ctx, identity.user(key.userId)?.orgId) && identity.revokeApiKey(id, actor);
    return done ? { status: 200, body: { ok: true } } : { status: 404, body: { error: 'No such key' } };
  }

  // CC-012: spending limits + cost report. `used` is the budget counter the
  // limits apply to; per-user and per-team rows show the caller's org only.
  if (path === '/api/v1/admin/costs' && method === 'GET') {
    const { used, limits, byActor } = ctx.runtime.usage();
    const users = byActor
      .filter((r) => ctx.principal.user.orgId === '' || inScope(ctx, ctx.identity?.user(r.actor)?.orgId))
      .map((r) => ({ ...r, name: ctx.identity?.user(r.actor)?.name ?? r.actor }));
    const teams = (ctx.identity?.teams() ?? [])
      .filter((t) => inScope(ctx, t.orgId))
      .map((t) => {
        const rows = users.filter((u) => t.members.includes(u.actor));
        return {
          id: t.id,
          name: t.name,
          calls: rows.reduce((n, r) => n + r.calls, 0),
          tokens: rows.reduce((n, r) => n + r.inputTokens + r.outputTokens, 0),
          costUsd: rows.reduce((n, r) => n + r.costUsd, 0),
        };
      });
    return { status: 200, body: { limits, used, users, teams } };
  }

  return undefined;
}
