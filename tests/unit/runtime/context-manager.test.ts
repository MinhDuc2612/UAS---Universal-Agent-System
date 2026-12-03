import { describe, expect, it } from 'vitest';
import type { ChatMessage, ContentBlock } from '../../../src/intelligence/providers/interface.js';
import {
  CONTEXT_PROFILES,
  ContextManager,
  blockTokens,
  estimateTokens,
  messageTokens,
} from '../../../src/runtime/context-manager.js';

function textMsg(role: 'user' | 'assistant', text: string): ChatMessage {
  return { role, content: [{ type: 'text', text }] };
}

describe('token estimation (RT-003)', () => {
  it('estimates ≈ chars/4', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('a'.repeat(400))).toBe(100);
  });

  it('counts content blocks', () => {
    const block: ContentBlock = { type: 'text', text: 'x'.repeat(400) };
    expect(blockTokens(block)).toBe(100);
    expect(blockTokens({ type: 'image', url: 'u', mimeType: 'image/png' })).toBe(1000);
  });

  it('counts a message as the sum of its blocks', () => {
    const msg: ChatMessage = {
      role: 'user',
      content: [
        { type: 'text', text: 'a'.repeat(400) },
        { type: 'text', text: 'b'.repeat(400) },
      ],
    };
    expect(messageTokens(msg)).toBe(200);
  });
});

describe('context manager (RT-003)', () => {
  it('prepends the profile system prompt', () => {
    const cm = new ContextManager({ profile: 'dev', maxTokens: 1000 });
    const msgs = cm.messages();
    expect(msgs[0]?.role).toBe('system');
    expect(msgs[0]?.content[0]).toMatchObject({ type: 'text' });
  });

  it('appends messages and reports total tokens', () => {
    const cm = new ContextManager({ maxTokens: 10_000 });
    cm.append(textMsg('user', 'a'.repeat(400)));
    cm.append(textMsg('assistant', 'b'.repeat(400)));
    // system prompt + 2 messages of 100 tokens each
    expect(cm.totalTokens()).toBeGreaterThan(200);
  });

  it('compacts when the budget threshold is crossed', () => {
    const cm = new ContextManager({ maxTokens: 1000, compactionThreshold: 0.5, keepRecent: 2 });
    // Add enough messages to cross 500 tokens.
    for (let i = 0; i < 10; i++) {
      cm.append(textMsg(i % 2 === 0 ? 'user' : 'assistant', `msg ${i} ` + 'x'.repeat(300)));
    }
    // After compaction, history is summary + keepRecent (2).
    const history = cm.messages().slice(1);
    expect(history.length).toBe(3); // 1 summary + 2 recent
    expect(history[0]?.content[0]).toMatchObject({ type: 'text' });
    const first = history[0]?.content[0] as { type: 'text'; text: string };
    expect(first.text).toContain('Context compacted');
  });

  it('stays under budget after compaction', () => {
    const cm = new ContextManager({ maxTokens: 1000, compactionThreshold: 0.5, keepRecent: 1 });
    for (let i = 0; i < 30; i++) {
      cm.append(textMsg(i % 2 === 0 ? 'user' : 'assistant', 'y'.repeat(400)));
    }
    expect(cm.totalTokens()).toBeLessThan(1000);
  });

  it('exposes selectable profiles (SE-007)', () => {
    expect(Object.keys(CONTEXT_PROFILES)).toEqual(['dev', 'research', 'review']);
    const dev = new ContextManager({ profile: 'dev' });
    const research = new ContextManager({ profile: 'research' });
    expect(dev.budget).toBe(CONTEXT_PROFILES.dev.maxTokens);
    expect(research.budget).toBe(CONTEXT_PROFILES.research.maxTokens);
    expect(dev.systemPromptText).not.toBe(research.systemPromptText);
  });
});
