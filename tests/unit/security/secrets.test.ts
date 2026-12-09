/**
 * UAS — Secrets store (SG-005), Ed25519 signatures, audit subscribe.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../../../src/security/audit-log.js';
import { SecretStore, SecretTokenStore, SecretsError, loadMasterKey } from '../../../src/security/secrets.js';
import { MemoryTokenStore } from '../../../src/security/token-store.js';
import { generateSigningKeys, sha256, signData, verifyData } from '../../../src/security/signature.js';

describe('SecretStore (SG-005)', () => {
  let dir: string;
  let path: string;
  const key = randomBytes(32);

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'uas-secrets-'));
    path = join(dir, 'secrets.json');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('encrypts at rest: the file never holds the value, and is mode 0600', () => {
    const store = new SecretStore({ path, key });
    store.set('GITHUB_TOKEN', 'ghp_super_secret_value_123');
    const raw = readFileSync(path, 'utf8');
    expect(raw).not.toContain('ghp_super_secret_value_123');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(store.get('GITHUB_TOKEN', { scopes: ['user'] })).toBe('ghp_super_secret_value_123');
    // A different key cannot read it.
    const other = new SecretStore({ path, key: randomBytes(32) });
    expect(() => other.get('GITHUB_TOKEN', { scopes: ['user'] })).toThrow();
  });

  it('binds each value to its name: a swapped ciphertext fails to decrypt', () => {
    const store = new SecretStore({ path, key });
    store.set('A', 'value-a');
    store.set('B', 'value-b');
    const file = JSON.parse(readFileSync(path, 'utf8'));
    file.secrets.A.versions[0] = { ...file.secrets.B.versions[0], version: 1 };
    writeFileSync(path, JSON.stringify(file));
    expect(() => store.get('A', { scopes: ['user'] })).toThrow();
  });

  it('enforces scope and audits access without the value', async () => {
    const audit = new AuditLog({ dir: join(dir, 'audit') });
    const store = new SecretStore({ path, key, audit });
    store.set('DB_PASSWORD', 'hunter2-db', { scope: 'project:/srv/app' });
    expect(() => store.get('DB_PASSWORD', { scopes: ['user'] })).toThrow(SecretsError);
    expect(store.get('DB_PASSWORD', { scopes: ['project:/srv/app'] })).toBe('hunter2-db');
    expect(store.get('DB_PASSWORD', { scopes: ['*'] })).toBe('hunter2-db');
    const actions = audit.all.map((e) => `${e.action}:${e.outcome}`);
    expect(actions).toEqual(['secret.set:ok', 'secret.access:denied', 'secret.access:ok', 'secret.access:ok']);
    expect(readFileSync(audit.path, 'utf8')).not.toContain('hunter2-db');
  });

  it('rotates: new version is current, the old one stays readable for rollback', () => {
    const store = new SecretStore({ path, key, keepVersions: 1 });
    store.set('API_KEY', 'v1');
    const info = store.rotate('API_KEY', 'v2');
    expect(info.version).toBe(2);
    expect(store.get('API_KEY', { scopes: ['user'] })).toBe('v2');
    expect(store.get('API_KEY', { scopes: ['user'], version: 1 })).toBe('v1');
    store.rotate('API_KEY', 'v3');
    expect(store.get('API_KEY', { scopes: ['user'], version: 1 })).toBeUndefined(); // pruned (keep 1 old)
    expect(store.list()[0]).toMatchObject({ name: 'API_KEY', version: 3, versions: 2 });
    expect(() => store.rotate('MISSING', 'x')).toThrow(SecretsError);
  });

  it('retention: expired secrets read as absent and are purged; stale ones are due for rotation', () => {
    let now = new Date('2026-01-01T00:00:00Z');
    const store = new SecretStore({ path, key, now: () => now });
    store.set('TEMP', 'x', { expiresAt: '2026-01-02T00:00:00Z' });
    store.set('KEEP', 'y');
    now = new Date('2026-03-01T00:00:00Z');
    expect(store.get('TEMP', { scopes: ['user'] })).toBeUndefined();
    expect(store.dueForRotation(30).sort()).toEqual(['KEEP', 'TEMP']);
    expect(store.purgeExpired()).toEqual(['TEMP']);
    expect(store.list().map((s) => s.name)).toEqual(['KEEP']);
  });

  it('exports encrypted with a passphrase and imports into another store; delete removes it', () => {
    const store = new SecretStore({ path, key });
    store.set('ONE', 'first-secret', { scope: 'workspace:w1' });
    expect(() => store.exportBundle('short')).toThrow(SecretsError);
    const bundle = store.exportBundle('correct horse battery');
    expect(bundle).not.toContain('first-secret');
    const target = new SecretStore({ path: join(dir, 'other.json'), key: randomBytes(32) });
    expect(() => target.importBundle(bundle, 'wrong passphrase!!')).toThrow(/Wrong passphrase/);
    expect(target.importBundle(bundle, 'correct horse battery')).toBe(1);
    expect(target.get('ONE', { scopes: ['workspace:w1'] })).toBe('first-secret');
    expect(store.delete('ONE')).toBe(true);
    expect(store.get('ONE', { scopes: ['*'] })).toBeUndefined();
    expect(readFileSync(path, 'utf8')).not.toContain('ONE');
  });

  it('master key: env, then keychain, then a 0600 key file', async () => {
    const env = { UAS_SECRETS_KEY: key.toString('base64') };
    expect((await loadMasterKey({ homeDir: dir, env })).equals(key)).toBe(true);
    const keychain = new MemoryTokenStore();
    const fromChain = await loadMasterKey({ homeDir: dir, env: {}, keychain });
    expect((await loadMasterKey({ homeDir: dir, env: {}, keychain })).equals(fromChain)).toBe(true);
    const broken = {
      get: () => Promise.reject(new Error('no keychain')),
      set: () => Promise.resolve(),
      delete: () => Promise.resolve(),
    };
    const fromFile = await loadMasterKey({ homeDir: dir, env: {}, keychain: broken });
    expect(fromFile.length).toBe(32);
    expect(statSync(join(dir, 'secrets.key')).mode & 0o777).toBe(0o600);
    expect((await loadMasterKey({ homeDir: dir, env: {} })).equals(fromFile)).toBe(true);
  });

  it('holds IN-015 sign-in tokens when there is no OS keychain', async () => {
    const tokens = new SecretTokenStore(new SecretStore({ path, key }));
    await tokens.set('plan', { accessToken: 'at-1', refreshToken: 'rt-1' });
    expect(await tokens.get('plan')).toEqual({ accessToken: 'at-1', refreshToken: 'rt-1' });
    expect(readFileSync(path, 'utf8')).not.toContain('rt-1');
    await tokens.delete('plan');
    expect(await tokens.get('plan')).toBeUndefined();
  });
});

describe('Ed25519 signatures', () => {
  it('verifies the signer and rejects tampering or the wrong key', () => {
    const keys = generateSigningKeys();
    const sig = signData('policy v1', keys.privateKey);
    expect(verifyData('policy v1', sig, keys.publicKey)).toBe(true);
    expect(verifyData('policy v2', sig, keys.publicKey)).toBe(false);
    expect(verifyData('policy v1', sig, generateSigningKeys().publicKey)).toBe(false);
    expect(verifyData('policy v1', 'not-base64!', 'not a key')).toBe(false);
    expect(sha256('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('AuditLog.subscribe', () => {
  it('delivers new entries; a throwing listener does not break recording', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'uas-audit-sub-'));
    try {
      const log = new AuditLog({ dir });
      const seen: string[] = [];
      log.subscribe(() => {
        throw new Error('bad listener');
      });
      const stop = log.subscribe((e) => seen.push(e.action));
      log.record({ action: 'a' });
      stop();
      log.record({ action: 'b' });
      expect(seen).toEqual(['a']);
      expect(log.size).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
