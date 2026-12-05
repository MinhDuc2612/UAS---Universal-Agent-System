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
import { buildProviderRouter, resolveHomeDir } from './factory.js';
import { MemoryVault } from './memory/vault.js';
import { createStorage } from './storage/index.js';

export interface DoctorCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export async function runDoctorChecks(config: UasConfig, cwd: string): Promise<DoctorCheck[]> {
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
