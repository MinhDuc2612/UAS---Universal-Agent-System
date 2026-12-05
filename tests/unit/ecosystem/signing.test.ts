/**
 * EC-007 — capability signing (P0 stub) unit tests.
 */
import { describe, expect, it } from 'vitest';
import { signCapability, verifySignature } from '../../../src/ecosystem/signing.js';
import { createEccAdapter } from '../../../src/ecosystem/adapters/ecc.js';
import { makeEccFixture } from './fixtures.js';

describe('signing (P0)', () => {
  it('produces a deterministic signature for a capability', async () => {
    const { root } = makeEccFixture();
    const cap = await createEccAdapter({ sourceVersion: 'v', importedBy: 't' }).importCapability(
      root,
      'agents/architect.md'
    );
    const a = signCapability(cap, new Date('2026-12-04T00:00:00.000Z'));
    const b = signCapability(cap, new Date('2026-12-04T00:00:00.000Z'));
    expect(a.signature).toBe(b.signature);
    expect(a.algorithm).toBe('sha256');
  });

  it('verifies a valid signature and rejects a tampered one', async () => {
    const { root } = makeEccFixture();
    const cap = await createEccAdapter({ sourceVersion: 'v', importedBy: 't' }).importCapability(
      root,
      'agents/architect.md'
    );
    const sig = signCapability(cap);
    expect(verifySignature(cap, sig)).toBe(true);

    const tampered = { ...cap, provenance: { ...cap.provenance, sourceVersion: 'evil' } };
    expect(verifySignature(tampered, sig)).toBe(false);
  });
});
