/**
 * ECC parity — Schemas row (EC-004, EC-006): every ECC schema loads in UAS's
 * checker, and every ECC data file ECC's own CI checks matches its schema.
 * Reads the real ECC checkout (`reference/ECC`, audit commit).
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkEccData } from '../../src/ecosystem/ecc-data.js';
import { validateJson, type JsonSchema } from '../../src/ecosystem/json-schema.js';
import { ECC_ROOT } from './ecc-import.js';

const schema = (name: string): JsonSchema =>
  JSON.parse(readFileSync(join(ECC_ROOT, 'schemas', `${name}.schema.json`), 'utf8')) as JsonSchema;
const data = (path: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(ECC_ROOT, path), 'utf8')) as Record<string, unknown>;

describe('ECC schemas', () => {
  const results = checkEccData(ECC_ROOT);

  it('all 17 load, with no keyword UAS cannot check', () => {
    expect(results).toHaveLength(17);
    expect(results.filter((r) => r.unsupported.length > 0)).toEqual([]);
  });

  it('every ECC data file ECC checks matches its schema', () => {
    const files = results.flatMap((r) => r.files.map((f) => ({ schema: r.schema, ...f })));
    expect(files.map((f) => f.path).sort()).toEqual([
      'hooks/hooks.json',
      'hooks/hooks.metadata.json',
      'manifests/context-packs/skill-registry@1.json',
      'manifests/context-profiles/full@1.json',
      'manifests/context-profiles/lean@1.json',
      'manifests/install-components.json',
      'manifests/install-modules.json',
      'manifests/install-profiles.json',
    ]);
    expect(files.filter((f) => f.errors.length > 0)).toEqual([]);
  });

  it('each schema rejects a wrong document', () => {
    for (const file of readdirSync(join(ECC_ROOT, 'schemas'))) {
      expect(validateJson(schema(file.replace('.schema.json', '')), 42), file).not.toEqual([]);
    }
  });

  it('a broken manifest fails; hooks.json without its metadata sidecar fails (ids live there)', () => {
    const modules = data('manifests/install-modules.json');
    const [first, ...rest] = modules['modules'] as Record<string, unknown>[];
    const noId = { ...first };
    delete noId['id'];
    expect(validateJson(schema('install-modules'), { ...modules, modules: [noId, ...rest] })).toEqual(
      expect.arrayContaining([expect.stringMatching(/missing "id"/)])
    );
    expect(validateJson(schema('hooks'), data('hooks/hooks.json'))).not.toEqual([]);
  });
});
