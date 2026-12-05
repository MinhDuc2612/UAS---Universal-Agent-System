/**
 * UAS — `uas doctor` command (CC-001).
 *
 * Report system health: a list of pass/fail checks. Exits 0 when all checks
 * pass, 1 when any fail. Checks are local-first (no network): Node version,
 * config load, storage open, provider configuration, sandbox availability,
 * and memory vault access.
 */
import { createStorage } from '../../../runtime/storage/index.js';
import { loadConfig } from '../../../infrastructure/config/index.js';
import { Sandbox } from '../../../security/sandbox.js';
import { MemoryVault } from '../../../runtime/memory/vault.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { mkdir } from 'node:fs/promises';

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

function resolveHomeDir(homeDir: string): string {
  if (homeDir === '~/.uas' || homeDir.startsWith('~')) return join(homedir(), homeDir.slice(1));
  return homeDir;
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

    // 2. Config load.
    let config;
    try {
      config = loadConfig({ cwd });
      checks.push({ name: 'config', ok: true, detail: 'loaded' });
    } catch (err) {
      config = undefined;
      checks.push({ name: 'config', ok: false, detail: String(err) });
    }

    // 3. Storage open.
    let storage: ReturnType<typeof createStorage> | undefined;
    try {
      const homeDir = config?.homeDir ?? '~/.uas';
      const backend = config?.storage.backend ?? 'sqlite';
      const path =
        config?.storage.path !== undefined ? config.storage.path : join(resolveHomeDir(homeDir), 'uas-doctor.sqlite');
      if (backend === 'sqlite') await mkdir(dirname(path), { recursive: true });
      storage = createStorage({
        backend,
        ...(backend === 'sqlite' ? { sqlitePath: path } : {}),
      });
      checks.push({ name: 'storage', ok: true, detail: storage.name });
    } catch (err) {
      checks.push({ name: 'storage', ok: false, detail: String(err) });
    }

    // 4. Providers configured.
    const providers = Object.keys(config?.providers ?? {});
    const hasEnvKey = Boolean(process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY);
    checks.push({
      name: 'providers',
      ok: providers.length > 0 || hasEnvKey,
      detail:
        providers.length > 0
          ? providers.join(', ')
          : hasEnvKey
            ? 'env API key present'
            : 'none configured (add a provider to config or set an API key)',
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
      const homeDir = config?.homeDir ?? '~/.uas';
      const vault = new MemoryVault({
        rootDir: join(resolveHomeDir(homeDir), 'memory'),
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
