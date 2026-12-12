/**
 * UAS — Capability dependencies (EC-013).
 *
 * Reads what a capability says it needs, in the forms that real sources use:
 *
 * - header `skills: a, b` (Claude Code agents) and `agent: ecc:reviewer`
 * - header `requires: …` (full ids such as `ecc/agent/planner`, or skill names)
 * - a line in the text with `REQUIRED SUB-SKILL` or `REQUIRED BACKGROUND` and
 *   `superpowers:<name>` (Superpowers)
 *
 * `resolveDependencies` then finds them in the registry, in load order, and
 * lists what is missing.
 */
import { CAPABILITY_KINDS, type UasId } from '../types/index.js';
import type { Capability } from './adapters/interface.js';
import type { CapabilityRegistry } from './registry.js';

const REQUIRED_LINE = /^.*\bREQUIRED (?:SUB-SKILL|BACKGROUND)\b.*$/gm;
const REF = /\b([a-z][a-z0-9_-]*):([a-z][a-z0-9_-]*)/g;
const NAME = /^(?:[\w.-]+:)?[\w.-]+$/;
const FULL_ID = new RegExp(`^[\\w.-]+/(?:${CAPABILITY_KINDS.join('|')})/\\S+$`);

/** A header value as a list: `a, b`, `[a, b]` or a YAML list. */
function names(value: unknown): string[] {
  const list = Array.isArray(value) ? value.map(String) : typeof value === 'string' ? value.split(',') : [];
  return list.map((v) => v.replace(/[[\]"']/g, '').trim()).filter((v) => NAME.test(v) || FULL_ID.test(v));
}

/** The capability ids that a Markdown capability of `source` needs. */
export function declaredDependencies(
  self: UasId,
  source: UasId,
  frontmatter: Readonly<Record<string, unknown>>,
  body: string
): UasId[] {
  const toId = (kind: string, ref: string): UasId => {
    if (FULL_ID.test(ref)) return ref;
    const [from, name] = ref.includes(':') ? ref.split(':') : [source, ref];
    return `${from}/${kind}/${name}`;
  };
  const inText = (body.match(REQUIRED_LINE) ?? []).flatMap((line) => [...line.matchAll(REF)].map((m) => m[0]));
  const ids = [
    ...names(frontmatter['agent']).map((ref) => toId('agent', ref)),
    ...[...names(frontmatter['skills']), ...names(frontmatter['requires']), ...inText].map((ref) => toId('skill', ref)),
  ];
  return [...new Set(ids)].filter((id) => id !== self);
}

export interface MissingDependency {
  readonly id: UasId;
  readonly neededBy: UasId;
}

export interface ResolvedDependencies {
  /** The capabilities and everything they need, each one after what it needs. */
  readonly order: readonly Capability[];
  readonly missing: readonly MissingDependency[];
}

/** Find everything that `ids` need, also through other capabilities. A circle is loaded once. */
export function resolveDependencies(registry: CapabilityRegistry, ids: readonly UasId[]): ResolvedDependencies {
  const order: Capability[] = [];
  const missing: MissingDependency[] = [];
  const seen = new Set<UasId>();
  const visit = (id: UasId, neededBy: UasId): void => {
    const capability = registry.get(id);
    if (capability === undefined) {
      missing.push({ id, neededBy });
      return;
    }
    if (seen.has(id)) return;
    seen.add(id);
    for (const dependency of capability.provenance.dependencies) visit(dependency, id);
    order.push(capability);
  };
  for (const id of ids) visit(id, id);
  return { order, missing };
}
