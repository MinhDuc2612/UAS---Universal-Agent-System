/**
 * Company sign-in from the dashboard (SG-018): the button, a real redirect through
 * an OpenID Connect provider, a refused sign-in, two tabs at once, and "Sign out".
 */
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { loadConfig } from '../../src/infrastructure/config/index.js';
import { UasApiServer } from '../../src/interop/api/server.js';
import { createRuntime } from '../../src/runtime/factory.js';
import { createStorage } from '../../src/runtime/storage/index.js';
import { IdentityStore } from '../../src/security/identity.js';
import { OidcClient } from '../../src/security/oidc.js';

const PORT = 4798;
const UAS = `http://127.0.0.1:${PORT}`;
let close: () => Promise<void>;
let idp: Server;

const addressOf = (server: Server): string => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

/** A small OpenID Connect provider: its page has an "Allow" and a "Deny" link. */
function startIdp(): Promise<Server> {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const logins = new Map<string, { nonce: string; challenge: string }>();
  const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');
  const server = createServer((req, res) => {
    const issuer = addressOf(server);
    const url = new URL(req.url ?? '/', issuer);
    const json = (body: unknown): void => {
      res.setHeader('content-type', 'application/json').end(JSON.stringify(body));
    };
    if (url.pathname === '/.well-known/openid-configuration') {
      const at = { authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token` };
      return json({ issuer, ...at, jwks_uri: `${issuer}/jwks` });
    }
    if (url.pathname === '/jwks') {
      return json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' }] });
    }
    if (url.pathname === '/authorize') {
      const ask = (name: string): string => url.searchParams.get(name) ?? '';
      const code = randomUUID();
      logins.set(code, { nonce: ask('nonce'), challenge: ask('code_challenge') });
      const back = (params: Record<string, string>): string => {
        const query = new URLSearchParams({ ...params, state: ask('state') }).toString();
        return `${ask('redirect_uri')}?${query}`.replace(/&/g, '&amp;');
      };
      res.setHeader('content-type', 'text/html');
      res.end(`<a href="${back({ code })}">Allow</a> <a href="${back({ error: 'access_denied' })}">Deny</a>`);
      return;
    }
    let form = '';
    req.on('data', (d) => (form += d));
    req.on('end', () => {
      const body = new URLSearchParams(form);
      const login = logins.get(body.get('code') ?? '');
      const verifier = body.get('code_verifier') ?? '';
      const proof = createHash('sha256').update(verifier).digest('base64url');
      if (login === undefined || login.challenge !== proof) return res.writeHead(400).end();
      const now = Math.floor(Date.now() / 1000);
      const who = { iss: issuer, aud: 'uas', sub: 'ann', name: 'Ann', exp: now + 300, iat: now, nonce: login.nonce };
      const data = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64(who)}`;
      json({ id_token: `${data}.${sign('sha256', Buffer.from(data), privateKey).toString('base64url')}` });
    });
  });
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done(server)));
}

test.beforeEach(async () => {
  const root = mkdtempSync(join(tmpdir(), 'uas-sign-in-e2e-'));
  idp = await startIdp();
  const storage = createStorage({ backend: 'memory' });
  const runtime = createRuntime({
    provider: { chat: () => Promise.reject(new Error('not used')) },
    cwd: root,
    config: { ...loadConfig({ cwd: root, env: {}, globalDir: join(root, 'global') }), homeDir: join(root, 'home') },
    storage,
    memoryRoot: join(root, 'memory'),
  });
  const identity = new IdentityStore({ storage, audit: runtime.audit });
  const client = new OidcClient({ issuer: addressOf(idp), clientId: 'uas', redirectUri: `${UAS}/auth/callback` });
  const server = new UasApiServer({
    runtime,
    port: PORT,
    identity,
    oidc: { client, orgId: identity.createOrg('Acme').id },
    configDir: join(root, 'global'),
    staticDir: resolve(import.meta.dirname, '..', 'dist'),
  });
  await server.listen();
  close = async () => {
    await server.close();
    runtime.close();
    idp.close();
    rmSync(root, { recursive: true, force: true });
  };
});
test.afterEach(() => close());

const button = (page: Page) => page.getByRole('link', { name: 'Sign in with your company account' });

test('sign in with the button, then sign out', async ({ page }) => {
  await page.goto(UAS);
  await expect(page.getByRole('heading', { name: 'Sign in to UAS' })).toBeVisible();
  await expect(page.getByRole('navigation')).toBeHidden();
  await button(page).click();
  await page.getByRole('link', { name: 'Allow' }).click();

  await expect(page.getByRole('navigation', { name: 'Primary' })).toBeVisible();
  await expect(page.getByRole('status').first()).toHaveText(/Connected/);
  expect(new URL(page.url()).hash).toBe('');
  const token = await page.evaluate(() => sessionStorage.getItem('uas.apiKey'));
  expect(await page.context().cookies(`${UAS}/auth/login`)).toEqual([]); // used up

  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(button(page)).toBeVisible();
  const me = await page.request.get(`${UAS}/api/v1/me`, { headers: { authorization: `Bearer ${token}` } });
  expect(me.status()).toBe(401); // ended on the server, not only in this tab
});

test('a refused sign-in comes back with a message and the button', async ({ page }) => {
  await page.goto(UAS);
  await button(page).click();
  await page.getByRole('link', { name: 'Deny' }).click();
  await expect(page.getByRole('alert')).toContainText('did not work');
  await expect(button(page)).toBeVisible();
});

test('a company sign-in server that is down gives a message, not an error page', async ({ page }) => {
  await page.goto(UAS);
  idp.closeAllConnections();
  await new Promise((done) => idp.close(done));
  await button(page).click();
  await expect(page.getByRole('alert')).toContainText('did not work');
  await expect(button(page)).toBeVisible();
});

test('two tabs can sign in at the same time', async ({ context }) => {
  const tabs = [await context.newPage(), await context.newPage()];
  for (const tab of tabs) {
    await tab.goto(UAS);
    await button(tab).click();
    await expect(tab.getByRole('link', { name: 'Allow' })).toBeVisible();
  }
  for (const tab of tabs) {
    await tab.getByRole('link', { name: 'Allow' }).click();
    await expect(tab.getByRole('button', { name: 'Sign out' })).toBeVisible();
  }
});
