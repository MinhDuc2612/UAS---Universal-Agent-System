/**
 * UAS — Prompt management barrel (IN-012).
 *
 * Public entry point for the prompt layer: the `PromptManager` (versioned
 * registry + rendering + testing + injection detection), the `PromptRegistry`,
 * the template renderer, the test harness, and the injection detector.
 */
export { PromptManager, type PromptManagerOptions } from './prompt-manager.js';
export { PromptRegistry, promptId, compareVersions } from './registry.js';
export { renderTemplate, renderPrompt, templateVariables } from './template.js';
export { runPromptTests } from './testing.js';
export { detectInjection, assertNoInjection, InjectionBlockedError } from './injection.js';
export type {
  AssertionResult,
  InjectionCategory,
  InjectionFinding,
  InjectionOptions,
  InjectionReport,
  InjectionSeverity,
  PromptAssertion,
  PromptTemplate,
  PromptTestCase,
  PromptTestResult,
  PromptTestSuiteResult,
  RegisterPromptOptions,
  RenderedPrompt,
} from './types.js';
