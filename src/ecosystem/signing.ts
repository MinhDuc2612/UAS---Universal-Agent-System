/**
 * UAS — Capability signing (EC-007, EC-012).
 *
 * Two levels:
 *
 * - A source folder is signed as a whole with Ed25519 (EC-012). The publisher
 *   runs `signSource`, which writes `uas-signature.json` next to the content:
 *   the version and a SHA-256 of every file. `verifySource` trusts the folder
 *   only when the signature is from a key the user trusts and every file is
 *   the signed one: none changed, none added, none missing.
 * - `signCapability` is a plain checksum of one registry record (EC-007). It
 *   shows a change after import; it does not prove who made the record.
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { z } from 'zod';
import { sha256, signData, verifyData } from '../security/signature.js';
import type { Capability } from './adapters/interface.js';

/** The signature file in a signed source folder. */
export const SIGNATURE_FILE = 'uas-signature.json';

const SourceSignatureSchema = z.object({
  format: z.literal(1),
  version: z.string().min(1).max(100),
  /** Oldest UAS version the content works with. */
  minUasVersion: z.string().exactOptional(),
  signedAt: z.string(),
  /** Path in the folder → SHA-256 of the file. */
  files: z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/)),
  signature: z.string(),
});
export type SourceSignature = z.infer<typeof SourceSignatureSchema>;

/**
 * SHA-256 of every file in a source folder, sorted by path. Only `.git` at the
 * top and the signature file are left out. A link is recorded by its target and
 * must stay inside the folder.
 */
export function hashFiles(dir: string): Record<string, string> {
  const root = realpathSync(dir);
  const out: [string, string][] = [];
  const walk = (rel: string): void => {
    for (const name of readdirSync(join(root, rel))) {
      const path = rel === '' ? name : `${rel}/${name}`;
      if (path === '.git' || path === SIGNATURE_FILE) continue;
      const full = join(root, path);
      const stat = lstatSync(full);
      if (stat.isDirectory()) walk(path);
      else if (stat.isSymbolicLink()) {
        if (!realpathSync(full).startsWith(root + sep)) throw new Error(`"${path}" is a link to outside the folder`);
        out.push([path, sha256(`link:${readlinkSync(full)}`)]);
      } else if (stat.isFile()) out.push([path, sha256(readFileSync(full))]);
    }
  };
  walk('');
  return Object.fromEntries(out.sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** One hash for a whole folder (its sorted file hashes). */
export function treeHash(files: Readonly<Record<string, string>>): string {
  return sha256(JSON.stringify(Object.entries(files)));
}

const signedText = (s: Omit<SourceSignature, 'signature'>): string =>
  `uas-capabilities\n${JSON.stringify([s.version, s.minUasVersion ?? null, s.signedAt, treeHash(s.files)])}`;

/** Publisher side: sign every file in `dir` and write the signature file. */
export function signSource(
  dir: string,
  options: { readonly version: string; readonly privateKey: string; readonly minUasVersion?: string }
): SourceSignature {
  const body = {
    format: 1 as const,
    version: options.version,
    ...(options.minUasVersion !== undefined ? { minUasVersion: options.minUasVersion } : {}),
    signedAt: new Date().toISOString(),
    files: hashFiles(dir),
  };
  const signed = SourceSignatureSchema.parse({ ...body, signature: signData(signedText(body), options.privateKey) });
  writeFileSync(join(dir, SIGNATURE_FILE), `${JSON.stringify(signed, null, 2)}\n`);
  return signed;
}

/** Sign `dir` with the secret key in `keyFile` (`uas capability sign`, dashboard publish). */
export function signFolder(
  dir: string,
  keyFile: string,
  options: { readonly version: string; readonly minUasVersion?: string }
): SourceSignature {
  if (!relative(realpathSync(dir), realpathSync(keyFile)).startsWith('..')) {
    throw new Error('The secret key is in the folder. Move it out first: the folder is for other people.');
  }
  return signSource(dir, { ...options, privateKey: readFileSync(keyFile, 'utf8') });
}

export interface SourceTrust {
  /** `unsigned` = nothing to check; `untrusted` = the check failed. */
  readonly status: 'trusted' | 'unsigned' | 'untrusted';
  /** The hash of the whole folder. */
  readonly hash: string;
  readonly reason?: string;
  /** From the signature file. Believe them only when `status` is `trusted`. */
  readonly version?: string;
  readonly minUasVersion?: string;
}

/** Check a source folder against its signature and the keys the user trusts (PEM). */
export function verifySource(dir: string, trustedKeys: readonly string[]): SourceTrust {
  const files = hashFiles(dir);
  const hash = treeHash(files);
  const file = join(dir, SIGNATURE_FILE);
  if (!existsSync(file)) return { status: 'unsigned', hash, reason: 'it is not signed' };

  let signed: SourceSignature;
  try {
    signed = SourceSignatureSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return { status: 'untrusted', hash, reason: `${SIGNATURE_FILE} is damaged` };
  }
  const about = {
    hash,
    version: signed.version,
    ...(signed.minUasVersion !== undefined ? { minUasVersion: signed.minUasVersion } : {}),
  };
  const changed = [...new Set([...Object.keys(files), ...Object.keys(signed.files)])].filter(
    (path) => files[path] !== signed.files[path]
  );
  if (changed.length > 0) {
    const more = changed.length > 3 ? ` and ${changed.length - 3} more` : '';
    return {
      status: 'untrusted',
      ...about,
      reason: `files differ from the signed ones: ${changed.slice(0, 3).join(', ')}${more}`,
    };
  }
  // The file list is compared above; sign over our own sorted copy of it.
  const text = signedText({ ...signed, files });
  if (trustedKeys.some((key) => verifyData(text, signed.signature, key))) return { status: 'trusted', ...about };
  return trustedKeys.length === 0
    ? { status: 'unsigned', ...about, reason: 'it is signed, but you have no key to check it' }
    : { status: 'untrusted', ...about, reason: 'it is not signed with a key that you trust' };
}

/** A checksum over one registry record. */
export interface CapabilitySignature {
  /** The signature value (hex). */
  readonly signature: string;
  readonly algorithm: 'sha256';
  /** ISO-8601 time of signing. */
  readonly signedAt: string;
}

/** Canonical string over the fields that must not change after import. */
function canonical(capability: Capability): string {
  const p = capability.provenance;
  return [
    capability.id,
    capability.source,
    p.sourceRepo,
    p.sourceVersion,
    p.sourcePath,
    p.license,
    p.copyright,
    p.contentHash,
  ].join('\n');
}

/** Checksum a capability record. */
export function signCapability(capability: Capability, now: Date = new Date()): CapabilitySignature {
  const signature = createHash('sha256').update(canonical(capability), 'utf8').digest('hex');
  return { signature, algorithm: 'sha256', signedAt: now.toISOString() };
}

/** True when the record still has the checksum. */
export function verifySignature(capability: Capability, signature: CapabilitySignature): boolean {
  return signCapability(capability, new Date(signature.signedAt)).signature === signature.signature;
}
