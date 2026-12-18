import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ModelsView, ctxLabel } from './ModelsView';
import { SessionsView } from './SessionsView';
import { StatusView } from './StatusView';
import { ResourcesCard, resources } from './ResourcesCard';
import { WorkItemsCard } from './StatusCards';
import { SessionPanel } from './SessionPanel';
import { approvalOf, sessionRows, traceKind } from '../components/status';
import type { PendingApproval, TaskInfo } from '../api/types';
import { App } from '../App';

const APPROVAL: PendingApproval = {
  id: 'ap-1',
  taskId: 'task_1',
  kind: 'file',
  action: 'write',
  target: 'package.json',
  reason: 'package.json is a protected config file: needs approval',
  impact: 'Changes package.json on disk',
  createdAt: 0,
};

const TASKS: TaskInfo[] = [
  {
    id: 'task_1',
    task: 'edit package.json',
    agent: 'coder',
    sessionId: 's-1',
    state: 'blocked',
    iteration: 1,
    startedAt: 0,
  },
  { id: 'task_2', task: 'Explain this project', state: 'running', iteration: 3, startedAt: 0 },
  { id: 'task_3', task: 'Old task', state: 'failed', iteration: 2, startedAt: 0 },
];

const GB = 2 ** 30;
const HARDWARE = {
  memory: { kind: 'discrete', totalBytes: 64 * GB, freeBytes: 40 * GB },
  cpu: { model: 'AMD Ryzen 9 7950X', cores: 32, load1: 1.5, temperatureC: 55 },
  gpus: [{ vendor: 'nvidia', index: 0, name: 'RTX 3090', totalBytes: 24 * GB, usedBytes: 20 * GB, utilizationPct: 90 }],
  loadedModels: [{ name: 'qwen3:32b', sizeBytes: 26 * GB, vramBytes: 22 * GB }],
};

/** The live snapshot: the numbers the polled route reports (they differ from the detection). */
const LIVE = {
  at: 1,
  memory: { total: 64 * GB, free: 30 * GB, used: 34 * GB },
  cpu: { cores: 32, loadAvg: [3.2, 3, 3] },
};

function mockFetch(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const body = url.includes('/api/v1/models')
        ? {
            models: [
              {
                id: 'llama3.1:8b',
                name: 'Llama 3.1 8B',
                provider: 'ollama',
                capabilities: { toolCalling: true, streaming: true, multimodal: false, structuredOutput: false },
                maxContextTokens: 131072,
              },
              {
                id: 'claude-sonnet-4-5',
                name: 'Claude Sonnet 4.5',
                provider: 'anthropic',
                capabilities: { toolCalling: true, streaming: true, multimodal: true, structuredOutput: true },
                maxContextTokens: 200000,
              },
            ],
            prices: { 'claude-sonnet-4-5': { inputPerMTokens: 3, outputPerMTokens: 15 } },
          }
        : url.includes('/api/v1/tasks')
          ? { tasks: TASKS }
          : url.includes('/api/v1/status')
            ? { cwd: '/tmp/uas', providers: ['ollama', 'anthropic'], sessions: 3, tasks: 5, activeTasks: 1 }
            : url.includes('/api/v1/hardware')
              ? HARDWARE
              : url.includes('/api/v1/approvals')
                ? { approvals: [APPROVAL] }
                : url.includes('/api/v1/doctor')
                  ? {
                      checks: [
                        { name: 'node version', ok: true, detail: 'v22' },
                        { name: 'gpu', ok: true, detail: 'RTX 3090 · discrete memory' },
                      ],
                    }
                  : url.includes('/api/v1/cost')
                    ? {
                        used: { costUsd: 0.04, calls: 3, inputTokens: 100, outputTokens: 50, totalTokens: 150 },
                        limits: { maxCostUsd: 5 },
                      }
                    : url.includes('/api/v1/routing')
                      ? {
                          active: { defaultModel: 'llama3.1:8b', routes: [] },
                          saved: { defaultModel: 'claude-sonnet-4-5', routes: [] },
                        }
                      : url.includes('/api/v1/settings')
                        ? { providers: [], defaultModel: null, spendingLimit: {} }
                        : url.includes('/api/v1/providers')
                          ? {
                              providers: ['ollama', 'anthropic'],
                              remote: ['anthropic'],
                              details: [
                                {
                                  id: 'ollama',
                                  remote: false,
                                  auth: 'no key needed',
                                  endpoint: 'http://127.0.0.1:11434',
                                  reachable: false,
                                },
                                { id: 'anthropic', remote: true, auth: 'key set (environment)', reachable: true },
                              ],
                            }
                          : url.includes('/api/v1/resources')
                            ? LIVE
                            : {};
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    })
  );
}

