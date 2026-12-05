/**
 * M7 — ECC Ecosystem Import parity test.
 *
 * Imports the real ECC checkout at `reference/ECC` and asserts, for all seven
 * capability kinds: the audit-snapshot count, full provenance, a recorded
 * EC-006 security scan, and a well-formed (loadable) payload. Counts are a
 * **snapshot assertion** pinned to the audited commit — not a parity claim
 * (inherited-content executability is P1, SE-001–SE-007).
 */
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { assertActivatable } from '../../src/ecosystem/validation.js';
import { CapabilityRegistry } from '../../src/ecosystem/registry.js';
import { countByKind, importCapabilities } from '../../src/ecosystem/importer.js';
import { createEccAdapter } from '../../src/ecosystem/adapters/ecc.js';
import { AUDIT_COMMIT, ECC_ROOT, SNAPSHOT_COUNTS } from './ecc-import.js';

describe('M7 ECC import (real repo)', () => {
  it('the ECC reference checkout is present', () => {
    expect(existsSync(ECC_ROOT)).toBe(true);
  });

  const importOnce = importCapabilities(
    createEccAdapter({ sourceVersion: AUDIT_COMMIT, importedBy: 'uas-parity' }),
    new CapabilityRegistry(),
    ECC_ROOT
  );

  it('imports all 7 kinds with the audit-snapshot counts', async () => {
    const result = await importOnce;
    const counts = countByKind(result.imported);
    expect(counts.agent).toBe(SNAPSHOT_COUNTS.agent);
    expect(counts.command).toBe(SNAPSHOT_COUNTS.command);
    expect(counts.skill).toBe(SNAPSHOT_COUNTS.skill);
    expect(counts.rule).toBe(SNAPSHOT_COUNTS.rule);
    expect(counts.hook).toBe(SNAPSHOT_COUNTS.hook);
    expect(counts.workflow).toBe(SNAPSHOT_COUNTS.workflow);
    expect(counts.context).toBe(SNAPSHOT_COUNTS.context);
  });

  it('records full provenance on every capability', async () => {
    const result = await importOnce;
    expect(result.imported.length).toBeGreaterThan(0);
    for (const cap of result.imported) {
      expect(cap.source).toBe('ecc');
      expect(cap.provenance.sourceRepo).toBe('github.com/affaan-m/ECC');
      expect(cap.provenance.sourceVersion).toBe(AUDIT_COMMIT);
      expect(cap.provenance.license).toBe('MIT');
      expect(cap.provenance.copyright).toMatch(/Copyright/i);
      expect(cap.provenance.contentHash).toMatch(/^[a-f0-9]{64}$/);
      expect(cap.provenance.sourcePath).toBeTypeOf('string');
      expect(cap.provenance.importedBy).toBe('uas-parity');
    }
  });

  it('records an EC-006 security scan on every capability', async () => {
    const result = await importOnce;
    for (const cap of result.imported) {
      expect(cap.provenance.securityScan, `no scan on ${cap.id}`).toBeDefined();
      expect(['passed', 'failed']).toContain(cap.provenance.securityScan?.status);
      expect(cap.provenance.securityScan?.scannedAt).toBeTypeOf('string');
    }
  });

  it('preserves the MIT license (no relicensing)', async () => {
    const result = await importOnce;
    const licenses = new Set(result.imported.map((c) => c.provenance.license));
    expect(licenses).toEqual(new Set(['MIT']));
  });

  it('registers every capability with a loadable payload', async () => {
    const registry = new CapabilityRegistry();
    const result = await importCapabilities(
      createEccAdapter({ sourceVersion: AUDIT_COMMIT, importedBy: 'uas-parity' }),
      registry,
      ECC_ROOT
    );
    for (const cap of result.imported) {
      const stored = registry.get(cap.id);
      expect(stored, `not registered: ${cap.id}`).toBeDefined();
      // Loadable: the payload is present and non-null for every kind.
      expect(stored?.payload).not.toBeNull();
      expect(stored?.payload).not.toBeUndefined();
    }
  });

  it('flags conservative-scan hits as blocked, never silently dropped', async () => {
    const result = await importOnce;
    // Every imported capability is either activatable or blocked — none lost.
    expect(result.activatable.length + result.blocked.length).toBe(result.imported.length);
    // Blocked capabilities failed the scan (heuristic block rule) — verify the
    // activation gate actually refuses them.
    for (const id of result.blocked) {
      const cap = result.imported.find((c) => c.id === id);
      expect(cap).toBeDefined();
      expect(() => assertActivatable(cap!)).toThrow(/cannot be activated/);
    }
  });

  it('keeps the large majority activatable (clean content)', async () => {
    const result = await importOnce;
    // The audit snapshot is clean of real secrets; only a handful of
    // security-documentation files trip the conservative heuristic scan.
    expect(result.activatable.length).toBeGreaterThan(result.imported.length * 0.9);
  });
});
