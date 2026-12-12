/**
 * CC-010 developer tools: `uas schema` (JSON Schema from the zod schemas)
 * and `uas new` (a plugin / capability source that works as created).
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCli } from '../../../src/control/cli/index.js';
import { InheritedContent } from '../../../src/ecosystem/inherited.js';
import { unknownKeywords, validateJson } from '../../../src/ecosystem/json-schema.js';
import { CapabilityStore } from '../../../src/ecosystem/lifecycle.js';
import { CapabilityRegistry } from '../../../src/ecosystem/registry.js';
import { HooksEngine } from '../../../src/infrastructure/hooks/index.js';
import { UasConfigSchema } from '../../../src/infrastructure/config/index.js';
import { PluginHost } from '../../../src/interop/plugins/index.js';

let tmp: string;
beforeEach(() => void (tmp = mkdtempSync(join(tmpdir(), 'uas-devtools-'))));
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

async function uas(command: string, ...argv: string[]): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const out = (line: string): void => void lines.push(line);
  const ctx = { cwd: tmp, config: UasConfigSchema.parse({}), out, err: out };
  return { code: await createCli().execute(command, argv, ctx), text: lines.join('\n') };
}

describe('uas schema (CC-010)', () => {
  it('prints a draft-07 schema that accepts a good file and rejects a bad one', async () => {
    const { code, text } = await uas('schema', 'config');
    expect(code).toBe(0);
    const schema = JSON.parse(text) as Record<string, unknown>;
    expect(schema['$schema']).toBe('http://json-schema.org/draft-07/schema#');
    expect(unknownKeywords(schema)).toEqual([]);
    expect(validateJson(schema, { defaultModel: 'llama3', plugins: { enabled: ['hello'] } })).toEqual([]);
    expect(validateJson(schema, { plugins: { enabled: 'hello' } })).not.toEqual([]);
  });

  it('has a schema for each file a person writes; any other name is a usage error', async () => {
    for (const name of ['plugin', 'agent', 'workflow']) {
      const { code, text } = await uas('schema', name);
      expect(code).toBe(0);
      expect(unknownKeywords(JSON.parse(text) as Record<string, unknown>)).toEqual([]);
    }
    expect((await uas('schema', 'nope')).code).toBe(2);
  });
});

describe('uas new (CC-010)', () => {
  it('a new plugin loads as created: its skill is registered and its hook blocks .env writes', async () => {
    expect((await uas('new', 'plugin', 'hello', '--dir', 'plugins')).code).toBe(0);
    const manifest = JSON.parse(readFileSync(join(tmp, 'plugins', 'hello', 'uas-plugin.json'), 'utf8')) as unknown;
    const pluginSchema = JSON.parse((await uas('schema', 'plugin')).text) as Record<string, unknown>;
    expect(validateJson(pluginSchema, manifest)).toEqual([]);

    const hooks = new HooksEngine();
    const registry = new CapabilityRegistry();
    const host = new PluginHost({
      dirs: [join(tmp, 'plugins')],
      enabled: ['hello'],
      uasVersion: '0.1.0',
      hooks,
      registry,
      cwd: tmp,
      log: () => undefined,
    });
    const [status] = await host.load();
    expect(status).toMatchObject({ id: 'hello', state: 'loaded', hooks: 1 });
    expect(new InheritedContent(registry).has('skill', 'hello:hello')).toBe(true);

    const blocked = await hooks.emit('PreToolUse', { tool: 'write', input: { path: 'app/.env' } });
    expect(blocked.blocked).toMatch(/read-only/);
    expect((await hooks.emit('PreToolUse', { tool: 'write', input: { path: 'app/main.ts' } })).aborted).toBe(false);

    const again = await uas('new', 'plugin', 'hello', '--dir', 'plugins');
    expect(again).toMatchObject({ code: 1, text: expect.stringMatching(/exists already/) });
    expect((await uas('new', 'plugin', 'ecc')).text).toMatch(/reserved/);
  });

  it('a new source installs and its skill can be used', async () => {
    const { code, text } = await uas('new', 'source', 'team');
    expect(code).toBe(0);
    expect(text).toContain(`uas capability install team ${join(tmp, 'team')}`);
    const store = new CapabilityStore({ homeDir: join(tmp, 'home'), uasVersion: '0.1.0' });
    expect(await store.install('team', join(tmp, 'team'))).toMatchObject({ state: 'installed' });
    const registry = new CapabilityRegistry();
    await store.load(registry);
    expect(new InheritedContent(registry).has('skill', 'team:hello')).toBe(true);

    expect((await uas('new', 'source', 'Bad Name')).code).toBe(1);
    expect((await uas('new', 'thing', 'x')).code).toBe(2);
  });
});
