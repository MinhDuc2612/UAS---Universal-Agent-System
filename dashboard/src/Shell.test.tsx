import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { App } from './App';

/** CC-020: the v3 shell. Sidebar with 12 views, header title = view, clock, Live state, mode. */

/** A server that answers /health; /api/v1/providers reports `remote`; the rest 404. `up: false` = unreachable. */
function server({ up = true, remote = [] as string[] } = {}): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (!up) throw new TypeError('Failed to fetch');
      const url = String(input);
      const body = url.endsWith('/health')
        ? { ok: true }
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

  it('sidebar has the 12 views; the header title follows the view; the clock runs', async () => {
    server();
    render(<App />);
    await settle();
    const nav = screen.getByRole('navigation', { name: 'Primary' });
    expect(within(nav).getAllByRole('button')).toHaveLength(12);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Status');
    fireEvent.click(within(nav).getByRole('button', { name: 'Models' }));
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Models');
    expect(within(nav).getByRole('button', { name: 'Models' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByText(/^\d\d:\d\d:\d\d$/)).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Live');
    expect(screen.getByText('local-only')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'UAS' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Dark/ })).toBeInTheDocument();
  });

  it('names the remote provider in hybrid mode', async () => {
    server({ remote: ['anthropic'] });
    render(<App />);
    await settle();
    expect(screen.getByText(/hybrid · anthropic active/)).toBeInTheDocument();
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
});
