/**
 * UAS — Shared types (D1–D9).
 *
 * This is the root of the shared type surface. Domain-specific types are
 * re-exported here as they are defined in their respective domains.
 */

/** Unique identifier for any UAS entity. */
export type UasId = string;

/** Priority levels for requirements and tasks. */
export type Priority = 'P0' | 'P1' | 'P2' | 'Optional';

/** Implementation status for requirements and parity rows. */
export type RequirementStatus = 'not-started' | 'in-progress' | 'done' | 'partial' | 'not-supported';

/** A single requirement from the registry (UASplan.md §4). */
export interface Requirement {
  readonly id: UasId;
  readonly name: string;
  readonly priority: Priority;
  readonly deps: readonly UasId[];
  readonly status: RequirementStatus;
  readonly acceptance: string;
}

/** Provenance record for an imported capability (EC-006). */
export interface Provenance {
  readonly sourceRepo: string;
  readonly version: string;
  readonly license: string;
  readonly importedAt: string;
  readonly dependencies: readonly string[];
}

/** Capability kinds importable through the Ecosystem subsystem (EC-003). */
export const CAPABILITY_KINDS = [
  'agent',
  'skill',
  'hook',
  'command',
  'workflow',
  'tool',
  'memory',
  'orchestration',
  'rule',
  'context',
] as const;
export type CapabilityKind = (typeof CAPABILITY_KINDS)[number];