describe('ModelsView', () => {
  beforeEach(() => mockFetch());
  afterEach(() => vi.unstubAllGlobals());

  it('puts each model under the provider that serves it, with context, price and Set active (CC-023)', async () => {
    const onDone = vi.fn();
    render(<ModelsView connection="connected" onDone={onDone} />);
    const ollama = await screen.findByRole('region', { name: 'ollama' });
    const anthropic = screen.getByRole('region', { name: 'anthropic' });
    expect(within(ollama).getByText('llama3.1:8b')).toBeInTheDocument();
    expect(within(ollama).getByText('128k')).toBeInTheDocument();
    expect(within(ollama).getByText('free · runs here')).toBeInTheDocument();
    expect(within(ollama).queryByText('multimodal')).toBeNull(); // only detected capabilities get a chip
    expect(within(anthropic).getByText('claude-sonnet-4-5')).toBeInTheDocument();
    expect(within(anthropic).getByText('$3 / $15 per 1M tokens')).toBeInTheDocument();
    expect(within(anthropic).getByText('multimodal')).toBeInTheDocument();
    // The running default, and the saved one that waits for a restart.
    expect(await within(ollama).findByRole('button', { name: 'Set active llama3.1:8b' })).toHaveTextContent('✓ Active');
    expect(screen.getByText('Saved for the next start: claude-sonnet-4-5.')).toBeInTheDocument();
    fireEvent.click(within(anthropic).getByRole('button', { name: 'Set active claude-sonnet-4-5' }));
    await waitFor(() =>
      expect(onDone).toHaveBeenCalledWith(expect.stringContaining('Default model saved: claude-sonnet-4-5'))
    );
    const post = vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === 'POST');
    expect(String(post?.[0])).toContain('/api/v1/routing');
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ defaultModel: 'claude-sonnet-4-5' });
  });

  it('brands the NIM-backed provider as UAS', async () => {
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      const body = url.includes('/api/v1/models')
        ? {
            models: [
              {
                id: 'deepseek-ai/deepseek-v3.2',
                name: 'DeepSeek V3.2',
                provider: 'nim',
                capabilities: { toolCalling: true, streaming: true, multimodal: false, structuredOutput: false },
              },
            ],
          }
        : url.includes('/api/v1/providers')
          ? {
              providers: ['nim'],
              remote: ['nim'],
              details: [{ id: 'nim', remote: true, auth: 'key set (config)', reachable: true }],
            }
          : url.includes('/api/v1/routing')
            ? { active: { defaultModel: 'deepseek-ai/deepseek-v3.2', routes: [] }, saved: { routes: [] } }
            : {};
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    render(<ModelsView connection="connected" onDone={() => {}} />);
    const uas = await screen.findByRole('region', { name: 'UAS' });
    expect(within(uas).getByText('deepseek-ai/deepseek-v3.2')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'nim' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '+ Add model' }));
    expect(screen.getByRole('complementary', { name: 'Add model' })).toBeVisible();
  });

  it('writes context sizes the v3 way', () => {
    expect([32768, 131072, 200000, 1048576, 1000000].map(ctxLabel)).toEqual(['32k', '128k', '200k', '1M', '1M']);
  });
});

