/**
 * UAS — Memory document format (`ecc.memory.v1`).
 *
 * A memory is a Markdown document with a JSON frontmatter block. Markdown is
 * the source of truth; the SQLite index (see `vault.ts`) is a derived,
 * rebuildable cache for fast search.
 *
 * The format is intentionally compatible with the ECC memory vault so that
 * imported ECC memories round-trip unchanged.
 */

export const MEMORY_SCHEMA_VERSION = 'ecc.memory.v1';

export const MEMORY_KINDS = Object.freeze([
  'context',
  'decision',
  'fact',
  'handoff',
  'lesson',
  'note',
  'preference',
  'runbook',
] as const);

export const MEMORY_SCOPES = Object.freeze(['project', 'team', 'user'] as const);
export const MEMORY_TRUST_STATES = Object.freeze(['unreviewed'] as const);
export const MEMORY_STATUSES = Object.freeze(['active', 'rejected', 'superseded'] as const);

export type MemoryKind = (typeof MEMORY_KINDS)[number];
export type MemoryScope = (typeof MEMORY_SCOPES)[number];
export type MemoryTrust = (typeof MEMORY_TRUST_STATES)[number];
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_DOCUMENT_BYTES = 128 * 1024;
export const MAX_TITLE_CHARS = 200;
export const MAX_TAGS = 32;
export const MAX_LINKS = 64;
export const MAX_TARGETS = 32;

const MEMORY_ID_PATTERN = /^mem_[a-z0-9][a-z0-9_-]{2,127}$/;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** A fully validated memory record (in-memory shape). */
export interface MemoryDocument {
  schema: typeof MEMORY_SCHEMA_VERSION;
  id: string;
  title: string;
  kind: MemoryKind;
  scope: MemoryScope;
  trust: MemoryTrust;
  status: MemoryStatus;
  sourceHarness: string;
  targetHarnesses: string[];
  tags: string[];
  links: string[];
  createdAt: string;
  updatedAt: string;
  body: string;
}

/** Frontmatter field order: [serialized key, object key]. */
const FRONTMATTER_FIELDS: ReadonlyArray<readonly [string, keyof MemoryDocument]> = [
  ['schema', 'schema'],
  ['id', 'id'],
  ['title', 'title'],
  ['kind', 'kind'],
  ['scope', 'scope'],
  ['trust', 'trust'],
  ['status', 'status'],
  ['source_harness', 'sourceHarness'],
  ['target_harnesses', 'targetHarnesses'],
  ['tags', 'tags'],
  ['links', 'links'],
  ['created_at', 'createdAt'],
  ['updated_at', 'updatedAt'],
];
const FRONTMATTER_KEYS = new Map<string, keyof MemoryDocument>(FRONTMATTER_FIELDS);

/** Detect control characters and bidirectional formatting characters. */
export function hasUnsafeControlCharacters(value: string, allowBodyWhitespace = false): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined) continue;
    const allowedWhitespace = allowBodyWhitespace && (codePoint === 0x09 || codePoint === 0x0a || codePoint === 0x0d);
    const isControl = (codePoint <= 0x1f && !allowedWhitespace) || (codePoint >= 0x7f && codePoint <= 0x9f);
    const isBidirectional =
      (codePoint >= 0x202a && codePoint <= 0x202e) || (codePoint >= 0x2066 && codePoint <= 0x2069);
    if (isControl || isBidirectional) return true;
  }
  return false;
}

export function asNonEmptyString(value: unknown, label: string, maxChars = 10_000): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  const normalized = value.trim();
  if (normalized.length > maxChars) {
    throw new Error(`${label} is too long (maximum ${maxChars} characters).`);
  }
  if (hasUnsafeControlCharacters(normalized)) {
    throw new Error(`${label} must not contain control or bidirectional formatting characters.`);
  }
  return normalized;
}

export function validateEnum<T extends readonly string[]>(value: unknown, allowed: T, label: string): T[number] {
  const normalized = asNonEmptyString(value, label, 64);
  if (!allowed.includes(normalized as T[number])) {
    throw new Error(`${label} must be one of: ${allowed.join(', ')}.`);
  }
  return normalized as T[number];
}

export function validateSlug(value: unknown, label: string): string {
  const normalized = asNonEmptyString(value, label, 64);
  if (!SLUG_PATTERN.test(normalized)) {
    throw new Error(`${label} must be a lowercase letters/numbers slug.`);
  }
  return normalized;
}

export function validateMemoryId(value: unknown): string {
  const normalized = asNonEmptyString(value, 'memory id', 132);
  if (!MEMORY_ID_PATTERN.test(normalized)) {
    throw new Error('memory id must match mem_<lowercase-id> and cannot contain a path.');
  }
  return normalized;
}

export function uniqueStrings(
  values: unknown,
  opts: { label: string; limit: number; validator: (v: unknown) => string }
): string[] {
  if (!Array.isArray(values)) {
    throw new Error(`${opts.label} must be an array.`);
  }
  if (values.length > opts.limit) {
    throw new Error(`${opts.label} has too many values (maximum ${opts.limit}).`);
  }
  const result: string[] = [];
  for (const value of values) {
    const normalized = opts.validator(value);
    if (result.includes(normalized)) {
      throw new Error(`${opts.label} must not contain duplicate values.`);
    }
    result.push(normalized);
  }
  return result;
}

export function validateTimestamp(value: unknown, label: string): string {
  const normalized = asNonEmptyString(value, label, 64);
  const parsed = new Date(normalized);
  if (
    !ISO_TIMESTAMP_PATTERN.test(normalized) ||
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString() !== normalized
  ) {
    throw new Error(`${label} must be an ISO-8601 timestamp.`);
  }
  return normalized;
}

