/**
 * CC-010 debug tools: `UAS_DEBUG` lines for hooks, tools and model calls,
 * and the warning for a hook that fails in the standard profile.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { debugOn } from '../../src/infrastructure/debug.js';
import { HookBlockedError, HooksEngine } from '../../src/infrastructure/hooks/index.js';
import { createRuntime } from '../../src/runtime/factory.js';
import { createStorage } from '../../src/runtime/storage/index.js';
import { mockProvider, textResponse, toolCallResponse } from '../unit/runtime/mock-provider.js';

/** Catch what is written to stderr; the returned function gives it as lines. */
function captureStderr(): () => string[] {
  const chunks: string[] = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    chunks.push(String(chunk));
    return true;
  });
  return () => chunks.join('').split('\n').filter(Boolean);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('CC-010: debug log', () => {
  it('UAS_DEBUG names the areas to show', () => {
    expect(debugOn('hooks', {})).toBe(false);
    expect(debugOn('hooks', { UAS_DEBUG: 'tools, hooks' })).toBe(true);
    expect(debugOn('provider', { UAS_DEBUG: 'tools,hooks' })).toBe(false);
    expect(debugOn('provider', { UAS_DEBUG: '*' })).toBe(true);
    expect(debugOn('provider', { UAS_DEBUG: '1' })).toBe(true);
  });

  it('a task with UAS_DEBUG=* shows the model call, the hook and the tool call, but no content', async () => {
    const root = await mkdtemp(join(tmpdir(), 'uas-debug-'));
    await writeFile(join(root, 'note.txt'), 'secret-content-xyz');
    const runtime = createRuntime({
      provider: mockProvider({
        responses: [toolCallResponse('tc1', 'read', { path: 'note.txt' }), textResponse('done')],
      }),
      cwd: root,
      storage: createStorage({ backend: 'memory' }),
      memoryRoot: join(root, 'mem'),
    });
    runtime.hooks.register('PreToolUse', () => {}, 'plugin:demo');
    vi.stubEnv('UAS_DEBUG', '*');
    const lines = captureStderr();
    try {
      expect((await runtime.runTask({ task: 'read the note' })).ok).toBe(true);
    } finally {
      vi.restoreAllMocks();
      runtime.close();
      await rm(root, { recursive: true, force: true });
    }
    const out = lines();
    expect(out).toContainEqual(expect.stringMatching(/^\[uas:provider\] \S+ toolCall \d+ms in=10 out=5$/));
    expect(out).toContainEqual(expect.stringMatching(/^\[uas:hooks\] PreToolUse plugin:demo ok \d+ms$/));
    expect(out).toContainEqual(expect.stringMatching(/^\[uas:tools\] read ok \d+ms$/));
    expect(out.join('\n')).not.toMatch(/secret-content-xyz|note\.txt|read the note/);
  });

  it('a hook that blocks says why', async () => {
    const hooks = new HooksEngine();
    hooks.register(
      'PreToolUse',
      () => {
        throw new HookBlockedError('.env is read-only');
      },
      'plugin:guard'
    );
    vi.stubEnv('UAS_DEBUG', 'hooks');
    const lines = captureStderr();
    await hooks.emit('PreToolUse', {});
    expect(lines()).toEqual([
      expect.stringMatching(/^\[uas:hooks\] PreToolUse plugin:guard blocked \d+ms: \.env is read-only$/),
    ]);
  });

  it('a hook that throws in the standard profile is reported with UAS_DEBUG off, and the event goes on', async () => {
    const hooks = new HooksEngine('standard');
    hooks.register(
      'Stop',
      () => {
        throw new TypeError('x is undefined');
      },
      'plugin:buggy'
    );
    hooks.register('Stop', () => {}, 'plugin:fine');
    vi.stubEnv('UAS_DEBUG', '');
    const lines = captureStderr();
    const result = await hooks.emit('Stop', {});
    expect(result).toMatchObject({ aborted: false, ran: 1 });
    expect(lines()).toEqual(['[uas] hook plugin:buggy failed on Stop: x is undefined']);
  });
});
