/**
 * UAS dashboard — API types (CC-002).
 *
 * These mirror the UAS native API (IP-004) wire format exactly, so the
 * dashboard is guaranteed to match the server contract.
 */

/** A provider id, e.g. `anthropic`, `ollama`. */
export type UasId = string;

export interface ModelCapabilities {
  toolCalling: boolean;
  streaming: boolean;
  multimodal: boolean;
  structuredOutput: boolean;
}

export interface ModelInfo {
  id: UasId;
  name: string;
  capabilities: ModelCapabilities;
  maxContextTokens?: number;
  maxOutputTokens?: number;
}

export interface StatusInfo {
  cwd: string;
  providers: readonly UasId[];
  sessions: number;
  tasks: number;
  activeTasks: number;
}

export interface SessionSummary {
  id: UasId;
  createdAt: number;
  updatedAt: number;
  model?: UasId;
  messageCount: number;
}

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; url: string; mimeType: string }
  | { type: 'toolCall'; id: UasId; name: string; input: Record<string, unknown> }
  | { type: 'toolResult'; toolCallId: UasId; content: string; isError?: boolean };

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: readonly ContentBlock[];
}

export interface SessionDetail {
  id: UasId;
  createdAt: number;
  updatedAt: number;
  model?: UasId;
  messages: ChatMessage[];
  provenance?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

export interface MemoryHit {
  memory: { id: UasId; title: string; kind: string; scope: string };
  score: number;
  excerpt: string;
}

export interface HealthInfo {
  status: string;
  uptime: number;
}
