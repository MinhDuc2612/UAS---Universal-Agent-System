/**
 * UAS public SDK (EC-002).
 *
 * The single import surface for third parties writing a capability source
 * adapter or a model provider adapter. Re-exports only; the implementations
 * live in `src/`. Plugin SDK (IP-011) lands here in P1.
 */
export type { Capability, CapabilityAdapter, CapabilityFilter } from '../src/ecosystem/adapters/interface.js';
export type { CapabilityProvenance, LicenseId, ScanFinding, SecurityScan } from '../src/ecosystem/provenance.js';
export { LICENSE_IDS, isImportable, licenseCompatibility } from '../src/ecosystem/provenance.js';
export { CapabilitySchema, parseCapability } from '../src/ecosystem/schema.js';
export { assertActivatable, scanFiles, validateCapability } from '../src/ecosystem/validation.js';
export type { CapabilityKind } from '../src/types/index.js';
export { CAPABILITY_KINDS } from '../src/types/index.js';
export type * from '../src/intelligence/providers/interface.js';
