import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { ModelsView } from './ModelsView';
import { SessionsView } from './SessionsView';
import { StatusView } from './StatusView';
import { ResourcesCard } from './ResourcesCard';
import { ApprovalsCard, WorkItemsCard } from './StatusCards';
import { App } from '../App';

const APPROVAL = {
  id: 'ap-1',
  taskId: 'task_1',
  kind: 'file',
  action: 'write',
  target: 'package.json',
  reason: 'package.json is a protected config file: needs approval',
  impact: 'Changes package.json on disk',
  createdAt: 0,
};

const GB = 2 ** 30;
const HARDWARE = {
  memory: { kind: 'discrete', totalBytes: 64 * GB, freeBytes: 40 * GB },
  cpu: { model: 'AMD Ryzen 9 7950X', cores: 32, load1: 1.5, temperatureC: 55 },
  gpus: [{ vendor: 'nvidia', index: 0, name: 'RTX 3090', totalBytes: 24 * GB, usedBytes: 20 * GB, utilizationPct: 90 }],
  loadedModels: [{ name: 'qwen3:32b', sizeBytes: 26 * GB, vramBytes: 22 * GB }],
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
                id: 'ollama:llama3.1:8b',
                name: 'Llama 3.1 8B',
                capabilities: { toolCalling: true, streaming: true, multimodal: false, structuredOutput: false },
                maxContextTokens: 131072,
              },
              {
                id: 'anthropic:claude-sonnet-4-5',
                name: 'Claude Sonnet 4.5',
                capabilities: { toolCalling: true, streaming: true, multimodal: true, structuredOutput: true },
              },
            ],
          }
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
                    ? { active: { routes: [] }, saved: { routes: [] } }
                    : url.includes('/api/v1/providers')
                      ? {
                          providers: ['ollama'],
                          remote: [],
                          details: [
                            {
                              id: 'ollama',
                              remote: false,
                              auth: 'no key needed',
                              endpoint: 'http://127.0.0.1:11434',
                              reachable: false,
                            },
                          ],
                        }
                      : {};
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    })
  );
}

describe('ModelsView', () => {
  beforeEach(() => mockFetch());
  afterEach(() => vi.unstubAllGlobals());

  it('renders models across providers with capability badges', async () => {
    render(<ModelsView />);
    expect(await screen.findByText('Llama 3.1 8B')).toBeInTheDocument();
    expect(screen.getByText('Claude Sonnet 4.5')).toBeInTheDocument();
    // Provider is derived from the provider-scoped model id.
    expect(
      within(screen.getByText('Llama 3.1 8B').closest('tr') as HTMLElement).getByText('ollama')
    ).toBeInTheDocument();
    expect(
      within(screen.getByText('Claude Sonnet 4.5').closest('tr') as HTMLElement).getByText('anthropic')
    ).toBeInTheDocument();
    // Capability badges render.
    expect(screen.getAllByText('tools').length).toBeGreaterThanOrEqual(2);
  });
});

describe('StatusView', () => {
  beforeEach(() => mockFetch());
  afterEach(() => vi.unstubAllGlobals());

  it('renders runtime status counts and the CLI hint', async () => {
    render(<StatusView connection="connected" />);
    // "Providers" appears as both a stat label and a card heading.
    expect((await screen.findAllByText('Providers')).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('Sessions')).toBeInTheDocument();
    expect(screen.getByText('Active tasks')).toBeInTheDocument();
    // The working directory value renders.
    expect(screen.getByText('/tmp/uas')).toBeInTheDocument();
    // Every action shows its CLI command (v3 rule 1).
    expect(screen.getByText('uas status')).toBeInTheDocument();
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

  it('shows detected memory, each GPU, and a model that spills to RAM', async () => {
    render(<ResourcesCard />);
    expect(await screen.findByText('RAM')).toBeInTheDocument();
    expect(screen.getByText('64.0 GB')).toBeInTheDocument();
    expect(screen.getByText(/RTX 3090 · VRAM 20\.0 GB \/ 24\.0 GB · 90% busy/)).toBeInTheDocument();
    expect(screen.getByText(/4\.0 GB runs from RAM/)).toBeInTheDocument();
  });
});

describe('SessionsView', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('opens a session with Enter and closes the side panel with Esc', async () => {
    const id = 'session-aaaaaaaa-bbbb-cccc-dddd';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const body = String(input).endsWith('/api/v1/sessions')
          ? { sessions: [{ id, createdAt: 0, updatedAt: 0, messageCount: 0 }] }
          : { session: { id, createdAt: 0, updatedAt: 0, messages: [] } };
        return new Response(JSON.stringify(body), { status: 200 });
      })
    );
    render(<SessionsView />);
    const panel = screen.getByLabelText('Session detail');
    const rows = await screen.findAllByRole('row');
    fireEvent.keyDown(rows[1] as HTMLElement, { key: 'Enter' });
    expect(await within(panel).findByText(id)).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(await within(panel).findByText('Select a session to view its messages.')).toBeInTheDocument();
  });
});

describe('Status cards (design v3)', () => {
  beforeEach(() => mockFetch());
  afterEach(() => vi.unstubAllGlobals());

  it('shows a waiting tool call with why and impact, and sends the decision', async () => {
    render(<ApprovalsCard connection="connected" />);
    expect(await screen.findByText('package.json')).toBeInTheDocument();
    expect(screen.getByText('Changes package.json on disk')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Approve once'));
    await vi.waitFor(() => {
      const calls = (fetch as unknown as { mock: { calls: Array<[string, RequestInit?]> } }).mock.calls;
      const post = calls.find(([url, init]) => url.endsWith('/api/v1/approvals/ap-1') && init?.method === 'POST');
      expect(post?.[1]?.body).toBe(JSON.stringify({ decision: 'approve' }));
    });
  });

  it('locks Approve / Deny / Stop while disconnected', async () => {
    render(<ApprovalsCard connection="disconnected" />);
    const approve = await screen.findByText('Approve once');
    expect(approve).toBeDisabled();
    expect(approve).toHaveAttribute('title', 'Reconnect to act on live data');
  });

  it('Status shows checks and cost', async () => {
    render(<StatusView connection="connected" />);
    expect(await screen.findByText('Checks 2/2')).toBeInTheDocument();
    expect(await screen.findByText('$0.04')).toBeInTheDocument();
    expect(screen.getByText('/ $5.00 limit')).toBeInTheDocument();
  });

  it('Models shows each provider with its key and state', async () => {
    render(<ModelsView />);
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
