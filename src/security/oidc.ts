/**
 * UAS — SSO sign-in to a UAS server over OpenID Connect (SG-018).
 *
 * Authorization-code flow with PKCE + state + nonce. The ID token is verified
 * locally: signature against the IdP's JWKS (RS256, ES256, or EdDSA — `none`
 * and shared-secret HS* are refused), issuer, audience, expiry, and nonce.
 * Roles come from a claim (e.g. `groups`) through `roleMap`; anyone without a
 * mapped group gets `defaultRole` (viewer unless set).
 *
 * For an IdP that speaks only SAML 2.0, see `saml.ts`.
 */
import { createHash, createPublicKey, randomBytes, verify, type JsonWebKey, type KeyObject } from 'node:crypto';
import { ROLE_RANK, isRole, type Role } from './identity.js';

export interface OidcConfig {
  /** The IdP issuer URL (its discovery doc must name the same issuer). */
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret?: string | undefined;
  /** Where the IdP sends the user back: `<server>/auth/callback`. */
  readonly redirectUri: string;
  readonly scopes?: readonly string[] | undefined;
  /** Claim holding the user's groups/roles. Default `groups`. */
  readonly roleClaim?: string | undefined;
  /** IdP group → UAS role. The highest mapped role wins. */
  readonly roleMap?: Readonly<Record<string, Role>> | undefined;
  /** Role for users with no mapped group. Default `viewer`. */
  readonly defaultRole?: Role | undefined;
}

export interface IdTokenClaims {
  readonly iss: string;
  readonly sub: string;
  readonly email?: string;
  readonly name?: string;
  readonly [claim: string]: unknown;
}

/** What the server keeps between `start` and `finish` (keyed by `state`). */
export interface PendingLogin {
  readonly state: string;
  readonly nonce: string;
  readonly verifier: string;
}

interface Discovery {
  readonly issuer: string;
  readonly authorization_endpoint: string;
  readonly token_endpoint: string;
  readonly jwks_uri: string;
}

type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string }
) => Promise<Response>;

export class OidcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OidcError';
  }
}

const b64url = (buf: Buffer): string => buf.toString('base64url');
const trimSlash = (url: string): string => url.replace(/\/+$/, '');
/** Allowed clock skew for exp/nbf. */
const SKEW_MS = 60_000;

export class OidcClient {
  private discovery: Discovery | undefined;
  private keys: (JsonWebKey & { kid?: string })[] = [];

  constructor(
    private readonly config: OidcConfig,
    private readonly fetchFn: FetchLike = fetch,
    private readonly now: () => number = Date.now
  ) {}

  /** Is the sign-in page served over https? (Then the login cookie is `Secure`.) */
  get https(): boolean {
    return this.config.redirectUri.startsWith('https:');
  }