function normalizeBody(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error('memory body must be a string.');
  }
  if (hasUnsafeControlCharacters(value, true)) {
    throw new Error('memory body must not contain unsafe control or bidirectional formatting characters.');
  }
  const normalized = value.trim();
  if (normalized.length === 0) {
    throw new Error('memory body must contain non-whitespace context.');
  }
  if (Buffer.byteLength(normalized, 'utf8') > MAX_BODY_BYTES) {
    throw new Error(`memory body is too large (maximum ${MAX_BODY_BYTES} bytes).`);
  }
  return normalized;
}

/** Validate and normalize a raw memory object into a canonical `MemoryDocument`. */
export function normalizeMemory(raw: Record<string, unknown>): MemoryDocument {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('memory must be an object.');
  }
  if (raw.schema !== MEMORY_SCHEMA_VERSION) {
    throw new Error('Unsupported memory schema.');
  }
  const targetHarnesses = uniqueStrings(raw.targetHarnesses, {
    label: 'target harnesses',
    limit: MAX_TARGETS,
    validator: (v) => validateSlug(v, 'target harness'),
  });
  if (targetHarnesses.length === 0) {
    throw new Error('target harnesses must contain at least one harness or "all".');
  }
  return {
    schema: MEMORY_SCHEMA_VERSION,
    id: validateMemoryId(raw.id),
    title: asNonEmptyString(raw.title, 'memory title', MAX_TITLE_CHARS),
    kind: validateEnum(raw.kind, MEMORY_KINDS, 'memory kind'),
    scope: validateEnum(raw.scope, MEMORY_SCOPES, 'memory scope'),
    trust: validateEnum(raw.trust, MEMORY_TRUST_STATES, 'memory trust'),
    status: validateEnum(raw.status, MEMORY_STATUSES, 'memory status'),
    sourceHarness: validateSlug(raw.sourceHarness, 'source harness'),
    targetHarnesses,
    tags: uniqueStrings(raw.tags, { label: 'tags', limit: MAX_TAGS, validator: (v) => validateSlug(v, 'tag') }),
    links: uniqueStrings(raw.links, { label: 'links', limit: MAX_LINKS, validator: (v) => validateMemoryId(v) }),
    createdAt: validateTimestamp(raw.createdAt, 'created_at'),
    updatedAt: validateTimestamp(raw.updatedAt, 'updated_at'),
    body: normalizeBody(raw.body),
  };
}

/** Serialize a memory into a Markdown document with JSON frontmatter. */
export function serializeMemoryDocument(memory: MemoryDocument): string {
  const normalized = normalizeMemory(memory as unknown as Record<string, unknown>);
  const metadata = FRONTMATTER_FIELDS.map(
    ([serializedKey, objectKey]) => `${serializedKey}: ${JSON.stringify(normalized[objectKey])}`
  ).join('\n');
  const body = normalized.body.length > 0 ? `\n\n${normalized.body}` : '';
  return `---\n${metadata}\n---${body}\n`;
}

/** Parse a Markdown memory document back into a canonical `MemoryDocument`. */
export function parseMemoryDocument(source: string, sourcePath = '<memory>'): MemoryDocument {
  if (typeof source !== 'string') {
    throw new Error(`Memory document ${sourcePath} must be a string.`);
  }
  const openingMarker = /^---\r?\n/.exec(source);
  if (!openingMarker) {
    throw new Error(`Memory document ${sourcePath} must start with --- frontmatter.`);
  }
  if (Buffer.byteLength(source, 'utf8') > MAX_DOCUMENT_BYTES) {
    throw new Error(`Memory document ${sourcePath} is too large.`);
  }

  const remainder = source.slice(openingMarker[0].length);
  const closingMarker = /\r?\n---(?=\r?\n|$)/.exec(remainder);
  if (!closingMarker) {
    throw new Error(`Memory document ${sourcePath} has no closing frontmatter marker.`);
  }

  const frontmatterSource = remainder.slice(0, closingMarker.index);
  const values: Record<string, unknown> = {};
  const seen = new Set<string>();
  for (const line of frontmatterSource.split(/\r?\n/)) {
    const separator = line.indexOf(':');
    if (separator <= 0) {
      throw new Error(`Invalid memory frontmatter line in ${sourcePath}.`);
    }
    const serializedKey = line.slice(0, separator).trim();
    const objectKey = FRONTMATTER_KEYS.get(serializedKey);
    if (!objectKey) {
      throw new Error(`Unknown memory frontmatter field in ${sourcePath}.`);
    }
    if (seen.has(objectKey)) {
      throw new Error(`Duplicate memory frontmatter field in ${sourcePath}.`);
    }
    const rawValue = line.slice(separator + 1).trim();
    let parsedValue: unknown;
    try {
      parsedValue = JSON.parse(rawValue);
    } catch {
      throw new Error(`Memory frontmatter field in ${sourcePath} must use a JSON value.`);
    }
    seen.add(objectKey);
    values[objectKey] = parsedValue;
  }

  const missing = FRONTMATTER_FIELDS.map(([, objectKey]) => objectKey as string).filter(
    (objectKey) => !seen.has(objectKey)
  );
  if (missing.length > 0) {
    throw new Error(`Memory document ${sourcePath} is missing fields: ${missing.join(', ')}.`);
  }

  const afterMarker = remainder.slice(closingMarker.index + closingMarker[0].length);
  const body = afterMarker.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
  return normalizeMemory({ ...values, body });
}
