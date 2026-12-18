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
  it('lists every provider and plan off with locked-plan notes', async () => {
    const rows = await providerRows(cfg({}), { env: {} });
    expect(rows.map((row) => row.id)).toEqual([
      'anthropic',
      'openai',
      'gemini',
      'ollama',
      'claude',
      'chatgpt',
      'gemini-plan',
      'copilot',
    ]);
    expect(rows.every((row) => !row.enabled)).toBe(true);
    expect(rows.find((row) => row.id === 'claude')).toMatchObject({ kind: 'plan', locked: true });
    expect(rows.find((row) => row.id === 'claude')?.note).toContain("Anthropic's terms do not allow");
    expect(rows.find((row) => row.id === 'ollama')).toMatchObject({ kind: 'local', credential: 'not-needed' });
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
