/**
 * UAS — Capability importer (EC-003, EC-005, EC-006, EC-007).
 *
 * Orchestrates the import pipeline: discover (adapter) → validate (EC-006
 * scan, recorded in provenance) → license gate (EC-005) → register
 * (CapabilityRegistry) → sign (EC-007). Every imported capability carries
 * full provenance and a security scan; a capability that fails its scan or
 * has a blocked license is still registered (for audit) but is not
 * activatable — the activation gate (`assertActivatable`) enforces that.
 *
 * The importer never executes imported content; it only registers it.
 */
import type { CapabilityKind, UasId } from '../types/index.js';
import type { Capability, CapabilityAdapter } from './adapters/interface.js';
import { CapabilityRegistry } from './registry.js';
import { assertActivatable } from './validation.js';
import { signCapability, type CapabilitySignature } from './signing.js';

export interface ImportResult {
  /** Capabilities registered in the registry. */
  readonly imported: readonly Capability[];
  /** Capability ids that passed the scan + license gate (activatable). */
  readonly activatable: readonly UasId[];
  /** Capability ids registered but not activatable (failed scan / blocked license / quarantine). */
  readonly blocked: readonly UasId[];
  /** Signatures for the imported capabilities (EC-007). */
  readonly signatures: Readonly<Record<UasId, CapabilitySignature>>;
}

export interface ImportOptions {
  /** Capabilities to import. Defaults to all discovered by the adapter. */
  readonly capabilities?: readonly Capability[];
  /** Approve a restricted/unknown license for the whole import (EC-005). */
  readonly licenseApproved?: boolean;
  /** The source is not trusted, and why (EC-012): register everything, activate nothing. */
  readonly quarantine?: string;
}

/**
 * Import capabilities from an adapter into a registry.
 *
 * `adapter` discovers the source; `registry` stores the result. Returns a
 * summary of what was imported, what is activatable, and what was blocked.
 */
export async function importCapabilities(
  adapter: CapabilityAdapter,
  registry: CapabilityRegistry,
  rootDir: string,
  options: ImportOptions = {}
): Promise<ImportResult> {
  const discovered = options.capabilities ?? (await adapter.discover(rootDir));
  const imported: Capability[] = [];
  const activatable: UasId[] = [];
  const blocked: UasId[] = [];
  const signatures: Record<UasId, CapabilitySignature> = {};

  for (const found of discovered) {
    const capability =
      options.quarantine === undefined
        ? found
        : { ...found, provenance: { ...found.provenance, quarantine: options.quarantine } };
    // EC-005 + EC-006: activatable only when the license is importable and the
    // security scan passed. Blocked capabilities are still registered (audit).
    registry.register(capability);
    imported.push(capability);
    signatures[capability.id] = signCapability(capability);

    if (isActivatable(capability, options.licenseApproved ?? false)) {
      activatable.push(capability.id);
    } else {
      blocked.push(capability.id);
    }
  }

  return { imported, activatable, blocked, signatures };
}

/** True when the capability passed its scan and its license is importable. */
function isActivatable(capability: Capability, licenseApproved: boolean): boolean {
  try {
    assertActivatable(capability, { licenseApproved });
    return true;
  } catch {
    return false;
  }
}

/** Count imported capabilities by kind (for snapshot assertions). */
export function countByKind(capabilities: readonly Capability[]): Record<CapabilityKind, number> {
  const counts = {} as Record<CapabilityKind, number>;
  for (const cap of capabilities) counts[cap.kind] = (counts[cap.kind] ?? 0) + 1;
  return counts;
}
