/**
 * UAS — Capability registry schema (EC-001, EC-004, EC-006).
 *
 * Runtime schema for a registry record. Capabilities come from third-party
 * adapters (EC-002), so the registry validates them at registration instead
 * of trusting the TypeScript type.
 */
import { z } from 'zod';
import { CAPABILITY_KINDS } from '../types/index.js';
import type { Capability } from './adapters/interface.js';
import { LICENSE_IDS } from './provenance.js';

const ScanFindingSchema = z.object({
  rule: z.string().min(1),
  severity: z.enum(['block', 'warn']),
  message: z.string(),
  file: z.string(),
  line: z.number().int().positive(),
});

const SecurityScanSchema = z.object({
  status: z.enum(['passed', 'failed']),
  scannedAt: z.string(),
  findings: z.array(ScanFindingSchema),
});

const ProvenanceSchema = z.object({
  sourceRepo: z.string().min(1),
  sourceVersion: z.string().min(1),
  sourcePath: z.string(),
  license: z.enum(LICENSE_IDS),
  copyright: z.string(),
  importedAt: z.string(),
  importedBy: z.string(),
  dependencies: z.array(z.string()),
  contentHash: z.string().min(1),
  securityScan: SecurityScanSchema.exactOptional(),
  quarantine: z.string().exactOptional(),
});

export const CapabilitySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  kind: z.enum(CAPABILITY_KINDS),
  source: z.string().min(1),
  description: z.string(),
  languages: z.array(z.string()),
  provenance: ProvenanceSchema,
  payload: z.unknown(),
  registeredAt: z.string(),
});

/** Validate an untrusted capability record. Throws a `ZodError` on bad input. */
export function parseCapability(value: unknown): Capability {
  return CapabilitySchema.parse(value);
}
