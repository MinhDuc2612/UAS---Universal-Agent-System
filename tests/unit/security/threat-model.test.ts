/**
 * UAS — the threat model (SG-009) stays true: a section for every adapter,
 * every file it names exists, and subscription tokens are covered.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const doc = readFileSync('docs/threat-model.md', 'utf8');
/** Files in the providers folder that are shared helpers, not adapters. */
const HELPERS = new Set(['auth.ts', 'capabilities.ts', 'http.ts', 'index.ts', 'interface.ts', 'router.ts']);

describe('SG-009 threat model', () => {
  it('names every adapter', () => {
    const adapters = [
      ...readdirSync('src/interop/adapters')
        .filter((f) => f.endsWith('.ts'))
        .map((f) => `src/interop/adapters/${f}`),
      ...readdirSync('src/intelligence/providers')
        .filter((f) => f.endsWith('.ts') && !HELPERS.has(f))
        .map((f) => `src/intelligence/providers/${f}`),
      'src/interop/acp.ts',
      'src/interop/mcp/',
      'src/interop/api/',
      'src/interop/plugins/',
    ];
    expect(adapters.filter((p) => !doc.includes(`\`${p}\``))).toEqual([]);
  });

  it('every file it names exists, so no mitigation points at code that is gone', () => {
    const paths = [...doc.matchAll(/`((?:src|tests|docs)\/[^`\s]+)`/g)].map((m) => m[1]!.replace(/:\d+$/, ''));
    expect(paths.length).toBeGreaterThan(30);
    expect(paths.filter((p) => !existsSync(p))).toEqual([]);
  });

  it('covers subscription tokens: theft, leakage, misuse', () => {
    const section = doc.split(/^## /m).find((s) => s.startsWith('Subscription tokens')) ?? '';
    for (const word of ['Theft', 'Leakage', 'Misuse']) expect(section).toContain(word);
  });
});
