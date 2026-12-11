/**
 * UAS — Secrets & data governance (SG-005).
 *
 * An encrypted credential store:
 * - **Encrypted at rest**: every value is AES-256-GCM with its own IV; the
 *   name + version are bound in as associated data, so a value cannot be
 *   swapped onto another name. The file is mode 0600 and written atomically.
 * - **Scoped access**: each secret has one scope (`user`, `project:<path>`,
 *   `workspace:<id>`, `agent:<id>`); a reader gets it only when its scopes
 *   include that scope (or `*`, for admins).
 * - **Rotation**: a new value is a new version; the last `keepVersions` stay
 *   for rollback. `dueForRotation(days)` lists stale secrets.
 * - **Retention**: `expiresAt` per secret; `purgeExpired()` deletes them.
 * - **Export** is passphrase-encrypted (scrypt + AES-256-GCM), never plain text.
 * - **Deletion** removes every version from disk.
 *
 * Values never reach the audit log: entries name the secret, scope, and
 * outcome only.
 *
 * The master key comes from `$UAS_SECRETS_KEY`, else the OS keychain, else a
 * 0600 key file in the UAS home (see `loadMasterKey`).
 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AuditLog } from './audit-log.js';
import type { TokenSet, TokenStore } from './token-store.js';

/** A secret's access scope: `user`, `project:<path>`, `workspace:<id>`, `agent:<id>`. */
export type SecretScope = string;

interface StoredVersion {
  readonly version: number;
  readonly createdAt: string;
  readonly iv: string;
  readonly tag: string;
  readonly data: string;
}

interface StoredSecret {
  readonly name: string;
  readonly scope: SecretScope;
  readonly createdAt: string;
  readonly expiresAt?: string;
  readonly versions: StoredVersion[];
}

interface SecretsFile {
  readonly format: 1;
  readonly secrets: Record<string, StoredSecret>;
}

/** What `list()` shows: metadata, never the value. */
export interface SecretInfo {
  readonly name: string;
  readonly scope: SecretScope;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly expiresAt?: string;
  readonly versions: number;
}

export class SecretsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretsError';
  }
}

export interface SecretStoreOptions {
  /** The store file (e.g. `~/.uas/secrets.json`). */
  readonly path: string;
  /** 32-byte master key. */
  readonly key: Buffer;
  readonly audit?: AuditLog;
  readonly actor?: string;
  /** Old versions kept after a rotation (for rollback). Default 2. */
  readonly keepVersions?: number;
  readonly now?: () => Date;
}

const NAME = /^[A-Za-z0-9_.:-]{1,128}$/;
const ALGO = 'aes-256-gcm';

function checkName(name: string): string {
  if (!NAME.test(name)) throw new SecretsError(`Bad secret name "${name}" (letters, digits, _ . : - only)`);
  return name;
}

function encrypt(key: Buffer, plain: string, aad: string): { iv: string; tag: string; data: string } {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGO, key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

function decrypt(key: Buffer, box: { iv: string; tag: string; data: string }, aad: string): string {
  const decipher = createDecipheriv(ALGO, key, Buffer.from(box.iv, 'base64'));
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(Buffer.from(box.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(box.data, 'base64')), decipher.final()]).toString('utf8');
}

/** Write a file with mode 0600 via a temp file + rename (never a half-written store). */
export function writePrivate(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, path);
}

/** Encrypted, scoped, rotating credential store (SG-005). */
export class SecretStore {
  private readonly path: string;
  private readonly key: Buffer;
  private readonly audit: AuditLog | undefined;
  private readonly actor: string | undefined;
  private readonly keep: number;
  private readonly now: () => Date;

  constructor(options: SecretStoreOptions) {
    if (options.key.length !== 32) throw new SecretsError('The secrets master key must be 32 bytes');
    this.path = options.path;
    this.key = options.key;
    this.audit = options.audit;
    this.actor = options.actor;
    this.keep = Math.max(1, options.keepVersions ?? 2);
    this.now = options.now ?? (() => new Date());
  }

