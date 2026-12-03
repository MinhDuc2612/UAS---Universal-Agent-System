/**
 * UAS — Secret scrubbing tests (IF-002, per SG-003).
 */
import { describe, expect, it } from 'vitest';
import { scrubSecrets } from '../../../src/infrastructure/observability/scrub.js';

describe('scrubSecrets (IF-002)', () => {
  it('redacts a known provider API key shape', () => {
    const out = scrubSecrets('key is sk-abcdef1234567890abcdef here') as string;
    expect(out).toContain('[REDACTED:provider API key]');
    expect(out).not.toContain('sk-abcdef1234567890abcdef');
  });

  it('redacts a GitHub token shape', () => {
    const out = scrubSecrets('token ghp_abcdefghijklmnop1234') as string;
    expect(out).toContain('[REDACTED:GitHub token]');
    expect(out).not.toContain('ghp_abcdefghijklmnop1234');
  });

  it('passes a clean string through unchanged', () => {
    expect(scrubSecrets('hello world, no secrets')).toBe('hello world, no secrets');
  });

  it('redacts secrets nested in objects and arrays', () => {
    const out = scrubSecrets({
      header: { authorization: 'Bearer sk-abcdef1234567890abcdef' },
      list: ['clean', 'hf_abcdefghijklmnopqrst'],
    }) as Record<string, unknown>;
    const header = out.header as Record<string, string>;
    expect(header.authorization).toContain('[REDACTED:provider API key]');
    const list = out.list as string[];
    expect(list[0]).toBe('clean');
    expect(list[1]).toContain('[REDACTED:Hugging Face token]');
  });

  it('returns non-string leaves unchanged', () => {
    expect(scrubSecrets(42)).toBe(42);
    expect(scrubSecrets(true)).toBe(true);
    expect(scrubSecrets(null)).toBe(null);
    expect(scrubSecrets(undefined)).toBe(undefined);
  });

  it('deep-copies so the input is not mutated', () => {
    const input = { a: 'sk-abcdef1234567890abcdef' };
    const out = scrubSecrets(input) as Record<string, string>;
    expect(out.a).toContain('[REDACTED:provider API key]');
    // The original input is untouched.
    expect(input.a).toBe('sk-abcdef1234567890abcdef');
  });
});
