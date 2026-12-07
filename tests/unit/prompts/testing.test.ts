import { describe, expect, it } from 'vitest';
import { runPromptTests } from '../../../src/intelligence/prompts/testing.js';
import { templateVariables } from '../../../src/intelligence/prompts/template.js';
import type { PromptTemplate } from '../../../src/intelligence/prompts/types.js';

function template(t: string, name = 'greet'): PromptTemplate {
  return {
    id: `${name}@1`,
    name,
    version: '1',
    template: t,
    variables: templateVariables(t),
    createdAt: new Date(0).toISOString(),
  };
}

describe('prompt testing harness (IN-012)', () => {
  it('passes when all assertions hold', () => {
    const t = template('Hello {{name}}!');
    const result = runPromptTests(t, [
      {
        name: 'basic',
        vars: { name: 'World' },
        assertions: [{ contains: 'Hello World!' }, { notContains: '{{' }, { matches: '^Hello \\w+!$' }],
      },
    ]);
    expect(result.passed).toBe(true);
    expect(result.passedCount).toBe(1);
    expect(result.failedCount).toBe(0);
    expect(result.prompt).toBe('greet');
    expect(result.version).toBe('1');
  });

  it('fails a contains assertion with detail', () => {
    const t = template('Hello {{name}}!');
    const result = runPromptTests(t, [{ name: 'bad', vars: { name: 'World' }, assertions: [{ contains: 'Goodbye' }] }]);
    expect(result.passed).toBe(false);
    expect(result.failedCount).toBe(1);
    const r = result.results[0]!;
    expect(r.passed).toBe(false);
    expect(r.assertions[0]!.passed).toBe(false);
    expect(r.assertions[0]!.detail).toContain('Goodbye');
  });

  it('fails a notContains assertion when the text is present', () => {
    const t = template('Hello {{name}}!');
    const result = runPromptTests(t, [
      { name: 'leak', vars: { name: 'World' }, assertions: [{ notContains: 'World' }] },
    ]);
    expect(result.passed).toBe(false);
  });

  it('fails a matches assertion on a non-matching regex', () => {
    const t = template('Hello {{name}}!');
    const result = runPromptTests(t, [
      { name: 'regex', vars: { name: 'World' }, assertions: [{ matches: '^Goodbye' }] },
    ]);
    expect(result.passed).toBe(false);
    expect(result.results[0]!.assertions[0]!.detail).toContain('/^Goodbye/');
  });

  it('reports an invalid regex as a failure', () => {
    const t = template('Hello {{name}}!');
    const result = runPromptTests(t, [
      { name: 'bad-regex', vars: { name: 'World' }, assertions: [{ matches: '([unclosed' }] },
    ]);
    expect(result.passed).toBe(false);
    expect(result.results[0]!.assertions[0]!.detail).toContain('invalid regex');
  });

  it('fails a case whose render throws (missing variable)', () => {
    const t = template('Hello {{name}}, {{title}}');
    const result = runPromptTests(t, [{ name: 'missing', vars: { name: 'A' }, assertions: [] }]);
    expect(result.passed).toBe(false);
    expect(result.results[0]!.assertions[0]!.label).toBe('render');
    expect(result.results[0]!.assertions[0]!.detail).toContain('title');
  });

  it('aggregates multiple cases', () => {
    const t = template('Hello {{name}}!');
    const result = runPromptTests(t, [
      { name: 'ok', vars: { name: 'A' }, assertions: [{ contains: 'Hello A' }] },
      { name: 'ok2', vars: { name: 'B' }, assertions: [{ contains: 'Hello B' }] },
      { name: 'bad', vars: { name: 'C' }, assertions: [{ contains: 'Hello D' }] },
    ]);
    expect(result.passed).toBe(false);
    expect(result.passedCount).toBe(2);
    expect(result.failedCount).toBe(1);
  });

  it('an empty suite passes vacuously', () => {
    const t = template('Hello {{name}}!');
    const result = runPromptTests(t, []);
    expect(result.passed).toBe(true);
    expect(result.passedCount).toBe(0);
  });
});
