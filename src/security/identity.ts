/**
 * UAS — Identity & collaboration (SG-006) + role-based access control (SG-018).
 *
 * Who may use a UAS **server** (this is signing in to UAS itself, not to model
 * providers — that is IN-015):
 * - **Orgs, users, teams, workspaces.** A workspace is a shared project: its
 *   members (users or whole teams) each have a role there.
 * - **Service accounts** are users of kind `service` (CI, workers); they sign
 *   in with API keys only.
 * - **API keys** and **login tokens** (from SSO, see `oidc.ts`) are
 *   `<prefix>_<id>_<secret>`; only a SHA-256 of the secret is stored and the
 *   compare is constant-time.
 * - **Roles**: `viewer` < `service-account` < `developer` < `admin`. Each role
 *   grants a set of permissions (`can`), and every API route needs one
 *   (`requiredPermission`), so roles are enforced on every operation.
 * - **Collaborative sessions**: an agent session made in a workspace can be
 *   read and continued by every member of that workspace (`canAccessSession`).
 *
 * Every change (user, role, team, workspace, key) is recorded in the SG-012
 * audit log. Storage is the runtime's key-value backend (SQLite by default).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { StorageBackend } from '../runtime/storage/index.js';
import type { AuditLog } from './audit-log.js';

export const ROLES = ['viewer', 'service-account', 'developer', 'admin'] as const;
export type Role = (typeof ROLES)[number];

/** Higher = more power. Used for "at least" checks and picking the best workspace role. */
export const ROLE_RANK: Readonly<Record<Role, number>> = { viewer: 0, 'service-account': 1, developer: 2, admin: 3 };

export type Permission = 'read' | 'run' | 'write' | 'approve' | 'admin';

const GRANTS: Readonly<Record<Role, readonly Permission[]>> = {
  viewer: ['read'],
  // A machine identity can run work but never approve a human-gated tool call.
  'service-account': ['read', 'run', 'write'],
  developer: ['read', 'run', 'write', 'approve'],
  admin: ['read', 'run', 'write', 'approve', 'admin'],
};

/** True when `role` grants `permission`. */
export function can(role: Role, permission: Permission): boolean {
  return GRANTS[role].includes(permission);
}

/** The permission an API request needs (SG-018: every route maps to one). */
export function requiredPermission(method: string, path: string): Permission {
  if (path.startsWith('/api/v1/admin/') || path === '/api/v1/admin') return 'admin';
  // Routing and provider setup write the server's global config and provider secrets.
  if (
    (path === '/api/v1/routing' ||
      path === '/api/v1/providers' ||
      path === '/api/v1/providers/test' ||
      path.startsWith('/api/v1/settings')) &&
    method !== 'GET'
  ) {
    return 'admin';
  }
  if (path === '/api/v1/models/ollama/pull' && method !== 'GET') return 'admin';
  // Imported capabilities are used by everyone on this server; approve is a trust decision.
  if (path.startsWith('/api/v1/capabilities/') && method !== 'GET') return 'admin';
  // Work items are one list for the whole server (ECC control pane).
  if (path === '/api/v1/work-items') return 'admin';
  if (method === 'GET' || method === 'HEAD') return 'read';
  if (path.startsWith('/api/v1/approvals/')) return 'approve';
  if (path === '/api/v1/prompts/scan' || path === '/api/v1/logout') return 'read';
  if (
    path === '/api/v1/tasks' ||
    path.startsWith('/api/v1/tasks/') ||
    path.startsWith('/api/v1/workflows') ||
    path === '/api/v1/knowledge/ask' ||
    path.startsWith('/api/v1/workers') ||
    path.startsWith('/api/v1/tenant/models/')
  ) {
    return 'run';
  }
  return 'write';
}

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

export interface Org {
  readonly id: string;
  readonly name: string;
  readonly createdAt: string;
}