describe('StatusView', () => {
  beforeEach(() => mockFetch());
  afterEach(() => vi.unstubAllGlobals());

  it('sums up tasks, models, cost and checks from the API, and lists the active tasks (CC-021)', async () => {
    const onGo = vi.fn();
    const onOpen = vi.fn();
    render(<StatusView connection="connected" tasks={TASKS} onGo={onGo} onOpen={onOpen} />);
    expect(await screen.findByText('1 running')).toBeInTheDocument();
    expect(screen.getByText('1 blocked · 1 failed')).toBeInTheDocument();
    // ollama does not answer: 1 of 2 models can be used.
    expect(await screen.findByText('1/2')).toBeInTheDocument();
    expect(screen.getByText('ollama stale')).toBeInTheDocument();
    expect(await screen.findByText('2/2')).toBeInTheDocument();

    // Active = running or blocked; the failed task is not in the list.
    const active = screen.getByRole('heading', { name: 'Active sessions' }).closest('section')!;
    expect(within(active).getByText('⏸ blocked')).toBeInTheDocument();
    expect(within(active).getByText('▶ running')).toBeInTheDocument();
    expect(within(active).queryByText('Old task')).not.toBeInTheDocument();
    fireEvent.click(within(active).getByText('All sessions →'));
    expect(onGo).toHaveBeenCalledWith('sessions');
    // A row opens the side panel: by session id, or by task id while the session is not known (CC-022).
    fireEvent.click(within(active).getByRole('button', { name: /edit package\.json/ }));
    expect(onOpen).toHaveBeenLastCalledWith('s-1');
    fireEvent.click(within(active).getByRole('button', { name: /Explain this project/ }));
    expect(onOpen).toHaveBeenLastCalledWith('task_2');
  });

  it('a summary cell opens its detail table; Close × shuts it', async () => {
    render(<StatusView connection="connected" tasks={TASKS} onGo={() => {}} onOpen={() => {}} />);
    const checks = await screen.findByRole('button', { name: /^Checks/ });
    fireEvent.click(checks);
    expect(checks).toHaveAttribute('aria-expanded', 'true');
    const detail = screen.getByRole('heading', { name: 'Checks · detail' }).closest('section')!;
    expect(within(detail).getByText('✓ node version')).toBeInTheDocument();
    fireEvent.click(within(detail).getByText('Close ×'));
    expect(screen.queryByRole('heading', { name: 'Checks · detail' })).not.toBeInTheDocument();
  });

  it('shows a running task as stale while disconnected', async () => {
    const { rerender } = render(<StatusView connection="connected" tasks={TASKS} onGo={() => {}} onOpen={() => {}} />);
    expect(await screen.findByText('▶ running')).toBeInTheDocument();
    rerender(<StatusView connection="disconnected" tasks={TASKS} onGo={() => {}} onOpen={() => {}} />);
    expect(screen.getByText('◌ stale')).toBeInTheDocument();
  });
});

describe('WorkItemsCard', () => {
  afterEach(() => vi.unstubAllGlobals());
  const reply = (status: number, body: unknown) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }))
    );

  it('lists open work items with a link and the owner', async () => {
    reply(200, {
      workItems: [
        {
          id: 'o/r#7',
          title: 'Fix it',
          status: 'open',
          source: 'github-pr',
          url: 'https://github.com/o/r/pull/7',
          updatedAt: '',
        },
        { id: 'w1', title: 'Docs', status: 'in-progress', source: 'manual', owner: 'qwen', updatedAt: '' },
        { id: 'w2', title: 'Old', status: 'done', source: 'manual', updatedAt: '' },
      ],
    });
    render(<WorkItemsCard />);
    expect(await screen.findByText('Work items 2 open')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Fix it' })).toHaveAttribute('href', 'https://github.com/o/r/pull/7');
    expect(screen.getByText(/\(qwen\)/)).toBeInTheDocument();
    expect(screen.queryByText(/Old/)).not.toBeInTheDocument();
  });

  it('is hidden for a user who is not an admin', async () => {
    reply(403, { error: 'Your role (member) cannot admin here' });
    const { container } = render(<WorkItemsCard />);
    await vi.waitFor(() => expect(container).toBeEmptyDOMElement());
  });
});

