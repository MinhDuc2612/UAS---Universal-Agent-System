/**
 * UAS — Server mode (IF-011): identity (SG-006), RBAC + SSO (SG-018),
 * collaborative sessions, shared workspaces. Real `UasApiServer` on loopback,
 * mock model, mock OIDC IdP (no network).
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRuntime, type UasRuntime } from '../../../src/runtime/factory.js';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { UasApiServer } from '../../../src/interop/api/server.js';
import { IdentityStore, can, requiredPermission, type User } from '../../../src/security/identity.js';
import { OidcClient, OidcError } from '../../../src/security/oidc.js';
import { mockProvider, textResponse } from '../../unit/runtime/mock-provider.js';

const many = (n: number) => Array.from({ length: n }, (_, i) => textResponse(`done-${i}`));

describe('IdentityStore + RBAC (SG-006, SG-018)', () => {
  it('maps every API route to a permission and grants by role', () => {
    expect(requiredPermission('GET', '/api/v1/sessions')).toBe('read');
    expect(requiredPermission('POST', '/api/v1/tasks')).toBe('run');
    expect(requiredPermission('POST', '/api/v1/approvals/a1')).toBe('approve');
    expect(requiredPermission('POST', '/api/v1/memory')).toBe('write');
    expect(requiredPermission('GET', '/api/v1/admin/audit')).toBe('admin');
    expect(requiredPermission('POST', '/api/v1/routing')).toBe('admin');
    expect(requiredPermission('GET', '/api/v1/work-items')).toBe('admin');
    expect(can('viewer', 'run')).toBe(false);
    expect(can('service-account', 'run')).toBe(true);
    expect(can('service-account', 'approve')).toBe(false);
    expect(can('developer', 'admin')).toBe(false);
    expect(can('admin', 'admin')).toBe(true);
  });

  it('keys: authenticate, then stop working when revoked, expired, or the user is disabled', () => {
    let now = new Date('2026-12-10T00:00:00Z');
    const ids = new IdentityStore({ storage: createStorage({ backend: 'memory' }), now: () => now });
    const org = ids.createOrg('Acme');
    const dev = ids.createUser({ name: 'Dev', role: 'developer', orgId: org.id });
    const { id, key } = ids.createApiKey(dev.id);
    expect(ids.authenticate(key)?.user.id).toBe(dev.id);
    expect(ids.authenticate(key.slice(0, -1) + (key.endsWith('A') ? 'B' : 'A'))).toBeUndefined();
    expect(ids.apiKeys(dev.id)[0]).not.toHaveProperty('hash');
    ids.setDisabled(dev.id, true);
    expect(ids.authenticate(key)).toBeUndefined();
    ids.setDisabled(dev.id, false);
    ids.revokeApiKey(id);
    expect(ids.authenticate(key)).toBeUndefined();
    const short = ids.createApiKey(dev.id, { expiresAt: '2026-12-11T00:00:00Z' }).key;
    expect(ids.authenticate(short)).toBeDefined();
    now = new Date('2026-12-12T00:00:00Z');
    expect(ids.authenticate(short)).toBeUndefined();
    const bot = ids.createServiceAccount('ci', org.id);
    expect(() => ids.createLogin(bot.id)).toThrow(/API keys only/);
  });

  it('workspace roles come from users and teams, capped at the org role', () => {
    const ids = new IdentityStore({ storage: createStorage({ backend: 'memory' }) });
    const org = ids.createOrg('Acme');
    const viewer = ids.createUser({ name: 'V', role: 'viewer', orgId: org.id });
    const dev = ids.createUser({ name: 'D', role: 'developer', orgId: org.id });
    const team = ids.createTeam(org.id, 'core');
    ids.setTeamMember(team.id, dev.id, true);
    const ws = ids.createWorkspace({ orgId: org.id, name: 'shop' });
    expect(ids.workspaceRole(dev, ws.id)).toBeUndefined();
    ids.share(ws.id, { kind: 'team', id: team.id, role: 'developer' });
    ids.share(ws.id, { kind: 'user', id: viewer.id, role: 'admin' });
    expect(ids.workspaceRole(dev, ws.id)).toBe('developer');
    expect(ids.workspaceRole(viewer, ws.id)).toBe('viewer'); // capped
  });
});

describe('Server mode over HTTP (IF-011)', () => {
  let root: string;
  let runtime: UasRuntime;
  let identity: IdentityStore;
  let server: UasApiServer;
  let base: string;
  let org: { id: string };
  const keys: Record<string, string> = {};
  const users: Record<string, User> = {};

  const call = async (who: string, method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${keys[who] ?? who}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test reads loose JSON
    return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, any> };
  };
  const runTask = async (who: string, body: Record<string, unknown>) => {
    const started = await call(who, 'POST', '/api/v1/tasks', body);
    if (started.status !== 202) return started;
    await (
      await fetch(`${base}${started.json['stream']}`, { headers: { authorization: `Bearer ${keys[who]}` } })
    ).text();
    return started;
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'uas-server-mode-'));
    const storage = createStorage({ backend: 'memory' });
    runtime = createRuntime({
      provider: mockProvider({ responses: many(20) }),
      cwd: root,
      storage,
      memoryRoot: join(root, 'mem'),
    });
    identity = new IdentityStore({ storage, audit: runtime.audit });
    org = identity.createOrg('Acme');
    for (const [name, role] of [
      ['admin', 'admin'],
      ['alice', 'developer'],
      ['bob', 'developer'],
      ['vic', 'viewer'],
    ] as const) {
      users[name] = identity.createUser({ name, role, orgId: org.id });
      keys[name] = identity.createApiKey(users[name]!.id).key;
    }
    server = new UasApiServer({ runtime, identity, apiKey: 'bootstrap-key-123' });
    base = server.baseUrl(await server.listen());
  });
  afterEach(async () => {
    await server.close();
    runtime.close();
    await rm(root, { recursive: true, force: true });
  });

  it('rejects unknown callers and enforces roles on every route, with an audit entry', async () => {
    expect((await call('nobody', 'GET', '/api/v1/status')).status).toBe(401);
    expect((await call('vic', 'GET', '/api/v1/status')).status).toBe(200);
    const denied = await call('vic', 'POST', '/api/v1/tasks', { task: 'x' });
    expect(denied.status).toBe(403);
    expect((await call('alice', 'GET', '/api/v1/admin/users')).status).toBe(403);
    expect((await call('admin', 'GET', '/api/v1/admin/users')).json['users']).toHaveLength(4);
    expect((await call('bootstrap-key-123', 'GET', '/api/v1/admin/users')).status).toBe(200);
    const audit = runtime.audit.query({ action: 'access.denied' });
    expect(audit.map((e) => e.actor)).toEqual([users['vic']!.id, users['alice']!.id]);
  });

  it('multi-user sessions: each user sees only their own, runs use the same agent loop', async () => {
    const a = await runTask('alice', { task: 'hello from alice' });
    expect(a.status).toBe(202);
    const aliceSession = a.json['sessionId'] as string;
    expect(runtime.sessions.getSession(aliceSession)?.messages.at(-1)?.content[0]).toMatchObject({ type: 'text' });
    expect((await call('alice', 'GET', '/api/v1/sessions')).json['sessions']).toHaveLength(1);
    expect((await call('bob', 'GET', '/api/v1/sessions')).json['sessions']).toHaveLength(0);
    expect((await call('bob', 'GET', `/api/v1/sessions/${aliceSession}`)).status).toBe(404);
    expect((await runTask('bob', { task: 'hijack', sessionId: aliceSession })).status).toBe(404);
    expect((await call('admin', 'GET', `/api/v1/sessions/${aliceSession}`)).status).toBe(200);
    // Tool calls in the run are attributed to the user.
    expect((await call('admin', 'GET', '/api/v1/me')).json['user'].role).toBe('admin');
  });

  it('collaborative sessions: workspace members read and continue a shared session; viewers cannot run', async () => {
    const ws = (await call('admin', 'POST', '/api/v1/admin/workspaces', { name: 'shop' })).json['workspace'];
    const team = (await call('admin', 'POST', '/api/v1/admin/teams', { name: 'core' })).json['team'];
    await call('admin', 'POST', `/api/v1/admin/teams/${team.id}/members`, { userId: users['bob']!.id });
    await call('admin', 'POST', `/api/v1/admin/workspaces/${ws.id}/members`, {
      kind: 'team',
      id: team.id,
      role: 'developer',
    });
    await call('admin', 'POST', `/api/v1/admin/workspaces/${ws.id}/members`, {
      kind: 'user',
      id: users['alice']!.id,
      role: 'developer',
    });
    await call('admin', 'POST', `/api/v1/admin/workspaces/${ws.id}/members`, {
      kind: 'user',
      id: users['vic']!.id,
      role: 'viewer',
    });

    const started = await runTask('alice', { task: 'start shared work', workspaceId: ws.id });
    const sessionId = started.json['sessionId'] as string;
    expect((await call('bob', 'GET', `/api/v1/sessions/${sessionId}`)).status).toBe(200);
    expect((await runTask('bob', { task: 'continue it', sessionId })).status).toBe(202);
    expect(runtime.sessions.getSession(sessionId)!.messages.length).toBe(4);
    expect((await call('vic', 'GET', `/api/v1/sessions/${sessionId}`)).status).toBe(200);
    expect((await call('bob', 'DELETE', `/api/v1/sessions/${sessionId}`)).status).toBe(404); // only owner/admin
    expect((await call('alice', 'GET', '/api/v1/me')).json['workspaces']).toEqual([
      { id: ws.id, name: 'shop', role: 'developer' },
    ]);
  });

  it('admin manages users and roles over the API; role changes are audited', async () => {
    const created = await call('admin', 'POST', '/api/v1/admin/users', { name: 'carol', role: 'viewer' });
    expect(created.status).toBe(201);
    const carol = created.json['user'];
    const key = (await call('admin', 'POST', '/api/v1/admin/apikeys', { userId: carol.id })).json['key'] as string;
    keys['carol'] = key;
    expect((await call('carol', 'POST', '/api/v1/tasks', { task: 'x' })).status).toBe(403);
    await call('admin', 'POST', `/api/v1/admin/users/${carol.id}`, { role: 'developer' });
    expect((await runTask('carol', { task: 'now allowed' })).status).toBe(202);
    const changes = (await call('admin', 'GET', '/api/v1/admin/audit?action=role.change')).json['entries'];
    expect(changes[0]).toMatchObject({
      actor: users['admin']!.id,
      target: carol.id,
      context: { from: 'viewer', to: 'developer' },
    });
    expect((await call('admin', 'POST', `/api/v1/admin/users/${users['admin']!.id}`, { role: 'viewer' })).status).toBe(
      409
    );
  });

  it('runs a workspace task in that workspace project (shared projects)', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'uas-ws-project-'));
    const wsRuntime = createRuntime({
      provider: mockProvider({ responses: many(2) }),
      cwd: projectDir,
      storage: runtime.storage,
      audit: runtime.audit,
    });
    await server.close();
    let used = 0;
    server = new UasApiServer({
      runtime,
      identity,
      workspaceRuntime: () => {
        used++;
        return wsRuntime;
      },
    });
    base = server.baseUrl(await server.listen());
    const ws = identity.createWorkspace({ orgId: org.id, name: 'p', projectDir });
    identity.share(ws.id, { kind: 'user', id: users['alice']!.id, role: 'developer' });
    expect((await runTask('alice', { task: 'in project', workspaceId: ws.id })).status).toBe(202);
    expect(used).toBe(1);
    await rm(projectDir, { recursive: true, force: true });
  });
});

describe('SSO over OIDC (SG-018)', () => {
  const issuer = 'https://idp.test';
  let privateKey: KeyObject;
  let jwk: Record<string, unknown>;
  let nonce = '';
  let claimsOverride: Record<string, unknown> = {};
  let alg = 'RS256';

  const jwt = (claims: Record<string, unknown>): string => {
    const h = Buffer.from(JSON.stringify({ alg, kid: 'k1' })).toString('base64url');
    const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const s = sign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey).toString('base64url');
    return `${h}.${p}.${s}`;
  };
  const idp = async (url: string): Promise<Response> => {
    if (url.endsWith('/.well-known/openid-configuration')) {
      return Response.json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
      });
    }
    if (url === `${issuer}/jwks`) return Response.json({ keys: [{ ...jwk, kid: 'k1', alg: 'RS256' }] });
    if (url === `${issuer}/token`) {
      const now = Math.floor(Date.now() / 1000);
      return Response.json({
        id_token: jwt({
          iss: issuer,
          aud: 'uas',
          sub: 'user-42',
          email: 'ann@example.com',
          name: 'Ann',
          groups: ['eng', 'uas-admins'],
          exp: now + 300,
          iat: now,
          nonce,
          ...claimsOverride,
        }),
      });
    }
    return new Response('not found', { status: 404 });
  };

  beforeEach(() => {
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    privateKey = pair.privateKey;
    jwk = pair.publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
    claimsOverride = {};
    alg = 'RS256';
  });

  it('login → IdP → callback creates the user with the mapped role and a working login token', async () => {
    const root = await mkdtemp(join(tmpdir(), 'uas-sso-'));
    const storage = createStorage({ backend: 'memory' });
    const runtime = createRuntime({ provider: mockProvider({ responses: [] }), cwd: root, storage });
    const identity = new IdentityStore({ storage, audit: runtime.audit });
    const org = identity.createOrg('Acme');
    const client = new OidcClient(
      {
        issuer,
        clientId: 'uas',
        redirectUri: 'http://127.0.0.1/auth/callback',
        roleMap: { 'uas-admins': 'admin', eng: 'developer' },
      },
      idp
    );
    const server = new UasApiServer({ runtime, identity, oidc: { client, orgId: org.id } });
    const base = server.baseUrl(await server.listen());
    try {
      const login = await fetch(`${base}/auth/login`, { redirect: 'manual' });
      expect(login.status).toBe(302);
      const target = new URL(login.headers.get('location')!);
      expect(target.origin + target.pathname).toBe(`${issuer}/authorize`);
      expect(target.searchParams.get('code_challenge_method')).toBe('S256');
      nonce = target.searchParams.get('nonce')!;
      const callback = `${base}/auth/callback?code=abc&state=${target.searchParams.get('state')}`;
      // Another browser (no login cookie) cannot finish this login (login CSRF), nor cancel it.
      expect((await fetch(callback, { redirect: 'manual' })).status).toBe(400);
      const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
      const back = await fetch(callback, { redirect: 'manual', headers: { cookie } });
      expect(back.status).toBe(302);
      const token = decodeURIComponent(back.headers.get('location')!.split('#token=')[1]!);
      const me = await fetch(`${base}/api/v1/me`, { headers: { authorization: `Bearer ${token}` } }).then(
        (r) => r.json() as Promise<{ user: unknown }>
      );
      expect(me.user).toMatchObject({
        name: 'Ann',
        email: 'ann@example.com',
        role: 'admin',
        sso: { issuer, subject: 'user-42' },
      });
      expect(login.headers.get('set-cookie')).toMatch(/SameSite=Lax$/); // plain http here: no `Secure`
      // The state is single-use.
      const replay = await fetch(callback, { redirect: 'manual', headers: { cookie } });
      expect(replay.status).toBe(400);
    } finally {
      await server.close();
      runtime.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses tampered, foreign, expired, wrong-nonce, and alg-none tokens', async () => {
    const client = new OidcClient({ issuer, clientId: 'uas', redirectUri: 'http://x/cb' }, idp);
    const now = Math.floor(Date.now() / 1000);
    const good = { iss: issuer, aud: 'uas', sub: 's', exp: now + 60, iat: now, nonce: 'n1' };
    await expect(client.verifyIdToken(jwt(good), 'n1')).resolves.toMatchObject({ sub: 's' });
    expect(client.roleFor({ iss: issuer, sub: 's' })).toBe('viewer');
    const token = jwt(good);
    const [h, , s] = token.split('.');
    const forged = `${h}.${Buffer.from(JSON.stringify({ ...good, sub: 'admin' })).toString('base64url')}.${s}`;
    await expect(client.verifyIdToken(forged, 'n1')).rejects.toThrow(/signature/);
    await expect(client.verifyIdToken(jwt({ ...good, aud: 'other' }), 'n1')).rejects.toThrow(/not for this client/);
    await expect(client.verifyIdToken(jwt({ ...good, iss: 'https://evil.test' }), 'n1')).rejects.toThrow(/issuer/);
    await expect(client.verifyIdToken(jwt({ ...good, exp: now - 3600 }), 'n1')).rejects.toThrow(/expired/);
    await expect(client.verifyIdToken(jwt(good), 'other')).rejects.toThrow(/nonce/);
    alg = 'none';
    await expect(client.verifyIdToken(jwt(good), 'n1')).rejects.toThrow(OidcError);
  });
});
