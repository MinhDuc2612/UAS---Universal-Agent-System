/**
 * CC-010 API explorer: the route list (`src/interop/api/routes.ts`) matches
 * the route code, both ways, and `GET /api/v1/routes` says what a role may call.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { UasApiServer } from '../../../src/interop/api/server.js';
import { API_ROUTES } from '../../../src/interop/api/routes.js';
import { createRuntime } from '../../../src/runtime/factory.js';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { IdentityStore } from '../../../src/security/identity.js';
import { mockProvider } from '../../unit/runtime/mock-provider.js';

/** Every file that matches API paths. */
const ROUTE_FILES = [
  'src/interop/api/server.ts',
  'src/interop/api/admin.ts',
  'src/interop/api/capabilities.ts',
  'src/infrastructure/tenancy.ts',
  'src/infrastructure/distributed/index.ts',
];

async function routeCode(): Promise<{ literals: Set<string>; patterns: RegExp[] }> {
  const code = (await Promise.all(ROUTE_FILES.map((f) => readFile(f, 'utf8')))).join('\n');
  // Exact paths; a path that ends in `/` is a prefix test (`startsWith`), not a route.
  const literals = new Set([...code.matchAll(/'(\/api\/v1\/[^'\s]*[^'/\s])'/g)].map((m) => m[1]!));
  // Paths with an id: regex literals such as /^\/api\/v1\/agents\/([^/]+)$/.
  const patterns = [...code.matchAll(/\/(\^\\\/api\\\/v1.*?\$)\//g)].map((m) => new RegExp(m[1]!));
  return { literals, patterns };
}

/** A catalog path as a real request path: no query, `:id` (any `:name`) filled in. */
const concrete = (path: string): string => path.split('?')[0]!.replace(/:\w+/g, 'x1');

describe('CC-010: API route list', () => {
  it('lists every route in the code, and nothing the code does not serve', async () => {
    const { literals, patterns } = await routeCode();
    expect(literals.size).toBeGreaterThan(40);
    expect(patterns.length).toBeGreaterThan(15);
    const listed = API_ROUTES.map((r) => concrete(r.path));

    expect([...literals].filter((p) => !listed.includes(p))).toEqual([]);
    expect(patterns.filter((re) => !listed.some((p) => re.test(p))).map(String)).toEqual([]);
    expect(listed.filter((p) => !literals.has(p) && !patterns.some((re) => re.test(p)))).toEqual([]);
    // One entry per method + path.
    const keys = API_ROUTES.map((r) => `${r.method} ${r.path}`);
    expect(keys.length).toBe(new Set(keys).size);
  });

  it('GET /api/v1/routes gives each route its permission and whether this role may call it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'uas-routes-'));
    const storage = createStorage({ backend: 'memory' });
    const runtime = createRuntime({
      provider: mockProvider({ responses: [] }),
      cwd: root,
      storage,
      memoryRoot: join(root, 'mem'),
    });
    const identity = new IdentityStore({ storage, audit: runtime.audit });
    const org = identity.createOrg('Acme');
    const key = (role: 'admin' | 'viewer'): string =>
      identity.createApiKey(identity.createUser({ name: role, role, orgId: org.id }).id).key;
    const server = new UasApiServer({ runtime, identity, apiKey: 'bootstrap-key-123' });
    const base = server.baseUrl(await server.listen());
    try {
      const routesFor = async (k: string) => {
        const res = await fetch(`${base}/api/v1/routes`, { headers: { authorization: `Bearer ${k}` } });
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          routes: Array<{ method: string; path: string; permission: string; allowed: boolean }>;
        };
        return (method: string, path: string) => body.routes.find((r) => r.method === method && r.path === path);
      };
      const viewer = await routesFor(key('viewer'));
      expect(viewer('GET', '/api/v1/sessions')).toMatchObject({ permission: 'read', allowed: true });
      expect(viewer('POST', '/api/v1/tasks')).toMatchObject({ permission: 'run', allowed: false });
      expect(viewer('GET', '/api/v1/admin/audit?limit=100')).toMatchObject({ permission: 'admin', allowed: false });
      const admin = await routesFor(key('admin'));
      expect(admin('POST', '/api/v1/capabilities/sources')).toMatchObject({ permission: 'admin', allowed: true });
    } finally {
      await server.close();
      runtime.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
