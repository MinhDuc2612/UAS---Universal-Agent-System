import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { App } from './App';

/** CC-020: the v3 shell. Sidebar with 12 views, header title = view, clock, Live state, mode. */

/**
 * A server that answers /health; /api/v1/providers reports `remote`; `routes` adds
 * answers by path end; the rest 404. `up: false` = unreachable.
 */
function server({ up = true, remote = [] as string[], routes = {} as Record<string, unknown> } = {}): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (!up) throw new TypeError('Failed to fetch');
      const url = String(input);
      const route = Object.keys(routes).find((r) => url.endsWith(r));
      const body =
        route !== undefined
          ? routes[route]
          : url.endsWith('/health')
            ? { ok: true }
            : url.endsWith('/api/v1/settings')
              ? {
                  providers: [
                    {
                      id: 'ollama',
                      name: 'Ollama (local)',
                      kind: 'local',
                      enabled: false,
                      locked: false,
                      credential: 'not-needed',
                    },
                  ],
                  defaultModel: null,
                  spendingLimit: {},
                }
              : url.endsWith('/api/v1/providers')
                ? { providers: remote, remote, details: [] }
                : null;
      return new Response(JSON.stringify(body ?? { error: 'not found' }), {
        status: body === null ? 404 : 200,
        headers: { 'content-type': 'application/json' },
      });
    })
  );
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

describe('CC-020 v3 shell', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sidebar has 6 entries; the header title follows the entry; the clock runs (Phase 7e)', async () => {
    server();
    render(<App />);
    await settle();
    const nav = screen.getByRole('navigation', { name: 'Primary' });
    expect(
      within(nav)
        .getAllByRole('button')
        .map((b) => b.textContent)
    ).toEqual(['Status', 'Agents', 'Models', 'Sessions', 'Project', 'Settings']);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Status');
    fireEvent.click(within(nav).getByRole('button', { name: 'Models' }));
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Models');
    expect(within(nav).getByRole('button', { name: 'Models' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByText(/^\d\d:\d\d:\d\d$/)).toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'API live' })).toHaveTextContent('Live');
    expect(screen.getByText('local-only')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'UAS' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Dark/ })).toBeInTheDocument();
  });

  it('first run: the no-provider banner opens Settings › Providers', async () => {
    server();
    render(<App />);
    await settle();
    expect(screen.getByText('No provider is on. Open Settings.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }));
    expect(screen.getByRole('group', { name: 'Settings' })).toBeInTheDocument();
    expect(await screen.findByText('Ollama (local)')).toBeInTheDocument();
  });

  it('an entry with more than one page shows tabs; Settings › General has the language picker (Phase 7e)', async () => {
    server();
    render(<App />);
    await settle();
    const nav = screen.getByRole('navigation', { name: 'Primary' });
    const names = (group: HTMLElement): Array<string | null> =>
      within(group)
        .getAllByRole('button')
        .map((b) => b.textContent);
    expect(screen.queryByRole('group', { name: 'Status' })).toBeNull(); // one page: no tab row

    fireEvent.click(within(nav).getByRole('button', { name: 'Agents' }));
    const agents = screen.getByRole('group', { name: 'Agents' });
    expect(names(agents)).toEqual(['Agents', 'Workflows', 'Marketplace']);
    expect(within(agents).getByRole('button', { name: 'Agents' })).toHaveAttribute('aria-current', 'page');
    fireEvent.click(within(agents).getByRole('button', { name: 'Workflows' }));
    expect(within(agents).getByRole('button', { name: 'Workflows' })).toHaveAttribute('aria-current', 'page');
    expect(within(nav).getByRole('button', { name: 'Agents' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Agents');

    fireEvent.click(within(nav).getByRole('button', { name: 'Project' }));
    expect(names(screen.getByRole('group', { name: 'Project' }))).toEqual(['Project', 'Memory', 'Monitor']);

    expect(screen.queryByRole('combobox', { name: 'Language' })).toBeNull();
    fireEvent.click(within(nav).getByRole('button', { name: 'Settings' }));
    expect(names(screen.getByRole('group', { name: 'Settings' }))).toEqual([
      'General',
      'Providers',
      'Permissions',
      'Org',
      'API',
    ]);
    expect(screen.getByRole('combobox', { name: 'Language' })).toBeInTheDocument();
  });

  it('names the remote providers in hybrid mode, with the NIM-backed catalog branded UAS', async () => {
    server({ remote: ['anthropic', 'nim'] });
    render(<App />);
    await settle();
    expect(screen.getByText(/hybrid · anthropic, UAS active/)).toBeInTheDocument();
  });

  it('disconnected: clock shows —, the stale banner offers Reconnect, the mode says disconnected', async () => {
    server({ up: false });
    render(<App />);
    await settle();
    expect(within(screen.getByRole('banner')).getByText('—')).toBeInTheDocument();
    const banner = screen.getByRole('alert');
    expect(banner).toHaveTextContent('Connection lost.');
    expect(within(banner).getByRole('button', { name: 'Reconnect' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Disconnected');
    expect(screen.getByText('disconnected')).toBeInTheDocument();
    expect(document.body).toHaveClass('disconnected');
  });

  it('a waiting approval: gate banner and nav badge; Review & decide opens the side panel; Esc closes it (CC-022)', async () => {
    const approval = {
      id: 'ap-1',
      taskId: 'task_1',
      kind: 'file',
      action: 'write',
      target: 'package.json',
      reason: 'protected config',
      impact: 'Changes package.json on disk',
      createdAt: 0,
    };
    server({
      routes: {
        '/api/v1/approvals': { approvals: [approval] },
        '/api/v1/tasks': {
          tasks: [{ id: 'task_1', task: 'edit package.json', state: 'blocked', iteration: 1, startedAt: 0 }],
        },
        '/api/v1/sessions': { sessions: [] },
      },
    });
    render(<App />);
    await settle();
    const banner = screen.getByRole('region', { name: 'Waiting for approval' });
    expect(within(banner).getByText('⏸ BLOCKED · FILE')).toBeInTheDocument();
    expect(within(banner).getByText('file write').tagName).toBe('B');
    expect(
      within(screen.getByRole('navigation', { name: 'Primary' })).getByRole('button', { name: 'Sessions 1 blocked' })
    ).toBeInTheDocument();

    fireEvent.click(within(banner).getByRole('button', { name: 'Review & decide' }));
    const panel = screen.getByRole('complementary', { name: 'Session detail' });
    expect(within(panel).getByText('edit package.json')).toBeInTheDocument();
    expect(within(panel).getByText('Changes package.json on disk')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('complementary', { name: 'Session detail' })).not.toBeInTheDocument();
  });
});
