/**
 * UAS — SSO sign-in to a UAS server over SAML 2.0 (SG-018).
 *
 * UAS is the service provider (SP): `/auth/saml/login` sends the user to the
 * IdP with a request id; the IdP posts its response to `/auth/saml/acs`.
 * XML signature checks are done by `@node-saml/node-saml` (hand-written XML
 * signature code is a known source of bypasses). Checks: signature against
 * the configured IdP certificate (response and assertion by default),
 * audience = our entity id, time window, and InResponseTo = a request this
 * server sent (used once, so a response cannot be replayed). Roles come from
 * an attribute (e.g. `groups`) through `roleMap`, as for OIDC.
 */
import { SAML, ValidateInResponseTo, type Profile } from '@node-saml/node-saml';
import { ROLE_RANK, isRole, type Role } from './identity.js';

export interface SamlConfig {
  /** The IdP's SSO URL (HTTP-Redirect binding). */
  readonly entryPoint: string;
  /** The IdP's signing certificate(s), PEM or base64. Several = key rollover. */
  readonly idpCert: string | readonly string[];
  /** The IdP's entity id. When set, a response from another issuer is refused. */
  readonly idpIssuer?: string | undefined;
  /** This server's SP entity id (also the expected audience). */
  readonly issuer: string;
  /** Where the IdP posts its response: `<server>/auth/saml/acs`. */
  readonly callbackUrl: string;
  /** Attribute holding the user's groups/roles. Default `groups`. */
  readonly roleAttribute?: string | undefined;
  /** IdP group → UAS role. The highest mapped role wins. */
  readonly roleMap?: Readonly<Record<string, Role>> | undefined;
  /** Role for users with no mapped group. Default `viewer`. */
  readonly defaultRole?: Role | undefined;
  /** Require a signed assertion. Default true. */
  readonly wantAssertionsSigned?: boolean | undefined;
  /** Require a signed response. Default true. */
  readonly wantAuthnResponseSigned?: boolean | undefined;
}

/** The verified identity from one SAML response. */
export interface SamlIdentity {
  readonly issuer: string;
  readonly subject: string;
  readonly name?: string;
  readonly email?: string;
  readonly groups: readonly string[];
}

export class SamlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SamlError';
  }
}

/** Allowed clock skew between the IdP and this server. */
const SKEW_MS = 60_000;
/** How long a login may take at the IdP. */
const LOGIN_TTL_MS = 10 * 60_000;

export class SamlSso {
  private readonly saml: SAML;

  constructor(private readonly config: SamlConfig) {
    if (config.wantAssertionsSigned === false && config.wantAuthnResponseSigned === false) {
      throw new SamlError('SAML needs a signed response or a signed assertion');
    }
    this.saml = new SAML({
      entryPoint: config.entryPoint,
      idpCert: typeof config.idpCert === 'string' ? config.idpCert : [...config.idpCert],
      issuer: config.issuer,
      callbackUrl: config.callbackUrl,
      audience: config.issuer,
      wantAssertionsSigned: config.wantAssertionsSigned ?? true,
      wantAuthnResponseSigned: config.wantAuthnResponseSigned ?? true,
      validateInResponseTo: ValidateInResponseTo.always,
      requestIdExpirationPeriodMs: LOGIN_TTL_MS,
      acceptedClockSkewMs: SKEW_MS,
      identifierFormat: null,
    });
  }

  /** Is the sign-in page served over https? (Then the login cookie is `Secure`.) */
  get https(): boolean {
    return this.config.callbackUrl.startsWith('https:');
  }

  /** Begin a login: the IdP URL to send the browser to. `relayState` comes back with the response. */
  start(relayState: string): Promise<string> {
    return this.saml.getAuthorizeUrlAsync(relayState, undefined, {});
  }

  /** Finish a login: verify the posted response (form fields) and return who signed in. */
  async finish(form: Record<string, string>): Promise<SamlIdentity> {
    let profile: Profile | null;
    try {
      ({ profile } = await this.saml.validatePostResponseAsync(form));
    } catch (err) {
      throw new SamlError(err instanceof Error ? err.message : String(err));
    }
    if (profile === null) throw new SamlError('The IdP sent no sign-in (logout or passive response)');
    if (this.config.idpIssuer !== undefined && profile.issuer !== this.config.idpIssuer) {
      throw new SamlError('SAML response is from another issuer');
    }
    if (typeof profile.nameID !== 'string' || profile.nameID === '') throw new SamlError('SAML response has no NameID');
    // A transient NameID is new on every login, so each login would create another user.
    if (profile.nameIDFormat === 'urn:oasis:names:tc:SAML:2.0:nameid-format:transient') {
      throw new SamlError('The IdP sent a transient NameID; set it to a persistent, email, or username format');
    }
    const attrs = (profile['attributes'] ?? {}) as Record<string, unknown>;
    const raw = attrs[this.config.roleAttribute ?? 'groups'];
    const groups = (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]).filter(
      (g): g is string => typeof g === 'string'
    );
    const first = (v: unknown): string | undefined =>
      typeof v === 'string' && v !== '' ? v : Array.isArray(v) && typeof v[0] === 'string' ? v[0] : undefined;
    const email = first(attrs['email']) ?? first(profile.email);
    const name = first(attrs['name']) ?? first(attrs['displayName']) ?? first(attrs['username']);
    return {
      // Not the bare entity id: one IdP can use the same name for OIDC, where a subject is another
      // kind of id. A SAML username equal to someone's OIDC subject must not open their account.
      issuer: `saml:${profile.issuer}`,
      subject: profile.nameID,
      groups,
      ...(name !== undefined ? { name } : {}),
      ...(email !== undefined ? { email } : {}),
    };
  }

  /** The UAS role for these groups: the highest mapped role, else the default. */
  roleFor(groups: readonly string[]): Role {
    let best: Role | undefined;
    for (const g of groups) {
      const role = this.config.roleMap?.[g];
      if (role !== undefined && isRole(role) && (best === undefined || ROLE_RANK[role] > ROLE_RANK[best])) best = role;
    }
    return best ?? this.config.defaultRole ?? 'viewer';
  }

  /** SP metadata XML, for the IdP's "import SP" step. */
  metadata(): string {
    return this.saml.generateServiceProviderMetadata(null);
  }
}
