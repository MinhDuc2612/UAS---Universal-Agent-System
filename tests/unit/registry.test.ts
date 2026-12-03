import { describe, expect, it } from 'vitest';
import { createStorage } from '../../src/runtime/storage/index.js';
import type { Capability } from '../../src/ecosystem/adapters/interface.js';
import { CapabilityRegistry } from '../../src/ecosystem/registry.js';
import { isImportable, licenseCompatibility, type CapabilityProvenance } from '../../src/ecosystem/provenance.js';

function makeProvenance(overrides: Partial<CapabilityProvenance> = {}): CapabilityProvenance {
  return {
    sourceRepo: 'github.com/affaan-m/ECC',
    sourceVersion: '4adeee6',
    sourcePath: 'agents/test.md',
    license: 'MIT',
    copyright: 'Copyright (c) 2026 ECC Authors',
    importedAt: '2026-11-27T00:00:00.000Z',
    importedBy: 'uas-test',
    dependencies: [],
    contentHash: 'abc123',
    ...overrides,
  };
}

function makeCapability(name: string, overrides: Partial<Capability> = {}): Capability {
  return {
    id: `cap-${name}`,
    name,
    kind: 'agent',
    source: 'ecc',
    description: `Test capability ${name}`,
    languages: ['markdown'],
    provenance: makeProvenance(),
    payload: {},
    registeredAt: '2026-11-27T00:00:00.000Z',
    ...overrides,
  };
}

describe('CapabilityRegistry (EC-001)', () => {
  it('register + get + size', () => {
    const registry = new CapabilityRegistry();
    registry.register(makeCapability('alpha'));
    expect(registry.size).toBe(1);
    expect(registry.get('cap-alpha')?.name).toBe('alpha');
    expect(registry.get('nope')).toBeUndefined();
  });

  it('unregister removes', () => {
    const registry = new CapabilityRegistry();
    registry.register(makeCapability('alpha'));
    expect(registry.unregister('cap-alpha')).toBe(true);
    expect(registry.unregister('cap-alpha')).toBe(false);
    expect(registry.size).toBe(0);
  });

  it('search filters by kind, source, language, license, query', () => {
    const registry = new CapabilityRegistry();
    registry.register(makeCapability('alpha'));
    registry.register(
      makeCapability('beta', {
        kind: 'skill',
        source: 'gstack',
        languages: ['typescript'],
        provenance: makeProvenance({ license: 'Apache-2.0' }),
      })
    );
    registry.register(makeCapability('gamma', { description: 'does gamma things' }));

    expect(registry.search({ kind: 'skill' }).map((c) => c.name)).toEqual(['beta']);
    expect(registry.search({ source: 'gstack' }).map((c) => c.name)).toEqual(['beta']);
    expect(registry.search({ language: 'typescript' }).map((c) => c.name)).toEqual(['beta']);
    expect(registry.search({ license: 'Apache-2.0' }).map((c) => c.name)).toEqual(['beta']);
    expect(registry.search({ query: 'GAMMA' }).map((c) => c.name)).toEqual(['gamma']);
    expect(registry.search().length).toBe(3);
  });

  it('persists through storage backend and reloads', () => {
    const storage = createStorage({ backend: 'memory' });
    const first = new CapabilityRegistry(storage);
    first.register(makeCapability('alpha'));
    first.register(makeCapability('beta', { kind: 'hook' }));

    const second = new CapabilityRegistry(storage);
    expect(second.size).toBe(2);
    expect(second.get('cap-alpha')?.name).toBe('alpha');
    expect(second.search({ kind: 'hook' }).map((c) => c.name)).toEqual(['beta']);

    // unregister propagates to storage
    second.unregister('cap-alpha');
    const third = new CapabilityRegistry(storage);
    expect(third.size).toBe(1);
    storage.close();
  });

  it('clear removes everything (memory + storage)', () => {
    const storage = createStorage({ backend: 'memory' });
    const registry = new CapabilityRegistry(storage);
    registry.register(makeCapability('alpha'));
    registry.clear();
    expect(registry.size).toBe(0);
    expect(new CapabilityRegistry(storage).size).toBe(0);
    storage.close();
  });
});

describe('provenance + license model (EC-004, EC-005)', () => {
  it('every capability carries a full provenance record', () => {
    const cap = makeCapability('alpha');
    const p = cap.provenance;
    expect(p.sourceRepo).toBeTruthy();
    expect(p.sourceVersion).toBeTruthy();
    expect(p.license).toBeTruthy();
    expect(p.copyright).toBeTruthy();
    expect(p.contentHash).toBeTruthy();
    expect(new Date(p.importedAt).getTime()).not.toBeNaN();
  });

  it('license compatibility classes', () => {
    expect(licenseCompatibility('MIT')).toBe('permissive');
    expect(licenseCompatibility('Apache-2.0')).toBe('permissive');
    expect(licenseCompatibility('GPL-3.0')).toBe('copyleft');
    expect(licenseCompatibility('AGPL-3.0')).toBe('copyleft');
    expect(licenseCompatibility('Proprietary')).toBe('restrictive');
    expect(licenseCompatibility('Unknown')).toBe('unknown');
  });

  it('import gate: permissive/copyleft allowed, restrictive blocked unless approved', () => {
    expect(isImportable('MIT')).toBe(true);
    expect(isImportable('GPL-3.0')).toBe(true);
    expect(isImportable('Proprietary')).toBe(false);
    expect(isImportable('Proprietary', true)).toBe(true);
    expect(isImportable('Unknown')).toBe(false);
  });
});
