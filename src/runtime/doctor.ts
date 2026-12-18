/**
 * UAS — health checks (CC-001 `uas doctor`, CC-002 Doctor card).
 *
 * Local-first: no model call. Node version, config, storage, providers,
 * sandbox, memory vault, and the detected GPU.
 */
import { dirname, join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import type { UasConfig } from '../infrastructure/config/index.js';
import { detectHardware } from '../infrastructure/resource-cost/hardware.js';
import { Sandbox } from '../security/sandbox.js';
import { buildProviderRouter, providerEndpoint, resolveHomeDir } from './factory.js';
import { isProviderOn, savedProviders } from './provider-switches.js';
import { MemoryVault } from './memory/vault.js';
import { createStorage } from './storage/index.js';

export interface DoctorCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export async function runDoctorChecks(
  config: UasConfig,
  cwd: string,
  options: { globalDir?: string } = {}
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];

  // 1. Node version (>= 22 required).
  const major = Number(process.versions.node.split('.')[0]);
  checks.push({ name: 'node version', ok: major >= 22, detail: `v${process.versions.node} (need >= 22)` });

  // 2. Config: the caller already loaded and validated it.
  checks.push({ name: 'config', ok: true, detail: 'loaded' });

  // 3. Storage open.
  let storage: ReturnType<typeof createStorage> | undefined;
  try {
    const backend = config.storage.backend;
    const path = config.storage.path ?? join(resolveHomeDir(config), 'uas-doctor.sqlite');
    if (backend === 'sqlite') await mkdir(dirname(path), { recursive: true });
    storage = createStorage({ backend, ...(backend === 'sqlite' ? { sqlitePath: path } : {}) });
    checks.push({ name: 'storage', ok: true, detail: storage.name });
  } catch (err) {
    checks.push({ name: 'storage', ok: false, detail: String(err) });
  }

  // 4. Providers: exactly what the real router registers, plus legacy config warnings.
  const providerIds = buildProviderRouter(config).providerIds;
  checks.push({
    name: 'providers',
    ok: providerIds.length > 0,
    detail:
      `${providerIds.length === 0 ? 'No provider is on. Open Settings or run: uas provider on <name>' : providerIds.join(', ')} · ` +
      (config.defaultModel !== undefined
        ? `default model ${config.defaultModel}`
        : 'no defaultModel (pass --model, or set it in ~/.uas/config.json)'),
  });
  const globalDir = options.globalDir ?? resolveHomeDir(config);
  const saved = savedProviders(globalDir);
  const legacyKeys = Object.keys(saved).filter((id) => typeof saved[id]?.['apiKey'] === 'string');
  if (legacyKeys.length > 0) {
    checks.push({
      name: 'provider keys',
      ok: false,
      detail: `Move keys out of config.json: uas doctor --fix (${legacyKeys.join(', ')})`,
    });
  }
  const noSwitch = Object.keys(saved).filter((id) => saved[id]?.['enabled'] === undefined);
  if (noSwitch.length > 0) {
    checks.push({
      name: 'provider switches',
      ok: false,
      detail: `Off until explicitly enabled: ${noSwitch.join(', ')}. Run: uas provider on <name>`,
    });
  }
  if (!isProviderOn(config, 'ollama')) {
    const endpoint = providerEndpoint(config, 'ollama');
    try {
      const res = await fetch(`${endpoint}/api/tags`, { signal: AbortSignal.timeout(750) });
      if (res.ok)
        checks.push({
          name: 'Ollama',
          ok: false,
          detail: 'Ollama is reachable but off. Turn it on: uas provider on ollama',
        });
      await res.body?.cancel().catch(() => {});
    } catch {
      // An unreachable Ollama needs no extra warning.
    }
  }

  // 5. Sandbox (informational): no isolation backend is the local-first
  // default — file tools still work and bash is default-deny.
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

  // 7. GPU (informational): no GPU is a valid setup, models then run on the CPU.
  const hw = await detectHardware();
  checks.push({
    name: 'gpu',
    ok: true,
    detail:
      hw.gpus.length === 0
        ? 'none detected (models run on the CPU)'
        : `${hw.gpus.map((g) => g.name).join(', ')} · ${hw.memory.kind} memory`,
  });

  return checks;
}