  /** Begin a login: the IdP URL to redirect to, plus what to keep until the callback. */
  async start(): Promise<{ url: string; pending: PendingLogin }> {
    const d = await this.discover();
    const pending: PendingLogin = {
      state: b64url(randomBytes(16)),
      nonce: b64url(randomBytes(16)),
      verifier: b64url(randomBytes(32)),
    };
    const url = new URL(d.authorization_endpoint);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: this.config.clientId,
      redirect_uri: this.config.redirectUri,
      scope: (this.config.scopes ?? ['openid', 'profile', 'email']).join(' '),
      state: pending.state,
      nonce: pending.nonce,
      code_challenge: b64url(createHash('sha256').update(pending.verifier).digest()),
      code_challenge_method: 'S256',
    }).toString();
    return { url: url.toString(), pending };
  }

  /** Finish a login: exchange the code and return the verified ID-token claims. */
  async finish(code: string, pending: PendingLogin): Promise<IdTokenClaims> {
    const d = await this.discover();
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.config.redirectUri,
      client_id: this.config.clientId,
      code_verifier: pending.verifier,
      ...(this.config.clientSecret !== undefined ? { client_secret: this.config.clientSecret } : {}),
    });
    const res = await this.fetchFn(d.token_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: body.toString(),
    });
    if (!res.ok) throw new OidcError(`Token exchange failed (HTTP ${res.status})`);
    const json = (await res.json()) as { id_token?: unknown };
    if (typeof json.id_token !== 'string') throw new OidcError('The IdP returned no id_token');
    return this.verifyIdToken(json.id_token, pending.nonce);
  }

  /** Verify an ID token: signature, issuer, audience, time, and nonce. */
  async verifyIdToken(token: string, nonce?: string): Promise<IdTokenClaims> {
    const parts = token.split('.');
    if (parts.length !== 3) throw new OidcError('Malformed ID token');
    const [h, p, s] = parts as [string, string, string];
    let header: { alg?: string; kid?: string };
    let claims: Record<string, unknown>;
    try {
      header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8')) as { alg?: string; kid?: string };
      claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')) as Record<string, unknown>;
    } catch {
      throw new OidcError('Malformed ID token');
    }
    const key = await this.key(header.kid);
    const data = Buffer.from(`${h}.${p}`);
    const sig = Buffer.from(s, 'base64url');
    let valid: boolean;
    if (header.alg === 'RS256') valid = verify('RSA-SHA256', data, key, sig);
    else if (header.alg === 'ES256') valid = verify('SHA256', data, { key, dsaEncoding: 'ieee-p1363' }, sig);
    else if (header.alg === 'EdDSA') valid = verify(null, data, key, sig);
    else throw new OidcError(`ID token algorithm "${String(header.alg)}" is not allowed`);
    if (!valid) throw new OidcError('ID token signature is invalid');

    const d = await this.discover();
    if (claims['iss'] !== d.issuer) throw new OidcError('ID token issuer does not match');
    const aud = claims['aud'];
    const audiences = Array.isArray(aud) ? aud : [aud];
    if (!audiences.includes(this.config.clientId)) throw new OidcError('ID token is not for this client');
    const now = this.now();
    if (typeof claims['exp'] !== 'number' || claims['exp'] * 1000 < now - SKEW_MS)
      throw new OidcError('ID token expired');
    if (typeof claims['nbf'] === 'number' && claims['nbf'] * 1000 > now + SKEW_MS)
      throw new OidcError('ID token not yet valid');
    if (nonce !== undefined && claims['nonce'] !== nonce) throw new OidcError('ID token nonce does not match');
    if (typeof claims['sub'] !== 'string' || claims['sub'] === '') throw new OidcError('ID token has no subject');
    return claims as IdTokenClaims;
  }

  /** The UAS role for these claims: the highest role any mapped group grants, else the default. */
  roleFor(claims: IdTokenClaims): Role {
    const raw = claims[this.config.roleClaim ?? 'groups'];
    const groups = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
    let best: Role | undefined;
    for (const g of groups) {
      const role = typeof g === 'string' ? this.config.roleMap?.[g] : undefined;
      if (role !== undefined && isRole(role) && (best === undefined || ROLE_RANK[role] > ROLE_RANK[best])) best = role;
    }
    return best ?? this.config.defaultRole ?? 'viewer';
  }

  private async discover(): Promise<Discovery> {
    if (this.discovery !== undefined) return this.discovery;
    const res = await this.fetchFn(`${trimSlash(this.config.issuer)}/.well-known/openid-configuration`);
    if (!res.ok) throw new OidcError(`OIDC discovery failed (HTTP ${res.status})`);
    const d = (await res.json()) as Partial<Discovery>;
    if (
      typeof d.issuer !== 'string' ||
      trimSlash(d.issuer) !== trimSlash(this.config.issuer) ||
      typeof d.authorization_endpoint !== 'string' ||
      typeof d.token_endpoint !== 'string' ||
      typeof d.jwks_uri !== 'string'
    ) {
      throw new OidcError('OIDC discovery document is missing fields or names another issuer');
    }
    this.discovery = d as Discovery;
    return this.discovery;
  }

  /** The signing key for `kid`; refetches the JWKS once when the key is unknown (key rotation). */
  private async key(kid: string | undefined): Promise<KeyObject> {
    const pick = (): (JsonWebKey & { kid?: string }) | undefined =>
      kid !== undefined ? this.keys.find((k) => k.kid === kid) : this.keys.length === 1 ? this.keys[0] : undefined;
    let jwk = pick();
    if (jwk === undefined) {
      const res = await this.fetchFn((await this.discover()).jwks_uri);
      if (!res.ok) throw new OidcError(`JWKS fetch failed (HTTP ${res.status})`);
      this.keys = ((await res.json()) as { keys?: (JsonWebKey & { kid?: string })[] }).keys ?? [];
      jwk = pick();
    }
    if (jwk === undefined) throw new OidcError('No IdP signing key matches the ID token');
    return createPublicKey({ key: jwk, format: 'jwk' });
  }
}
