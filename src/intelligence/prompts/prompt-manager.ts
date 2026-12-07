/**
 * UAS — Prompt manager (IN-012).
 *
 * The local-first composite for prompt management: a versioned `PromptRegistry`
 * plus rendering, a testing harness, and injection detection. Callers register
 * templates, render them (with fail-closed injection detection on untrusted
 * variable values), test them, and list/inspect versions.
 *
 * Local-first: storage-backed, no network, no model.
 */
import type { StorageBackend } from '../../runtime/storage/index.js';
import { PromptRegistry } from './registry.js';
import { renderPrompt } from './template.js';
import { runPromptTests } from './testing.js';
import { detectInjection, assertNoInjection } from './injection.js';
import type {
  InjectionOptions,
  InjectionReport,
  PromptTemplate,
  PromptTestCase,
  PromptTestSuiteResult,
  RegisterPromptOptions,
  RenderedPrompt,
} from './types.js';

export interface PromptManagerOptions {
  /** The storage backend for the prompt registry. */
  readonly storage: StorageBackend;
  /**
   * When true (default), `render` runs injection detection on every variable
   * value and throws `InjectionBlockedError` on a `block` finding. Set false to
   * render without the injection gate (e.g. for trusted, static prompts).
   */
  readonly injectionGate?: boolean;
  /** Injection-detection policy applied when the gate is on. */
  readonly injection?: InjectionOptions;
}

/**
 * The prompt manager (IN-012).
 */
export class PromptManager {
  readonly registry: PromptRegistry;
  private readonly injectionGate: boolean;
  private readonly injectionOptions: InjectionOptions;

  constructor(options: PromptManagerOptions) {
    this.registry = new PromptRegistry({ storage: options.storage });
    this.injectionGate = options.injectionGate ?? true;
    this.injectionOptions = options.injection ?? {};
  }

  /** Register (or replace) a prompt template version. */
  register(options: RegisterPromptOptions): PromptTemplate {
    return this.registry.register(options);
  }

  /** Get a template by name (latest) or `(name, version)`. */
  get(name: string, version?: string): PromptTemplate | undefined {
    return this.registry.get(name, version);
  }

  /**
   * Render a registered prompt by name (latest, or a specific version) with the
   * given variables. When the injection gate is on, every variable value is
   * scanned first and a `block` finding throws `InjectionBlockedError` (the
   * prompt is never built from tainted input).
   */
  render(name: string, vars: Record<string, string>, version?: string): RenderedPrompt {
    const template = this.registry.get(name, version);
    if (template === undefined) {
      throw new Error(`Prompt '${name}'${version !== undefined ? `@${version}` : ''} is not registered`);
    }
    if (this.injectionGate) {
      for (const value of Object.values(vars)) {
        assertNoInjection(value, this.injectionOptions);
      }
    }
    return renderPrompt(template, vars);
  }

  /**
   * Render a template with the injection gate disabled (trusted/static use).
   * Use `render` for anything that may carry untrusted input.
   */
  renderTrusted(name: string, vars: Record<string, string>, version?: string): RenderedPrompt {
    const template = this.registry.get(name, version);
    if (template === undefined) {
      throw new Error(`Prompt '${name}'${version !== undefined ? `@${version}` : ''} is not registered`);
    }
    return renderPrompt(template, vars);
  }

  /** Scan arbitrary text for injection attempts (no prompt involved). */
  scan(text: string, options?: InjectionOptions): InjectionReport {
    return detectInjection(text, options ?? this.injectionOptions);
  }

  /** Run a test suite against a registered prompt (latest or specific version). */
  test(name: string, cases: readonly PromptTestCase[], version?: string): PromptTestSuiteResult {
    const template = this.registry.get(name, version);
    if (template === undefined) {
      throw new Error(`Prompt '${name}'${version !== undefined ? `@${version}` : ''} is not registered`);
    }
    return runPromptTests(template, cases);
  }

  /** The latest version string for a name, or undefined. */
  latestVersion(name: string): string | undefined {
    return this.registry.latestVersion(name);
  }

  /** All registered prompt names. */
  names(): readonly string[] {
    return this.registry.names();
  }

  /** All templates (every version), sorted. */
  list(): readonly PromptTemplate[] {
    return this.registry.list();
  }

  /** The versions of a prompt, ascending. */
  versions(name: string): readonly string[] {
    return this.registry.versions(name);
  }

  /** Remove a `(name, version)`. */
  remove(name: string, version: string): boolean {
    return this.registry.remove(name, version);
  }

  /** Remove all prompts. */
  clear(): void {
    this.registry.clear();
  }
}
