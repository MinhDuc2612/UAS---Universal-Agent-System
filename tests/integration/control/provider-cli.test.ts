import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCli, type CliContext } from '../../../src/control/cli/index.js';
import { loadConfig } from '../../../src/infrastructure/config/index.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('provider CLI and doctor migration', () => {
  it('turns providers on/off and moves old keys without enabling anything', async () => {
    const root = mkdtempSync(join(tmpdir(), 'uas-provider-cli-'));
    dirs.push(root);
    const globalDir = join(root, 'global');
    mkdirSync(globalDir);
    writeFileSync(
      join(globalDir, 'config.json'),
      JSON.stringify({ providers: { nim: { baseUrl: 'https://example.test/v1', apiKey: 'legacy-secret' } } })
    );
    const out: string[] = [];
    const ctx: CliContext = {
      cwd: root,
      globalDir,
      config: loadConfig({ cwd: root, globalDir, env: {} }),
      out: (line) => out.push(line),
      err: (line) => out.push(line),
    };
    const cli = createCli();
    expect(await cli.execute('provider', ['on', 'ollama'], ctx)).toBe(0);
    expect(await cli.execute('provider', ['off', 'ollama'], ctx)).toBe(0);
    expect(await cli.execute('provider', ['list'], ctx)).toBe(0);
    expect(out.join('\n')).toContain('ollama');
    expect(out).toContain('openrouter:');
    expect(out.some((line) => /^\s+ollama\s+off\s+local\s/.test(line))).toBe(true);
    expect(await cli.execute('doctor', ['--fix'], ctx)).not.toBe(0); // no provider is enabled yet
    const saved = JSON.parse(readFileSync(join(globalDir, 'config.json'), 'utf8')) as {
      providers: Record<string, { enabled?: boolean; apiKey?: string }>;
    };
    expect(saved.providers['nim']?.apiKey).toBeUndefined();
    expect(saved.providers['nim']?.enabled).toBeUndefined();
    expect(readFileSync(join(globalDir, '.env'), 'utf8')).toContain('UAS_NIM_API_KEY=legacy-secret');
  });
});
