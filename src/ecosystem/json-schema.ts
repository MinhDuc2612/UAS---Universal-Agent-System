/**
 * UAS — a small JSON Schema (draft-07) checker for ECC's own `schemas/`
 * (EC-004 parity). No new dependency: it knows exactly the keywords ECC's
 * schemas use. `unknownKeywords` lists any other keyword, so a new ECC
 * keyword fails loudly instead of being skipped. Only local `$ref`s (`#/…`).
 */

export type JsonSchema = boolean | { readonly [key: string]: unknown };
type Obj = Record<string, unknown>;

const CHECKED = new Set([
  '$ref', 'type', 'enum', 'const', 'minLength', 'maxLength', 'pattern', 'format', 'minimum', 'maximum',
  'exclusiveMinimum', 'exclusiveMaximum',
  'items', 'minItems', 'maxItems', 'uniqueItems', 'contains', 'properties', 'required', 'additionalProperties',
  'patternProperties', 'propertyNames', 'minProperties', 'allOf', 'anyOf', 'oneOf', 'if', 'then', 'else',
]); // prettier-ignore
const NOTES = new Set([
  '$schema',
  '$id',
  '$comment',
  'title',
  'description',
  'default',
  'examples',
  'definitions',
  '$defs',
]);
const SCHEMA_MAPS = new Set(['properties', 'patternProperties', 'definitions', '$defs']);
const SCHEMA_LISTS = new Set(['allOf', 'anyOf', 'oneOf']);
const SCHEMA_ONE = new Set(['items', 'contains', 'additionalProperties', 'propertyNames', 'if', 'then', 'else']);

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Keywords in the schema that this checker does not know. Empty: fully supported. */
export function unknownKeywords(schema: JsonSchema): string[] {
  if (!isObj(schema)) return [];
  const out: string[] = [];
  for (const [key, value] of Object.entries(schema)) {
    if (!CHECKED.has(key) && !NOTES.has(key)) out.push(key);
    if (SCHEMA_MAPS.has(key) && isObj(value))
      for (const s of Object.values(value)) out.push(...unknownKeywords(s as JsonSchema));
    if (SCHEMA_LISTS.has(key) && Array.isArray(value))
      for (const s of value) out.push(...unknownKeywords(s as JsonSchema));
    if (SCHEMA_ONE.has(key)) {
      for (const s of Array.isArray(value) ? value : [value]) out.push(...unknownKeywords(s as JsonSchema));
    }
  }
  return [...new Set(out)];
}

function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => equal(x, b[i]));
  if (!isObj(a) || !isObj(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => k in b && equal(a[k], b[k]));
}

function typeOk(type: string, v: unknown): boolean {
  switch (type) {
    case 'null': return v === null;
    case 'object': return isObj(v);
    case 'array': return Array.isArray(v);
    case 'integer': return Number.isInteger(v);
    case 'number': return typeof v === 'number' && Number.isFinite(v);
    default: return typeof v === type; // string, boolean
  }
} // prettier-ignore

const DATE_TIME = /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;
function formatOk(format: string, v: string): boolean {
  if (format === 'date-time') return DATE_TIME.test(v) && !Number.isNaN(Date.parse(v));
  if (format === 'uri') return /^[A-Za-z][A-Za-z0-9+.-]*:/.test(v) && URL.canParse(v);
  return true; // draft-07: an unknown format is not an error
}

function resolveRef(root: JsonSchema, ref: string): JsonSchema {
  if (!ref.startsWith('#')) throw new Error(`Only local $ref is supported: ${ref}`);
  let node: unknown = root;
  for (const part of ref.slice(1).split('/').filter(Boolean)) {
    node = isObj(node) ? node[decodeURIComponent(part).replaceAll('~1', '/').replaceAll('~0', '~')] : undefined;
  }
  if (node === undefined) throw new Error(`$ref not found: ${ref}`);
  return node as JsonSchema;
}

