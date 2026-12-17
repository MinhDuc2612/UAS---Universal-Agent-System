/**
 * E2E test server: the real UAS API server + the built dashboard, with a
 * scripted model (no network, no key) that asks once to write package.json
 * so the approval gate shows up. Playwright runs it as `globalSetup` (it
 * compiles TypeScript itself, so no tsx download is needed).
 */
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig } from '../../src/infrastructure/config/index.js';
import type { ChatRequest, ChatResponse } from '../../src/intelligence/providers/interface.js';
import { ModelRouter } from '../../src/intelligence/providers/router.js';
import { ApprovalQueue } from '../../src/interop/api/approvals.js';
import { UasApiServer } from '../../src/interop/api/server.js';
import { createRuntime } from '../../src/runtime/factory.js';
import { createStorage } from '../../src/runtime/storage/index.js';

export const E2E_ROOT = join(tmpdir(), 'uas-dashboard-e2e');
export const E2E_KEY = 'e2e-key';
export const E2E_PORT = 4799;

export default async function startE2EServer(): Promise<() => Promise<void>> {
  rmSync(E2E_ROOT, { recursive: true, force: true });
  mkdirSync(E2E_ROOT, { recursive: true });

  const usage = { inputTokens: 10, outputTokens: 5 };
  const approvals = new ApprovalQueue();
  const scriptedProvider = new ModelRouter({ defaultModel: 'mock', rules: [{ match: /^/, provider: 'mock' }] });
  scriptedProvider.register({
    id: 'mock',
    name: 'Mock',
    // A task that names package.json asks once to write it (the approval gate test);
    // every other task answers `done: <task>`, so specs do not depend on run order.
    async chat(request: ChatRequest): Promise<ChatResponse> {
      const texts = request.messages
        .filter((m) => m.role === 'user')
        .flatMap((m) => m.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])));
      const task = texts.at(-1) ?? '';
      const answered = request.messages.some((m) => m.content.some((b) => b.type === 'toolResult'));
      return task.includes('package.json') && !answered
        ? {
            model: 'mock',
            content: [{ type: 'toolCall', id: 'c1', name: 'write', input: { path: 'package.json', content: '{}' } }],
            stopReason: 'toolCall',
            usage,
          }
        : { model: 'mock', content: [{ type: 'text', text: `done: ${task}` }], stopReason: 'end', usage };
    },
    // One model, so the Models page has a row (CC-023).
    async listModels() {
      const capabilities = { toolCalling: true, streaming: false, multimodal: false, structuredOutput: false };
      return [{ id: 'mock-e2e', name: 'Mock', capabilities, maxContextTokens: 32768 }];
    },
  });
  const runtime = createRuntime({
    provider: scriptedProvider,
    cwd: E2E_ROOT,
    config: {
      ...loadConfig({ cwd: E2E_ROOT, env: {}, globalDir: join(E2E_ROOT, 'global') }),
      homeDir: join(E2E_ROOT, 'home'),
    },
    storage: createStorage({ backend: 'memory' }),
    memoryRoot: join(E2E_ROOT, 'memory'),
    approver: approvals.approver,
  });

  const server = new UasApiServer({
    runtime,
    port: E2E_PORT,
    apiKey: E2E_KEY,
    approvals,
    // Routing saves go here, never to the real ~/.uas.
    configDir: join(E2E_ROOT, 'global'),
    staticDir: resolve(import.meta.dirname, '..', 'dist'),
  });
  await server.listen();
  return async () => {
    await server.close();
    runtime.close();
  };
}
