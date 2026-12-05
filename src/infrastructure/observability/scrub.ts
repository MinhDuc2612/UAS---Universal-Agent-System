/**
 * UAS — Trace secret scrubbing (IF-002, per SG-003).
 *
 * Traces are persisted to disk and must never contain credentials. Every
 * payload passed through the tracer is run through `scrubSecrets`, which
 * deep-copies the value and replaces any string matching a known secret shape
 * (reusing the SG-003 scanner) with a redaction marker.
 *
 * This is a first line of defense, not a guarantee: unknown secret formats can
 * still slip through. The marker records *which* shape was detected so the
 * scrub is auditable without leaking the secret.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { findPotentialSecrets } from '../../runtime/memory/secret-scanner.js';

function redactString(value: string): string {
  const labels = findPotentialSecrets(value);
  if (labels.length === 0) return value;
  return `[REDACTED:${labels.join(', ')}]`;
}

/**
 * Deep-copy a JSON-like value, redacting any string that matches a known
 * secret shape. Non-string leaves are returned unchanged.
 */
export function scrubSecrets(value: unknown): unknown {
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map(scrubSecrets);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      out[key] = scrubSecrets(val);
    }
    return out;
  }
  return value;
}

/**
 * Make a folder for local run data (traces, audit) with a `.gitignore` of `*`,
 * so the data never ends up in a commit of the user's project.
 */
export function ensureLocalDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const ignore = join(dir, '.gitignore');
  if (!existsSync(ignore)) writeFileSync(ignore, '*\n');
}
