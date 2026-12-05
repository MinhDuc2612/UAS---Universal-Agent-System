/**
 * M7 parity helper: import the real ECC checkout at `reference/ECC`.
 *
 * The audit snapshot counts are asserted as a **snapshot**, not a parity
 * claim (per the M7 spec): they pin the import to the audited commit
 * `4adeee67…`. If ECC drifts, the snapshot test fails loudly rather than
 * silently changing what "all 7 kinds" means.
 */
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createEccAdapter } from '../../src/ecosystem/adapters/ecc.js';
import { importCapabilities, type ImportResult } from '../../src/ecosystem/importer.js';
import { CapabilityRegistry } from '../../src/ecosystem/registry.js';

const here = dirname(fileURLToPath(import.meta.url));
export const ECC_ROOT = join(here, '..', '..', 'reference', 'ECC');

/** Audit snapshot @ commit 4adeee67 (2026-11-19). */
export const SNAPSHOT_COUNTS = {
  agent: 72,
  command: 99,
  skill: 328,
  rule: 23,
  hook: 8,
  workflow: 1,
  context: 3,
} as const;

export const AUDIT_COMMIT = '4adeee6732a12d1540f49a4d50a38ce8c97f9a53';

let cached: ImportResult | undefined;

/** Import the full ECC source once per test process. */
export async function importEcc(): Promise<ImportResult> {
  if (cached === undefined) {
    const adapter = createEccAdapter({ sourceVersion: AUDIT_COMMIT, importedBy: 'uas-parity' });
    const registry = new CapabilityRegistry();
    cached = await importCapabilities(adapter, registry, ECC_ROOT);
  }
  return cached;
}
