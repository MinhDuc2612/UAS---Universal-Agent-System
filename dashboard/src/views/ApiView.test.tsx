import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ApiView } from './ApiView';

const ROUTES = [
  { method: 'GET', path: '/api/v1/sessions', summary: 'Sessions', permission: 'read', allowed: true },
  {
    method: 'POST',
    path: '/api/v1/memory',
    summary: 'Save a memory',
    body: { title: 'T', body: 'B' },
    permission: 'write',
    allowed: true,
  },
  { method: 'GET', path: '/api/v1/memory/:id', summary: 'Read one memory', permission: 'read', allowed: true },
  { method: 'GET', path: '/api/v1/admin/audit', summary: 'Audit log', permission: 'admin', allowed: false },
];

let calls: Array<{ method: string; path: string; body: unknown }> = [];
function serve(): void {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input).replace(/^https?:\/\/[^/]+/, '');
      const method = init?.method ?? 'GET';
      calls.push({ method, path, body: init?.body !== undefined ? JSON.parse(String(init.body)) : undefined });
      if (path === '/api/v1/routes') return new Response(JSON.stringify({ routes: ROUTES }), { status: 200 });
      if (path === '/api/v1/memory' && method === 'POST') return new Response('{"id":"m1"}', { status: 201 });
      return new Response('{"error":"Memory not found"}', { status: 404 });
    })
  );
}
afterEach(() => vi.unstubAllGlobals());

/** Opens a route group (Phase 7e: groups are closed until opened, or while filtering). */
async function openArea(area: string): Promise<void> {
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(`^${area}`) }));
}

describe('CC-010: API explorer', () => {
  it('lists the routes and filters them', async () => {
    serve();
    render(<ApiView connection="connected" />);
    expect(await screen.findByText('Routes: 4')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Filter by method, path or text'), { target: { value: 'memory' } });
    expect(screen.getByText('Routes: 2')).toBeInTheDocument();
    expect(screen.queryByText('/api/v1/sessions')).toBeNull();
  });

  it('groups the routes by area, closed until opened or filtered (Phase 7e)', async () => {
    serve();
    render(<ApiView connection="connected" />);
    const memory = await screen.findByRole('button', { name: /^memory/ });
    expect(memory).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('button', { name: 'Try POST /api/v1/memory' })).toBeNull();
    fireEvent.click(memory);
    expect(memory).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'Try POST /api/v1/memory' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try GET /api/v1/sessions' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Filter by method, path or text'), { target: { value: 'sessions' } });
    expect(screen.getByRole('button', { name: 'Try GET /api/v1/sessions' })).toBeInTheDocument();
  });

  it('sends a call with the example body and shows the status, the answer and the curl command', async () => {
    serve();
    render(<ApiView connection="connected" />);
    await openArea('memory');
    fireEvent.click(screen.getByRole('button', { name: 'Try POST /api/v1/memory' }));
    expect(screen.getByText('This call can change data on the server.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Request body (JSON)'), {
      target: { value: '{"title":"Use SQLite","body":"One file."}' },
    });
    expect(screen.getByText(/curl -X POST ".*\/api\/v1\/memory"/)).toHaveTextContent(`-d '{"title":"Use SQLite"`);
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Status 201');
    expect(screen.getByText(/"id": "m1"/)).toBeInTheDocument();
    expect(calls.at(-1)).toEqual({
      method: 'POST',
      path: '/api/v1/memory',
      body: { title: 'Use SQLite', body: 'One file.' },
    });
  });

  it('an error answer is shown, not thrown; bad JSON is caught before any call', async () => {
    serve();
    render(<ApiView connection="connected" />);
    await openArea('memory');
    fireEvent.click(screen.getByRole('button', { name: 'Try GET /api/v1/memory/:id' }));
    const send = screen.getByRole('button', { name: 'Send' });
    expect(send).toBeDisabled();
    expect(screen.getByText('Fill in each :name part of the path first.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Path'), { target: { value: '/api/v1/memory/nope' } });
    fireEvent.click(send);
    expect(await screen.findByRole('status')).toHaveTextContent('Status 404');
    expect(screen.getByText(/Memory not found/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Try POST /api/v1/memory' }));
    fireEvent.change(screen.getByLabelText('Request body (JSON)'), { target: { value: '{oops' } });
    const before = calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('The body is not valid JSON.')).toBeInTheDocument();
    expect(calls.length).toBe(before);
  });

  it('sends only to this server: a path to another site is refused before any call', async () => {
    serve();
    render(<ApiView connection="connected" />);
    await openArea('sessions');
    fireEvent.click(screen.getByRole('button', { name: 'Try GET /api/v1/sessions' }));
    fireEvent.change(screen.getByLabelText('Path'), { target: { value: '//other.example/api/v1/sessions' } });
    const before = calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('The path must start with /api/v1/.')).toBeInTheDocument();
    expect(calls.length).toBe(before);
  });

  it('a route the role may not call, and a lost connection, lock Send', async () => {
    serve();
    const { rerender } = render(<ApiView connection="connected" />);
    await openArea('admin');
    await openArea('sessions');
    fireEvent.click(screen.getByRole('button', { name: 'Try GET /api/v1/admin/audit' }));
    expect(screen.getByText('Your role cannot call this route.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Try GET /api/v1/sessions' }));
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
    rerender(<ApiView connection="disconnected" />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled());
  });
});
