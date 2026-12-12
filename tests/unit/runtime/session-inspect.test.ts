/**
 * ECC `scripts/session-inspect.js` parity — `uas session list | inspect`.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createCli } from '../../../src/control/cli/index.js';
import { UasConfigSchema } from '../../../src/infrastructure/config/index.js';
import { createRuntime } from '../../../src/runtime/factory.js';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { AuditLog } from '../../../src/security/audit-log.js';
import { mockProvider, textResponse } from './mock-provider.js';

describe('uas session', () => {
  it('lists sessions and inspects the latest: roles, tool calls, failures, task, last text', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'uas-session-'));
    const runtime = createRuntime({
      provider: mockProvider({ responses: [textResponse('ok')] }),
      cwd: tmp,
      config: UasConfigSchema.parse({ homeDir: join(tmp, 'home'), storage: { backend: 'memory' } }),
      storage: createStorage({ backend: 'memory' }),
      memoryRoot: join(tmp, 'memory'),
      audit: new AuditLog({ dir: join(tmp, 'audit') }),
    });
    const uas = async (...argv: string[]): Promise<{ code: number; text: string }> => {
      const lines: string[] = [];
      const out = (l: string): void => void lines.push(l);
      const code = await createCli().execute('session', argv, {
        cwd: tmp,
        config: runtime.config,
        out,
        err: out,
        runtime,
      });
      return { code, text: lines.join('\n') };
    };
    expect((await uas('inspect', 'latest')).code).toBe(1);

    runtime.tasks.createTask({
      id: 't1',
      title: 'Fix the bug',
      state: 'completed',
      createdAt: 0,
      updatedAt: 0,
      history: [],
    });
    const s = runtime.sessions.createSession({ model: 'mock:m1', provenance: { taskId: 't1' } });
    runtime.sessions.appendMessage(s.id, { role: 'user', content: [{ type: 'text', text: 'Fix the bug' }] });
    runtime.sessions.appendMessage(s.id, {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'c1', name: 'read_file', input: {} },
        { type: 'toolCall', id: 'c2', name: 'read_file', input: {} },
        { type: 'toolCall', id: 'c3', name: 'run_command', input: {} },
      ],
    });
    runtime.sessions.appendMessage(s.id, {
      role: 'tool',
      content: [{ type: 'toolResult', toolCallId: 'c3', content: 'exit 1', isError: true }],
    });
    runtime.sessions.appendMessage(s.id, { role: 'assistant', content: [{ type: 'text', text: 'Fixed it.' }] });

    expect((await uas('list')).text).toContain(`${s.id}  `);
    const shown = (await uas('inspect', 'latest')).text;
    expect(shown).toContain('messages   user 1, assistant 2, tool 1');
    expect(shown).toContain('tool calls read_file 2, run_command 1  (1 failed)');
    expect(shown).toContain('task       t1 completed: Fix the bug');
    expect(shown).toContain('last text  Fixed it.');

    const json = JSON.parse((await uas('inspect', s.id, '--json')).text) as Record<string, unknown>;
    expect(json).toMatchObject({ id: s.id, model: 'mock:m1', toolErrors: 1, task: { id: 't1', state: 'completed' } });
    expect((await uas('inspect', 'nope')).code).toBe(1);
    expect((await uas('inspect')).code).toBe(2);
    runtime.close();
  });
});