function check(schema: JsonSchema, v: unknown, at: string, root: JsonSchema, errors: string[]): void {
  if (schema === true) return;
  if (schema === false) return void errors.push(`${at || '/'}: not allowed`);
  const s = schema;
  const fail = (why: string): void => void errors.push(`${at || '/'}: ${why}`);
  const ok = (sub: unknown, value: unknown, path = at): boolean => {
    const e: string[] = [];
    check(sub as JsonSchema, value, path, root, e);
    return e.length === 0;
  };
  // draft-07: next to $ref, the other keywords are ignored.
  if (typeof s['$ref'] === 'string') return check(resolveRef(root, s['$ref']), v, at, root, errors);

  if (s['type'] !== undefined) {
    const types = Array.isArray(s['type']) ? (s['type'] as string[]) : [s['type'] as string];
    if (!types.some((t) => typeOk(t, v))) return fail(`must be ${types.join(' or ')}`);
  }
  if (Array.isArray(s['enum']) && !s['enum'].some((e) => equal(e, v)))
    fail(`must be one of ${JSON.stringify(s['enum'])}`);
  if ('const' in s && !equal(s['const'], v)) fail(`must be ${JSON.stringify(s['const'])}`);

  if (typeof v === 'string') {
    const length = [...v].length;
    if (typeof s['minLength'] === 'number' && length < s['minLength']) fail(`shorter than ${s['minLength']}`);
    if (typeof s['maxLength'] === 'number' && length > s['maxLength']) fail(`longer than ${s['maxLength']}`);
    if (typeof s['pattern'] === 'string' && !new RegExp(s['pattern'], 'u').test(v)) fail(`must match ${s['pattern']}`);
    if (typeof s['format'] === 'string' && !formatOk(s['format'], v)) fail(`must be a ${s['format']}`);
  }
  if (typeof v === 'number') {
    if (typeof s['minimum'] === 'number' && v < s['minimum']) fail(`below ${s['minimum']}`);
    if (typeof s['maximum'] === 'number' && v > s['maximum']) fail(`above ${s['maximum']}`);
    if (typeof s['exclusiveMinimum'] === 'number' && v <= s['exclusiveMinimum'])
      fail(`not above ${s['exclusiveMinimum']}`);
    if (typeof s['exclusiveMaximum'] === 'number' && v >= s['exclusiveMaximum'])
      fail(`not below ${s['exclusiveMaximum']}`);
  }
  if (Array.isArray(v)) {
    if (typeof s['minItems'] === 'number' && v.length < s['minItems']) fail(`fewer than ${s['minItems']} items`);
    if (typeof s['maxItems'] === 'number' && v.length > s['maxItems']) fail(`more than ${s['maxItems']} items`);
    // ponytail: O(n²) pairwise compare; fine for manifest-sized arrays.
    if (s['uniqueItems'] === true && v.some((x, i) => v.slice(i + 1).some((y) => equal(x, y))))
      fail('items not unique');
    const items = s['items'];
    if (Array.isArray(items))
      items.forEach((sub, i) => i < v.length && check(sub as JsonSchema, v[i], `${at}/${i}`, root, errors));
    else if (items !== undefined) v.forEach((x, i) => check(items as JsonSchema, x, `${at}/${i}`, root, errors));
    if (s['contains'] !== undefined && !v.some((x) => ok(s['contains'], x))) fail('no item matches "contains"');
  }
  if (isObj(v)) {
    const props = isObj(s['properties']) ? s['properties'] : {};
    const patterns = isObj(s['patternProperties']) ? Object.entries(s['patternProperties']) : [];
    for (const key of Array.isArray(s['required']) ? (s['required'] as string[]) : []) {
      if (!(key in v)) fail(`missing "${key}"`);
    }
    if (typeof s['minProperties'] === 'number' && Object.keys(v).length < s['minProperties']) {
      fail(`fewer than ${s['minProperties']} properties`);
    }
    for (const [key, value] of Object.entries(v)) {
      const path = `${at}/${key}`;
      if (s['propertyNames'] !== undefined && !ok(s['propertyNames'], key, path)) fail(`bad property name "${key}"`);
      let known = key in props;
      if (known) check(props[key] as JsonSchema, value, path, root, errors);
      for (const [pattern, sub] of patterns) {
        if (!new RegExp(pattern, 'u').test(key)) continue;
        known = true;
        check(sub as JsonSchema, value, path, root, errors);
      }
      if (!known && s['additionalProperties'] !== undefined) {
        if (s['additionalProperties'] === false) fail(`unknown property "${key}"`);
        else check(s['additionalProperties'] as JsonSchema, value, path, root, errors);
      }
    }
  }
  if (Array.isArray(s['allOf'])) for (const sub of s['allOf']) check(sub as JsonSchema, v, at, root, errors);
  if (Array.isArray(s['anyOf']) && !s['anyOf'].some((sub) => ok(sub, v))) fail('matches none of "anyOf"');
  if (Array.isArray(s['oneOf'])) {
    const n = s['oneOf'].filter((sub) => ok(sub, v)).length;
    if (n !== 1) fail(`matches ${n} of "oneOf" (needs exactly 1)`);
  }
  if (s['if'] !== undefined) {
    const branch = ok(s['if'], v) ? s['then'] : s['else'];
    if (branch !== undefined) check(branch as JsonSchema, v, at, root, errors);
  }
}

/** Problems of `value` against `schema` (`<json path>: <why>`). Empty: valid. */
export function validateJson(schema: JsonSchema, value: unknown): string[] {
  const errors: string[] = [];
  check(schema, value, '', schema, errors);
  return errors;
}
