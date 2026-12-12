/**
 * ECC `scripts/work-items.js` parity — UAS work items and `uas work`.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createCli } from '../../../src/control/cli/index.js';
import { UasConfigSchema } from '../../../src/infrastructure/config/index.js';
import { createRuntime } from '../../../src/runtime/factory.js';
import { createStorage, InMemoryBackend } from '../../../src/runtime/storage/index.js';
import { WorkItems, type GhRunner } from '../../../src/runtime/work-items.js';
import { AuditLog } from '../../../src/security/audit-log.js';
import { mockProvider, textResponse } from './mock-provider.js';

let clock = 0;
const tick = (): Date => new Date(Date.UTC(2026, 11, 12, 8, 0, clock++));

describe('WorkItems', () => {
  it('add, change, claim, close; newest first; ids w1, w2', () => {
    const work = new WorkItems(new InMemoryBackend(), tick);
    expect(work.upsert({ title: ' first ' })).toMatchObject({
      id: 'w1',
      title: 'first',
      status: 'open',
      source: 'manual',
    });
    work.upsert({ title: 'second', priority: 'high' });
    expect(work.list().map((w) => w.id)).toEqual(['w2', 'w1']);
    expect(work.upsert({ status: 'blocked' }, 'w1')).toMatchObject({ title: 'first', status: 'blocked' });
    expect(work.claim('w2', 'qwen', 'agent')).toMatchObject({
      owner: 'qwen',
      ownerKind: 'agent',
      status: 'in-progress',
    });
    expect(() => work.claim('w2', 'someone')).toThrow(/claimed by qwen/);
    expect(work.close('w2')).toMatchObject({ status: 'done' });
    expect(work.claim('w2', 'someone').owner).toBe('someone'); // a done item can be taken over
    expect(() => work.upsert({ priority: 'x' })).toThrow(/needs a title/);
    expect(() => work.close('nope')).toThrow(/No work item/);
  });

  it('sync-github: adds open PRs and issues, keeps owners, closes what is gone', () => {
    const work = new WorkItems(new InMemoryBackend(), tick);
    let open = {
      pr: [{ number: 7, title: 'Fix it', url: 'https://github.com/o/r/pull/7', isDraft: true }],
      issue: [{ number: 9, title: 'Bug', url: 'https://github.com/o/r/issues/9' }],
    };
    const calls: string[][] = [];
    const gh: GhRunner = (args) => {
      calls.push([...args]);
      return JSON.stringify(open[args[0] as 'pr' | 'issue']);
    };
    expect(work.syncGithub('o/r', 50, gh)).toEqual({ added: 2, updated: 0, closed: 0 });
    expect(calls[0]).toEqual([
      'pr',
      'list',
      '--repo',
      'o/r',
      '--state',
      'open',
      '--limit',
      '50',
      '--json',
      'number,title,url,isDraft',
    ]);
    expect(work.get('o/r#7')).toMatchObject({ source: 'github-pr', priority: 'low', status: 'open' });
    work.claim('o/r#9', 'me');

    open = { pr: [], issue: [{ number: 9, title: 'Bug (renamed)', url: 'https://github.com/o/r/issues/9' }] };
    expect(work.syncGithub('o/r', 50, gh)).toEqual({ added: 0, updated: 1, closed: 1 });
    expect(work.get('o/r#9')).toMatchObject({ title: 'Bug (renamed)', owner: 'me', status: 'in-progress' });
    expect(work.get('o/r#7')?.status).toBe('closed');
    expect(() => work.syncGithub('not a repo', 50, gh)).toThrow(/Not a GitHub repo/);
  });
});

describe('uas work and uas status', () => {
  it('adds and lists items; status counts open and claimed', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'uas-work-'));
    const runtime = createRuntime({
      provider: mockProvider({ responses: [textResponse('ok')] }),
      cwd: tmp,
      config: UasConfigSchema.parse({ homeDir: join(tmp, 'home'), storage: { backend: 'memory' } }),
      storage: createStorage({ backend: 'memory' }),
      memoryRoot: join(tmp, 'memory'),
      audit: new AuditLog({ dir: join(tmp, 'audit') }),
    });
    const uas = async (command: string, ...argv: string[]): Promise<{ code: number; text: string }> => {
      const lines: string[] = [];
      const out = (l: string): void => void lines.push(l);
      const code = await createCli().execute(command, argv, {
        cwd: tmp,
        config: runtime.config,
        out,
        err: out,
        runtime,
      });
      return { code, text: lines.join('\n') };
    };
    expect((await uas('work', 'add', 'Write', 'the', 'docs', '--priority', 'high')).text).toBe(
      'w1  open  high  Write the docs'
    );
    await uas('work', 'add', 'Second');
    await uas('work', 'claim', 'w2', '--owner', 'qwen', '--as', 'agent');
    await uas('work', 'close', 'w1');
    expect((await uas('work', 'list')).text).toBe('w2  in-progress  Second  (qwen)');
    expect((await uas('work', 'list', '--all')).text.split('\n')).toHaveLength(2);
    expect((await uas('work', 'show', 'w2')).text).toMatch(/ownerKind\s+agent/);
    expect((await uas('work', 'claim', 'w2', '--owner', 'x', '--as', 'robot')).code).toBe(2);
    expect((await uas('status')).text).toMatch(/work items: 1 open, 1 claimed/);
    runtime.close();
  });
});
