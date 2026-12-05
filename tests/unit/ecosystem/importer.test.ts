/**
 * EC-003/EC-005/EC-006/EC-007 — importer pipeline unit tests.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createEccAdapter } from '../../../src/ecosystem/adapters/ecc.js';
import { CapabilityRegistry } from '../../../src/ecosystem/registry.js';
import { countByKind, importCapabilities } from '../../../src/ecosystem/importer.js';
import { makeEccFixture } from './fixtures.js';

const VERSION = 'test-commit';

describe('importCapabilities', () => {
  it('imports all discovered capabilities into the registry with provenance', async () => {
    const { root } = makeEccFixture();
    const registry = new CapabilityRegistry();
    const result = await importCapabilities(createEccAdapter({ sourceVersion: VERSION }), registry, root);

    expect(result.imported).toHaveLength(8);
    expect(registry.size).toBe(8);
    for (const cap of result.imported) {
      const stored = registry.get(cap.id);
      expect(stored).toBeDefined();
      expect(stored?.provenance.sourceVersion).toBe(VERSION);
      expect(stored?.provenance.securityScan).toBeDefined();
    }
  });

  it('splits activatable vs blocked', async () => {
    const { root } = makeEccFixture();
    const registry = new CapabilityRegistry();
    const result = await importCapabilities(createEccAdapter({ sourceVersion: VERSION }), registry, root);
    // All fixture content is clean → all activatable.
    expect(result.blocked).toHaveLength(0);
    expect(result.activatable).toHaveLength(8);
  });

  it('blocks a capability with a planted secret (still registered)', async () => {
    const { root } = makeEccFixture();
    // Plant a GitHub token in an agent file → EC-006 scan must fail.
    writeFileSync(
      join(root, 'agents/leaky.md'),
      '---\nname: leaky\ndescription: has a secret\n---\n\n# Leaky\n\ntoken: ghp_abcdefghijklmnop1234\n'
    );
    const registry = new CapabilityRegistry();
    const result = await importCapabilities(createEccAdapter({ sourceVersion: VERSION }), registry, root);

    const leaky = result.imported.find((c) => c.id === 'ecc/agent/leaky');
    expect(leaky).toBeDefined();
    expect(leaky?.provenance.securityScan?.status).toBe('failed');
    expect(result.blocked).toContain('ecc/agent/leaky');
    expect(result.activatable).not.toContain('ecc/agent/leaky');
    // Still registered for audit.
    expect(registry.get('ecc/agent/leaky')).toBeDefined();
  });

  it('records a signature for every imported capability', async () => {
    const { root } = makeEccFixture();
    const registry = new CapabilityRegistry();
    const result = await importCapabilities(createEccAdapter({ sourceVersion: VERSION }), registry, root);
    for (const cap of result.imported) {
      expect(result.signatures[cap.id]).toBeDefined();
      expect(result.signatures[cap.id]?.signature).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it('countByKind tallies the import', async () => {
    const { root } = makeEccFixture();
    const registry = new CapabilityRegistry();
    const result = await importCapabilities(createEccAdapter({ sourceVersion: VERSION }), registry, root);
    const counts = countByKind(result.imported);
    expect(counts.agent).toBe(1);
    expect(counts.command).toBe(1);
    expect(counts.skill).toBe(1);
    expect(counts.rule).toBe(1);
    expect(counts.hook).toBe(2);
    expect(counts.workflow).toBe(1);
    expect(counts.context).toBe(1);
  });
});

describe('license gate (EC-005)', () => {
  it('blocks a restrictive license by default, allows it when approved', async () => {
    const root = mkdtempSync(join(tmpdir(), 'uas-license-'));
    writeFileSync(join(root, 'LICENSE'), 'Proprietary License. All rights reserved.');
    mkdirSync(join(root, 'agents'), { recursive: true });
    writeFileSync(join(root, 'agents/owned.md'), '---\nname: owned\ndescription: proprietary\n---\n\n# Owned\n');
    const adapter = createEccAdapter({ sourceVersion: VERSION });

    const registry = new CapabilityRegistry();
    const blocked = await importCapabilities(adapter, registry, root);
    expect(blocked.blocked).toContain('ecc/agent/owned');

    const registry2 = new CapabilityRegistry();
    const allowed = await importCapabilities(adapter, registry2, root, { licenseApproved: true });
    expect(allowed.activatable).toContain('ecc/agent/owned');
  });
});