  /** Store a value. An existing name gets a new version (a rotation); its scope stays unless given. */
  set(name: string, value: string, options: { scope?: SecretScope; expiresAt?: string } = {}): SecretInfo {
    checkName(name);
    const file = this.read();
    const prior = file.secrets[name];
    const version = (prior?.versions.at(-1)?.version ?? 0) + 1;
    const createdAt = this.now().toISOString();
    const box = encrypt(this.key, value, `${name}\n${version}`);
    const expiresAt = options.expiresAt ?? prior?.expiresAt;
    const secret: StoredSecret = {
      name,
      scope: options.scope ?? prior?.scope ?? 'user',
      createdAt: prior?.createdAt ?? createdAt,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      versions: [...(prior?.versions ?? []), { version, createdAt, ...box }].slice(-(this.keep + 1)),
    };
    this.write({ ...file, secrets: { ...file.secrets, [name]: secret } });
    this.record(prior === undefined ? 'secret.set' : 'secret.rotate', name, 'ok', { scope: secret.scope, version });
    return info(secret);
  }

  /** Rotate to a new value (same scope). The name must exist. */
  rotate(name: string, value: string): SecretInfo {
    if (this.read().secrets[checkName(name)] === undefined) throw new SecretsError(`No secret "${name}"`);
    return this.set(name, value);
  }

  /**
   * Read the current value (or an older `version`). The reader's `scopes`
   * must include the secret's scope, or `*`. Expired → undefined.
   */
  get(
    name: string,
    access: { readonly scopes: readonly SecretScope[]; readonly version?: number }
  ): string | undefined {
    const secret = this.read().secrets[checkName(name)];
    if (secret === undefined) return undefined;
    if (!access.scopes.includes('*') && !access.scopes.includes(secret.scope)) {
      this.record('secret.access', name, 'denied', { scope: secret.scope });
      throw new SecretsError(`Access to secret "${name}" denied: it is scoped to ${secret.scope}`);
    }
    if (secret.expiresAt !== undefined && secret.expiresAt <= this.now().toISOString()) return undefined;
    const box =
      access.version === undefined ? secret.versions.at(-1) : secret.versions.find((v) => v.version === access.version);
    if (box === undefined) return undefined;
    this.record('secret.access', name, 'ok', { scope: secret.scope, version: box.version });
    return decrypt(this.key, box, `${name}\n${box.version}`);
  }

  /** Metadata of every secret (no values). */
  list(): SecretInfo[] {
    return Object.values(this.read().secrets).map(info);
  }

  /** Delete a secret and all its versions. */
  delete(name: string): boolean {
    const file = this.read();
    if (file.secrets[checkName(name)] === undefined) return false;
    const secrets = { ...file.secrets };
    delete secrets[name];
    this.write({ ...file, secrets });
    this.record('secret.delete', name, 'ok');
    return true;
  }

  /** Retention: delete every secret past its `expiresAt`. Returns the names removed. */
  purgeExpired(): string[] {
    const now = this.now().toISOString();
    const file = this.read();
    const expired = Object.values(file.secrets)
      .filter((s) => s.expiresAt !== undefined && s.expiresAt <= now)
      .map((s) => s.name);
    if (expired.length === 0) return [];
    const secrets = { ...file.secrets };
    for (const name of expired) delete secrets[name];
    this.write({ ...file, secrets });
    for (const name of expired) this.record('secret.purge', name, 'expired');
    return expired;
  }

  /** Names whose current value is older than `maxAgeDays`. */
  dueForRotation(maxAgeDays: number): string[] {
    const cutoff = new Date(this.now().getTime() - maxAgeDays * 86_400_000).toISOString();
    return this.list()
      .filter((s) => s.updatedAt < cutoff)
      .map((s) => s.name);
  }

  /** Export current values encrypted with a passphrase (≥ 12 chars). */
  exportBundle(passphrase: string): string {
    if (passphrase.length < 12) throw new SecretsError('Export passphrase must be at least 12 characters');
    const file = this.read();
    const items = Object.values(file.secrets).map((s) => {
      const box = s.versions.at(-1)!;
      return {
        name: s.name,
        scope: s.scope,
        ...(s.expiresAt !== undefined ? { expiresAt: s.expiresAt } : {}),
        value: decrypt(this.key, box, `${s.name}\n${box.version}`),
      };
    });
    const salt = randomBytes(16);
    const box = encrypt(scryptSync(passphrase, salt, 32), JSON.stringify(items), 'uas-secrets-export');
    this.record('secret.export', `${items.length} secrets`, 'ok');
    return JSON.stringify({ format: 'uas-secrets-export', salt: salt.toString('base64'), ...box });
  }

