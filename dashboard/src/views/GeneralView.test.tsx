import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { GeneralView } from './GeneralView';

describe('GeneralView', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('saves the default model and spending limit, and switches theme', async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/api/v1/settings') && init?.method === 'POST') {
          bodies.push(JSON.parse(String(init.body)));
          return Response.json({ ok: true });
        }
        if (url.endsWith('/api/v1/settings')) {
          return Response.json({ providers: [], defaultModel: 'model-a', spendingLimit: { perTaskUsd: 2 } });
        }
        if (url.endsWith('/api/v1/models')) {
          return Response.json({
            models: [
              { id: 'model-a', name: 'Model A', capabilities: {} },
              { id: 'model-b', name: 'Model B', capabilities: {} },
            ],
          });
        }
        return new Response('not found', { status: 404 });
      })
    );
    const toggle = vi.fn();
    render(<GeneralView theme="dark" onToggleTheme={toggle} />);
    fireEvent.change(await screen.findByRole('combobox', { name: 'Default model' }), { target: { value: 'model-b' } });
    await waitFor(() => expect(bodies).toContainEqual({ defaultModel: 'model-b' }));
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Spending limit per task (USD)' }), {
      target: { value: '3.5' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(bodies).toContainEqual({ spendingLimit: 3.5 }));
    fireEvent.click(screen.getByRole('button', { name: 'Switch to light' }));
    expect(toggle).toHaveBeenCalledOnce();
  });
});
