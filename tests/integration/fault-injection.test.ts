/**
 * UAS — Fault injection (IF-010). Each test breaks one thing UAS depends on
 * and checks that UAS fails safe: no hang, no lost audit entry, no session
 * that can no longer resume, no run while the stop flag is damaged.
 * Covered elsewhere: provider fallback (provider-router.test.ts), an MCP
 * server that crashes (gates.test.ts), alert/notification channels that fail
 * (alerts and notifications tests).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OpenAIAdapter } from '../../src/intelligence/providers/openai.js';
import type { ChatMessage, ChatRequest } from '../../src/intelligence/providers/interface.js';
import { createRuntime, type UasRuntime } from '../../src/runtime/factory.js';
import { createStorage } from '../../src/runtime/storage/index.js';
import { ToolExecutor, type Tool } from '../../src/runtime/tool-executor.js';
import { AuditLog } from '../../src/security/audit-log.js';
import { KillSwitch, KillSwitchEngaged } from '../../src/security/kill-switch.js';
import { Sandbox } from '../../src/security/sandbox.js';
import { mockProvider, textResponse, toolCallResponse } from '../unit/runtime/mock-provider.js';

let root: string;
let runtime: UasRuntime | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'uas-fault-'));
});
afterEach(() => {
  runtime?.close();
  runtime = undefined;
  rmSync(root, { recursive: true, force: true });
});

const start = (options: Partial<Parameters<typeof createRuntime>[0]>): UasRuntime =>
  (runtime = createRuntime({
    provider: mockProvider({ responses: [] }),
    cwd: root,
    storage: createStorage({ backend: 'memory' }),
    audit: new AuditLog({ dir: join(root, 'audit') }),
    ...options,
  }));

const tool = (name: string, execute: Tool['execute']): Tool => ({
  name,
  description: name,
  parameters: { type: 'object', properties: {} },
  operation: () => ({ kind: 'tool', target: name }),
  execute,
});

/** Tool calls with no result after them: Anthropic and OpenAI refuse such a conversation, so it can never resume. */
const dangling = (messages: readonly ChatMessage[]): string[] => {
  const answered = new Set(
    messages.flatMap((m) => m.content.flatMap((b) => (b.type === 'toolResult' ? [b.toolCallId] : [])))
  );
  return messages
    .flatMap((m) => m.content.flatMap((b) => (b.type === 'toolCall' ? [b.id] : [])))
    .filter((id) => !answered.has(id));
};

describe('IF-010 fault injection', () => {
  it('a provider that dies mid-run: the run stops with the error, and the session can resume', async () => {
    const rt = start({ provider: mockProvider({ responses: [toolCallResponse('c1', 'ok', {})] }) }); // 2nd call throws
    const executor = new ToolExecutor({
      root,
      sandbox: new Sandbox({ root }),
      permissions: rt.policy,
      tools: [tool('ok', () => Promise.resolve({ ok: true, output: 'done' }))],
    });
    const session = rt.sessions.createSession({});
    const result = await rt.runTask({ task: 'work', sessionId: session.id, executor });
    expect(result).toMatchObject({ ok: false, stopReason: 'error' });
    expect(result.error).toContain('Provider error');
    expect(dangling(rt.sessions.getSession(session.id)!.messages)).toEqual([]);
  });

  it('a tool that throws: the model gets the error and the run goes on; the session stays valid', async () => {
    const requests: ChatRequest[] = [];
    const rt = start({
      provider: mockProvider({
        responses: [toolCallResponse('c1', 'boom', {}), textResponse('recovered')],
        onCall: (r) => void requests.push(r),
      }),
    });
    const executor = new ToolExecutor({
      root,
      sandbox: new Sandbox({ root }),
      permissions: rt.policy,
      tools: [tool('boom', () => Promise.reject(new Error('disk on fire')))],
    });
    const session = rt.sessions.createSession({});
    const result = await rt.runTask({ task: 'work', sessionId: session.id, executor });
    expect(result).toMatchObject({ ok: true, finalText: 'recovered' });
    expect(JSON.stringify(requests[1]!.messages)).toContain('disk on fire');
    expect(dangling(rt.sessions.getSession(session.id)!.messages)).toEqual([]);
  });

  describe('a provider that never answers', () => {
    let server: Server;
    afterEach(() => {
      server.closeAllConnections();
      server.close();
    });

    it('the call times out instead of hanging the run', async () => {
      server = createServer(() => undefined); // accepts, never answers
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const { port } = server.address() as AddressInfo;
      const rt = start({ provider: new OpenAIAdapter({ baseUrl: `http://127.0.0.1:${port}/v1`, timeoutMs: 200 }) });
      const t0 = Date.now();
      const result = await rt.runTask({ task: 'hello' });
      expect(result).toMatchObject({ ok: false, stopReason: 'error' });
      expect(Date.now() - t0).toBeLessThan(5_000);
    });
  });

  it('power loss mid-write: a torn last audit line does not swallow the next entry', () => {
    const dir = join(root, 'audit');
    mkdirSync(dir);
    writeFileSync(
      join(dir, 'audit.jsonl'),
      `${JSON.stringify({ seq: 1, ts: '2026-12-12T10:00:00.000Z', action: 'tool.call' })}\n{"seq":2,"ts":"2026-12-1`
    );
    new AuditLog({ dir }).record({ actor: 'duc', action: 'killswitch.engage' });
    expect(new AuditLog({ dir }).all.map((e) => e.action)).toEqual(['tool.call', 'killswitch.engage']);
  });

  it('a damaged kill-switch file still stops every run', async () => {
    const home = join(root, 'home');
    mkdirSync(home);
    writeFileSync(join(home, 'killswitch.json'), '{"by": "adm'); // torn write
    const rt = start({ killSwitch: new KillSwitch({ dir: home }) });
    await expect(rt.runTask({ task: 'go' })).rejects.toBeInstanceOf(KillSwitchEngaged);
  });
});
