/* eslint-disable no-console -- a manual check that reports to the terminal */
// Manual end-to-end check (not run by vitest). Needs Docker. Everything runs on the
// Docker host's network, so UAS and the test reach Keycloak at http://localhost:18080:
//   docker build -t uas-phase5-test .
//   docker run -d --name uas-e2e-kc --network host -e KC_BOOTSTRAP_ADMIN_USERNAME=admin \
//     -e KC_BOOTSTRAP_ADMIN_PASSWORD=admin quay.io/keycloak/keycloak:26.8.2 start-dev --http-port=18080
//   docker run -i --rm --network host --entrypoint node uas-phase5-test --input-type=module < tests/e2e/sso-keycloak.mjs
//   docker rm -f uas-e2e-kc
// The admin password is for this throwaway container only.
// Real SSO test, run inside the UAS Docker image on the VM's network:
//  B1  OIDC sign-in against a real Keycloak (roles from Keycloak groups).
//  B2  SAML through Keycloak as an OIDC broker, set up as in docs/guides/self-hosted-server.md
//      (realm "corp" plays the company's SAML IdP; its signature is checked).
//  B3  Native SAML: UAS itself is the service provider of realm "corp", no broker.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const KC = 'http://localhost:18080';
const CLI = '/app/dist/src/control/cli/main.js';
const PORT = 18100 + Math.floor(Math.random() * 800);
const BASE = `http://127.0.0.1:${PORT}`;
const KEY = 'boot-sso-key';
const SECRET = 'uas-client-secret-e2e';
const HOME = process.env.HOME;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
let failed = false;
const check = (ok, what) => {
  log(ok ? 'PASS' : 'FAIL', what);
  if (!ok) failed = true;
};

