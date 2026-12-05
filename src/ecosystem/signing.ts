/**
 * UAS — Capability signing (EC-007). P0 stub.
 *
 * P0 provides a deterministic content signature (SHA-256 over the canonical
 * provenance + content hash) so a capability's integrity can be checked and
 * tampering detected. Full cryptographic signing (key pairs, trust chains,
 * revocation) is P1 — the interface is stable so it can be filled in without
 * changing callers.
 */
import { createHash } from 'node:crypto';
import type { Capability } from './adapters/interface.js';

/** A signature over a capability (P0: deterministic content hash). */
export interface CapabilitySignature {
  /** The signature value (hex). */
  readonly signature: string;
  /** Algorithm identifier. P0: `sha256`; P1: e.g. `ed25519`. */
  readonly algorithm: 'sha256';
  /** ISO-8601 time of signing. */
  readonly signedAt: string;
}

/** Canonical string over the fields that must not change after import. */
function canonical(capability: Capability): string {
  const p = capability.provenance;
  return [
    capability.id,
    capability.source,
    p.sourceRepo,
    p.sourceVersion,
    p.sourcePath,
    p.license,
    p.copyright,
    p.contentHash,
  ].join('\n');
}

/** Sign a capability (P0: deterministic SHA-256 content signature). */
export function signCapability(capability: Capability, now: Date = new Date()): CapabilitySignature {
  const signature = createHash('sha256').update(canonical(capability), 'utf8').digest('hex');
  return { signature, algorithm: 'sha256', signedAt: now.toISOString() };
}

/** Verify a capability's signature (P0: recompute and compare). */
export function verifySignature(capability: Capability, signature: CapabilitySignature): boolean {
  return signCapability(capability, new Date(signature.signedAt)).signature === signature.signature;
}
