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

/** `GET /api/v1/hardware` — what the machine has; an absent field means "not detected". */
export interface GpuInfo {
  vendor: 'nvidia' | 'amd' | 'apple';
  index: number;
  name: string;
  totalBytes?: number;
  usedBytes?: number;
  utilizationPct?: number;
  temperatureC?: number;
}

export interface HardwareInfo {
  memory: { kind: 'unified' | 'discrete'; totalBytes: number; freeBytes: number; gpuLimitBytes?: number };
  cpu: { model: string; cores: number; load1: number; temperatureC?: number };
  gpus: readonly GpuInfo[];
  /** Models Ollama holds in memory; absent when Ollama does not run on this machine. */
  loadedModels?: readonly { name: string; sizeBytes: number; vramBytes: number }[];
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