// ---- Keycloak admin REST ----
let adminToken = '';
async function kcAdmin() {
  const r = await fetch(`${KC}/realms/master/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=password&client_id=admin-cli&username=admin&password=admin',
  });
  adminToken = (await r.json()).access_token;
}
async function kc(method, path, body) {
  const r = await fetch(`${KC}/admin/realms${path}`, {
    method,
    headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}
const user = (username, groups) => ({
  username,
  enabled: true,
  email: `${username}@example.com`,
  emailVerified: true,
  firstName: username[0].toUpperCase() + username.slice(1),
  lastName: 'Test',
  credentials: [{ type: 'password', value: `${username}-pw`, temporary: false }],
  groups,
});

// ---- UAS server (child process) ----
let server;
const procs = new Set();
function startServer(env = {}) {
  server = spawn(process.execPath, [CLI, 'serve', '--server', '--port', String(PORT)], {
    env: { ...process.env, UAS_API_KEY: KEY, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  procs.add(server);
  const out = (d) =>
    String(d)
      .trim()
      .split('\n')
      .forEach((l) => l && /error|warn|SSO/i.test(l) && log('[uas]', l));
  server.stdout.on('data', out);
  server.stderr.on('data', out);
  server.on('exit', () => procs.delete(server));
}
async function waitUp() {
  for (let i = 0; i < 100; i++) {
    if (
      await fetch(`${BASE}/health`).then(
        (r) => r.ok,
        () => false
      )
    )
      return;
    await sleep(100);
  }
  throw new Error('UAS server did not start');
}
async function stopServer() {
  const p = server;
  p.kill('SIGTERM');
  await new Promise((r) => (p.exitCode !== null ? r() : p.once('exit', r)));
}
const api = async (path, token = KEY, init = {}) => {
  const r = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};

// ---- A small browser: cookies by host+path, manual redirects, form posts ----
const decode = (s) =>
  s
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)));
const attr = (tag, n) => {
  const m = tag.match(new RegExp(`(?:^|\\s)${n}="([^"]*)"`, 'i'));
  return m ? decode(m[1]) : undefined;
};
async function browserLogin(username, password, { broker = false, start = '/auth/login' } = {}) {
  const jar = new Map(); // `${host}|${path}|${name}` -> {host, path, name, value}
  let url = `${BASE}${start}`;
  let method = 'GET';
  let body;
  let followedBroker = false;
  const trail = [];
  for (let step = 0; step < 30; step++) {
    const u = new URL(url);
    trail.push(`${method} ${u.host}${u.pathname}`);
    const cookie = [...jar.values()]
      .filter((c) => c.host === u.host && u.pathname.startsWith(c.path))
      .map((c) => `${c.name}=${c.value}`)
      .join('; ');
    const res = await fetch(url, {
      method,
      redirect: 'manual',
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(body !== undefined ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
      },
      ...(body !== undefined ? { body } : {}),
    });
    for (const sc of res.headers.getSetCookie()) {
      const [pair, ...opts] = sc.split(';');
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const path = (opts.map((o) => o.trim()).find((o) => /^path=/i.test(o)) ?? 'path=/').slice(5) || '/';
      const gone = opts.some((o) => /max-age=0/i.test(o) || /expires=thu, 01[- ]jan[- ]1970/i.test(o));
      const k = `${u.host}|${path}|${name}`;
      if (gone || value === '') jar.delete(k);
      else jar.set(k, { host: u.host, path, name, value });
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location') ?? '';
      if (loc.includes('#token=')) return { token: decodeURIComponent(loc.split('#token=')[1]), trail };
      url = new URL(loc, url).href;
      method = 'GET';
      body = undefined;
      continue;
    }
    const html = await res.text();
    if (res.status >= 400)
      return {
        error: `HTTP ${res.status}: ${html
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .slice(0, 200)}`,
        trail,
      };
    if (/Invalid username or password/i.test(html)) return { error: 'invalid username or password', trail };
    if (broker && !followedBroker) {
      const m = html.match(/href="([^"]*\/broker\/corp-saml\/login[^"]*)"/);
      if (m) {
        followedBroker = true;
        url = new URL(decode(m[1]), url).href;
        method = 'GET';
        body = undefined;
        continue;
      }
    }
    const forms = [...html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)];
    const form =
      forms.find((f) => /name="password"/.test(f[2])) ??
      forms.find((f) => /name="SAML(Request|Response)"/.test(f[2])) ??
      forms.find((f) => /method="post"/i.test(f[1]));
    if (!form)
      return {
        error: `no form: ${html
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .slice(0, 300)}`,
        trail,
      };
    const fill = { username, password, email: `${username}@corp.example`, firstName: 'Test', lastName: 'User' };
    const pairs = [];
    for (const [tag] of form[2].matchAll(/<input\b[^>]*>/gi)) {
      const name = attr(tag, 'name');
      const type = (attr(tag, 'type') ?? 'text').toLowerCase();
      if (!name || type === 'submit' || type === 'checkbox') continue;
      const value = attr(tag, 'value') ?? '';
      pairs.push([name, value !== '' ? value : (fill[name] ?? '')]);
    }
    url = new URL(attr(form[1], 'action') ?? url, url).href;
    method = 'POST';
    body = new URLSearchParams(pairs).toString();
  }
  return { error: 'too many steps', trail };
}
const me = async (token) => (await api('/api/v1/me', token)).json.user;

