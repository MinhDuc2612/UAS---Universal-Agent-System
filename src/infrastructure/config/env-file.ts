/**
 * UAS — `~/.uas/.env`: provider API keys saved from Settings (Phase 7d).
 * A variable already set in the shell wins. Writes are atomic and mode 0600.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Names whose value came from the file rather than the shell. */
export const loadedFromEnvFile = new Set<string>();

/** `NAME=value` lines; comments, blanks and invalid names are ignored. */
export function parseEnvFile(text: string): Map<string, string> {
  const vars = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const name = line.slice(0, eq).trim();
    if (!NAME.test(name)) continue;
    let value = line.slice(eq + 1).trim();
    const quote = value[0];
    if (value.length >= 2 && (quote === '"' || quote === "'") && value.endsWith(quote)) {
      value = value.slice(1, -1);
    }
    vars.set(name, value);
  }
  return vars;
}

/** Load variables without overriding the shell. Returns permission warnings. */
export function loadEnvFile(path: string, env: Record<string, string | undefined> = process.env): string[] {
  if (!existsSync(path)) return [];
  const warnings: string[] = [];
  if (process.platform !== 'win32' && (statSync(path).mode & 0o077) !== 0) {
    warnings.push(`${path} can be read by other users. Run: chmod 600 ${path}`);
  }
  for (const [name, value] of parseEnvFile(readFileSync(path, 'utf8'))) {
    if (env[name] !== undefined) continue;
    env[name] = value;
    loadedFromEnvFile.add(name);
  }
  return warnings;
}

/** Set or remove one variable, atomically, with mode 0600. */
export function writeEnvValue(path: string, name: string, value: string | undefined): void {
  if (!NAME.test(name)) throw new Error(`Invalid variable name "${name}"`);
  if (value !== undefined && /[\r\n]/.test(value)) throw new Error('A key cannot contain a line break');
  const vars = existsSync(path) ? parseEnvFile(readFileSync(path, 'utf8')) : new Map<string, string>();
  if (value === undefined) {
    vars.delete(name);
    loadedFromEnvFile.delete(name);
  } else {
    vars.set(name, value);
    if (process.env[name] === undefined) loadedFromEnvFile.add(name);
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const body = [...vars].map(([key, item]) => `${key}=${item}`).join('\n');
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, body === '' ? '' : `${body}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/** Spec D2 (keychain copy): save a sign-in key in the keychain, then drop that variable from `path`. True if it was removed. */
export async function saveKeyToKeychain(
  store: { set(id: string, tokens: { accessToken: string }): Promise<void> },
  id: string,
  key: string,
  path: string,
  name: string
): Promise<boolean> {
  await store.set(id, { accessToken: key });
  if (!existsSync(path) || !parseEnvFile(readFileSync(path, 'utf8')).has(name)) return false;
  writeEnvValue(path, name, undefined);
  return true;
}
