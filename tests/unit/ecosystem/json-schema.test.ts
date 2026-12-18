/**
 * EC-004 — the small draft-07 checker used for ECC's schemas.
 */
import { describe, expect, it } from 'vitest';
import { unknownKeywords, validateJson, type JsonSchema } from '../../../src/ecosystem/json-schema.js';

const ok = (schema: JsonSchema, value: unknown): boolean => validateJson(schema, value).length === 0;

describe('validateJson', () => {
  it('types, enum, const, strings, numbers', () => {
    expect(ok({ type: ['string', 'null'] }, null)).toBe(true);
    expect(ok({ type: 'integer' }, 1.5)).toBe(false);
    expect(ok({ enum: [{ a: 1 }] }, { a: 1 })).toBe(true);
    expect(ok({ const: 'x' }, 'y')).toBe(false);
    expect(ok({ type: 'string', minLength: 2, maxLength: 3, pattern: '^a' }, 'ab')).toBe(true);
    expect(ok({ minLength: 2 }, '😀')).toBe(false); // one code point
    expect(ok({ minimum: 1, maximum: 2 }, 3)).toBe(false);
    expect(ok({ format: 'date-time' }, '2026-12-12T08:00:00Z')).toBe(true);
    expect(ok({ format: 'date-time' }, '2026-12-12')).toBe(false);
    expect(ok({ format: 'uri' }, 'https://ecc.tools/x')).toBe(true);
    expect(ok({ format: 'uri' }, 'not a uri')).toBe(false);
  });

  it('arrays: items (one schema or a tuple), sizes, uniqueItems, contains', () => {
    expect(ok({ items: { type: 'number' } }, [1, 'a'])).toBe(false);
    expect(ok({ items: [{ type: 'string' }, { type: 'number' }] }, ['a', 1, true])).toBe(true);
    expect(ok({ minItems: 1, maxItems: 2 }, [])).toBe(false);
    expect(ok({ uniqueItems: true }, [{ a: 1 }, { a: 1 }])).toBe(false);
    expect(ok({ contains: { const: 3 } }, [1, 2])).toBe(false);
  });

  it('objects: required, properties, patternProperties, additionalProperties, propertyNames, minProperties', () => {
    const s = {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string' } },
      patternProperties: { '^x-': { type: 'number' } },
      additionalProperties: false,
    };
    expect(ok(s, { id: 'a', 'x-n': 1 })).toBe(true);
    expect(validateJson(s, { 'x-n': 'no', other: 1 })).toEqual([
      '/: missing "id"',
      '/x-n: must be number',
      '/: unknown property "other"',
    ]);
    expect(ok({ propertyNames: { pattern: '^[a-z]+$' } }, { Bad: 1 })).toBe(false);
    expect(ok({ minProperties: 1 }, {})).toBe(false);
    expect(ok({ additionalProperties: { type: 'string' } }, { a: 1 })).toBe(false);
  });

  it('allOf, anyOf, oneOf (exactly one), if/then/else, $ref to definitions and $defs', () => {
    expect(ok({ allOf: [{ minimum: 1 }, { maximum: 3 }] }, 4)).toBe(false);
    expect(ok({ anyOf: [{ type: 'string' }, { type: 'number' }] }, true)).toBe(false);
    expect(ok({ oneOf: [{ type: 'number' }, { type: 'integer' }] }, 1)).toBe(false); // matches both
    expect(ok({ oneOf: [{ type: 'number' }, { type: 'integer' }] }, 1.5)).toBe(true);
    const cond = { if: { properties: { kind: { const: 'a' } } }, then: { required: ['a'] }, else: { required: ['b'] } };
    expect(ok(cond, { kind: 'a', a: 1 })).toBe(true);
    expect(ok(cond, { kind: 'z', a: 1 })).toBe(false);
    const refs = {
      definitions: { id: { type: 'string' } },
      $defs: { n: { type: 'number' } },
      properties: { id: { $ref: '#/definitions/id' }, n: { $ref: '#/$defs/n' } },
    };
    expect(ok(refs, { id: 'a', n: 1 })).toBe(true);
    expect(ok(refs, { id: 1 })).toBe(false);
    expect(() => validateJson({ $ref: 'https://x/s.json' }, 1)).toThrow(/Only local \$ref/);
  });

  it('true and false schemas', () => {
    expect(ok(true, 'anything')).toBe(true);
    expect(ok({ properties: { a: false } }, { a: 1 })).toBe(false);
  });
});

describe('unknownKeywords', () => {
  it('finds keywords the checker does not know, at any depth; notes are fine', () => {
    expect(unknownKeywords({ title: 't', $schema: 's', properties: { a: { type: 'string' } } })).toEqual([]);
    expect(unknownKeywords({ properties: { a: { multipleOf: 2 } }, anyOf: [{ dependencies: {} }] })).toEqual([
      'multipleOf',
      'dependencies',
    ]);
  });

  it('exclusiveMinimum / exclusiveMaximum (zod writes them for positive numbers)', () => {
    const schema = { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 10 };
    expect(validateJson(schema, 5)).toEqual([]);
    expect(validateJson(schema, 0)).not.toEqual([]);
    expect(validateJson(schema, 10)).not.toEqual([]);
  });
});
