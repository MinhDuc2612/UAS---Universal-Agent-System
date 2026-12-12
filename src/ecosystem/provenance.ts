/**
 * UAS — Provenance + license model (EC-004, EC-005).
 *
 * Every capability in the registry carries a full provenance record:
 * source, version, license, import time, and dependencies. Original
 * licenses are preserved, never relicensed (EC-005).
 */
import type { UasId } from '../types/index.js';

/** License identifiers we can reason about. */
export const LICENSE_IDS = [
  'MIT',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'GPL-3.0',
  'AGPL-3.0',
  'LGPL-3.0',
  'Unlicense',
  'CC-BY-4.0',
  'CC-BY-SA-4.0',
  'Proprietary',
  'Unknown',
] as const;
export type LicenseId = (typeof LICENSE_IDS)[number];

/** One finding from the import security scan (EC-006). */
export interface ScanFinding {
  /** Rule id, e.g. `pipe-to-shell`. */
  readonly rule: string;
  /** `block` fails the scan; `warn` is recorded for capability review. */
  readonly severity: 'block' | 'warn';
  readonly message: string;
  /** File (path within the capability) and 1-based line of the first match. */
  readonly file: string;
  readonly line: number;
}

/** Import security scan result, recorded in provenance (EC-006). */
export interface SecurityScan {
  readonly status: 'passed' | 'failed';
  /** ISO-8601 timestamp of the scan. */
  readonly scannedAt: string;
  readonly findings: readonly ScanFinding[];
}

/** Compatibility class for import decisions (EC-005). */
export type LicenseCompatibility = 'permissive' | 'copyleft' | 'restrictive' | 'unknown';

/** Full provenance record for an imported capability (EC-004). */
export interface CapabilityProvenance {
  /** Origin repository (e.g. `github.com/affaan-m/ECC`). */
  readonly sourceRepo: UasId;
  /** Exact version/commit the capability was imported from. */
  readonly sourceVersion: UasId;
  /** Path of the capability within the source repo. */
  readonly sourcePath: string;
  readonly license: LicenseId;
  /** Copyright holder, preserved verbatim (attribution). */
  readonly copyright: string;
  /** ISO-8601 timestamp of import. */
  readonly importedAt: string;
  /** Imported-by identifier (user/agent). */
  readonly importedBy: string;
  /** Direct dependency capability ids. */
  readonly dependencies: readonly UasId[];
  /** SHA-256 of the imported content (integrity check). */
  readonly contentHash: string;
  /** Import security scan (EC-006). Absent = unscanned, so it cannot be activated. */
  readonly securityScan?: SecurityScan;
  /** Why the source is in quarantine (EC-012). Present = it cannot be activated. */
  readonly quarantine?: string;
}

const COMPATIBILITY: Record<LicenseId, LicenseCompatibility> = {
  MIT: 'permissive',
  'Apache-2.0': 'permissive',
  'BSD-2-Clause': 'permissive',
  'BSD-3-Clause': 'permissive',
  Unlicense: 'permissive',
  'CC-BY-4.0': 'permissive',
  'GPL-3.0': 'copyleft',
  'LGPL-3.0': 'copyleft',
  'AGPL-3.0': 'copyleft',
  'CC-BY-SA-4.0': 'copyleft',
  Proprietary: 'restrictive',
  Unknown: 'unknown',
};

export function licenseCompatibility(license: LicenseId): LicenseCompatibility {
  return COMPATIBILITY[license];
}

/**
 * Import gate (EC-005): permissive licenses are importable; copyleft is
 * importable with attribution preserved; restrictive/unknown are blocked
 * unless explicitly approved.
 */
export function isImportable(license: LicenseId, explicitlyApproved = false): boolean {
  const compat = licenseCompatibility(license);
  if (compat === 'permissive' || compat === 'copyleft') return true;
  return explicitlyApproved;
}
