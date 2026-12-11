/**
 * UAS — Agent coordination (RT-011): messages, delegation contracts, handoffs.
 *
 * - `Mailbox`: structured messages between agents (request / response /
 *   handoff / note), threaded by `replyTo`, audited as `agent.message`.
 * - `delegate`: a contract names who asks whom for what and which output
 *   fields (and types) must come back. The contract is checked before the
 *   work starts and the subagent's JSON reply is checked after; a reply that
 *   breaks it is a violation (audited `agent.delegate`).
 * - Handoffs carry state with a SHA-256 over it; the receiver verifies the
 *   hash before taking over (audited `agent.handoff`).
 */
import { randomUUID } from 'node:crypto';
import type { AuditLog } from '../../security/audit-log.js';
import { sha256 } from '../../security/signature.js';
import type { SubAgentRunner } from './types.js';

export type MessageKind = 'request' | 'response' | 'handoff' | 'note';

export interface AgentMessage {
  readonly id: string;
  readonly ts: string;
  readonly from: string;
  readonly to: string;
  readonly kind: MessageKind;
  readonly body: string;
  readonly replyTo?: string;
  readonly data?: unknown;
}

const KINDS = new Set<MessageKind>(['request', 'response', 'handoff', 'note']);

export class CoordinationError extends Error {}

export class Mailbox {
  private readonly messages: AgentMessage[] = [];

  constructor(private readonly audit?: AuditLog) {}

  send(msg: Omit<AgentMessage, 'id' | 'ts'>): AgentMessage {
    if (msg.from.trim() === '' || msg.to.trim() === '') throw new CoordinationError('message needs from and to');
    if (!KINDS.has(msg.kind)) throw new CoordinationError(`bad message kind "${msg.kind}"`);
    if (msg.replyTo !== undefined && !this.messages.some((m) => m.id === msg.replyTo)) {
      throw new CoordinationError(`replyTo ${msg.replyTo} is not a known message`);
    }
    const m: AgentMessage = { id: randomUUID(), ts: new Date().toISOString(), ...msg };
    this.messages.push(m);
    this.audit?.record({
      actor: m.from,
      action: 'agent.message',
      target: m.to,
      outcome: 'ok',
      context: { kind: m.kind, id: m.id },
    });
    return m;
  }

  inbox(agent: string, kind?: MessageKind): AgentMessage[] {
    return this.messages.filter((m) => m.to === agent && (kind === undefined || m.kind === kind));
  }

  /** A message and every reply under it, in order. */
  thread(id: string): AgentMessage[] {
    const ids = new Set([id]);
    return this.messages.filter((m) => {
      if (ids.has(m.id) || (m.replyTo !== undefined && ids.has(m.replyTo))) {
        ids.add(m.id);
        return true;
      }
      return false;
    });
  }
}

type FieldType = 'string' | 'number' | 'boolean' | 'array' | 'object';

export interface DelegationContract {
  readonly from: string;
  readonly to: string;
  readonly task: string;
  /** Output fields the delegate must return, with their types. */
  readonly output: Readonly<Record<string, FieldType>>;
}

export interface DelegationResult {
  readonly ok: boolean;
  readonly output?: Record<string, unknown>;
  readonly violations: readonly string[];
  readonly request: AgentMessage;
  readonly response?: AgentMessage;
}

const typeOf = (v: unknown): FieldType | 'null' =>
  Array.isArray(v) ? 'array' : v === null ? 'null' : (typeof v as FieldType);

/** Problems with the contract itself (empty = valid). */
export function checkContract(c: DelegationContract): string[] {
  const out: string[] = [];
  if (c.from.trim() === '' || c.to.trim() === '') out.push('from and to are required');
  if (c.from === c.to) out.push('an agent cannot delegate to itself');
  if (c.task.trim() === '') out.push('task is required');
  const fields = Object.entries(c.output);
  if (fields.length === 0) out.push('output must name at least one field');
  for (const [k, t] of fields) {
    if (!['string', 'number', 'boolean', 'array', 'object'].includes(t)) out.push(`output.${k}: bad type "${t}"`);
  }
  return out;
}

export async function delegate(
  contract: DelegationContract,
  runner: SubAgentRunner,
  mailbox: Mailbox,
  audit?: AuditLog
): Promise<DelegationResult> {
  const bad = checkContract(contract);
  if (bad.length > 0) throw new CoordinationError(`invalid contract: ${bad.join('; ')}`);
  const spec = Object.entries(contract.output)
    .map(([k, t]) => `"${k}": <${t}>`)
    .join(', ');
  const request = mailbox.send({
    from: contract.from,
    to: contract.to,
    kind: 'request',
    body: contract.task,
    data: contract,
  });
  const run = await runner.run(`${contract.task}\n\nReply with a JSON object only: {${spec}}`);
  const violations: string[] = [];
  let output: Record<string, unknown> | undefined;
  if (!run.ok) violations.push(`delegate failed: ${run.error ?? 'no result'}`);
  else {
    try {
      const parsed = JSON.parse(/\{[\s\S]*\}/.exec(run.output)?.[0] ?? '') as unknown;
      if (typeOf(parsed) !== 'object') throw new Error('not an object');
      output = parsed as Record<string, unknown>;
      for (const [k, t] of Object.entries(contract.output)) {
        if (!(k in output)) violations.push(`missing field "${k}"`);
        else if (typeOf(output[k]) !== t) violations.push(`field "${k}" is ${typeOf(output[k])}, want ${t}`);
      }
    } catch {
      violations.push('reply is not a JSON object');
    }
  }
  const response = mailbox.send({
    from: contract.to,
    to: contract.from,
    kind: 'response',
    replyTo: request.id,
    body: violations.length === 0 ? 'done' : violations.join('; '),
    ...(output !== undefined ? { data: output } : {}),
  });
  audit?.record({
    actor: contract.from,
    action: 'agent.delegate',
    target: contract.to,
    outcome: violations.length === 0 ? 'ok' : 'violation',
    context: { request: request.id, violations },
  });
  return { ok: violations.length === 0, ...(output !== undefined ? { output } : {}), violations, request, response };
}

export interface Handoff {
  readonly from: string;
  readonly to: string;
  readonly summary: string;
  readonly state: Record<string, unknown>;
  readonly sha256: string;
}

const canonical = (v: unknown): string =>
  JSON.stringify(v, (_k, val: unknown) =>
    val !== null && typeof val === 'object' && !Array.isArray(val)
      ? Object.fromEntries(Object.entries(val as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : val
  );

export function createHandoff(from: string, to: string, summary: string, state: Record<string, unknown>): Handoff {
  return { from, to, summary, state, sha256: sha256(canonical(state)) };
}

/** Send a handoff; the receiver takes it with `acceptHandoff`, which checks the state hash. */
export function handOff(h: Handoff, mailbox: Mailbox): AgentMessage {
  return mailbox.send({ from: h.from, to: h.to, kind: 'handoff', body: h.summary, data: h });
}

export function acceptHandoff(msg: AgentMessage, agent: string, audit?: AuditLog): Handoff {
  const h = msg.data as Handoff | undefined;
  const ok = msg.kind === 'handoff' && h !== undefined && msg.to === agent && sha256(canonical(h.state)) === h.sha256;
  audit?.record({
    actor: agent,
    action: 'agent.handoff',
    target: msg.from,
    outcome: ok ? 'ok' : 'denied',
    context: { id: msg.id },
  });
  if (!ok) throw new CoordinationError(`handoff ${msg.id} failed verification`);
  return h;
}