export interface User {
  readonly id: string;
  readonly name: string;
  readonly email?: string;
  readonly kind: 'human' | 'service';
  readonly role: Role;
  readonly orgId: string;
  readonly disabled: boolean;
  readonly createdAt: string;
  /** The SSO identity this user signs in with (issuer + subject). */
  readonly sso?: { readonly issuer: string; readonly subject: string };
}

export interface Team {
  readonly id: string;
  readonly orgId: string;
  readonly name: string;
  readonly members: readonly string[];
}

export interface WorkspaceMember {
  readonly kind: 'user' | 'team';
  readonly id: string;
  readonly role: Role;
}

/** A shared project. */
export interface Workspace {
  readonly id: string;
  readonly orgId: string;
  readonly name: string;
  readonly projectDir?: string;
  readonly members: readonly WorkspaceMember[];
  readonly createdAt: string;
}

/** API key metadata (the secret is shown once, at creation). */
export interface ApiKeyInfo {
  readonly id: string;
  readonly userId: string;
  readonly createdAt: string;
  readonly expiresAt?: string;
  readonly revoked: boolean;
  readonly lastUsedAt?: string;
}

interface Credential extends ApiKeyInfo {
  readonly hash: string;
}

/** An authenticated caller. */
export interface Principal {
  readonly user: User;
  readonly via: 'api-key' | 'login' | 'bootstrap';
}

/** Session metadata the server writes so sessions can be shared (collaborative sessions). */
export interface SessionAccess {
  readonly owner?: string;
  readonly workspaceId?: string;
}

export class IdentityError extends Error {
  constructor(
    message: string,
    readonly status: number = 400
  ) {
    super(message);
    this.name = 'IdentityError';
  }
}

const P = 'identity/';
const newId = (prefix: string): string => `${prefix}_${randomBytes(6).toString('hex')}`;
const hashSecret = (secret: string): string => createHash('sha256').update(secret, 'utf8').digest('hex');
const TOKEN = /^(uas|uasl)_([a-z]_[0-9a-f]{12})_([A-Za-z0-9_-]{20,})$/;

export interface IdentityStoreOptions {
  readonly storage: StorageBackend;
  readonly audit?: AuditLog;
  readonly now?: () => Date;
}

/** Users, orgs, teams, workspaces, keys, and logins for server mode (SG-006). */
export class IdentityStore {
  private readonly storage: StorageBackend;
  private readonly audit: AuditLog | undefined;
  private readonly now: () => Date;

  constructor(options: IdentityStoreOptions) {
    this.storage = options.storage;
    this.audit = options.audit;
    this.now = options.now ?? (() => new Date());
    this.storage.init();
  }

  // ── orgs ─────────────────────────────────────────────────────────────────
  createOrg(name: string, actor?: string): Org {
    const org: Org = { id: newId('o'), name: requireName(name), createdAt: this.stamp() };
    this.storage.set(`${P}org/${org.id}`, org);
    this.record(actor, 'org.create', org.id, { name: org.name });
    return org;
  }

  org(id: string): Org | undefined {
    return this.storage.get<Org>(`${P}org/${id}`);
  }

  orgs(): Org[] {
    return this.list<Org>('org/');
  }

  // ── users ────────────────────────────────────────────────────────────────
  createUser(
    input: { name: string; email?: string; role: Role; orgId: string; kind?: 'human' | 'service' },
    actor?: string
  ): User {
    if (this.org(input.orgId) === undefined) throw new IdentityError(`No org "${input.orgId}"`, 404);
    if (!isRole(input.role)) throw new IdentityError(`Bad role "${String(input.role)}"`);
    const user: User = {
      id: newId('u'),
      name: requireName(input.name),
      ...(input.email !== undefined ? { email: input.email } : {}),
      kind: input.kind ?? 'human',
      role: input.role,
      orgId: input.orgId,
      disabled: false,
      createdAt: this.stamp(),
    };
    this.storage.set(`${P}user/${user.id}`, user);
    this.record(actor, 'user.create', user.id, { role: user.role, kind: user.kind });
    return user;
  }

