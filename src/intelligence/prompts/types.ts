/**
 * UAS — Prompt management shared types (IN-012).
 *
 * The local-first prompt layer: a versioned registry of prompt templates,
 * deterministic template rendering, a testing harness (assertions over the
 * rendered output), and prompt-injection detection (detect + block).
 *
 * Everything works offline: templates are plain text, rendering is in-process,
 * tests are assertion-based, and injection detection is pattern-based. A model
 * is only involved when a caller explicitly asks one to (e.g. a semantic test),
 * which is injected — the core never requires a model.
 */
import type { UasId } from '../providers/interface.js';

/**
 * A versioned prompt template. A template is a piece of text with `{{var}}`
 * placeholders. Each `(name, version)` pair is immutable once recorded; a new
 * version is a new record, so history is preserved and a specific version can
 * always be rendered.
 */
export interface PromptTemplate {
  /** Stable id: `<name>@<version>`. */
  readonly id: UasId;
  /** Prompt name (the registry key). */
  readonly name: string;
  /** Semver-ish version string (e.g. `1.0.0`, `2`). */
  readonly version: string;
  /** Human-readable description of what the prompt is for. */
  readonly description?: string;
  /** The template text with `{{var}}` placeholders. */
  readonly template: string;
  /** The declared variables (the `{{var}}` names). */
  readonly variables: readonly string[];
  /** Optional free-form tags (e.g. `system`, `tool`, `rag`). */
  readonly tags?: readonly string[];
  /** When this version was recorded (ISO timestamp). */
  readonly createdAt: string;
}

/** Options for registering a prompt template. */
export interface RegisterPromptOptions {
  readonly name: string;
  readonly version: string;
  readonly template: string;
  readonly description?: string;
  readonly tags?: readonly string[];
  /**
   * Allow overwriting an existing `(name, version)`. Versions are immutable by
   * default; set this to replace a version in place.
   */
  readonly replace?: boolean;
}

/** The result of rendering a template. */
export interface RenderedPrompt {
  /** The prompt name. */
  readonly name: string;
  /** The version that was rendered. */
  readonly version: string;
  /** The fully-substituted text. */
  readonly text: string;
  /** Any variables that were missing (empty in strict mode, which throws). */
  readonly missing: readonly string[];
}

/** A single assertion in a prompt test. */
export interface PromptAssertion {
  /** The rendered output must contain this substring. */
  readonly contains?: string;
  /** The rendered output must NOT contain this substring. */
  readonly notContains?: string;
  /** The rendered output must match this regular expression. */
  readonly matches?: string;
  /** A short label for this assertion (shown in results). */
  readonly label?: string;
}

/** A test case for a prompt template. */
export interface PromptTestCase {
  /** A short name for this test case. */
  readonly name: string;
  /** The variables to render the template with. */
  readonly vars: Record<string, string>;
  /** The assertions the rendered output must satisfy. */
  readonly assertions: readonly PromptAssertion[];
}

/** The result of one assertion. */
export interface AssertionResult {
  readonly label: string;
  readonly passed: boolean;
  /** A human-readable reason when the assertion failed. */
  readonly detail?: string;
}

/** The result of one test case. */
export interface PromptTestResult {
  readonly testCase: string;
  readonly passed: boolean;
  readonly rendered: string;
  readonly assertions: readonly AssertionResult[];
}

/** The result of a full test suite run. */
export interface PromptTestSuiteResult {
  readonly prompt: string;
  readonly version: string;
  readonly passed: boolean;
  readonly results: readonly PromptTestResult[];
  /** Number of test cases that passed. */
  readonly passedCount: number;
  /** Number of test cases that failed. */
  readonly failedCount: number;
}

/** The category of a prompt-injection finding. */
export type InjectionCategory =
  'instruction-override' | 'role-hijack' | 'secret-extraction' | 'jailbreak' | 'delimiter-escape' | 'encoded-payload';

/** How a finding should be handled. */
export type InjectionSeverity = 'block' | 'warn' | 'off';

/** A single detected injection finding. */
export interface InjectionFinding {
  readonly category: InjectionCategory;
  readonly severity: InjectionSeverity;
  /** The matched text (a short snippet, not the whole input). */
  readonly match: string;
  /** A short human-readable explanation. */
  readonly reason: string;
}

/** The result of scanning a text for injection attempts. */
export interface InjectionReport {
  /** True when at least one finding has `block` severity. */
  readonly blocked: boolean;
  readonly findings: readonly InjectionFinding[];
}

/** Options for injection detection. */
export interface InjectionOptions {
  /**
   * Per-category severity. Defaults: every category is `block`. Set a category
   * to `warn` (report, don't block) or `off` (ignore).
   */
  readonly policy?: Partial<Record<InjectionCategory, InjectionSeverity>>;
  /** Maximum length of the matched snippet to record. Defaults to 80. */
  readonly maxMatchLength?: number;
}