  /** Import an export bundle. Each secret becomes a new version here. Returns the count. */
  importBundle(bundle: string, passphrase: string): number {
    const parsed = JSON.parse(bundle) as { format?: string; salt: string; iv: string; tag: string; data: string };
    if (parsed.format !== 'uas-secrets-export') throw new SecretsError('Not a UAS secrets export');
    let plain: string;
    try {
      plain = decrypt(scryptSync(passphrase, Buffer.from(parsed.salt, 'base64'), 32), parsed, 'uas-secrets-export');
    } catch {
      throw new SecretsError('Wrong passphrase or damaged export');
    }
    const items = JSON.parse(plain) as { name: string; scope: string; expiresAt?: string; value: string }[];
    for (const item of items) {
      this.set(item.name, item.value, {
        scope: item.scope,
        ...(item.expiresAt !== undefined ? { expiresAt: item.expiresAt } : {}),
      });
    }
    return items.length;
  }

  private read(): SecretsFile {
    if (!existsSync(this.path)) return { format: 1, secrets: {} };
    const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as SecretsFile;
    if (parsed.format !== 1) throw new SecretsError(`Unknown secrets file format in ${this.path}`);
    return parsed;
  }

  private write(file: SecretsFile): void {
    writePrivate(this.path, `${JSON.stringify(file, null, 2)}\n`);
  }

  private record(action: string, target: string, outcome: string, context?: Record<string, unknown>): void {
    this.audit?.record({
      ...(this.actor !== undefined ? { actor: this.actor } : {}),
      action,
      target,
      outcome,
      ...(context !== undefined ? { context } : {}),
    });
  }
}

function info(s: StoredSecret): SecretInfo {
  const current = s.versions.at(-1)!;
  return {
    name: s.name,
    scope: s.scope,
    version: current.version,
    createdAt: s.createdAt,
    updatedAt: current.createdAt,
    ...(s.expiresAt !== undefined ? { expiresAt: s.expiresAt } : {}),
    versions: s.versions.length,
  };
}

const KEYCHAIN_ID = 'secrets-master-key';

/**
 * The 32-byte master key: `$UAS_SECRETS_KEY` (base64), else the OS keychain
 * (created there on first use), else `<homeDir>/secrets.key` (0600, created on
 * first use). A key in the keychain or env never touches the disk.
 */
export async function loadMasterKey(options: {
  readonly homeDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly keychain?: TokenStore;
}): Promise<Buffer> {
  const fromEnv = (options.env ?? process.env)['UAS_SECRETS_KEY'];
  if (fromEnv !== undefined && fromEnv !== '') {
    const key = Buffer.from(fromEnv, 'base64');
    if (key.length !== 32) throw new SecretsError('UAS_SECRETS_KEY must be 32 bytes, base64');
    return key;
  }
  if (options.keychain !== undefined) {
    try {
      const stored = await options.keychain.get(KEYCHAIN_ID);
      if (stored !== undefined) return Buffer.from(stored.accessToken, 'base64');
      const key = randomBytes(32);
      await options.keychain.set(KEYCHAIN_ID, { accessToken: key.toString('base64') });
      return key;
    } catch {
      // No usable keychain on this machine: fall back to the key file.
    }
  }
  const file = join(options.homeDir, 'secrets.key');
  if (existsSync(file)) return Buffer.from(readFileSync(file, 'utf8').trim(), 'base64');
  const key = randomBytes(32);
  writePrivate(file, key.toString('base64'));
  return key;
}

/**
 * IN-015 tokens in the secrets store, for machines with no OS keychain. Same
 * `TokenStore` contract; each token set is one `user`-scoped secret.
 */
export class SecretTokenStore implements TokenStore {
  constructor(private readonly store: SecretStore) {}

  get(id: string): Promise<TokenSet | undefined> {
    const raw = this.store.get(`token.${id}`, { scopes: ['user'] });
    return Promise.resolve(raw === undefined ? undefined : (JSON.parse(raw) as TokenSet));
  }

  set(id: string, tokens: TokenSet): Promise<void> {
    this.store.set(`token.${id}`, JSON.stringify(tokens), { scope: 'user' });
    return Promise.resolve();
  }

  delete(id: string): Promise<void> {
    this.store.delete(`token.${id}`);
    return Promise.resolve();
  }
}
