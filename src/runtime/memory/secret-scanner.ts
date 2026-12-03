/**
 * UAS — Secret scanner (SG-003).
 *
 * Detects known credential shapes in text before any write. The memory vault
 * (and any other write path) MUST call `findPotentialSecrets` and reject the
 * write when it returns a non-empty list — secrets are rejected *before*
 * anything is persisted.
 *
 * Patterns are intentionally conservative (known provider shapes). This is a
 * first line of defense, not a guarantee: unknown secret formats can still
 * slip through.
 */

interface SecretPattern {
  label: string;
  pattern: RegExp;
}

export const SECRET_PATTERNS: readonly SecretPattern[] = Object.freeze([
  { label: 'provider API key', pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/i },
  { label: 'Stripe key', pattern: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}\b/ },
  { label: 'npm token', pattern: /\bnpm_[A-Za-z0-9]{20,}\b/ },
  { label: 'Hugging Face token', pattern: /\bhf_[A-Za-z0-9]{20,}\b/ },
  { label: 'GitHub token', pattern: /\bgh[oprsu]_[A-Za-z0-9]{16,}\b/ },
  { label: 'GitHub token', pattern: /\bgithub_pat_[A-Za-z0-9_]{16,}\b/ },
  { label: 'Google API key', pattern: /\bAIza[A-Za-z0-9_-]{16,}\b/ },
  { label: 'Slack token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { label: 'AWS access key', pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/ },
  { label: 'private key', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
]);

/** Recursively collect all string values from a JSON-like structure. */
function collectStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(collectStrings);
  if (value && typeof value === 'object') return Object.values(value).flatMap(collectStrings);
  return [];
}

/**
 * Scan a value (string, or object/array of strings) for known secret shapes.
 * Returns the list of matched secret labels (deduplicated, in pattern order).
 * An empty array means no known secret was detected.
 */
export function findPotentialSecrets(value: unknown): string[] {
  const text = typeof value === 'string' ? value : collectStrings(value).join('\n');
  const labels = SECRET_PATTERNS.filter((item) => item.pattern.test(text)).map((item) => item.label);
  return labels.filter((label, index) => labels.indexOf(label) === index);
}
