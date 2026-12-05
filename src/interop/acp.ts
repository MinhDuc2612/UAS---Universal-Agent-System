/**
 * UAS — ACP (Agent Client Protocol) wire types (IP-002).
 *
 * Pinned to ACP **protocolVersion 1** (the stable v1 wire schema,
 * https://agentclientprotocol.com/protocol/v1/schema). v2 is still in Preview
 * (since 2026-11-20) and is not implemented. Pin resolved U-6 on 2026-12-05
 * (`docs/audit-report.md` §5). Field names are verbatim from the v1 schema
 * (camelCase fields, snake_case enum values).
 *
 * Transport: JSON-RPC 2.0, newline-delimited over stdio (the agent is a
 * subprocess of the editor). The Zed adapter (`adapters/zed.ts`) serves these
 * methods; this file is types + the session state machine only.
 */
import type { UasId } from '../types/index.js';

/** The ACP protocol version this agent speaks (integer, negotiated in `initialize`). */
export const ACP_PROTOCOL_VERSION = 1;

/** Human-readable spec pin (U-6). */
export const ACP_SPEC_VERSION = 'v1';

/** ACP-specific JSON-RPC error code (standard codes live in `mcp/protocol.ts` `JSON_RPC`). */
export const ACP_ERROR = { AUTH_REQUIRED: -32000 } as const;

// ── Content ────────────────────────────────────────────────────────────────

/** A prompt / message content block. Agents MUST support `text` + `resource_link`. */
export type AcpContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'resource_link'; readonly uri: string; readonly name: string }
  | {
      readonly type: 'resource';
      readonly resource: { readonly uri: string; readonly text?: string; readonly mimeType?: string };
    }
  | { readonly type: 'image'; readonly data: string; readonly mimeType: string }
  | { readonly type: 'audio'; readonly data: string; readonly mimeType: string };

// ── Tool calls ─────────────────────────────────────────────────────────────

export type AcpToolKind =
  'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'switch_mode' | 'other';

export type AcpToolCallStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

/** Content attached to a tool call. `diff.oldText` is null for a new file. */
export type AcpToolCallContent =
  | { readonly type: 'content'; readonly content: AcpContentBlock }
  | { readonly type: 'diff'; readonly path: string; readonly oldText: string | null; readonly newText: string }
  | { readonly type: 'terminal'; readonly terminalId: string };

/** A file a tool call touches (absolute path, 1-based line). */
export interface AcpToolCallLocation {
  readonly path: string;
  readonly line?: number | null;
}

/** Fields of a tool call. On `tool_call_update` everything but `toolCallId` is optional. */
export interface AcpToolCallFields {
  readonly toolCallId: string;
  readonly title?: string;
  readonly kind?: AcpToolKind;
  readonly status?: AcpToolCallStatus;
  readonly content?: readonly AcpToolCallContent[];
  readonly locations?: readonly AcpToolCallLocation[];
  readonly rawInput?: unknown;
  readonly rawOutput?: unknown;
}

// ── session/update ─────────────────────────────────────────────────────────

export interface AcpPlanEntry {
  readonly content: string;
  readonly priority: 'high' | 'medium' | 'low';
  readonly status: 'pending' | 'in_progress' | 'completed';
}

/** The `update` payload of a `session/update` notification (agent → client). */
export type AcpSessionUpdate =
  | { readonly sessionUpdate: 'user_message_chunk'; readonly content: AcpContentBlock }
  | { readonly sessionUpdate: 'agent_message_chunk'; readonly content: AcpContentBlock }
  | { readonly sessionUpdate: 'agent_thought_chunk'; readonly content: AcpContentBlock }
  | (AcpToolCallFields & { readonly sessionUpdate: 'tool_call'; readonly title: string })
  | (AcpToolCallFields & { readonly sessionUpdate: 'tool_call_update' })
  | { readonly sessionUpdate: 'plan'; readonly entries: readonly AcpPlanEntry[] };

/** `session/update` notification params. */
export interface AcpSessionNotification {
  readonly sessionId: UasId;
  readonly update: AcpSessionUpdate;
}

// ── Methods ────────────────────────────────────────────────────────────────

/** `initialize` params (client → agent). */
export interface AcpInitializeParams {
  readonly protocolVersion: number;
  readonly clientCapabilities?: {
    readonly fs?: { readonly readTextFile?: boolean; readonly writeTextFile?: boolean };
    readonly terminal?: boolean;
  };
  readonly clientInfo?: { readonly name: string; readonly version?: string } | null;
}

/** `initialize` result. */
export interface AcpInitializeResult {
  readonly protocolVersion: number;
  readonly agentCapabilities: {
    readonly loadSession: boolean;
    readonly promptCapabilities: {
      readonly image: boolean;
      readonly audio: boolean;
      readonly embeddedContext: boolean;
    };
  };
  readonly agentInfo: { readonly name: string; readonly version: string };
  readonly authMethods: readonly unknown[];
}

/** `session/new` params. `cwd` must be absolute. */
export interface AcpNewSessionParams {
  readonly cwd: string;
  readonly mcpServers: readonly unknown[];
}

export interface AcpNewSessionResult {
  readonly sessionId: UasId;
}

/** `session/load` params (only when `agentCapabilities.loadSession`). */
export interface AcpLoadSessionParams {
  readonly sessionId: UasId;
  readonly cwd: string;
  readonly mcpServers: readonly unknown[];
}

/** `session/prompt` params. */
export interface AcpPromptParams {
  readonly sessionId: UasId;
  readonly prompt: readonly AcpContentBlock[];
}

export type AcpStopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled';

export interface AcpPromptResult {
  readonly stopReason: AcpStopReason;
}

/** `session/cancel` notification params. */
export interface AcpCancelParams {
  readonly sessionId: UasId;
}

export type AcpPermissionOptionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';

export interface AcpPermissionOption {
  readonly optionId: string;
  readonly name: string;
  readonly kind: AcpPermissionOptionKind;
}

/** `session/request_permission` params (agent → client request). */
export interface AcpRequestPermissionParams {
  readonly sessionId: UasId;
  readonly toolCall: AcpToolCallFields;
  readonly options: readonly AcpPermissionOption[];
}

/** `session/request_permission` result. */
export interface AcpRequestPermissionResult {
  readonly outcome: { readonly outcome: 'selected'; readonly optionId: string } | { readonly outcome: 'cancelled' };
}

/** Methods an ACP agent serves (client → agent). */
export const ACP_AGENT_METHODS = [
  'initialize',
  'session/new',
  'session/load',
  'session/prompt',
  'session/cancel',
] as const;

export type AcpAgentMethod = (typeof ACP_AGENT_METHODS)[number];

// ── Session state ──────────────────────────────────────────────────────────

/** Session lifecycle states. */
export type AcpSessionState = 'initializing' | 'active' | 'suspended' | 'closed' | 'failed';

/**
 * Session state machine. The adapter owns one per ACP session so it cannot
 * corrupt session state (e.g. send updates after close).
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
