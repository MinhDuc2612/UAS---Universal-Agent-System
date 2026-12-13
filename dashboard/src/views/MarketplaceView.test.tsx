import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MarketplaceView } from './MarketplaceView';

interface Call {
  method: string;
  path: string;
  body: unknown;
}
let calls: Call[] = [];

/** Fake API. Keys are "METHOD /path-prefix"; the first match answers. */
function serve(routes: Record<string, unknown>): void {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input).replace(/^https?:\/\/[^/]+/, '');
      const method = init?.method ?? 'GET';
      calls.push({ method, path, body: init?.body !== undefined ? JSON.parse(String(init.body)) : undefined });
      const key = Object.keys(routes).find((k) => {
        const [m, p] = k.split(' ');
        return m === method && path.startsWith(p ?? '');
      });
      return new Response(JSON.stringify(key !== undefined ? routes[key] : {}), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    })
  );
}
afterEach(() => vi.unstubAllGlobals());

const V = (version: string, signed = false) => ({ version, signed, installedAt: '2026-12-13T00:00:00.000Z' });
const LIST = {
  capabilities: [
    { id: 'c1', name: 'tdd', kind: 'skill', source: 'team', description: 'Test first', version: 'v1', license: 'MIT' },
    {
      id: 'c2',
      name: 'deploy',
      kind: 'command',
      source: 'team',
      description: 'Ship it',
      version: 'v1',
      license: 'GPL-3.0',
      blocked: 'license GPL-3.0 is not approved',
    },
  ],
  sources: [
    { id: 'team', from: '/src/team', current: V('1.1.0', true), previous: V('1.0.0', true) },
    { id: 'new', from: '/src/new', quarantined: { ...V('abc123'), reason: 'not signed' } },
  ],
};

describe('CC-011: Marketplace view', () => {
  it('lists sources with their state and the loaded capabilities', async () => {
    serve({ 'GET /api/v1/capabilities': LIST });
    render(<MarketplaceView connection="connected" />);
    const team = (await screen.findByText('/src/team')).closest<HTMLElement>('.src-row')!;
    expect(within(team).getByText('In use')).toBeInTheDocument();
    expect(within(team).getByText('signed')).toBeInTheDocument();
    expect(within(team).getByRole('button', { name: 'Roll back' })).toBeInTheDocument();
    expect(within(team).queryByRole('button', { name: 'Approve' })).toBeNull();
    const waiting = screen.getByText('/src/new').closest<HTMLElement>('.src-row')!;
    expect(within(waiting).getByText('Waits in quarantine: not signed')).toBeInTheDocument();
    expect(within(waiting).queryByRole('button', { name: 'Roll back' })).toBeNull();

    expect(screen.getByText('Capabilities: 2')).toBeInTheDocument();
    expect(screen.getByText('Not used: license GPL-3.0 is not approved')).toBeInTheDocument();
    expect(screen.getByText('Usable')).toBeInTheDocument();
  });

  it('approve, import and publish send the right calls and say what happened', async () => {
    serve({
      'POST /api/v1/capabilities/sources/new/approve': {
        result: { state: 'installed', id: 'new', version: 'abc123', signed: false },
        restart: true,
      },
      'POST /api/v1/capabilities/sources': {
        result: { state: 'quarantined', id: 'x', version: 'def456', signed: false, reason: 'not signed' },
      },
      'POST /api/v1/capabilities/publish': { result: { version: '2.0.0', files: 7 } },
      'GET /api/v1/capabilities': LIST,
    });
    render(<MarketplaceView connection="connected" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByRole('status')).toHaveTextContent(/^Installed new abc123\. Runs from this dashboard/);

    fireEvent.click(screen.getByRole('button', { name: '+ Import a source' }));
    fireEvent.change(screen.getByLabelText('Name (a-z, 0-9, - or _)'), { target: { value: 'x' } });
    fireEvent.change(screen.getByLabelText("Folder on the server's computer"), { target: { value: '~/x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Import' }));
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent('x def456 waits in quarantine: not signed.')
    );
    expect(calls.find((c) => c.path === '/api/v1/capabilities/sources')?.body).toEqual({ id: 'x', from: '~/x' });

    fireEvent.click(screen.getByRole('button', { name: 'Publish (sign a folder)' }));
    fireEvent.change(screen.getByLabelText("Folder on the server's computer"), { target: { value: 'pkg' } });
    fireEvent.change(screen.getByLabelText('Version'), { target: { value: '2.0.0' } });
    fireEvent.change(screen.getByLabelText('Secret key file'), { target: { value: '~/keys/private.pem' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign' }));
    // Signing changes nothing on the server: no restart note.
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/^Signed 7 files as version 2\.0\.0\.$/));
    expect(calls.find((c) => c.path === '/api/v1/capabilities/publish')?.body).toEqual({
      folder: 'pkg',
      version: '2.0.0',
      key: '~/keys/private.pem',
    });
  });

  it('filters by kind and text, and shows a server error', async () => {
    serve({ 'GET /api/v1/capabilities': LIST });
    render(<MarketplaceView connection="connected" />);
    await screen.findByText('Capabilities: 2');
    fireEvent.change(screen.getByLabelText('Kind'), { target: { value: 'skill' } });
    fireEvent.change(screen.getByLabelText('Search name or description'), { target: { value: 'tdd' } });
    await waitFor(() => expect(calls.at(-1)?.path).toBe('/api/v1/capabilities?query=tdd&kind=skill'));

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(JSON.stringify({ error: 'Your role (member) cannot admin here' }), { status: 403 })
      )
    );
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove' })[0]!);
    expect(await screen.findByText(/cannot admin here/)).toBeInTheDocument();
  });

  it('locks every change while disconnected', async () => {
    serve({ 'GET /api/v1/capabilities': LIST });
    render(<MarketplaceView connection="disconnected" />);
    await screen.findByText('/src/team');
    for (const name of ['Approve', 'Update', 'Roll back', 'Remove']) {
      for (const b of screen.getAllByRole('button', { name })) expect(b).toBeDisabled();
    }
    fireEvent.click(screen.getByRole('button', { name: '+ Import a source' }));
    expect(screen.getByRole('button', { name: 'Import' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Publish (sign a folder)' }));
    expect(screen.getByRole('button', { name: 'Sign' })).toBeDisabled();
  });
});
