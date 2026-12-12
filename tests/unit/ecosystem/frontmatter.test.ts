/**
 * EC-003/EC-007 — frontmatter parser unit tests.
 */
import { describe, expect, it } from 'vitest';
import { parseFrontmatter } from '../../../src/ecosystem/frontmatter.js';

describe('parseFrontmatter', () => {
  it('returns empty data and full body when there is no frontmatter', () => {
    const { data, body } = parseFrontmatter('# Title\n\nBody text.');
    expect(data).toEqual({});
    expect(body).toBe('# Title\n\nBody text.');
  });

  it('parses scalar fields', () => {
    const { data, body } = parseFrontmatter('---\nname: architect\ndescription: A specialist\n---\n\n# Role');
    expect(data).toEqual({ name: 'architect', description: 'A specialist' });
    expect(body).toBe('\n# Role');
  });

  it('strips surrounding quotes from scalar values', () => {
    const { data } = parseFrontmatter('---\nname: "quoted"\ntitle: \'single\'\n---\n');
    expect(data).toEqual({ name: 'quoted', title: 'single' });
  });

  it('parses a list block', () => {
    const { data } = parseFrontmatter('---\ntools:\n  - Read\n  - Grep\n  - Glob\n---\n');
    expect(data).toEqual({ tools: ['Read', 'Grep', 'Glob'] });
  });

  it('parses a nested object block', () => {
    const { data } = parseFrontmatter('---\nmetadata:\n  origin: ECC\n  version: 1\n---\n');
    expect(data).toEqual({ metadata: { origin: 'ECC', version: '1' } });
  });

  it('parses long text on the next lines', () => {
    const { data } = parseFrontmatter('---\na: >\n  one\n  two: 2\nb: |-\n  - one\n  two\nc: x\n---\n');
    expect(data).toEqual({ a: 'one two: 2', b: '- one\ntwo', c: 'x' });
  });

  it('mixes scalars, lists and nested blocks', () => {
    const { data } = parseFrontmatter('---\nname: x\ndescription: d\nmodel: opus\ntools:\n  - A\nmeta:\n  k: v\n---\n');
    expect(data).toEqual({ name: 'x', description: 'd', model: 'opus', tools: ['A'], meta: { k: 'v' } });
  });

  it('handles CRLF line endings', () => {
    const { data } = parseFrontmatter('---\r\nname: crlf\r\ndescription: d\r\n---\r\nbody');
    expect(data).toEqual({ name: 'crlf', description: 'd' });
  });

  it('returns no frontmatter when the closing marker is missing', () => {
    const { data, body } = parseFrontmatter('---\nname: incomplete\nno closing');
    expect(data).toEqual({});
    expect(body).toBe('---\nname: incomplete\nno closing');
  });
});