describe('ResourcesCard', () => {
  beforeEach(() => mockFetch());
  afterEach(() => vi.unstubAllGlobals());

  it('shows CPU, RAM and each GPU as a bar with values; a full bar is high', async () => {
    const { container } = render(<ResourcesCard />);
    expect(await screen.findByText('RAM')).toBeInTheDocument();
    // CPU and RAM come from the live snapshot, not the detection (load 3.2 of 32 cores, 34 GB used).
    expect(await screen.findByText('3.2 / 32')).toBeInTheDocument();
    expect(await screen.findByText('34.0 / 64.0 GB')).toBeInTheDocument();
    expect(await screen.findByText('30.0 GB free · 4.0 GB runs from RAM (slower)')).toBeInTheDocument();
    expect(screen.getByText('20.0 / 24.0 GB')).toBeInTheDocument();
    expect(screen.getByText('VRAM · RTX 3090 · 90% busy')).toBeInTheDocument();
    // VRAM 20/24 = 83%: at or over 80% the bar turns --warn.
    expect(screen.getByText('83%')).toBeInTheDocument();
    expect(container.querySelectorAll('.bar.high')).toHaveLength(1);
  });

  it('gives an Apple GPU no bar: it shares unified memory, so there is no VRAM to measure', () => {
    const t = (k: string, v?: Record<string, unknown>) => `${k}${v ? JSON.stringify(v) : ''}`;
    const cells = resources(
      {
        memory: { kind: 'unified', totalBytes: 32 * GB, freeBytes: 8 * GB },
        cpu: { model: 'Apple M4', cores: 10, load1: 20 },
        gpus: [{ vendor: 'apple', index: 0, name: 'Apple M4' }],
      },
      t as never
    );
    expect(cells[0]?.share).toBe(1); // load over the core count is capped at 100%
    expect(cells[1]?.share).toBe(0.75);
    expect(cells[2]).toMatchObject({ v: '—' });
    expect(cells[2]?.share).toBeUndefined();
  });
});

/** A workflow's tool call: it waits outside any task (CC-022). */
const WF_APPROVAL: PendingApproval = { ...APPROVAL, id: 'ap-2', taskId: 'wf_1', target: 'deploy.sh', createdAt: 5 };
const OLD_SESSION = { id: 's-9', createdAt: 0, updatedAt: 3, messageCount: 2, title: 'Old chat' };

