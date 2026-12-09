/**
 * UAS — Inherited ECC content in the runtime (SE-001 – SE-004, SE-007).
 *
 * The M7 importer (EC-003) registers ECC content; this module turns those
 * registry records into things the runtime uses:
 *
 * - SE-001 agents   → a run profile (system prompt + allowed tools)
 * - SE-002 commands → a task prompt (`$ARGUMENTS` filled in)
 * - SE-003 skills   → text loaded into the system prompt
 * - SE-004 rules    → rule-pack text applied to the system prompt
 * - SE-007 contexts → the system prompt of the dev/research/review profile
 *
 * Hooks (SE-005) live in `ecc-hooks.ts`, workflows (SE-006) in
 * `workflow-runner.ts`.
 *
 * Only activatable capabilities are used (EC-005 license + EC-006 scan): a
 * capability that failed its scan is visible in the registry for audit but
 * every lookup here refuses it with the reason.
 */
import type { CapabilityKind } from '../types/index.js';
import type { Capability } from './adapters/interface.js';
import type { CapabilityRegistry } from './registry.js';
import { assertActivatable } from './validation.js';

/** The three context profiles (SE-007). */
export type ProfileName = 'dev' | 'research' | 'review';

/** ECC / Claude Code tool name → the UAS built-in tool that does the same job. */
export const UAS_TOOL_FOR: Readonly<Record<string, string>> = {
  Read: 'read',
  Write: 'write',
  Edit: 'edit',
  MultiEdit: 'edit',
  Bash: 'bash',
  Glob: 'search',
  Grep: 'grep',
};

/** An imported agent as a run profile (SE-001). */
export interface InheritedAgent {
  /** Registry id, e.g. `ecc/agent/code-reviewer`. */
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly systemPrompt: string;
  /** UAS tools the agent may use. Undefined = every tool (the agent named none). */
  readonly tools?: readonly string[];
}

interface MarkdownPayload {
  readonly frontmatter?: Record<string, unknown>;
  readonly body?: string;
}

function bodyOf(cap: Capability): string {
  return ((cap.payload as MarkdownPayload).body ?? '').trim();
}

/** Parse an agent's `tools` field (`"Read, Grep"` or a list) into UAS tool names. */
export function uasTools(field: unknown): readonly string[] | undefined {
  if (field === undefined || field === null) return undefined;
  const names = Array.isArray(field) ? field.map(String) : String(field).split(',');
  const mapped = names.map((n) => UAS_TOOL_FOR[n.trim()]).filter((n): n is string => n !== undefined);
  return [...new Set(mapped)];
}

/** Fill a command template: `$ARGUMENTS` everywhere, else the arguments go at the end. */
export function renderCommand(template: string, args: string): string {
  if (template.includes('$ARGUMENTS')) return template.replaceAll('$ARGUMENTS', args);
  return args.trim() === '' ? template : `${template}\n\nArguments: ${args}`;
}

export interface InheritedContentOptions {
  /** Approve a restricted/unknown license for use (EC-005). Default false. */
  readonly licenseApproved?: boolean;
  /**
   * Capability ids the user read and allows although the EC-006 scan flagged
   * them (e.g. a skill whose docs show `curl … | sh`). The license gate still
   * applies. Default none.
   */
  readonly reviewed?: readonly string[];
}

/** Runtime view over imported capabilities. */
export class InheritedContent {
  constructor(
    readonly registry: CapabilityRegistry,
    private readonly options: InheritedContentOptions = {}
  ) {}

  /** Activatable capabilities of one kind, sorted by name. */
  list(kind: CapabilityKind): Capability[] {
    return this.registry.search({ kind }).filter((c) => this.usable(c) === undefined);
  }

  /**
   * Find a capability by `name`, `source:name` (e.g. `ecc:plan`) or full id
   * (`ecc/command/plan`). Throws when it is missing or not activatable.
   */
  find(kind: CapabilityKind, ref: string): Capability {
    const cap = this.lookup(kind, ref);
    if (cap === undefined) throw new Error(`No imported ${kind} "${ref}"`);
    const why = this.usable(cap);
    if (why !== undefined) throw new Error(`${kind} "${ref}" is not activatable: ${why}`);
    return cap;
  }

  /** True when an activatable capability of this kind exists. */
  has(kind: CapabilityKind, ref: string): boolean {
    const cap = this.lookup(kind, ref);
    return cap !== undefined && this.usable(cap) === undefined;
  }

  /** SE-001: an agent's run profile. */
  agent(ref: string): InheritedAgent {
    const cap = this.find('agent', ref);
    const tools = uasTools((cap.payload as MarkdownPayload).frontmatter?.['tools']);
    return {
      id: cap.id,
      name: cap.name,
      description: cap.description,
      systemPrompt: bodyOf(cap),
      ...(tools !== undefined ? { tools } : {}),
    };
  }

  /** SE-002: a command's task prompt with the arguments filled in. */
  command(ref: string, args = ''): string {
    return renderCommand(bodyOf(this.find('command', ref)), args);
  }

  /** SE-003: a skill's text, ready to load into the system prompt. */
  skill(ref: string): string {
    const cap = this.find('skill', ref);
    return `# Skill: ${cap.name}\n\n${bodyOf(cap)}`;
  }

  /** SE-004: the text of one or more rule packs, ready to apply to the system prompt. */
  rules(refs: readonly string[]): string {
    return refs
      .map((ref) => {
        const cap = this.find('rule', ref);
        return `# Rules: ${cap.name}\n\n${bodyOf(cap)}`;
      })
      .join('\n\n');
  }

  /** SE-007: the imported system prompt for a context profile, when one was imported. */
  context(name: ProfileName): string | undefined {
    return this.has('context', name) ? bodyOf(this.find('context', name)) : undefined;
  }

  private lookup(kind: CapabilityKind, ref: string): Capability | undefined {
    if (ref.includes('/')) {
      const cap = this.registry.get(ref);
      return cap?.kind === kind ? cap : undefined;
    }
    const colon = ref.indexOf(':');
    const source = colon === -1 ? undefined : ref.slice(0, colon);
    const name = colon === -1 ? ref : ref.slice(colon + 1);
    return this.registry.search({ kind, ...(source !== undefined ? { source } : {}) }).find((c) => c.name === name);
  }

  /** Why a capability cannot be used, or undefined when it can. */
  private usable(cap: Capability): string | undefined {
    // A reviewed capability skips the scan verdict (the findings stay recorded); the license gate still runs.
    const scan = cap.provenance.securityScan;
    const checked =
      scan !== undefined && this.options.reviewed?.includes(cap.id) === true
        ? { ...cap, provenance: { ...cap.provenance, securityScan: { ...scan, status: 'passed' as const } } }
        : cap;
    try {
      assertActivatable(checked, { licenseApproved: this.options.licenseApproved ?? false });
      return undefined;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }
}
