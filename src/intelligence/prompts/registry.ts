/**
 * UAS — Prompt registry (IN-012).
 *
 * A versioned registry of prompt templates, persisted through the pluggable
 * `StorageBackend` under `prompts/` (survives restarts). Each `(name, version)`
 * is immutable once recorded; a new version is a new record, so the full history
 * is kept and any specific version can always be rendered.
 *
 * Local-first: storage-backed, no network, no model.
 */
import type { StorageBackend } from '../../runtime/storage/index.js';
import { templateVariables } from './template.js';
import type { PromptTemplate, RegisterPromptOptions } from './types.js';

const PROMPT_PREFIX = 'prompts/';
const LATEST_PREFIX = 'prompts/latest/';

/**
 * The versioned prompt registry (IN-012).
 */
export class PromptRegistry {
  private readonly storage: StorageBackend;

  constructor(options: { readonly storage: StorageBackend }) {
    this.storage = options.storage;
  }

  /**
   * Register (or replace) a prompt template version. By default a `(name,
   * version)` that already exists is an error — versions are immutable. Pass
   * `replace: true` to overwrite in place.
   *
   * Returns the recorded template.
   */
  register(options: RegisterPromptOptions): PromptTemplate {
    const id = promptId(options.name, options.version);
    const key = PROMPT_PREFIX + id;
    const existing = this.storage.get<PromptTemplate>(key);
    if (existing !== undefined && !options.replace) {
      throw new Error(
        `Prompt '${options.name}' version '${options.version}' is already registered (pass replace: true to overwrite)`
      );
    }
    const template: PromptTemplate = {
      id,
      name: options.name,
      version: options.version,
      ...(options.description !== undefined ? { description: options.description } : {}),
      template: options.template,
      variables: templateVariables(options.template),
      ...(options.tags !== undefined ? { tags: [...options.tags] } : {}),
      createdAt: new Date().toISOString(),
    };
    this.storage.set(key, template);
    // Track the latest version per name (lexicographic version compare).
    const latestKey = LATEST_PREFIX + options.name;
    const latest = this.storage.get<{ readonly version: string }>(latestKey);
    if (latest === undefined || compareVersions(options.version, latest.version) >= 0) {
      this.storage.set(latestKey, { version: options.version });
    }
    return template;
  }

  /**
   * Get a specific `(name, version)`, or the latest version when `version` is
   * omitted. Returns undefined when absent.
   */
  get(name: string, version?: string): PromptTemplate | undefined {
    const v = version ?? this.latestVersion(name);
    if (v === undefined) return undefined;
    return this.storage.get<PromptTemplate>(PROMPT_PREFIX + promptId(name, v));
  }

  /** The latest version string for a name, or undefined. */
  latestVersion(name: string): string | undefined {
    return this.storage.get<{ readonly version: string }>(LATEST_PREFIX + name)?.version;
  }

  /** All recorded versions for a name, in ascending version order. */
  versions(name: string): readonly string[] {
    const prefix = PROMPT_PREFIX + name + '@';
    const out: string[] = [];
    for (const key of this.storage.keys(prefix)) {
      const template = this.storage.get<PromptTemplate>(key);
      if (template !== undefined) out.push(template.version);
    }
    return out.sort(compareVersions);
  }

  /** All registered prompt names (deduplicated, sorted). */
  names(): readonly string[] {
    const seen = new Set<string>();
    for (const key of this.storage.keys(PROMPT_PREFIX)) {
      if (key.startsWith(LATEST_PREFIX)) continue;
      const template = this.storage.get<PromptTemplate>(key);
      if (template !== undefined) seen.add(template.name);
    }
    return [...seen].sort();
  }

  /**
   * List all templates (every version of every name), sorted by name then
   * version.
   */
  list(): readonly PromptTemplate[] {
    const out: PromptTemplate[] = [];
    for (const key of this.storage.keys(PROMPT_PREFIX)) {
      if (key.startsWith(LATEST_PREFIX)) continue;
      const template = this.storage.get<PromptTemplate>(key);
      if (template !== undefined) out.push(template);
    }
    return out.sort((a, b) => a.name.localeCompare(b.name) || compareVersions(a.version, b.version));
  }

  /** Remove a specific `(name, version)`. Returns true when it existed. */
  remove(name: string, version: string): boolean {
    const removed = this.storage.delete(PROMPT_PREFIX + promptId(name, version));
    // If the removed version was the latest, recompute the latest.
    if (removed && this.latestVersion(name) === version) {
      const remaining = this.versions(name);
      if (remaining.length === 0) {
        this.storage.delete(LATEST_PREFIX + name);
      } else {
        this.storage.set(LATEST_PREFIX + name, { version: remaining[remaining.length - 1]! });
      }
    }
    return removed;
  }

  /** Remove all prompts (templates + latest pointers). */
  clear(): void {
    for (const key of this.storage.keys(PROMPT_PREFIX)) this.storage.delete(key);
  }
}

/** The stable id for a `(name, version)` pair. */
export function promptId(name: string, version: string): string {
  return `${name}@${version}`;
}

/**
 * Compare two version strings. Numeric segments compare numerically; a missing
 * segment is treated as 0 (`1.0` < `1.0.1`, `2` > `1.9.9`). Non-numeric
 * segments fall back to lexicographic compare.
 */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.');
  const pb = b.split('.');
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const sa = pa[i] ?? '0';
    const sb = pb[i] ?? '0';
    const na = Number(sa);
    const nb = Number(sb);
    if (Number.isNaN(na) || Number.isNaN(nb)) {
      const cmp = sa.localeCompare(sb);
      if (cmp !== 0) return cmp;
    } else if (na !== nb) {
      return na - nb;
    }
  }
  return 0;
}
