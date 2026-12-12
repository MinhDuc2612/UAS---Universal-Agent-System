/**
 * UAS — Marketplace API (CC-011): browse, import and publish capabilities
 * from the local registry, over the real API server on loopback.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { UasConfigSchema } from '../../../src/infrastructure/config/index.js';
import { UasApiServer } from '../../../src/interop/api/server.js';
import { createRuntime, type UasRuntime } from '../../../src/runtime/factory.js';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { requiredPermission } from '../../../src/security/identity.js';
import { generateSigningKeys } from '../../../src/security/signature.js';
import { textResponse } from '../../unit/runtime/mock-provider.js';

const keys = generateSigningKeys();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

let root: string;
const open: Array<{ runtime: UasRuntime; server: UasApiServer }> = [];

afterEach(async () => {
  for (const h of open.splice(0)) {
    await h.server.close();
    h.runtime.close();
  }
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

function put(dir: string, rel: string, text: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}

/** A folder in the ECC layout with one skill. */
function source(name: string): string {
  const dir = join(root, name);
  put(dir, 'LICENSE', 'MIT License\n\nCopyright (c) 2026 Test Author\n\nPermission is hereby granted, free of charge');
  put(dir, 'skills/one/SKILL.md', '---\nname: one\ndescription: The first skill\n---\n\nText of one.\n');
  return dir;
}

/** A server whose home is `<root>/home`; `trusted` makes unsigned sources go to quarantine. */
async function start(trusted = false): Promise<(method: string, path: string, body?: unknown) => Promise<Json>> {
  const config = UasConfigSchema.parse({
    homeDir: join(root, 'home'),
    ...(trusted ? { capabilities: { trustedKeys: [keys.publicKey] } } : {}),
  });
  const runtime = createRuntime({
    provider: { chat: async () => textResponse('ok') },
    cwd: root,
    config,
    storage: createStorage({ backend: 'memory' }),
    memoryRoot: join(root, 'memory'),
  });
  const server = new UasApiServer({ runtime, port: 0, configDir: join(root, 'server') });
  const base = server.baseUrl(await server.listen());
  open.push({ runtime, server });
  return async (method, path, body) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, ...((await res.json()) as Json) };
  };
}

describe('CC-011: marketplace API', () => {
  it('imports a folder; after a restart, browse lists its capabilities and filters them', async () => {
    root = mkdtempSync(join(tmpdir(), 'uas-market-'));
    const call = await start();
    const r = await call('POST', '/api/v1/capabilities/sources', { id: 'team', from: source('src') });
    expect(r.status).toBe(200);
    expect(r.result).toMatchObject({ state: 'installed', id: 'team', signed: false });
    expect(r.restart).toBe(true);
    const listed = await call('GET', '/api/v1/capabilities');
    expect(listed.sources).toEqual([expect.objectContaining({ id: 'team', from: join(root, 'src') })]);
    expect(listed.sources[0].current.version).toMatch(/^[0-9a-f]{12}$/);

    // The server loads capabilities once: a new one sees the import.
    const after = await start();
    const all = await after('GET', '/api/v1/capabilities');
    expect(all.capabilities).toEqual([
      expect.objectContaining({ name: 'one', kind: 'skill', description: 'The first skill', license: 'MIT' }),
    ]);
    expect((await after('GET', '/api/v1/capabilities?kind=agent')).capabilities).toEqual([]);
    expect((await after('GET', '/api/v1/capabilities?query=FIRST')).capabilities).toHaveLength(1);
  });

  it('an unsigned source waits in quarantine until approved', async () => {
    root = mkdtempSync(join(tmpdir(), 'uas-market-'));
    const call = await start(true);
    const r = await call('POST', '/api/v1/capabilities/sources', { id: 'team', from: source('src') });
    expect(r.result).toMatchObject({ state: 'quarantined' });
    const waiting = (await call('GET', '/api/v1/capabilities')).sources[0];
    expect(waiting.current).toBeUndefined();
    expect(waiting.quarantined.reason).toMatch(/not signed/i);

    const approved = await call('POST', '/api/v1/capabilities/sources/team/approve');
    expect(approved.result).toMatchObject({ state: 'installed' });
    const now = (await call('GET', '/api/v1/capabilities')).sources[0];
    expect(now.quarantined).toBeUndefined();
    expect(now.current.signed).toBe(false);
  });

  it('publish signs a folder with a key file; the import is then trusted', async () => {
    root = mkdtempSync(join(tmpdir(), 'uas-market-'));
    const call = await start(true);
    const dir = source('src');
    writeFileSync(join(root, 'private.pem'), keys.privateKey);
    const signed = await call('POST', '/api/v1/capabilities/publish', {
      folder: 'src',
      version: '1.2.0',
      key: 'private.pem',
    });
    expect(signed).toMatchObject({ status: 200, result: { version: '1.2.0', files: 2 } });
    const r = await call('POST', '/api/v1/capabilities/sources', { id: 'team', from: dir });
    expect(r.result).toMatchObject({ state: 'installed', version: '1.2.0', signed: true });

    // A key inside the folder would be published with it.
    writeFileSync(join(dir, 'private.pem'), keys.privateKey);
    const refused = await call('POST', '/api/v1/capabilities/publish', {
      folder: 'src',
      version: '1.3.0',
      key: 'src/private.pem',
    });
    expect(refused.status).toBe(400);
    expect(refused.error).toMatch(/secret key is in the folder/);
  });

  it('update, rollback and remove; wrong input is a 400 or 404 with the reason', async () => {
    root = mkdtempSync(join(tmpdir(), 'uas-market-'));
    const call = await start();
    const dir = source('src');
    await call('POST', '/api/v1/capabilities/sources', { id: 'team', from: dir });
    const none = await call('POST', '/api/v1/capabilities/sources/team/rollback');
    expect(none).toMatchObject({ status: 400, error: expect.stringMatching(/no older version/) });

    put(dir, 'skills/two/SKILL.md', '---\nname: two\ndescription: The second skill\n---\n\nText of two.\n');
    expect((await call('POST', '/api/v1/capabilities/sources/team/update')).result).toMatchObject({
      state: 'installed',
    });
    const back = await call('POST', '/api/v1/capabilities/sources/team/rollback');
    expect(back.status).toBe(200);
    expect(back.result.to).toBe((await call('GET', '/api/v1/capabilities')).sources[0].current.version);

    expect((await call('POST', '/api/v1/capabilities/sources', { id: 'Bad Name', from: dir })).error).toMatch(
      /Bad name/
    );
    expect((await call('POST', '/api/v1/capabilities/sources', { id: 'x' })).status).toBe(400);
    expect((await call('POST', '/api/v1/capabilities/sources', { id: 'x', from: 'nope' })).error).toMatch(
      /Not a folder/
    );
    expect((await call('POST', '/api/v1/capabilities/sources/ghost/approve')).status).toBe(404);

    expect((await call('DELETE', '/api/v1/capabilities/sources/team')).result).toBe(true);
    expect((await call('GET', '/api/v1/capabilities')).sources).toEqual([]);
  });

  it('browsing needs read; every change needs admin', () => {
    expect(requiredPermission('GET', '/api/v1/capabilities')).toBe('read');
    expect(requiredPermission('POST', '/api/v1/capabilities/sources')).toBe('admin');
    expect(requiredPermission('POST', '/api/v1/capabilities/sources/team/approve')).toBe('admin');
    expect(requiredPermission('DELETE', '/api/v1/capabilities/sources/team')).toBe('admin');
    expect(requiredPermission('POST', '/api/v1/capabilities/publish')).toBe('admin');
  });
});