describe('Sessions (CC-022)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sessionRows: a session takes its newest task; sessions without a task are idle; a lone approval is blocked', () => {
    const rows = sessionRows([OLD_SESSION, { ...OLD_SESSION, id: 's-1' }], TASKS, [APPROVAL, WF_APPROVAL]);
    const by = (key: string) => rows.find((r) => r.key === key);
    expect(by('s-1')).toMatchObject({ state: 'blocked', taskId: 'task_1', task: 'edit package.json' });
    expect(by('task_2')).toMatchObject({ state: 'running', iteration: 3 });
    expect(by('s-9')).toMatchObject({ state: 'idle', task: 'Old chat' });
    expect(by('wf_1')).toMatchObject({ state: 'blocked', task: '' });
    expect(rows.filter((r) => r.key === 's-1')).toHaveLength(1);
    expect(approvalOf(by('s-1')!, [APPROVAL, WF_APPROVAL])?.id).toBe('ap-1');
    expect(approvalOf(by('wf_1')!, [APPROVAL, WF_APPROVAL])?.id).toBe('ap-2');
    expect(traceKind({ seq: 1, ts: '', runId: 'r', kind: 'tool.call', data: { tool: 'write_file' } })).toBe('edit');
    expect(traceKind({ seq: 2, ts: '', runId: 'r', kind: 'tool.result', data: { tool: 'bash', ok: false } })).toBe(
      'err'
    );
  });

  it('filter tabs show one state; a row opens the side panel', () => {
    const onOpen = vi.fn();
    render(<SessionsView rows={sessionRows([OLD_SESSION], TASKS, [])} live={true} selected={null} onOpen={onOpen} />);
    expect(screen.getByText('Old chat')).toBeInTheDocument();
    expect(screen.getByText('○ idle')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Blocked' }));
    expect(screen.getByRole('button', { name: 'Blocked' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByText('Old chat')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /edit package\.json/ }));
    expect(onOpen).toHaveBeenCalledWith('s-1');
    fireEvent.click(screen.getByRole('button', { name: 'Failed' }));
    expect(screen.getByText('Old task')).toBeInTheDocument();
  });

  it('side panel: the task trace, Approve once and Stop, each with its toast text', async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push([url, init]);
        const body = url.endsWith('/api/v1/runs/task_1')
          ? {
              run: { id: 'task_1' },
              events: [
                {
                  seq: 1,
                  ts: '2026-12-13T10:00:00.000Z',
                  runId: 'task_1',
                  kind: 'tool.call',
                  data: { tool: 'write_file', input: { path: 'package.json' } },
                },
              ],
            }
          : { ok: true };
        return new Response(JSON.stringify(body), { status: 200 });
      })
    );
    const row = sessionRows([], TASKS, [APPROVAL]).find((r) => r.key === 's-1')!;
    const onDone = vi.fn();
    render(<SessionPanel row={row} approval={APPROVAL} connection="connected" onClose={() => {}} onDone={onDone} />);
    const panel = screen.getByRole('complementary', { name: 'Session detail' });
    expect(await within(panel).findByText('write_file package.json')).toBeInTheDocument();
    expect(within(panel).getByText('edit')).toHaveClass('kc-edit');
    expect(within(panel).getByText('Events: 1')).toBeInTheDocument();
    const gate = within(panel).getByRole('group', { name: 'Waiting for approval' });
    expect(within(gate).getByText('Changes package.json on disk')).toBeInTheDocument();

    fireEvent.click(within(gate).getByRole('button', { name: 'Approve once' }));
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledWith('Approved. Session resumed'));
    const decide = calls.find(([url]) => url.endsWith('/api/v1/approvals/ap-1'));
    expect(decide?.[1]?.body).toBe(JSON.stringify({ decision: 'approve' }));

    fireEvent.click(within(panel).getByRole('button', { name: '■ Stop session' }));
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledWith('Stopped s-1'));
    expect(calls.some(([url, init]) => url.endsWith('/api/v1/tasks/task_1/stop') && init?.method === 'POST')).toBe(
      true
    );
    expect(within(panel).getByText('uas session inspect s-1')).toBeInTheDocument();
  });

  it('side panel: an older session shows its messages; actions lock while disconnected', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              session: {
                id: 's-9',
                createdAt: 0,
                updatedAt: 0,
                messages: [{ role: 'user', content: [{ type: 'text', text: 'hello there' }] }],
              },
            }),
            { status: 200 }
          )
      )
    );
    const old = sessionRows([OLD_SESSION], [], [])[0]!;
    const { unmount } = render(
      <SessionPanel row={old} approval={undefined} connection="connected" onClose={() => {}} onDone={() => {}} />
    );
    expect(await screen.findByText('hello there')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '■ Stop session' })).not.toBeInTheDocument();
    unmount();

    const row = sessionRows([], TASKS, [APPROVAL]).find((r) => r.key === 's-1')!;
    render(
      <SessionPanel row={row} approval={APPROVAL} connection="disconnected" onClose={() => {}} onDone={() => {}} />
    );
    const approve = screen.getByRole('button', { name: 'Approve once' });
    expect(approve).toBeDisabled();
    expect(approve).toHaveAttribute('title', 'Reconnect to act on live data');
    expect(screen.getByRole('button', { name: '■ Stop session' })).toBeDisabled();
  });

  it('the panel counts the trace’s tool calls and risk events (Phase 7e, from Monitor)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              events: [
                { seq: 1, ts: '2026-12-14T10:00:00Z', runId: 'task_1', kind: 'tool.call', data: { tool: 'read_file' } },
                {
                  seq: 2,
                  ts: '2026-12-14T10:00:01Z',
                  runId: 'task_1',
                  kind: 'tool.call',
                  data: { tool: 'write_file' },
                },
                { seq: 3, ts: '2026-12-14T10:00:02Z', runId: 'task_1', kind: 'risk', data: { category: 'file' } },
              ],
            }),
            { status: 200 }
          )
      )
    );
    const row = sessionRows([], TASKS, [APPROVAL]).find((r) => r.key === 's-1')!;
    render(<SessionPanel row={row} approval={undefined} connection="connected" onClose={() => {}} onDone={() => {}} />);
    expect(await screen.findByText('Tools 2 · Risk 1')).toBeInTheDocument();
  });
});

