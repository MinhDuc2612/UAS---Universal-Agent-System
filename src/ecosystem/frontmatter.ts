/**
 * UAS — Minimal YAML frontmatter parser (EC-003, EC-007).
 *
 * ECC and Superpowers capabilities are Markdown with a `---` frontmatter
 * block. We parse only the shapes those sources actually use — no YAML
 * dependency is added. Supports:
 *   - scalar:        `key: value`
 *   - nested object: `key:` followed by indented `sub: value` lines
 *   - list:          `key:` followed by indented `- item` lines
 *   - long text:     `key: >` or `key: |` followed by indented lines
 *
 * Values are kept as strings (lists/objects where present). This is a
 * behavior-preserving read: it never rewrites the source.
 */

export interface ParsedFrontmatter {
  /** Parsed frontmatter fields. Empty object when there is no frontmatter. */
  readonly data: Readonly<Record<string, unknown>>;
  /** The document body after the closing marker. */
  readonly body: string;
}

const OPENING = /^---\r?\n/;
const CLOSING = /\r?\n---(?:\r?\n|$)/;

function stripQuotes(value: string): string {
  const v = value.trim();
  if (v.length >= 2 && ((v[0] === '"' && v.endsWith('"')) || (v[0] === "'" && v.endsWith("'")))) {
    return v.slice(1, -1);
  }
  return v;
}

function isIndented(line: string): boolean {
  return line.length > 0 && (line[0] === ' ' || line[0] === '\t');
}

/** Parse a `key: value` line into a scalar. Returns undefined if not a scalar line. */
function parseScalarLine(line: string): { key: string; value: string } | undefined {
  const idx = line.indexOf(':');
  if (idx <= 0) return undefined;
  const key = line.slice(0, idx).trim();
  if (key.length === 0) return undefined;
  return { key, value: stripQuotes(line.slice(idx + 1).trim()) };
}

/**
 * Parse a Markdown document's frontmatter. A document with no frontmatter
 * returns `{ data: {}, body: source }`.
 */
export function parseFrontmatter(source: string): ParsedFrontmatter {
  const opening = OPENING.exec(source);
  if (!opening) return { data: {}, body: source };

  const rest = source.slice(opening[0].length);
  const closing = CLOSING.exec(rest);
  if (!closing) return { data: {}, body: source };

  const frontmatterSource = rest.slice(0, closing.index);
  const body = rest.slice(closing.index + closing[0].length);
  const data: Record<string, unknown> = {};

  const lines = frontmatterSource.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (line.trim() === '' || isIndented(line)) continue; // skip blanks + nested (handled below)
    const scalar = parseScalarLine(line);
    if (scalar === undefined) continue;

    // Collect the indented block that follows (if any).
    const block: string[] = [];
    let j = i + 1;
    while (j < lines.length) {
      const next = lines[j] ?? '';
      if (next.trim() === '' || isIndented(next)) {
        if (next.trim() !== '') block.push(next.trim());
        j++;
      } else {
        break;
      }
    }

    if (block.length === 0) {
      data[scalar.key] = scalar.value;
    } else if (/^[>|][+-]?$/.test(scalar.value)) {
      data[scalar.key] = block.join(scalar.value.startsWith('>') ? ' ' : '\n');
    } else if (block.every((l) => l.startsWith('- '))) {
      data[scalar.key] = block.map((l) => stripQuotes(l.slice(2)));
    } else {
      const nested: Record<string, string> = {};
      for (const l of block) {
        const s = parseScalarLine(l);
        if (s !== undefined) nested[s.key] = s.value;
      }
      data[scalar.key] = nested;
    }
    i = j - 1;
  }

  return { data, body };
}
