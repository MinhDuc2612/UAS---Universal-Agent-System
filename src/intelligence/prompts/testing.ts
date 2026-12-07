/**
 * UAS — Prompt testing (IN-012).
 *
 * A deterministic, assertion-based test harness for prompt templates. A test
 * suite is a set of cases: each case renders the template with given variables
 * and asserts properties of the rendered output (contains / notContains /
 * matches). The result reports which cases passed, with the rendered text and
 * per-assertion detail for failures.
 *
 * Local-first: pure in-process, no network, no model. (A model-based/semantic
 * test can be layered on top by a caller; the core harness is assertion-only.)
 */
import type {
  PromptAssertion,
  PromptTemplate,
  PromptTestCase,
  PromptTestResult,
  PromptTestSuiteResult,
  AssertionResult,
} from './types.js';
import { renderPrompt } from './template.js';

/**
 * Run one assertion against a rendered string.
 */
function runAssertion(assertion: PromptAssertion, rendered: string): AssertionResult {
  const label = assertion.label ?? describeAssertion(assertion);
  if (assertion.contains !== undefined) {
    const ok = rendered.includes(assertion.contains);
    return {
      label,
      passed: ok,
      ...(ok ? {} : { detail: `expected to contain ${JSON.stringify(assertion.contains)}` }),
    };
  }
  if (assertion.notContains !== undefined) {
    const ok = !rendered.includes(assertion.notContains);
    return {
      label,
      passed: ok,
      ...(ok ? {} : { detail: `expected NOT to contain ${JSON.stringify(assertion.notContains)}` }),
    };
  }
  if (assertion.matches !== undefined) {
    let re: RegExp;
    try {
      re = new RegExp(assertion.matches);
    } catch (err) {
      return { label, passed: false, detail: `invalid regex: ${String(err)}` };
    }
    const ok = re.test(rendered);
    return {
      label,
      passed: ok,
      ...(ok ? {} : { detail: `expected to match /${assertion.matches}/` }),
    };
  }
  // An assertion with no fields is a no-op (passes).
  return { label, passed: true };
}

/** A short description of an assertion (for the result label). */
function describeAssertion(assertion: PromptAssertion): string {
  if (assertion.contains !== undefined) return `contains ${JSON.stringify(assertion.contains)}`;
  if (assertion.notContains !== undefined) return `notContains ${JSON.stringify(assertion.notContains)}`;
  if (assertion.matches !== undefined) return `matches /${assertion.matches}/`;
  return 'noop';
}

/**
 * Run a test suite against a template.
 *
 * @param template  The template to test.
 * @param cases     The test cases.
 * @returns A suite result: overall pass + per-case results.
 */
export function runPromptTests(template: PromptTemplate, cases: readonly PromptTestCase[]): PromptTestSuiteResult {
  const results: PromptTestResult[] = [];
  for (const testCase of cases) {
    let rendered: string;
    let renderError: string | undefined;
    try {
      rendered = renderPrompt(template, testCase.vars).text;
    } catch (err) {
      rendered = '';
      renderError = String(err);
    }
    const assertions: AssertionResult[] =
      renderError !== undefined
        ? [{ label: 'render', passed: false, detail: renderError }]
        : testCase.assertions.map((a) => runAssertion(a, rendered));
    const passed = assertions.every((a) => a.passed);
    results.push({ testCase: testCase.name, passed, rendered, assertions });
  }
  const passedCount = results.filter((r) => r.passed).length;
  return {
    prompt: template.name,
    version: template.version,
    passed: passedCount === results.length,
    results,
    passedCount,
    failedCount: results.length - passedCount,
  };
}
