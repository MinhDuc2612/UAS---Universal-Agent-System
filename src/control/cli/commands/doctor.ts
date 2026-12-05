/**
 * UAS — `uas doctor` command (CC-001).
 *
 * Report system health: a list of pass/fail checks. Exits 0 when all checks
 * pass, 1 when any fail. Checks are local-first (no network): Node version,
 * config load, storage open, provider configuration, sandbox availability,
 * and memory vault access.
 */
import { createStorage } from '../../../runtime/storage/index.js';
import { buildProviderRouter, resolveHomeDir } from '../../../runtime/factory.js';
import { Sandbox } from '../../../security/sandbox.js';
import { MemoryVault } from '../../../runtime/memory/vault.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';
import { dirname, join } from 'node:path';
import { mkdir } from 'node:fs/promises';

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export const doctorCommand: Command = {
  name: 'doctor',
  description: 'report system health',
  usage: 'uas doctor',
  async run(_args: ParsedArgs, ctx: CliContext): Promise<number> {
    const checks: Check[] = [];
    const cwd = ctx.cwd;

    // 1. Node version (>= 22 required).
    const major = Number(process.versions.node.split('.')[0]);
    checks.push({
      name: 'node version',
      ok: major >= 22,
      detail: `v${process.versions.node} (need >= 22)`,
    });

    // 2. Config: the CLI entry point already loaded and validated it (an
    // invalid config stops `uas` before any command runs).
    const config = ctx.config;
    checks.push({ name: 'config', ok: true, detail: 'loaded' });

    // 3. Storage open.
    let storage: ReturnType<typeof createStorage> | undefined;
    try {
      const backend = config.storage.backend;
      const path = config.storage.path ?? join(resolveHomeDir(config), 'uas-doctor.sqlite');
      if (backend === 'sqlite') await mkdir(dirname(path), { recursive: true });
      storage = createStorage({
        backend,
        ...(backend === 'sqlite' ? { sqlitePath: path } : {}),
      });
      checks.push({ name: 'storage', ok: true, detail: storage.name });
    } catch (err) {
      checks.push({ name: 'storage', ok: false, detail: String(err) });
    }

    // 4. Providers: exactly what the real router registers (no network call).
    // Local Ollama is always registered, so this never fails on its own.
    const providerIds = buildProviderRouter(config).providerIds;
    checks.push({
      name: 'providers',
      ok: true,
      detail:
        `${providerIds.join(', ')} · ` +
        (config.defaultModel !== undefined
          ? `default model ${config.defaultModel}`
          : 'no defaultModel (pass --model, or set it in ~/.uas/config.json)'),
    });

    // 5. Sandbox availability (informational). No isolation backend is the
    // local-first default — file tools still work and bash is default-deny —
    // so its absence is a valid state, not a fault. The detail conveys it.
    const sandbox = new Sandbox({ root: cwd });
    checks.push({
      name: 'sandbox',
      ok: true,
      detail: sandbox.isAvailable()
        ? `backend: ${sandbox.backendName}`
        : 'default-deny (no isolation backend; file tools still work)',
    });

    // 6. Memory vault access.
    try {
      const vault = new MemoryVault({
        rootDir: join(resolveHomeDir(config), 'memory'),
        storage: storage ?? createStorage({ backend: 'memory' }),
      });
      vault.list();
      checks.push({ name: 'memory vault', ok: true, detail: 'accessible' });
    } catch (err) {
      checks.push({ name: 'memory vault', ok: false, detail: String(err) });
    }

    storage?.close();

    let allOk = true;
    for (const check of checks) {
      const mark = check.ok ? '✓' : '✗';
      ctx.out(`${mark} ${check.name}: ${check.detail}`);
      if (!check.ok) allOk = false;
    }
    ctx.out('');
    ctx.out(allOk ? 'All checks passed.' : 'Some checks failed.');
    return allOk ? 0 : 1;
  },
};
