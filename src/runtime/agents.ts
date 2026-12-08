/**
 * UAS — Saved agents (CC-004).
 *
 * An agent is a named run profile: which model, which context profile, an
 * optional system prompt, and an iteration cap. The dashboard lists, creates
 * and edits them; a task names one with `agent` and runs with its settings.
 * Agents never widen permissions: every run still goes through the same
 * permission engine and sandbox.
 */
import { z } from 'zod';
import type { StorageBackend } from './storage/index.js';

const PREFIX = 'agents/';

export const AgentInputSchema = z.object({
  /** Slug: it is a storage key and a URL segment. */
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'id: lowercase letters, digits, - or _ (max 64)'),
  name: z.string().trim().min(1).max(100),
  description: z.string().max(500).optional(),
  /** Model for this agent's runs; none = the runtime default. */
  model: z.string().min(1).optional(),
  profile: z.enum(['dev', 'research', 'review']).default('dev'),
  /** Replaces the profile's system prompt when set. */
  systemPrompt: z.string().max(20_000).optional(),
  maxIterations: z.number().int().min(1).max(200).optional(),
});

export type AgentInput = z.input<typeof AgentInputSchema>;
export type AgentDefinition = z.infer<typeof AgentInputSchema> & {
  readonly createdAt: number;
  readonly updatedAt: number;
};

export class AgentStore {
  constructor(private readonly storage: StorageBackend) {}

  list(): AgentDefinition[] {
    return this.storage
      .keys(PREFIX)
      .map((k) => this.storage.get<AgentDefinition>(k))
      .filter((a): a is AgentDefinition => a !== undefined);
  }

  get(id: string): AgentDefinition | undefined {
    return this.storage.get<AgentDefinition>(PREFIX + id);
  }

  /** Create or replace an agent. Throws a ZodError on bad input. */
  save(input: AgentInput): AgentDefinition {
    const parsed = AgentInputSchema.parse(input);
    const now = Date.now();
    const agent: AgentDefinition = { ...parsed, createdAt: this.get(parsed.id)?.createdAt ?? now, updatedAt: now };
    this.storage.set(PREFIX + agent.id, agent);
    return agent;
  }

  delete(id: string): boolean {
    return this.storage.delete(PREFIX + id);
  }
}