  /** A service account: a non-human user that signs in with API keys (CI, workers). */
  createServiceAccount(name: string, orgId: string, actor?: string): User {
    return this.createUser({ name, orgId, role: 'service-account', kind: 'service' }, actor);
  }

  user(id: string): User | undefined {
    return this.storage.get<User>(`${P}user/${id}`);
  }

  users(orgId?: string): User[] {
    return this.list<User>('user/').filter((u) => orgId === undefined || u.orgId === orgId);
  }

  /** Change a user's role (SG-018: recorded in the audit log). */
  setRole(userId: string, role: Role, actor?: string): User {
    if (!isRole(role)) throw new IdentityError(`Bad role "${String(role)}"`);
    const user = this.mustUser(userId);
    const updated: User = { ...user, role };
    this.storage.set(`${P}user/${userId}`, updated);
    this.record(actor, 'role.change', userId, { from: user.role, to: role });
    return updated;
  }

  /** Disable (or re-enable) a user: a disabled user's keys and logins stop working at once. */
  setDisabled(userId: string, disabled: boolean, actor?: string): User {
    const updated: User = { ...this.mustUser(userId), disabled };
    this.storage.set(`${P}user/${userId}`, updated);
    this.record(actor, disabled ? 'user.disable' : 'user.enable', userId);
    return updated;
  }

  /**
   * The user an SSO identity maps to: the linked user, else a new one (role
   * from the IdP claim mapping). A linked user's role follows the IdP when
   * `syncRole` is set, so a group change at the IdP takes effect on next login.
   */
  ssoUser(
    sso: { issuer: string; subject: string; name?: string; email?: string },
    orgId: string,
    role: Role,
    syncRole = true
  ): User {
    const existing = this.list<User>('user/').find(
      (u) => u.sso?.issuer === sso.issuer && u.sso.subject === sso.subject
    );
    if (existing !== undefined) {
      return syncRole && existing.role !== role ? this.setRole(existing.id, role, 'sso') : existing;
    }
    const created = this.createUser(
      {
        name: sso.name ?? sso.email ?? sso.subject,
        ...(sso.email !== undefined ? { email: sso.email } : {}),
        role,
        orgId,
      },
      'sso'
    );
    const linked: User = { ...created, sso: { issuer: sso.issuer, subject: sso.subject } };
    this.storage.set(`${P}user/${linked.id}`, linked);
    return linked;
  }

  // ── teams ────────────────────────────────────────────────────────────────
  createTeam(orgId: string, name: string, actor?: string): Team {
    if (this.org(orgId) === undefined) throw new IdentityError(`No org "${orgId}"`, 404);
    const team: Team = { id: newId('t'), orgId, name: requireName(name), members: [] };
    this.storage.set(`${P}team/${team.id}`, team);
    this.record(actor, 'team.create', team.id, { name: team.name });
    return team;
  }

  team(id: string): Team | undefined {
    return this.storage.get<Team>(`${P}team/${id}`);
  }

  teams(orgId?: string): Team[] {
    return this.list<Team>('team/').filter((t) => orgId === undefined || t.orgId === orgId);
  }

  setTeamMember(teamId: string, userId: string, member: boolean, actor?: string): Team {
    const team = this.team(teamId);
    if (team === undefined) throw new IdentityError(`No team "${teamId}"`, 404);
    this.mustUser(userId);
    const members = member ? [...new Set([...team.members, userId])] : team.members.filter((m) => m !== userId);
    const updated: Team = { ...team, members };
    this.storage.set(`${P}team/${teamId}`, updated);
    this.record(actor, member ? 'team.add' : 'team.remove', teamId, { userId });
    return updated;
  }

