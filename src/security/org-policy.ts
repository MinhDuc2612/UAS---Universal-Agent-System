/**
 * UAS — Organization-wide policy distribution (SG-017).
 *
 * An admin writes one policy file (same schema as policy.json), signs it
 * offline with the org's Ed25519 key, and publishes the bundle on the UAS
 * server. Every member's UAS pulls it, checks the SHA-256 and the signature
 * against the org public key in config (`orgPolicy.publicKey`), and stores it
 * as `<UAS home>/org-policy.json`. It then joins the policy engine as the
 * `org` layer: most restrictive wins against user and project policies.
 *
 *   bundle = { format: 1, version, issuedAt, policy, sha256, signature }
 *   sha256 = hex SHA-256 of JSON.stringify(policy)
 *   signature = Ed25519 over "uas-org-policy\n<version>\n<sha256>"
 *
 * A newer version replaces an older one; an older or same version is ignored
 * (no rollback by replay). Install and refusal are audited. A stored bundle
 * that fails verification locks the machine down (deny-all layer) instead of
 * running without the org's rules.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { AuditLog } from './audit-log.js';
import { PolicyFileSchema, type PolicyFile, type PolicyLayer } from './policy-engine.js';
import { writePrivate } from './secrets.js';
import { sha256, signData, verifyData } from './signature.js';

export const OrgPolicyBundleSchema = z.object({
  format: z.literal(1),
  version: z.number().int().positive(),
  issuedAt: z.string(),
  policy: PolicyFileSchema,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  signature: z.string().min(1),
});
export type OrgPolicyBundle = z.infer<typeof OrgPolicyBundleSchema>;

export class OrgPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrgPolicyError';
  }
}

const signed = (version: number, digest: string): string => `uas-org-policy\n${version}\n${digest}`;

/** Sign a policy as org policy `version` (run by an admin, offline). */
export function signOrgPolicy(policy: PolicyFile, version: number, privateKeyPem: string): OrgPolicyBundle {
  const parsed = PolicyFileSchema.parse(policy);
  const digest = sha256(JSON.stringify(parsed));
  return {
    format: 1,
    version,
    issuedAt: new Date().toISOString(),
    policy: parsed,
    sha256: digest,
    signature: signData(signed(version, digest), privateKeyPem),
  };
}

/** Check shape, checksum, and signature. Throws OrgPolicyError on any mismatch. */
export function verifyOrgPolicy(raw: unknown, publicKeyPem: string): OrgPolicyBundle {
  const parsed = OrgPolicyBundleSchema.safeParse(raw);
  if (!parsed.success)
    throw new OrgPolicyError(`Org policy bundle is malformed: ${parsed.error.issues[0]?.message ?? ''}`);
  const bundle = parsed.data;
  if (sha256(JSON.stringify(bundle.policy)) !== bundle.sha256) {
    throw new OrgPolicyError('Org policy checksum does not match its content');
  }
  if (!verifyData(signed(bundle.version, bundle.sha256), bundle.signature, publicKeyPem)) {
    throw new OrgPolicyError('Org policy signature is not valid for the configured org key');
  }
  return bundle;
}

export const orgPolicyPath = (homeDir: string): string => join(homeDir, 'org-policy.json');

/** The stored bundle, unverified (for display). */
export function storedOrgPolicy(homeDir: string): OrgPolicyBundle | undefined {
  const path = orgPolicyPath(homeDir);
  if (!existsSync(path)) return undefined;
  const parsed = OrgPolicyBundleSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
  return parsed.success ? parsed.data : undefined;
}

export interface InstallResult {
  readonly installed: boolean;
  readonly version: number;
  readonly sha256: string;
  readonly reason?: string;
}

/** Verify and store a bundle. Audited (`policy.distribute`). */
export function installOrgPolicy(
  raw: unknown,
  options: { homeDir: string; publicKey: string; audit?: AuditLog; actor?: string; source?: string }
): InstallResult {
  const who = options.actor !== undefined ? { actor: options.actor } : {};
  let bundle: OrgPolicyBundle;
  try {
    bundle = verifyOrgPolicy(raw, options.publicKey);
  } catch (err) {
    options.audit?.record({
      ...who,
      action: 'policy.distribute',
      target: options.source ?? 'org-policy',
      outcome: 'denied',
      context: { error: err instanceof Error ? err.message : String(err) },
    });
    throw err;
  }
  const current = storedOrgPolicy(options.homeDir);
  if (current !== undefined && current.version >= bundle.version) {
    return {
      installed: false,
      version: current.version,
      sha256: current.sha256,
      reason: 'not newer than the installed version',
    };
  }
  mkdirSync(options.homeDir, { recursive: true });
  writePrivate(orgPolicyPath(options.homeDir), `${JSON.stringify(bundle, null, 2)}\n`);
  options.audit?.record({
    ...who,
    action: 'policy.distribute',
    target: options.source ?? 'org-policy',
    outcome: 'ok',
    context: { version: bundle.version, sha256: bundle.sha256, from: current?.version ?? null },
  });
  return { installed: true, version: bundle.version, sha256: bundle.sha256 };
}

/** Pull the bundle from a UAS server (`GET <url>`) and install it. */
export async function pullOrgPolicy(
  url: string,
  options: {
    homeDir: string;
    publicKey: string;
    audit?: AuditLog;
    actor?: string;
    fetch?: typeof fetch;
    token?: string;
  }
): Promise<InstallResult> {
  const res = await (options.fetch ?? fetch)(url, {
    headers: options.token !== undefined ? { authorization: `Bearer ${options.token}` } : {},
  });
  if (!res.ok) throw new OrgPolicyError(`Could not fetch the org policy from ${url}: HTTP ${res.status}`);
  return installOrgPolicy(await res.json(), { ...options, source: url });
}

const KINDS = ['tool', 'file', 'command', 'network', 'config'] as const;

/**
 * The `org` policy layer, or undefined when no org policy is installed. A
 * stored bundle that fails verification (or a missing key) → deny everything.
 */
export function orgPolicyLayer(homeDir: string, publicKey: string | undefined): PolicyLayer | undefined {
  const path = orgPolicyPath(homeDir);
  if (!existsSync(path)) return undefined;
  try {
    if (publicKey === undefined) throw new OrgPolicyError('orgPolicy.publicKey is not set in config');
    return { name: 'org', policy: verifyOrgPolicy(JSON.parse(readFileSync(path, 'utf8')), publicKey).policy };
  } catch (err) {
    process.stderr.write(
      `UAS: the org policy at ${path} failed verification (${err instanceof Error ? err.message : String(err)}). ` +
        'Every operation is denied until a valid org policy is installed (uas policy pull).\n'
    );
    return {
      name: 'org-invalid',
      policy: PolicyFileSchema.parse({
        permissions: KINDS.map((kind) => ({ name: 'org-policy-invalid', effect: 'deny', kind, match: '**' })),
      }),
    };
  }
}
