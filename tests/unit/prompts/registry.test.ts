import { describe, expect, it } from 'vitest';
import { InMemoryBackend } from '../../../src/runtime/storage/index.js';
import { PromptRegistry, compareVersions, promptId } from '../../../src/intelligence/prompts/registry.js';

function makeRegistry() {
  const storage = new InMemoryBackend();
  return { storage, registry: new PromptRegistry({ storage }) };
}

describe('PromptRegistry (IN-012)', () => {
  it('registers a template and records its variables', () => {
    const { registry } = makeRegistry();
    const t = registry.register({ name: 'greet', version: '1.0.0', template: 'Hi {{name}}' });
    expect(t.id).toBe('greet@1.0.0');
    expect(t.variables).toEqual(['name']);
    expect(registry.get('greet')).toEqual(t);
  });

  it('is immutable by default (re-register same version throws)', () => {
    const { registry } = makeRegistry();
    registry.register({ name: 'greet', version: '1', template: 'a' });
    expect(() => registry.register({ name: 'greet', version: '1', template: 'b' })).toThrow(/already registered/);
  });

  it('allows replace to overwrite in place', () => {
    const { registry } = makeRegistry();
    registry.register({ name: 'greet', version: '1', template: 'a' });
    const t = registry.register({ name: 'greet', version: '1', template: 'b', replace: true });
    expect(t.template).toBe('b');
    expect(registry.versions('greet')).toEqual(['1']);
  });

  it('keeps multiple versions and tracks the latest', () => {
    const { registry } = makeRegistry();
    registry.register({ name: 'greet', version: '1.0.0', template: 'v1' });
    registry.register({ name: 'greet', version: '1.2.0', template: 'v2' });
    registry.register({ name: 'greet', version: '1.10.0', template: 'v3' });
    expect(registry.versions('greet')).toEqual(['1.0.0', '1.2.0', '1.10.0']);
    expect(registry.latestVersion('greet')).toBe('1.10.0');
    expect(registry.get('greet')?.template).toBe('v3');
    expect(registry.get('greet', '1.2.0')?.template).toBe('v2');
  });

  it('lists names and all templates sorted', () => {
    const { registry } = makeRegistry();
    registry.register({ name: 'b', version: '1', template: 'x' });
    registry.register({ name: 'a', version: '2', template: 'y' });
    registry.register({ name: 'a', version: '1', template: 'z' });
    expect(registry.names()).toEqual(['a', 'b']);
    const list = registry.list();
    expect(list.map((t) => t.id)).toEqual(['a@1', 'a@2', 'b@1']);
  });

  it('removes a version and recomputes the latest', () => {
    const { registry } = makeRegistry();
    registry.register({ name: 'greet', version: '1', template: 'v1' });
    registry.register({ name: 'greet', version: '2', template: 'v2' });
    expect(registry.remove('greet', '2')).toBe(true);
    expect(registry.latestVersion('greet')).toBe('1');
    expect(registry.remove('greet', '1')).toBe(true);
    expect(registry.latestVersion('greet')).toBeUndefined();
    expect(registry.versions('greet')).toEqual([]);
  });

  it('persists across a restart (same storage)', () => {
    const storage = new InMemoryBackend();
    const r1 = new PromptRegistry({ storage });
    r1.register({ name: 'greet', version: '1', template: 'Hi {{name}}' });
    const r2 = new PromptRegistry({ storage });
    expect(r2.get('greet')?.template).toBe('Hi {{name}}');
    expect(r2.latestVersion('greet')).toBe('1');
  });

  it('clear removes everything', () => {
    const { registry } = makeRegistry();
    registry.register({ name: 'a', version: '1', template: 'x' });
    registry.clear();
    expect(registry.names()).toEqual([]);
    expect(registry.list()).toEqual([]);
  });

  it('compareVersions orders numerically and by length', () => {
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
    expect(compareVersions('1.2.0', '1.10.0')).toBeLessThan(0);
    expect(compareVersions('2', '1.9.9')).toBeGreaterThan(0);
    expect(compareVersions('1.0', '1.0.1')).toBeLessThan(0);
  });

  it('promptId joins name and version', () => {
    expect(promptId('greet', '1.0.0')).toBe('greet@1.0.0');
  });
});