describe('Status cards (design v3)', () => {
  beforeEach(() => mockFetch());
  afterEach(() => vi.unstubAllGlobals());

  it('Status shows checks and cost', async () => {
    render(<StatusView connection="connected" tasks={TASKS} onGo={() => {}} onOpen={() => {}} />);
    expect(await screen.findByText('2 pass · 0 warn')).toBeInTheDocument();
    expect(await screen.findByText('$0.04')).toBeInTheDocument();
    expect(screen.getByText('/ $5.00 limit · since start')).toBeInTheDocument();
  });

  it('Models shows each provider with its key and state', async () => {
    render(<ModelsView connection="connected" onDone={() => {}} />);
    expect(await screen.findByText('no key needed')).toBeInTheDocument();
    expect(screen.getByText('◌ not reachable (stale)')).toBeInTheDocument();
  });
});

describe('App', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('shows the connection-lost banner with Reconnect when the API does not answer', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      })
    );
    render(<App />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Connection lost');
    expect(screen.getByText('Reconnect')).toBeInTheDocument();
  });

  /** A server that refuses the key and offers these sign-in methods. */
  const refusing = (methods: string[]): void => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/health')) return new Response('{"status":"ok"}');
        if (url.endsWith('/auth/methods')) return new Response(JSON.stringify({ methods }));
        return new Response('{"error":"Unauthorized"}', { status: 401 });
      })
    );
  };

  it('offers the company sign-in when the server refuses the key', async () => {
    refusing(['saml']);
    render(<App />);
    const link = await screen.findByRole('link', { name: 'Sign in with your company account' });
    expect(link).toHaveAttribute('href', '/auth/saml/login');
    expect(screen.queryByRole('navigation')).toBeNull(); // no views without a login
  });

  it('names the methods when there are two, and says why the last sign-in failed', async () => {
    window.history.replaceState(null, '', '/#sign-in=expired');
    refusing(['saml', 'oidc']);
    render(<App />);
    expect(await screen.findByRole('link', { name: 'Sign in with SAML' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sign in with OpenID Connect' })).toHaveAttribute('href', '/auth/login');
    expect(screen.getByRole('alert')).toHaveTextContent('took too long');
    expect(window.location.hash).toBe('');
  });

  it('keeps the normal page when the server has no company sign-in', async () => {
    refusing([]);
    render(<App />);
    expect(await screen.findAllByText(/open the dashboard link/)).not.toHaveLength(0);
    expect(screen.getByRole('navigation')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Sign in/ })).toBeNull();
  });
});
