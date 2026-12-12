/**
 * ECC parity — Integrations (AURA), MCP configs and Plugins rows (EC-003, IP-003).
 * Reads the real ECC checkout (`reference/ECC`, audit commit).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createCli } from '../../src/control/cli/index.js';
import { ECC_HOOK_PROFILES, eccManifest } from '../../src/ecosystem/adapters/ecc.js';
import { AURA_URL, AURA_VERDICTS, auraVerdict, trustGate } from '../../src/ecosystem/aura.js';
import { mcpCatalog } from '../../src/ecosystem/ecc-data.js';
import { UasConfigSchema, loadConfig } from '../../src/infrastructure/config/index.js';
import { ECC_ROOT } from './ecc-import.js';

describe('ECC MCP catalog (mcp-configs/mcp-servers.json)', () => {
  const catalog = mcpCatalog(ECC_ROOT);
  const raw = JSON.parse(readFileSync(join(ECC_ROOT, 'mcp-configs/mcp-servers.json'), 'utf8')) as {
    mcpServers: Record<string, { type?: string; url?: string }>;
  };

  it('reads every server, local and web', () => {
    expect(catalog.map((c) => c.name)).toEqual(Object.keys(raw.mcpServers));
    expect(catalog).toHaveLength(37);
    expect(catalog.filter((c) => 'url' in c.server)).toHaveLength(
      Object.values(raw.mcpServers).filter((s) => s.url !== undefined).length
    );
  });

  it('every server, once its values are given, is valid UAS config', () => {
    for (const c of catalog) {
      const filled = Object.fromEntries(c.needs.map((k) => [k, { secret: `mcp.${c.name}.x` }]));
      const entry =
        'url' in c.server
          ? { url: c.server.url, headers: { ...c.server.headers, ...filled } }
          : { command: c.server.command, args: c.server.args, env: { ...c.server.env, ...filled } };
      // devfleet is a localhost http URL: UAS allows plain http only for local hosts.
      expect(() => UasConfigSchema.parse({ mcp: { servers: { [c.name]: entry } } }), c.name).not.toThrow();
    }
  });

  it('finds the values the user must give (placeholders)', () => {
    const by = new Map(catalog.map((c) => [c.name, c]));
    expect(by.get('github')?.needs).toEqual(['GITHUB_PERSONAL_ACCESS_TOKEN']);
    expect(by.get('arcmira')?.needs).toEqual(['Authorization']);
    expect(by.get('filesystem')?.placeholderArgs).toEqual(['/path/to/your/projects']);
    expect(by.get('context7')?.needs).toEqual([]);
  });
});

describe("ECC's own plugin manifests", () => {
  it('reads name, version and the hook defaults', () => {
    expect(eccManifest(ECC_ROOT)).toEqual({
      name: 'ecc',
      version: '2.2.3',
      hooksEnabled: true,
      hookProfile: 'standard',
    });
    expect(ECC_HOOK_PROFILES).toContain(eccManifest(ECC_ROOT)?.hookProfile);
  });

  it('both manifests name the same plugin and version', () => {
    const other = JSON.parse(readFileSync(join(ECC_ROOT, 'plugins/ecc/plugin.json'), 'utf8')) as {
      name: string;
      version: string;
    };
    expect({ name: other.name, version: other.version }).toEqual({ name: 'ecc', version: '2.2.3' });
  });
});

describe('ECC AURA trust check (integrations/aura)', () => {
  const adapter = readFileSync(join(ECC_ROOT, 'integrations/aura/adapter.py'), 'utf8');
  const reply =
    (status: number, body: string, seen: string[] = []): typeof fetch =>
    (input) => {
      seen.push(String(input));
      return Promise.resolve(new Response(body, { status }));
    };

  it('same endpoint and verdicts as ECC', () => {
    expect(adapter).toContain(`DEFAULT_BASE_URL = "${AURA_URL}"`);
    expect(adapter).toContain(`VERDICTS = (${AURA_VERDICTS.map((v) => `"${v}"`).join(', ')})`);
  });

  it('reads a verdict; the gate passes trusted/caution only', async () => {
    const seen: string[] = [];
    const v = await auraVerdict('did:aura:z6Mk a', {
      fetch: reply(200, '{"verdict":"trusted","reason":"long record","score":0.91,"did":"did:other"}', seen),
    });
    expect(seen).toEqual([`${AURA_URL}/check?did=did%3Aaura%3Az6Mk+a`]);
    expect(v).toEqual({
      did: 'did:aura:z6Mk a',
      verdict: 'trusted',
      reason: 'long record',
      score: 0.91,
      reachable: true,
    });
    expect(trustGate(v)).toBe(true);
    const risky = await auraVerdict('did:x', { fetch: reply(200, '{"verdict":"high_risk"}') });
    expect(trustGate(risky)).toBe(false);
    expect(trustGate(risky, ['high_risk'])).toBe(true);
    expect((await auraVerdict('did:x', { fetch: reply(200, '{"verdict":"great"}') })).verdict).toBe('unknown');
  });

  it('failures give unknown; fail-open excuses only an unreachable AURA', async () => {
    const down = await auraVerdict('did:x', { fetch: () => Promise.reject(new Error('ECONNREFUSED')) });
    expect(down).toMatchObject({ verdict: 'unknown', reachable: false, reason: 'AURA unreachable: ECONNREFUSED' });
    expect(trustGate(down)).toBe(false);
    expect(trustGate(down, undefined, true)).toBe(true);
    for (const [status, body, reason] of [
      [500, '{}', 'AURA returned HTTP 500'],
      [200, 'nope', 'AURA returned non-JSON'],
      [200, '[1]', 'AURA returned an unexpected shape'],
    ] as const) {
      const v = await auraVerdict('did:x', { fetch: reply(status, body) });
      expect(v).toMatchObject({ verdict: 'unknown', reachable: true, reason });
      expect(trustGate(v, undefined, true)).toBe(false);
    }
    await expect(auraVerdict('alice')).rejects.toThrow(/Not a DID/);
    await expect(auraVerdict('did:x', { baseUrl: 'http://aura.local' })).rejects.toThrow(/https/);
  });

  it('uas ecc trust refuses bad input before any network call', async () => {
    const run = async (...argv: string[]) => {
      const lines: string[] = [];
      const log = (l: string) => void lines.push(l);
      const code = await createCli().execute('ecc', ['trust', ...argv], {
        cwd: ECC_ROOT,
        config: loadConfig({ cwd: ECC_ROOT }),
        out: log,
        err: log,
      });
      return { code, text: lines.join('\n') };
    };
    expect((await run()).code).toBe(2);
    expect(await run('alice')).toMatchObject({ code: 2, text: expect.stringContaining('Not a DID') });
    expect(await run('did:x', '--url', 'http://aura.local')).toMatchObject({ code: 2 });
  });
});
