import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import { loadedFromEnvFile } from '../../src/infrastructure/config/env-file.js';
import { checkKey, moveConfigKeysToEnv, providerRows } from '../../src/runtime/provider-settings.js';

const cfg = (raw: Record<string, unknown>) => UasConfigSchema.parse(raw);
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  loadedFromEnvFile.clear();
});

describe('provider settings rows', () => {
  it('groups every way by company, all off, with locked-plan notes', async () => {
    const rows = await providerRows(cfg({}), { env: {} });
    expect(rows.map((row) => [row.group, row.id, row.way])).toEqual([
      ['anthropic', 'anthropic', 'key'],
      ['anthropic', 'claude', 'plan'],
      ['openai', 'openai', 'key'],
      ['openai', 'chatgpt', 'plan'],
      ['google', 'gemini', 'key'],
      ['google', 'gemini-plan', 'plan'],
      ['github', 'copilot', 'plan'],
      ['openrouter', 'openrouter', 'key-sign-in'],
      ['ollama', 'ollama', 'local'],
    ]);
    expect(rows.every((row) => !row.enabled)).toBe(true);
    expect(rows.find((row) => row.id === 'claude')).toMatchObject({ kind: 'plan', locked: true });
    expect(rows.find((row) => row.id === 'claude')?.note).toContain("Anthropic's terms do not allow");
    expect(rows.find((row) => row.id === 'chatgpt')).toMatchObject({ locked: false });
    expect(rows.find((row) => row.id === 'ollama')).toMatchObject({ kind: 'local', credential: 'not-needed' });
  });

  it('OpenRouter: a key from sign-in shows as keychain; with no key the note names both ways', async () => {
    const on = cfg({ providers: { openrouter: { enabled: true } } });
    const none = (await providerRows(on, { env: {} })).find((row) => row.id === 'openrouter');
    expect(none).toMatchObject({ credential: 'none', keyEnv: 'OPENROUTER_API_KEY' });
    expect(none?.note).toContain('uas auth login openrouter');

    const keychain = (await providerRows(on, { env: {}, signedIn: async (id) => id === 'openrouter' })).find(
      (row) => row.id === 'openrouter'
    );
    expect(keychain).toMatchObject({ credential: 'keychain' });
    expect(keychain?.note).toBeUndefined();

    const shell = await providerRows(on, { env: { OPENROUTER_API_KEY: 'sk-or-shell' }, signedIn: async () => true });
    expect(shell.find((row) => row.id === 'openrouter')).toMatchObject({ credential: 'shell' });
    expect(JSON.stringify(shell)).not.toContain('sk-or-shell');
  });

  it('reports key source without exposing a key', async () => {
    loadedFromEnvFile.add('OPENAI_API_KEY');
    const rows = await providerRows(
      cfg({
        providers: {
          anthropic: { enabled: true },
          gemini: { enabled: true },
          nim: { name: 'UAS', enabled: true, baseUrl: 'https://example.test/v1' },
        },
      }),
      { env: { ANTHROPIC_API_KEY: 'secret-a', OPENAI_API_KEY: 'secret-o' } }
    );
    expect(rows.find((row) => row.id === 'anthropic')).toMatchObject({ credential: 'shell' });
    expect(rows.find((row) => row.id === 'openai')).toMatchObject({ credential: 'envFile' });
    expect(rows.find((row) => row.id === 'gemini')?.note).toContain('Needs a key');
    expect(rows.find((row) => row.id === 'nim')?.name).toBe('UAS');
    expect(JSON.stringify(rows)).not.toContain('secret-a');
    expect(JSON.stringify(rows)).not.toContain('secret-o');
  });
});

describe('provider key migration and checks', () => {
  it('moves legacy keys without overwriting a different env value', () => {
    const dir = mkdtempSync(join(tmpdir(), 'uas-provider-settings-'));
    dirs.push(dir);
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({ providers: { anthropic: { apiKey: 'sk-a', enabled: true }, openai: { apiKey: 'sk-o' } } })
    );
    writeFileSync(join(dir, '.env'), 'OPENAI_API_KEY=sk-other\n', { mode: 0o600 });
    expect(moveConfigKeysToEnv(dir, cfg({}))).toEqual({ moved: ['anthropic'], kept: ['openai'] });
    expect(readFileSync(join(dir, '.env'), 'utf8')).toContain('ANTHROPIC_API_KEY=sk-a');
    const saved = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
    expect(saved.providers.anthropic).toEqual({ enabled: true, apiKeyEnv: 'ANTHROPIC_API_KEY' });
    expect(saved.providers.openai).toEqual({ apiKey: 'sk-o' });
  });

  it('checks the model endpoint and redacts the key from errors', async () => {
    const good = await checkKey('custom', 'good', 'https://example.test/v1', async () => Response.json({ data: [] }));
    expect(good).toEqual({ works: true });
    const bad = await checkKey('custom', 'secret', 'https://example.test/v1', async () => {
      throw new Error('bad secret');
    });
    expect(bad).toEqual({ works: false, error: 'bad ***' });
  });
});
