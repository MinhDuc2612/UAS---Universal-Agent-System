/**
 * UAS — Prompt template rendering (IN-012).
 *
 * A deterministic, dependency-free template renderer. Placeholders are
 * `{{var}}` (optional surrounding whitespace is trimmed: `{{ var }}`). Rendering
 * substitutes every declared variable; an unknown `{{var}}` in the template is
 * reported as *missing* (in strict mode it throws, so a prompt is never silently
 * half-filled).
 *
 * Local-first: pure string processing, no network, no model.
 */
import type { PromptTemplate, RenderedPrompt } from './types.js';

/** Matches a `{{var}}` placeholder (trimmed inner name). */
const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

/**
 * Extract the `{{var}}` names from a template, in order of first appearance,
 * deduplicated.
 */
export function templateVariables(template: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of template.matchAll(PLACEHOLDER)) {
    const name = match[1];
    if (name !== undefined && !seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

/**
 * Render a template with the given variables.
 *
 * @param template  The template text with `{{var}}` placeholders.
 * @param vars      The variable values.
 * @param name      The prompt name (recorded on the result).
 * @param version   The version (recorded on the result).
 * @param strict    When true, throw on a missing variable. Defaults to false
 *                  (missing variables are left as `{{var}}` and reported).
 */
export function renderTemplate(
  template: string,
  vars: Record<string, string>,
  name: string,
  version: string,
  strict = false
): RenderedPrompt {
  const missing: string[] = [];
  const text = template.replace(PLACEHOLDER, (raw, varName: string) => {
    if (Object.prototype.hasOwnProperty.call(vars, varName)) {
      return vars[varName] as string;
    }
    missing.push(varName);
    return raw;
  });

  if (strict && missing.length > 0) {
    throw new Error(`Missing variables for prompt '${name}': ${missing.join(', ')}`);
  }

  return { name, version, text, missing };
}

/**
 * Render a `PromptTemplate` with the given variables (strict by default: a
 * template is never rendered with a hole in it).
 */
export function renderPrompt(template: PromptTemplate, vars: Record<string, string>, strict = true): RenderedPrompt {
  return renderTemplate(template.template, vars, template.name, template.version, strict);
}
