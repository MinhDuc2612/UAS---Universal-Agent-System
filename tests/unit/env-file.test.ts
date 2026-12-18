import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  loadEnvFile,
  loadedFromEnvFile,
  parseEnvFile,
  writeEnvValue,
} from '../../src/infrastructure/config/env-file.js';

const dirs: string[] = [];
const tmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'uas-envfile-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  loadedFromEnvFile.clear();
});

describe('provider environment file', () => {
  it('parses values and skips comments, blanks and bad names', () => {
    const vars = parseEnvFile('# keys\nA_KEY=one\n\nB="two words"\nC=\'x\'\n1BAD=no\nnot a line\nD==eq\n');
    expect([...vars]).toEqual([
      ['A_KEY', 'one'],
      ['B', 'two words'],
      ['C', 'x'],
      ['D', '=eq'],
    ]);
  });

  it('loads into env, but the shell wins', () => {
    const path = join(tmp(), '.env');
    writeFileSync(path, 'FROM_FILE=file\nIN_SHELL=file\n', { mode: 0o600 });
    const env: Record<string, string | undefined> = { IN_SHELL: 'shell' };
    expect(loadEnvFile(path, env)).toEqual([]);
    expect(env).toEqual({ IN_SHELL: 'shell', FROM_FILE: 'file' });
    expect([...loadedFromEnvFile]).toEqual(['FROM_FILE']);
  });

  it('warns when other users can read the file', () => {
    const path = join(tmp(), '.env');
    writeFileSync(path, 'A=1\n');
    chmodSync(path, 0o644);
    expect(loadEnvFile(path, {})[0]).toContain('chmod 600');
  });

  it('writes, replaces and removes values atomically with mode 0600', () => {
    const path = join(tmp(), 'sub', '.env');
    writeEnvValue(path, 'A_KEY', 'one');
    writeEnvValue(path, 'B_KEY', 'two');
    writeEnvValue(path, 'A_KEY', 'uno');
    expect(readFileSync(path, 'utf8')).toBe('A_KEY=uno\nB_KEY=two\n');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    writeEnvValue(path, 'A_KEY', undefined);
    expect(readFileSync(path, 'utf8')).toBe('B_KEY=two\n');
  });

  it('refuses a bad name or a value with a line break', () => {
    const path = join(tmp(), '.env');
    expect(() => writeEnvValue(path, 'BAD-NAME', 'x')).toThrow('Invalid variable name');
    expect(() => writeEnvValue(path, 'OK', 'a\nEVIL=1')).toThrow('line break');
  });
});