  // ── workspaces (shared projects) ─────────────────────────────────────────
  createWorkspace(input: { orgId: string; name: string; projectDir?: string }, actor?: string): Workspace {
    if (this.org(input.orgId) === undefined) throw new IdentityError(`No org "${input.orgId}"`, 404);
    const ws: Workspace = {
      id: newId('w'),
      orgId: input.orgId,
      name: requireName(input.name),
      ...(input.projectDir !== undefined ? { projectDir: input.projectDir } : {}),
      members: [],
      createdAt: this.stamp(),
    };
    this.storage.set(`${P}workspace/${ws.id}`, ws);
    this.record(actor, 'workspace.create', ws.id, { name: ws.name });
    return ws;
  }

  workspace(id: string): Workspace | undefined {
    return this.storage.get<Workspace>(`${P}workspace/${id}`);
  }

  workspaces(): Workspace[] {
    return this.list<Workspace>('workspace/');
  }

  /** Add or change a member (user or team) of a workspace; `role: undefined` removes it. */
  share(workspaceId: string, member: { kind: 'user' | 'team'; id: string; role?: Role }, actor?: string): Workspace {
    const ws = this.workspace(workspaceId);
    if (ws === undefined) throw new IdentityError(`No workspace "${workspaceId}"`, 404);
    if (member.kind === 'user') this.mustUser(member.id);
    else if (this.team(member.id) === undefined) throw new IdentityError(`No team "${member.id}"`, 404);
    if (member.role !== undefined && !isRole(member.role)) throw new IdentityError(`Bad role "${String(member.role)}"`);
    const others = ws.members.filter((m) => !(m.kind === member.kind && m.id === member.id));
    const members =
      member.role === undefined ? others : [...others, { kind: member.kind, id: member.id, role: member.role }];
    const updated: Workspace = { ...ws, members };
    this.storage.set(`${P}workspace/${workspaceId}`, updated);
    this.record(actor, 'workspace.share', workspaceId, {
      member: `${member.kind}:${member.id}`,
      role: member.role ?? null,
    });
    return updated;
  }

  /**
   * A user's role in a workspace: admins everywhere; otherwise the best of the
   * direct role and their teams' roles, capped at the user's own org role (a
   * workspace grant never lifts a viewer to developer). No access → undefined.
   */
  workspaceRole(user: User, workspaceId: string): Role | undefined {
    if (user.role === 'admin') return 'admin';
    const ws = this.workspace(workspaceId);
    if (ws === undefined || ws.orgId !== user.orgId) return undefined;
    const teamIds = new Set(
      this.teams(ws.orgId)
        .filter((t) => t.members.includes(user.id))
        .map((t) => t.id)
    );
    let best: Role | undefined;
    for (const m of ws.members) {
      const applies = (m.kind === 'user' && m.id === user.id) || (m.kind === 'team' && teamIds.has(m.id));
      if (applies && (best === undefined || ROLE_RANK[m.role] > ROLE_RANK[best])) best = m.role;
    }
    if (best === undefined) return undefined;
    return ROLE_RANK[best] <= ROLE_RANK[user.role] ? best : user.role;
  }

  /** Collaborative sessions: the owner, members of the session's workspace, and admins may use it. */
  canAccessSession(user: User, access: SessionAccess | undefined): boolean {
    if (user.role === 'admin') return true;
    if (access?.owner === user.id) return true;
    if (access?.workspaceId !== undefined) return this.workspaceRole(user, access.workspaceId) !== undefined;
    return false;
  }

  // ── credentials ──────────────────────────────────────────────────────────
  /** Make an API key. The returned `key` is shown once; only its hash is kept. */
  createApiKey(userId: string, options: { expiresAt?: string } = {}, actor?: string): { id: string; key: string } {
    this.mustUser(userId);
    const { id, token } = this.issue('uas', 'k', userId, options.expiresAt);
    this.record(actor, 'apikey.create', id, { userId });
    return { id, key: token };
  }