try {
  // ---------- Keycloak: realm "uas" + OIDC client + groups + users ----------
  await kcAdmin();
  await kc('POST', '', { realm: 'uas', enabled: true });
  await kc('POST', '/uas/groups', { name: 'uas-admins' });
  await kc('POST', '/uas/groups', { name: 'engineers' });
  await kc('POST', '/uas/clients', {
    clientId: 'uas',
    protocol: 'openid-connect',
    publicClient: false,
    secret: SECRET,
    standardFlowEnabled: true,
    directAccessGrantsEnabled: false,
    redirectUris: [`${BASE}/auth/callback`],
    protocolMappers: [
      {
        name: 'groups',
        protocol: 'openid-connect',
        protocolMapper: 'oidc-group-membership-mapper',
        config: {
          'claim.name': 'groups',
          'full.path': 'false',
          'id.token.claim': 'true',
          'access.token.claim': 'true',
          'userinfo.token.claim': 'true',
        },
      },
    ],
  });
  await kc('POST', '/uas/users', user('ann', ['/uas-admins']));
  await kc('POST', '/uas/users', user('dan', ['/engineers']));
  await kc('POST', '/uas/users', user('vic', []));
  log('keycloak realm "uas" ready');

  // ---------- UAS: create the org, then restart with SSO config ----------
  mkdirSync(join(HOME, '.uas'), { recursive: true });
  startServer();
  await waitUp();
  const org = (await api('/api/v1/admin/orgs', KEY, { method: 'POST', body: JSON.stringify({ name: 'Acme' }) })).json
    .org;
  await stopServer();
  const writeConfig = (sso) =>
    writeFileSync(join(HOME, '.uas', 'config.json'), JSON.stringify({ server: { orgId: org.id, ...sso } }));
  writeConfig({
    oidc: {
      issuer: `${KC}/realms/uas`,
      clientId: 'uas',
      redirectUri: `${BASE}/auth/callback`,
      roleMap: { 'uas-admins': 'admin', engineers: 'developer' },
      defaultRole: 'viewer',
    },
  });
  startServer({ UAS_OIDC_CLIENT_SECRET: SECRET });
  await waitUp();

  // ---------- B1: OIDC ----------
  for (const [name, role] of [
    ['ann', 'admin'],
    ['dan', 'developer'],
    ['vic', 'viewer'],
  ]) {
    const r = await browserLogin(name, `${name}-pw`);
    if (r.error) log('trail', r.trail.join(' -> '));
    const u = r.token ? await me(r.token) : undefined;
    check(
      u?.role === role && u?.orgId === org.id,
      `B1 OIDC: ${name} signs in -> role ${u?.role ?? r.error} in org Acme (want ${role})`
    );
  }
  const bad = await browserLogin('ann', 'wrong');
  check(
    bad.token === undefined && /invalid/i.test(bad.error ?? ''),
    `B1 OIDC: wrong password gives no token (${bad.error})`
  );
  const forged = await fetch(`${BASE}/auth/callback?state=forged&code=x`, { redirect: 'manual' });
  check(forged.status === 400, `B1 OIDC: unknown state is refused (${forged.status})`);
  const admins = (await api('/api/v1/admin/users')).json.users ?? [];
  check(
    admins.filter((x) => ['Ann Test', 'Dan Test', 'Vic Test', 'ann', 'dan', 'vic'].includes(x.name)).length === 3,
    `B1 OIDC: 3 SSO users exist (${admins.map((x) => x.name).join(', ')})`
  );

  // ---------- B2: SAML via the broker, as in the guide ----------
  await kcAdmin();
  const SP = `${KC}/realms/uas`;
  const ACS = `${KC}/realms/uas/broker/corp-saml/endpoint`;
  // The company side: realm "corp" with a SAML client for our broker.
  await kc('POST', '', { realm: 'corp', enabled: true });
  await kc('POST', '/corp/groups', { name: 'uas-admins' });
  await kc('POST', '/corp/clients', {
    clientId: SP,
    protocol: 'saml',
    redirectUris: [ACS],
    attributes: {
      saml_assertion_consumer_url_post: ACS,
      'saml.client.signature': 'false',
      'saml.server.signature': 'true',
      'saml.authnstatement': 'true',
      saml_name_id_format: 'username',
      'saml.force.name.id.format': 'true',
    },
    protocolMappers: [
      {
        name: 'memberOf',
        protocol: 'saml',
        protocolMapper: 'saml-group-membership-mapper',
        config: {
          'attribute.name': 'memberOf',
          'attribute.nameformat': 'Basic',
          'full.path': 'false',
          single: 'false',
        },
      },
    ],
  });
  await kc('POST', '/corp/users', user('carol', ['/uas-admins']));
  await kc('POST', '/corp/users', user('erin', []));
  const keys = await kc('GET', '/corp/keys');
  const cert = keys.keys.find((k) => k.algorithm === 'RS256' && k.certificate)?.certificate;
  // Guide step 2: SAML v2.0 identity provider in realm "uas" (signature checked).
  await kc('POST', '/uas/identity-provider/instances', {
    alias: 'corp-saml',
    providerId: 'saml',
    enabled: true,
    trustEmail: true,
    config: {
      singleSignOnServiceUrl: `${KC}/realms/corp/protocol/saml`,
      idpEntityId: `${KC}/realms/corp`,
      entityId: SP,
      nameIDPolicyFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified',
      principalType: 'SUBJECT',
      postBindingResponse: 'true',
      postBindingAuthnRequest: 'true',
      wantAuthnRequestsSigned: 'false',
      validateSignature: 'true',
      signingCertificate: cert,
      syncMode: 'FORCE',
    },
  });
  // Guide step 3: declare uasGroups in the user profile, then the Attribute Importer.
  const profile = await kc('GET', '/uas/users/profile');
  profile.attributes.push({
    name: 'uasGroups',
    displayName: 'uasGroups',
    multivalued: true,
    permissions: { view: ['admin'], edit: ['admin'] },
  });
  await kc('PUT', '/uas/users/profile', profile);
  await kc('POST', '/uas/identity-provider/instances/corp-saml/mappers', {
    name: 'groups',
    identityProviderAlias: 'corp-saml',
    identityProviderMapper: 'saml-user-attribute-idp-mapper',
    config: { syncMode: 'FORCE', 'attribute.name': 'memberOf', 'user.attribute': 'uasGroups' },
  });
  // Guide step 4: the OIDC client puts uasGroups in the "groups" claim.
  const [client] = await kc('GET', '/uas/clients?clientId=uas');
  for (const m of await kc('GET', `/uas/clients/${client.id}/protocol-mappers/models`)) {
    if (m.name === 'groups') await kc('DELETE', `/uas/clients/${client.id}/protocol-mappers/models/${m.id}`);
  }
  await kc('POST', `/uas/clients/${client.id}/protocol-mappers/models`, {
    name: 'uasGroups',
    protocol: 'openid-connect',
    protocolMapper: 'oidc-usermodel-attribute-mapper',
    config: {
      'user.attribute': 'uasGroups',
      'claim.name': 'groups',
      multivalued: 'true',
      'jsonType.label': 'String',
      'id.token.claim': 'true',
      'access.token.claim': 'true',
      'userinfo.token.claim': 'true',
    },
  });
  log('keycloak realm "corp" (SAML IdP) + broker ready');

  for (const [name, role] of [
    ['carol', 'admin'],
    ['erin', 'viewer'],
  ]) {
    const r = await browserLogin(name, `${name}-pw`, { broker: true });
    if (r.error) log('trail', r.trail.join(' -> '));
    const u = r.token ? await me(r.token) : undefined;
    const viaSaml =
      r.trail?.some((t) => t.includes('/realms/corp/protocol/saml')) &&
      r.trail?.some((t) => t.includes('/broker/corp-saml/endpoint'));
    check(
      u?.role === role && viaSaml,
      `B2 SAML: ${name} signs in through corp SAML -> role ${u?.role ?? r.error} (want ${role}); SAML hops ${viaSaml ? 'seen' : 'missing'}`
    );
  }

  // ---------- B3: native SAML, no broker ----------
  const saml = {
    entryPoint: `${KC}/realms/corp/protocol/saml`,
    idpCert: cert,
    idpIssuer: `${KC}/realms/corp`,
    issuer: `${BASE}/auth/saml/metadata`,
    callbackUrl: `${BASE}/auth/saml/acs`,
    roleAttribute: 'memberOf',
    roleMap: { 'uas-admins': 'admin' },
  };
  await kcAdmin();
  await kc('POST', '/corp/clients', {
    clientId: saml.issuer,
    protocol: 'saml',
    redirectUris: [saml.callbackUrl],
    attributes: {
      saml_assertion_consumer_url_post: saml.callbackUrl,
      'saml.client.signature': 'false',
      'saml.server.signature': 'true',
      'saml.assertion.signature': 'true',
      'saml.authnstatement': 'true',
      'saml.force.post.binding': 'true',
      saml_name_id_format: 'username',
      'saml.force.name.id.format': 'true',
    },
    protocolMappers: [
      {
        name: 'memberOf',
        protocol: 'saml',
        protocolMapper: 'saml-group-membership-mapper',
        config: {
          'attribute.name': 'memberOf',
          'attribute.nameformat': 'Basic',
          'full.path': 'false',
          single: 'false',
        },
      },
      {
        name: 'email',
        protocol: 'saml',
        protocolMapper: 'saml-user-property-mapper',
        config: { 'attribute.name': 'email', 'attribute.nameformat': 'Basic', 'user.attribute': 'email' },
      },
    ],
  });
  const useSaml = async (config) => {
    await stopServer();
    writeConfig({ saml: config });
    startServer();
    await waitUp();
  };
  await useSaml(saml);
  const native = { start: '/auth/saml/login' };
  const offered = (await api('/auth/methods', '')).json.methods;
  check(offered?.join() === 'saml', `B3 native SAML: the dashboard is told to offer it (${offered})`);
  const ids = [];
  let last;
  for (const [name, role] of [
    ['carol', 'admin'],
    ['erin', 'viewer'],
    ['carol', 'admin'],
  ]) {
    const r = await browserLogin(name, `${name}-pw`, native);
    if (r.error) log('trail', r.trail.join(' -> '));
    const u = r.token ? await me(r.token) : undefined;
    last = r.token;
    ids.push(u?.id);
    check(
      u?.role === role &&
        u?.orgId === org.id &&
        u?.email === `${name}@example.com` &&
        u?.sso?.issuer === `saml:${saml.idpIssuer}` &&
        r.trail.some((t) => t === `POST ${new URL(BASE).host}/auth/saml/acs`) &&
        !r.trail.some((t) => t.includes('/broker/')),
      `B3 native SAML: ${name} signs in without a broker -> role ${u?.role ?? r.error} (want ${role}), ${u?.email}`
    );
  }
  check(ids[0] !== undefined && ids[0] === ids[2], 'B3 native SAML: the second sign-in is the same user');
  await api('/api/v1/logout', last, { method: 'POST', body: '{}' });
  check((await api('/api/v1/me', last)).status === 401, 'B3 native SAML: after "Sign out" the login is dead');
  const metadata = await (await fetch(`${BASE}/auth/saml/metadata`)).text();
  check(metadata.includes(saml.issuer) && metadata.includes(saml.callbackUrl), 'B3 native SAML: SP metadata is served');
  // The same real response, checked with the certificate of another realm: must be refused.
  const wrong = (await kc('GET', '/uas/keys')).keys.find((k) => k.algorithm === 'RS256' && k.certificate)?.certificate;
  await useSaml({ ...saml, idpCert: wrong });
  const refused = await browserLogin('carol', 'carol-pw', native);
  check(
    refused.token === undefined && /^HTTP 401/.test(refused.error ?? ''),
    `B3 native SAML: a response signed by an unknown key is refused (${refused.error})`
  );
} catch (err) {
  failed = true;
  log('ERROR', err);
} finally {
  for (const p of procs) p.kill('SIGKILL');
  log(failed ? 'RESULT: FAIL' : 'RESULT: PASS');
  process.exit(failed ? 1 : 0);
}
