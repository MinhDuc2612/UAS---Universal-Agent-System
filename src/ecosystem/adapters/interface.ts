/**
 * UAS — Capability adapter SDK (EC-002, public).
 *
 * A `CapabilityAdapter` knows how to discover and import capabilities from
 * one source (ECC, gstack, Superpowers, Ponytail, …). Third parties can
 * implement a new source adapter without core changes (EC-002).
 *
 * Imported components are adapted to UAS interfaces without altering
 * original behavior (EC-007).
 */
import type { CapabilityKind, UasId } from '../../types/index.js';
import type { CapabilityProvenance } from '../provenance.js';

/** A capability as registered in the CapabilityRegistry. */
export interface Capability {
  readonly id: UasId;
  readonly name: string;
  readonly kind: CapabilityKind;
  /** Source adapter id (e.g. `ecc`, `gstack`). */
  readonly source: UasId;
  readonly description: string;
  /** Language(s) the capability is written in (e.g. `['markdown']`, `['typescript']`). */
  readonly languages: readonly string[];
  /** Full provenance record (EC-004). */
  readonly provenance: CapabilityProvenance;
  /** Capability-specific payload (opaque to the registry). */
  readonly payload: unknown;
  /** ISO-8601 timestamp of registration. */
  readonly registeredAt: string;
}

/** Filter for registry search (EC-001). */
export interface CapabilityFilter {
  readonly kind?: CapabilityKind;
  readonly source?: UasId;
  readonly language?: string;
  readonly license?: string;
  /** Case-insensitive substring match on name/description. */
  readonly query?: string;
}

/**
 * Public capability adapter contract (EC-002).
 *
 * `discover` is read-only; `import` materializes capabilities for
 * registration. Both must be safe to run offline once the source is
 * available locally.
 */
export interface CapabilityAdapter {
  /** Stable adapter id (e.g. `ecc`). */
  readonly id: UasId;
  /** Human-readable source name. */
  readonly name: string;
  /** Discover capabilities available in the source. */
  discover(rootDir: string): Promise<readonly Capability[]>;
  /**
   * Import a single capability by its source path. Returns the capability
   * ready for registry registration, with full provenance.
   */
  importCapability(rootDir: string, sourcePath: string): Promise<Capability>;
}
