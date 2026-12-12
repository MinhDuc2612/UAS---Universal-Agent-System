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
export { CapabilityRegistry } from '../src/ecosystem/registry.js';
export type { EccAdapterOptions, EccKind } from '../src/ecosystem/adapters/ecc.js';
export { EccAdapter, createEccAdapter, ECC_KINDS, kindForSourcePath } from '../src/ecosystem/adapters/ecc.js';
export type { SuperpowersAdapterOptions } from '../src/ecosystem/adapters/superpowers.js';
export { SuperpowersAdapter, createSuperpowersAdapter } from '../src/ecosystem/adapters/superpowers.js';
export { createGstackAdapter } from '../src/ecosystem/adapters/gstack.js';
export { PonytailAdapter, createPonytailAdapter } from '../src/ecosystem/adapters/ponytail.js';
export type { ImportOptions, ImportResult } from '../src/ecosystem/importer.js';
export { importCapabilities, countByKind } from '../src/ecosystem/importer.js';
export type { CapabilitySignature, SourceSignature, SourceTrust } from '../src/ecosystem/signing.js';
export { SIGNATURE_FILE, signCapability, signSource, verifySignature, verifySource } from '../src/ecosystem/signing.js';
export type { MissingDependency, ResolvedDependencies } from '../src/ecosystem/dependencies.js';
export { declaredDependencies, resolveDependencies } from '../src/ecosystem/dependencies.js';
export { detectLicense, extractCopyright, extractLicenseText } from '../src/ecosystem/license.js';
export { parseFrontmatter } from '../src/ecosystem/frontmatter.js';
export type { CapabilityKind } from '../src/types/index.js';
export { CAPABILITY_KINDS } from '../src/types/index.js';
export type * from '../src/intelligence/providers/interface.js';
