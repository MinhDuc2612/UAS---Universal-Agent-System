/**
 * UAS — Context manager (RT-003).
 *
 * Manages the conversation context within a token budget: estimates token
 * counts, enforces a budget, and compacts the history when it crosses a
 * threshold. Context profiles (dev/research/review) select a budget and a
 * system-prompt preamble (SE-007).
 *
 * Token counting is a cheap heuristic (≈ chars/4) — deterministic and offline.
 * The compaction summarizer is pluggable so the agent loop can supply an
 * LLM-based summarizer; the default is a naive, dependency-free digest.
 */
import type { ChatMessage, ContentBlock } from '../intelligence/providers/interface.js';

/** Rough token estimate for a string (≈ 4 chars/token). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Estimated tokens for a single content block. */
export function blockTokens(block: ContentBlock): number {
  switch (block.type) {
    case 'text':
      return estimateTokens(block.text);
    case 'image':
      return 1000; // fixed estimate for non-text input
    case 'toolCall':
      return estimateTokens(block.name + JSON.stringify(block.input));
    case 'toolResult':
      return estimateTokens(block.content);
  }
}

/** Estimated tokens for a message (sum of its content blocks). */
export function messageTokens(message: ChatMessage): number {
  return message.content.reduce((sum, block) => sum + blockTokens(block), 0);
}

/** A named context profile: budget + system-prompt preamble. */
export interface ContextProfile {
  readonly name: 'dev' | 'research' | 'review';
  /** Total context budget in tokens. */
  readonly maxTokens: number;
  /** System-prompt preamble prepended to the context. */
  readonly systemPrompt: string;
}

/** Selectable context profiles (SE-007). */
export const CONTEXT_PROFILES: Record<ContextProfile['name'], ContextProfile> = {
  dev: {
    name: 'dev',
    maxTokens: 128_000,
    systemPrompt: 'You are a software engineer. Make minimal, correct changes and run tests.',
  },
  research: {
    name: 'research',
    maxTokens: 200_000,
    systemPrompt: 'You are a research assistant. Cite sources and distinguish facts from inference.',
  },
  review: {
    name: 'review',
    maxTokens: 128_000,
    systemPrompt: 'You are a code reviewer. Be precise, call out risks, and avoid nitpicks.',
  },
};

/** Pluggable summarizer used during compaction. */
export type Summarizer = (messages: ChatMessage[]) => string;

/** Default dependency-free digest summarizer. */
export function defaultSummarizer(messages: ChatMessage[]): string {
  const parts: string[] = [];
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === 'text') {
        const snippet = block.text.slice(0, 80).replace(/\s+/g, ' ').trim();
        if (snippet) parts.push(`${message.role}: ${snippet}`);
      } else if (block.type === 'toolCall') {
        parts.push(`${message.role}: called ${block.name}`);
      }
    }
  }
  return parts.slice(0, 20).join(' | ');
}

export interface ContextManagerOptions {
  /** Total context budget in tokens. Defaults to the profile budget. */
  readonly maxTokens?: number;
  /** Fraction of the budget at which compaction triggers (default 0.8). */
  readonly compactionThreshold?: number;
  /** How many recent messages to keep during compaction (default 4). */
  readonly keepRecent?: number;
  /** Profile to apply (sets budget + system prompt). Default `dev`. */
  readonly profile?: ContextProfile['name'];
  /** System prompt to use instead of the profile's (e.g. a saved agent's, CC-004). */
  readonly systemPrompt?: string;
  /** Custom summarizer for compaction. */
  readonly summarizer?: Summarizer;
  /** Called just before history is compacted (fires the `PreCompact` hook, SE-005). */
  readonly beforeCompact?: (messages: readonly ChatMessage[]) => void;
}

/**
 * Holds the conversation context and keeps it under a token budget (RT-003).
 */
export class ContextManager {
  private readonly maxTokens: number;
  private readonly compactionThreshold: number;
  private readonly keepRecent: number;
  private readonly summarizer: Summarizer;
  private readonly systemPrompt: string;
  private readonly beforeCompact: ((messages: readonly ChatMessage[]) => void) | undefined;
  private history: ChatMessage[] = [];

  constructor(options: ContextManagerOptions = {}) {
    const profile = CONTEXT_PROFILES[options.profile ?? 'dev'];
    this.systemPrompt = options.systemPrompt ?? profile.systemPrompt;
    this.maxTokens = options.maxTokens ?? profile.maxTokens;
    this.compactionThreshold = options.compactionThreshold ?? 0.8;
    this.keepRecent = options.keepRecent ?? 4;
    this.summarizer = options.summarizer ?? defaultSummarizer;
    this.beforeCompact = options.beforeCompact;
  }

  /** The profile's system-prompt preamble. */
  get systemPromptText(): string {
    return this.systemPrompt;
  }

  /** The current context budget in tokens. */
  get budget(): number {
    return this.maxTokens;
  }

  /** Append a message to the context. */
  addMessage(message: ChatMessage): void {
    this.history = [...this.history, message];
  }

  /** The full message list (system preamble first, then history). */
  messages(): ChatMessage[] {
    return [{ role: 'system', content: [{ type: 'text', text: this.systemPrompt }] }, ...this.history];
  }

  /** Estimated total tokens of the full context (system + history). */
  totalTokens(): number {
    return this.messages().reduce((sum, m) => sum + messageTokens(m), 0);
  }

  /** True when the context is at/over the compaction threshold. */
  shouldCompact(): boolean {
    return this.totalTokens() >= this.maxTokens * this.compactionThreshold;
  }

  /**
   * Compact the history in place: keep the most recent `keepRecent` messages
   * and replace everything before them with a single summary message. No-op
   * when there is nothing to compact.
   */
  compact(): ChatMessage[] {
    if (this.history.length <= this.keepRecent) return this.history;
    this.beforeCompact?.(this.history);
    const toSummarize = this.history.slice(0, this.history.length - this.keepRecent);
    const recent = this.history.slice(this.history.length - this.keepRecent);
    const summary = this.summarizer(toSummarize);
    const summaryMessage: ChatMessage = {
      role: 'user',
      content: [{ type: 'text', text: `[Context compacted] ${summary}` }],
    };
    this.history = [summaryMessage, ...recent];
    return this.history;
  }

  /**
   * Append a message, compacting first if the budget threshold is crossed.
   * Returns the resulting message list.
   */
  append(message: ChatMessage): ChatMessage[] {
    this.addMessage(message);
    if (this.shouldCompact()) this.compact();
    return this.history;
  }

  /** Replace the entire history (e.g. on restore). */
  setMessages(messages: ChatMessage[]): void {
    this.history = [...messages];
  }

  /** Clear the history (keeps the system preamble). */
  clear(): void {
    this.history = [];
  }
}
