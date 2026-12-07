import { describe, expect, it } from 'vitest';
import { renderTemplate, renderPrompt, templateVariables } from '../../../src/intelligence/prompts/template.js';
import type { PromptTemplate } from '../../../src/intelligence/prompts/types.js';

function template(t: string): PromptTemplate {
  return {
    id: 't@1',
    name: 't',
    version: '1',
    template: t,
    variables: templateVariables(t),
    createdAt: new Date(0).toISOString(),
  };
}

describe('template rendering (IN-012)', () => {
  it('extracts variables in order, deduplicated', () => {
    expect(templateVariables('Hello {{name}}, you are {{age}} and {{name}} again.')).toEqual(['name', 'age']);
  });

  it('trims whitespace inside placeholders', () => {
    expect(templateVariables('Hi {{ name }}!')).toEqual(['name']);
  });

  it('renders a simple substitution', () => {
    const out = renderTemplate('Hello {{name}}!', { name: 'World' }, 'greet', '1');
    expect(out.text).toBe('Hello World!');
    expect(out.missing).toEqual([]);
    expect(out.name).toBe('greet');
    expect(out.version).toBe('1');
  });

  it('reports missing variables (non-strict) and leaves the placeholder', () => {
    const out = renderTemplate('Hi {{name}}, {{title}}', { name: 'A' }, 'p', '1', false);
    expect(out.text).toBe('Hi A, {{title}}');
    expect(out.missing).toEqual(['title']);
  });

  it('throws on missing variables in strict mode', () => {
    expect(() => renderTemplate('Hi {{name}}, {{title}}', { name: 'A' }, 'p', '1', true)).toThrow(/title/);
  });

  it('renders a PromptTemplate (strict by default)', () => {
    const t = template('You are {{role}}. Answer: {{question}}');
    const out = renderPrompt(t, { role: 'assistant', question: '42' });
    expect(out.text).toBe('You are assistant. Answer: 42');
    expect(out.missing).toEqual([]);
  });

  it('strict renderPrompt throws on a hole', () => {
    const t = template('Only {{a}} here');
    expect(() => renderPrompt(t, {})).toThrow(/a/);
  });

  it('substitutes values that contain braces safely', () => {
    const out = renderTemplate('Value: {{v}}', { v: 'a {{not-a-var}} b' }, 'p', '1');
    expect(out.text).toBe('Value: a {{not-a-var}} b');
  });
});