  revokeApiKey(id: string, actor?: string): boolean {
    const cred = this.storage.get<Credential>(`${P}cred/${id}`);
    if (cred === undefined) return false;
    this.storage.set(`${P}cred/${id}`, { ...cred, revoked: true });
    this.record(actor, 'apikey.revoke', id, { userId: cred.userId });
    return true;
  }

  apiKeys(userId?: string): ApiKeyInfo[] {
    return this.list<Credential>('cred/')
      .filter((c) => c.id.startsWith('k_') && (userId === undefined || c.userId === userId))
      .map(({ hash: _hash, ...meta }) => meta);
  }

  /** A login token after SSO (default 12 h). Service accounts may not log in interactively. */
  createLogin(userId: string, ttlMs = 12 * 3_600_000): string {
    const user = this.mustUser(userId);
    if (user.kind === 'service') throw new IdentityError('Service accounts sign in with API keys only', 403);
    const expiresAt = new Date(this.now().getTime() + ttlMs).toISOString();
    const { id, token } = this.issue('uasl', 'l', userId, expiresAt);
    this.record(user.id, 'login', id);
    return token;
  }

  /** End a login (sign out). */
  revokeLogin(token: string): void {
    const m = TOKEN.exec(token);
    if (m?.[1] !== 'uasl') return;
    const cred = this.storage.get<Credential>(`${P}cred/${m[2]!}`);
    if (cred === undefined) return;
    this.storage.set(`${P}cred/${cred.id}`, { ...cred, revoked: true });
    this.record(cred.userId, 'logout', cred.id);
  }

  /** Resolve a bearer token to a principal. Wrong, revoked, expired, or disabled → undefined. */
  authenticate(token: string): Principal | undefined {
    const m = TOKEN.exec(token);
    if (m === null) return undefined;
    const cred = this.storage.get<Credential>(`${P}cred/${m[2]!}`);
    if (cred === undefined || cred.revoked) return undefined;
    const given = Buffer.from(hashSecret(m[3]!));
    const stored = Buffer.from(cred.hash);
    if (given.length !== stored.length || !timingSafeEqual(given, stored)) return undefined;
    const now = this.stamp();
    if (cred.expiresAt !== undefined && cred.expiresAt <= now) return undefined;
    const user = this.user(cred.userId);
    if (user === undefined || user.disabled) return undefined;
    this.storage.set(`${P}cred/${cred.id}`, { ...cred, lastUsedAt: now });
    return { user, via: m[1] === 'uas' ? 'api-key' : 'login' };
  }

  // ── helpers ──────────────────────────────────────────────────────────────
  private issue(prefix: string, kind: string, userId: string, expiresAt?: string): { id: string; token: string } {
    const id = newId(kind);
    const secret = randomBytes(24).toString('base64url');
    const cred: Credential = {
      id,
      userId,
      hash: hashSecret(secret),
      createdAt: this.stamp(),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      revoked: false,
    };
    this.storage.set(`${P}cred/${id}`, cred);
    return { id, token: `${prefix}_${id}_${secret}` };
  }

  private mustUser(id: string): User {
    const user = this.user(id);
    if (user === undefined) throw new IdentityError(`No user "${id}"`, 404);
    return user;
  }

  private list<T>(kind: string): T[] {
    return this.storage
      .keys(`${P}${kind}`)
      .map((k) => this.storage.get<T>(k))
      .filter((v): v is T => v !== undefined);
  }

  private stamp(): string {
    return this.now().toISOString();
  }

  private record(actor: string | undefined, action: string, target: string, context?: Record<string, unknown>): void {
    this.audit?.record({
      ...(actor !== undefined ? { actor } : {}),
      action,
      target,
      outcome: 'ok',
      ...(context !== undefined ? { context } : {}),
    });
  }
}

function requireName(name: string): string {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (trimmed === '' || trimmed.length > 200) throw new IdentityError('A name (1–200 chars) is required');
  return trimmed;
}
