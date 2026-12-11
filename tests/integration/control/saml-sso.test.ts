/**
 * UAS — SSO over SAML 2.0 (SG-018). Real `UasApiServer` on loopback and a small
 * IdP in the test that signs real XML (no network). The same flow against a real
 * Keycloak: tests/e2e/sso-keycloak.mjs.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { signXml } from '@node-saml/node-saml/lib/xml.js';
import { createRuntime, type UasRuntime } from '../../../src/runtime/factory.js';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { UasApiServer } from '../../../src/interop/api/server.js';
import { IdentityStore } from '../../../src/security/identity.js';
import { SamlSso, type SamlConfig } from '../../../src/security/saml.js';
import { mockProvider } from '../../unit/runtime/mock-provider.js';

const IDP = 'https://idp.test';
const SP = 'https://uas.test/saml';
const ACS = 'http://127.0.0.1/auth/saml/acs';
const pem = () =>
  generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
const idpKey = pem();
const otherKey = pem();

interface ResponseOptions {
  readonly groups?: readonly string[];
  readonly audience?: string;
  readonly issuer?: string;
  readonly nameIdFormat?: string;
  readonly expiresInMs?: number;
  readonly key?: string;
  readonly sign?: 'both' | 'assertion' | 'none';
}

/** A signed SAML response to request `id`, as an IdP would post it. */
function samlResponse(id: string, o: ResponseOptions = {}): string {
  const issuer = o.issuer ?? IDP;
  const now = new Date().toISOString();
  const end = new Date(Date.now() + (o.expiresInMs ?? 300_000)).toISOString();
  const groups = (o.groups ?? ['eng', 'uas-admins'])
    .map((g) => `<saml:AttributeValue>${g}</saml:AttributeValue>`)
    .join('');
  const format = o.nameIdFormat ?? 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent';
  const xml = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_r${randomUUID()}" Version="2.0" IssueInstant="${now}" Destination="${ACS}" InResponseTo="${id}"><saml:Issuer>${issuer}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status><saml:Assertion ID="_a${randomUUID()}" Version="2.0" IssueInstant="${now}"><saml:Issuer>${issuer}</saml:Issuer><saml:Subject><saml:NameID Format="${format}">user-42</saml:NameID><saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData NotOnOrAfter="${end}" Recipient="${ACS}" InResponseTo="${id}"/></saml:SubjectConfirmation></saml:Subject><saml:Conditions NotBefore="${new Date(Date.now() - 600_000).toISOString()}" NotOnOrAfter="${end}"><saml:AudienceRestriction><saml:Audience>${o.audience ?? SP}</saml:Audience></saml:AudienceRestriction></saml:Conditions><saml:AuthnStatement AuthnInstant="${now}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:Password</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement><saml:AttributeStatement><saml:Attribute Name="groups">${groups}</saml:Attribute><saml:Attribute Name="name"><saml:AttributeValue>Ann</saml:AttributeValue></saml:Attribute><saml:Attribute Name="email"><saml:AttributeValue>ann@example.com</saml:AttributeValue></saml:Attribute></saml:AttributeStatement></saml:Assertion></samlp:Response>`;
  const signAt = (doc: string, path: string): string =>
    signXml(
      doc,
      path,
      { reference: `${path}/*[local-name(.)='Issuer']`, action: 'after' },
      { privateKey: o.key ?? idpKey.privateKey, signatureAlgorithm: 'sha256', digestAlgorithm: 'sha256' }
    );
  const response = "/*[local-name(.)='Response']";
  const how = o.sign ?? 'both';
  if (how === 'none') return xml;
  const assertionSigned = signAt(xml, `${response}/*[local-name(.)='Assertion']`);
  return how === 'assertion' ? assertionSigned : signAt(assertionSigned, response);
}

describe('SSO over SAML 2.0 (SG-018)', () => {
  let root: string;
  let runtime: UasRuntime;
  let identity: IdentityStore;
  let server: UasApiServer;
  let base: string;

  const config: SamlConfig = {
    entryPoint: `${IDP}/sso`,
    idpCert: idpKey.publicKey,
    idpIssuer: IDP,
    issuer: SP,
    callbackUrl: ACS,
    roleMap: { 'uas-admins': 'admin', eng: 'developer' },
  };
  const start = async (saml: Partial<SamlConfig> = {}): Promise<void> => {
    root = await mkdtemp(join(tmpdir(), 'uas-saml-'));
    const storage = createStorage({ backend: 'memory' });
    runtime = createRuntime({ provider: mockProvider({ responses: [] }), cwd: root, storage });
    identity = new IdentityStore({ storage, audit: runtime.audit });
    const org = identity.createOrg('Acme');
    const sso = new SamlSso({ ...config, ...saml });
    server = new UasApiServer({ runtime, identity, saml: { sso, orgId: org.id } });
    base = server.baseUrl(await server.listen());
  };
  const stop = async (): Promise<void> => {
    await server.close();
    runtime.close();
    await rm(root, { recursive: true, force: true });
  };
  beforeEach(() => start());
  afterEach(stop);

  /** GET /auth/saml/login: the request id, RelayState, and login cookie. */
  const login = async (): Promise<{ id: string; relay: string; cookie: string }> => {
    const res = await fetch(`${base}/auth/saml/login`, { redirect: 'manual' });
    expect(res.status).toBe(302);
    const target = new URL(res.headers.get('location')!);
    expect(target.origin + target.pathname).toBe(`${IDP}/sso`);
    const request = inflateRawSync(Buffer.from(target.searchParams.get('SAMLRequest')!, 'base64')).toString('utf8');
    return {
      id: /\bID="([^"]+)"/.exec(request)![1]!,
      relay: target.searchParams.get('RelayState')!,
      cookie: res.headers.get('set-cookie')!.split(';')[0]!,
    };
  };
  /** The browser posts the IdP's form: cross-site, so it carries the IdP's Origin. */
  const post = (xml: string, relay: string, cookie?: string): Promise<Response> =>
    fetch(`${base}/auth/saml/acs`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: IDP,
        ...(cookie !== undefined ? { cookie } : {}),
      },
      body: new URLSearchParams({ SAMLResponse: Buffer.from(xml).toString('base64'), RelayState: relay }),
    });

  it('does not open an OIDC account that has the same issuer and subject', async () => {
    const orgId = identity.orgs()[0]!.id;
    const victim = identity.ssoUser({ issuer: IDP, subject: 'user-42', name: 'Victim' }, orgId, 'admin');
    const { id, relay, cookie } = await login();
    expect((await post(samlResponse(id, { groups: [] }), relay, cookie)).status).toBe(302);
    expect(identity.users().find((u) => u.id === victim.id)).toMatchObject({ name: 'Victim', role: 'admin' });
    expect(identity.users()).toHaveLength(2);
  });

  it('login → IdP → signed response creates the user with the mapped role and a working login token', async () => {
    const { id, relay, cookie } = await login();
    const xml = samlResponse(id);
    const back = await post(xml, relay, cookie);
    expect(back.status).toBe(302);
    const token = decodeURIComponent(back.headers.get('location')!.split('#token=')[1]!);
    const me = (await (await fetch(`${base}/api/v1/me`, { headers: { authorization: `Bearer ${token}` } })).json()) as {
      user: unknown;
    };
    expect(me.user).toMatchObject({
      name: 'Ann',
      email: 'ann@example.com',
      role: 'admin',
      sso: { issuer: `saml:${IDP}`, subject: 'user-42' },
    });
    // The same response cannot be used twice.
    expect((await post(xml, relay, cookie)).status).toBe(401);
    // A second login is the same user; a group change at the IdP changes the role.
    const again = await login();
    expect((await post(samlResponse(again.id, { groups: ['eng'] }), again.relay, again.cookie)).status).toBe(302);
    expect(identity.users().map((u) => u.role)).toEqual(['developer']);
  });

  it('refuses forged, tampered, foreign, expired, unsolicited, and transient-id responses', async () => {
    const attempt = async (make: (id: string) => string): Promise<string> => {
      const { id, relay, cookie } = await login();
      const res = await post(make(id), relay, cookie);
      expect(res.status).toBe(401);
      return ((await res.json()) as { error: string }).error;
    };
    await attempt((id) => samlResponse(id, { sign: 'none' }));
    await attempt((id) => samlResponse(id, { sign: 'assertion' })); // the response must be signed too, by default
    await attempt((id) => samlResponse(id, { key: otherKey.privateKey }));
    await attempt((id) => samlResponse(id, { groups: ['eng'] }).replace('>eng<', '>uas-admins<'));
    expect(await attempt((id) => samlResponse(id, { audience: 'https://other.test' }))).toMatch(/audience/i);
    expect(await attempt((id) => samlResponse(id, { expiresInMs: -300_000 }))).toMatch(/subject confirmation/i);
    expect(await attempt(() => samlResponse('_not-a-request-we-sent'))).toMatch(/InResponseTo/);
    expect(await attempt((id) => samlResponse(id, { issuer: 'https://evil.test' }))).toMatch(/another issuer/);
    expect(
      await attempt((id) => samlResponse(id, { nameIdFormat: 'urn:oasis:names:tc:SAML:2.0:nameid-format:transient' }))
    ).toMatch(/transient/);
    expect(identity.users()).toEqual([]);
  });

  it('two tabs can sign in at the same time; a finished login clears its cookie', async () => {
    const [one, two] = [await login(), await login()];
    const first = await post(samlResponse(one.id), one.relay, `${one.cookie}; ${two.cookie}`);
    expect(first.status).toBe(302);
    expect(first.headers.get('set-cookie')).toContain(`${one.cookie}; Path=/auth; HttpOnly; Max-Age=0`);
    expect((await post(samlResponse(two.id), two.relay, two.cookie)).status).toBe(302);
  });

  it('tells the dashboard which sign-in to offer; signing out ends the login and nothing else', async () => {
    expect(await (await fetch(`${base}/auth/methods`)).json()).toEqual({ methods: ['saml'] });
    const { id, relay, cookie } = await login();
    const back = await post(samlResponse(id, { groups: [] }), relay, cookie); // a viewer may sign out too
    const token = decodeURIComponent(back.headers.get('location')!.split('#token=')[1]!);
    const key = identity.createApiKey(identity.users()[0]!.id).key;
    const call = async (method: string, path: string, bearer: string): Promise<number> => {
      const headers = { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' };
      return (await fetch(`${base}${path}`, { method, headers, ...(method === 'POST' ? { body: '{}' } : {}) })).status;
    };
    expect(await call('GET', '/api/v1/me', token)).toBe(200);
    expect(await call('POST', '/api/v1/logout', token)).toBe(200);
    expect(await call('GET', '/api/v1/me', token)).toBe(401);
    expect(await call('POST', '/api/v1/logout', key)).toBe(200);
    expect(await call('GET', '/api/v1/me', key)).toBe(200);
  });

  it('sends a person whose sign-in failed back to the sign-in page, without details', async () => {
    const browser = async (xml: string, relay: string, cookie: string): Promise<string | null> => {
      const res = await fetch(`${base}/auth/saml/acs`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html,*/*', cookie },
        body: new URLSearchParams({ SAMLResponse: Buffer.from(xml).toString('base64'), RelayState: relay }),
      });
      expect(res.status).toBe(302);
      return res.headers.get('location');
    };
    const { id, relay, cookie } = await login();
    expect(await browser(samlResponse(id), relay, 'none=1')).toBe('/#sign-in=expired');
    expect(await browser(samlResponse(id, { sign: 'none' }), relay, cookie)).toBe('/#sign-in=failed');
    const ok = await login();
    expect((await post(samlResponse(ok.id), ok.relay, ok.cookie)).status).toBe(302);
    identity.setDisabled(identity.users()[0]!.id, true);
    const next = await login();
    expect(await browser(samlResponse(next.id), next.relay, next.cookie)).toBe('/#sign-in=disabled');
  });

  it('only the browser that started the login can finish it (login CSRF)', async () => {
    const { id, relay, cookie } = await login();
    const xml = samlResponse(id);
    expect((await post(xml, relay)).status).toBe(400);
    expect((await post(xml, relay, 'uas_sso_other=1')).status).toBe(400);
    expect((await post(xml, '', cookie)).status).toBe(400);
    expect((await post(xml, relay, cookie)).status).toBe(302);
  });

  it('accepts an assertion-only signature when configured, and never an unsigned setup', async () => {
    await stop();
    await start({ wantAuthnResponseSigned: false });
    const { id, relay, cookie } = await login();
    expect((await post(samlResponse(id, { sign: 'assertion' }), relay, cookie)).status).toBe(302);
    const unsigned = await login();
    expect((await post(samlResponse(unsigned.id, { sign: 'none' }), unsigned.relay, unsigned.cookie)).status).toBe(401);
    expect(() => new SamlSso({ ...config, wantAssertionsSigned: false, wantAuthnResponseSigned: false })).toThrow(
      /signed/
    );
  });

  it('serves SP metadata for the IdP admin; over https the login cookie can travel cross-site', async () => {
    const metadata = await (await fetch(`${base}/auth/saml/metadata`)).text();
    expect(metadata).toContain(`entityID="${SP}"`);
    expect(metadata).toContain(`Location="${ACS}"`);
    await stop();
    await start({ callbackUrl: 'https://uas.test/auth/saml/acs' });
    const res = await fetch(`${base}/auth/saml/login`, { redirect: 'manual' });
    expect(res.headers.get('set-cookie')).toMatch(/HttpOnly.*SameSite=None; Secure/);
  });
});
