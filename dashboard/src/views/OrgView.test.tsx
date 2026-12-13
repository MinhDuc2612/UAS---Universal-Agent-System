import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { OrgView } from './OrgView';

interface Call {
  method: string;
  path: string;
  body: unknown;
}
let calls: Call[] = [];

/** Fake API: "METHOD /path-prefix" → [status, body]; the first match answers. */
function serve(routes: Record<string, [number, unknown]>): void {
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
      const [status, body] = key !== undefined ? routes[key]! : [200, {}];
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    })
  );
}
afterEach(() => vi.unstubAllGlobals());

const ORG: Record<string, [number, unknown]> = {
  'GET /api/v1/admin/users': [
    200,
    {
      users: [
        { id: 'u1', name: 'ann', kind: 'human', role: 'admin', orgId: 'o', disabled: false },
        { id: 'u2', name: 'dan', kind: 'human', role: 'developer', orgId: 'o', disabled: false },
      ],
    },
  ],
  'GET /api/v1/admin/teams': [200, { teams: [{ id: 't1', orgId: 'o', name: 'core', members: ['u2'] }] }],
  'GET /api/v1/admin/killswitch': [200, { engaged: false }],
  'POST /api/v1/admin/killswitch': [200, { engaged: true, by: 'u1', reason: 'leak' }],
  'GET /api/v1/admin/costs': [
    200,
    {
      limits: { maxCostUsd: 10 },
      used: { costUsd: 1.5, calls: 3, totalTokens: 900 },
      users: [{ actor: 'u2', name: 'dan', calls: 3, inputTokens: 600, outputTokens: 300, costUsd: 1.5 }],
      teams: [{ id: 't1', name: 'core', calls: 3, tokens: 900, costUsd: 1.5 }],
    },
  ],
  'GET /api/v1/org/policy': [404, { error: 'No org policy published' }],
  'GET /api/v1/admin/audit': [
    200,
    { total: 1, entries: [{ seq: 1, ts: '2026-12-10T00:00:00Z', actor: 'u2', action: 'tool.call', outcome: 'ok' }] },
  ],
  'POST /api/v1/admin/users/u2': [200, { user: {} }],
};

describe('OrgView (CC-012)', () => {
  it('shows users, teams, costs, audit; changes a role; engages the kill switch', async () => {
    serve(ORG);
    render(<OrgView />);
    expect(await screen.findByLabelText('Role of dan')).toHaveValue('developer');
    expect(screen.getByText('team core')).toBeInTheDocument();
    expect(screen.getByText('$1.5000 / $10.0000')).toBeInTheDocument();
    expect(screen.getByText('No org policy published.')).toBeInTheDocument();
    expect(await screen.findByText('tool.call')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Role of dan'), { target: { value: 'viewer' } });
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'POST' && c.path === '/api/v1/admin/users/u2')?.body).toEqual({
        role: 'viewer',
      })
    );

    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'leak' } });
    fireEvent.click(screen.getByText('Engage kill switch'));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'POST' && c.path === '/api/v1/admin/killswitch')?.body).toEqual({
        reason: 'leak',
      })
    );
  });

  it('in local mode (404) says users need server mode and how to start it (CC-024)', async () => {
    serve({ 'GET /api/v1/admin': [404, { error: 'Users and teams exist in server mode only (uas serve --server)' }] });
    render(<OrgView />);
    expect(await screen.findByText(/exist in server mode only\. Start it with:/)).toBeInTheDocument();
    expect(screen.getByText(/uas serve --server/)).toBeInTheDocument();
  });

  it('tells a non-admin the view is for admins', async () => {
    serve({ 'GET /api/v1/admin': [403, { error: 'Forbidden' }] });
    render(<OrgView />);
    expect(await screen.findByText('Admins only.')).toBeInTheDocument();
  });
});
