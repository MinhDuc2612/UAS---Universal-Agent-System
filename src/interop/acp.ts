/**
 * UAS — ACP (Agent Client Protocol) type surface (IP-002).
 *
 * Protocol types + session state base for editor interop. The concrete
 * wire implementation (JSON-RPC framing, transport) lands in M9 with the
 * Zed adapter; the spec version pin is tracked as unresolved issue U-6 in
 * `docs/audit-report.md` §5 and must be resolved before M9.
 *
 * Design: all messages are validated plain data (no functions, no
 * circular refs) so they can be serialized across the wire.
 */
import type { UasId } from '../types/index.js';

/**
 * ACP spec version this type surface targets.
 * NOTE: provisional — final pin is U-6 (docs/audit-report.md §5).
 */
export const ACP_SPEC_VERSION = '0.1';

/** Protocol-level error codes. */
export type AcpErrorCode =
  'parseError' | 'invalidRequest' | 'methodNotFound' | 'invalidParams' | 'internalError' | 'authRequired';

/** Envelope for a single protocol message (client ↔ agent). */
export interface AcpMessage<TPayload = unknown> {
  /** JSON-RPC-style id; present on requests and responses. */
  readonly id?: UasId;
  readonly method?: string;
  readonly params?: TPayload;
  readonly result?: TPayload;
  readonly error?: { readonly code: AcpErrorCode; readonly message: string; readonly data?: unknown };
  readonly jsonrpc: '2.0';
}

/** Session lifecycle states. */
export type AcpSessionState = 'initializing' | 'active' | 'suspended' | 'closed' | 'failed';

/** Update pushed from agent to client while a session is active. */
export type AcpSessionUpdate =
  | { readonly type: 'messageDelta'; readonly role: 'user' | 'assistant'; readonly text: string }
  | {
      type: 'toolCall';
      readonly toolCallId: UasId;
      readonly name: string;
      readonly status: 'pending' | 'inProgress' | 'completed' | 'failed';
      readonly input?: unknown;
      readonly output?: unknown;
    }
  | {
      readonly type: 'plan';
      readonly steps: readonly { readonly label: string; readonly status: 'pending' | 'inProgress' | 'completed' }[];
    }
  | {
      readonly type: 'permissionRequest';
      readonly requestId: UasId;
      readonly description: string;
      readonly options: readonly { readonly id: string; readonly label: string }[];
    }
  | { readonly type: 'usage'; readonly inputTokens: number; readonly outputTokens: number };

/** Parameters for `session/new`. */
export interface AcpNewSessionParams {
  /** Working directory the session operates on. */
  readonly cwd: string;
  /** Optional model override. */
  readonly model?: UasId;
  /** Provider id when a model override is given. */
  readonly providerId?: UasId;
}

/** Parameters for `session/prompt`. */
export interface AcpPromptParams {
  readonly sessionId: UasId;
  readonly prompt: readonly { readonly type: 'text'; readonly text: string }[];
}

/** Result of `session/new`. */
export interface AcpNewSessionResult {
  readonly sessionId: UasId;
}

/** Result of `session/prompt`. */
export interface AcpPromptResult {
  readonly stopReason: 'endTurn' | 'maxTokens' | 'refusal' | 'cancelled';
}

/**
 * Session state base. M9 extends this with the JSON-RPC transport; this
 * class owns the state machine so adapters cannot corrupt session state.
 */
export class AcpSession {
  readonly id: UasId;
  state: AcpSessionState = 'initializing';
  private readonly updates: AcpSessionUpdate[] = [];

  constructor(id: UasId) {
    this.id = id;
  }

  /** Transition to a new state. Invalid transitions throw. */
  transition(to: AcpSessionState): void {
    const allowed: Record<AcpSessionState, readonly AcpSessionState[]> = {
      initializing: ['active', 'failed'],
      active: ['suspended', 'closed', 'failed'],
      suspended: ['active', 'closed', 'failed'],
      closed: [],
      failed: [],
    };
    if (!allowed[this.state].includes(to)) {
      throw new Error(`Invalid ACP session transition: ${this.state} → ${to}`);
    }
    this.state = to;
  }

  /** Append an agent→client update. Only allowed while active. */
  pushUpdate(update: AcpSessionUpdate): void {
    if (this.state !== 'active') throw new Error(`Cannot push update in state ${this.state}`);
    this.updates.push(update);
  }

  /** All updates pushed so far (ordered). */
  getUpdates(): readonly AcpSessionUpdate[] {
    return this.updates;
  }
}

/** Methods an ACP agent must serve. */
export const ACP_AGENT_METHODS = ['initialize', 'session/new', 'session/prompt', 'session/cancel'] as const;

/** Methods a client may invoke / receive from the agent. */
export type AcpAgentMethod = (typeof ACP_AGENT_METHODS)[number];
