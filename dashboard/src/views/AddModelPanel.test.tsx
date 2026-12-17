import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AddModelPanel } from './AddModelPanel';
import type { ProviderDetail } from '../api/types';

const PROVIDERS: readonly ProviderDetail[] = [
  {
    id: 'nim',
    curated: true,
    remote: true,
    auth: 'key set (config)',
    endpoint: 'https://integrate.api.nvidia.com/v1',
    reachable: true,
  },
];

function mockApi(save: (body: Record<string, unknown>) => void): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/v1/providers/test')) {
        return Response.json({ models: ['deepseek-ai/deepseek-v3.2', 'moonshotai/kimi-k3.1-pro'] });
      }
      if (url.endsWith('/api/v1/providers') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        save(body);
        return Response.json({
          ok: true,
          providerId: body.providerId,
          models: body.models,
          restartRequired: false,
        });
      }
      return new Response('not found', { status: 404 });
    })
  );
}

describe('AddModelPanel', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('tests an existing provider, adds selected and manual models, and makes the first the default', async () => {
    const bodies: Record<string, unknown>[] = [];
    mockApi((body) => bodies.push(body));
    const onSaved = vi.fn();
    render(<AddModelPanel providers={PROVIDERS} onClose={() => {}} onSaved={onSaved} />);

    fireEvent.click(screen.getByRole('button', { name: 'Test & fetch models' }));
    const discovered = await screen.findByRole('checkbox', { name: 'deepseek-ai/deepseek-v3.2' });
    fireEvent.click(discovered);
    fireEvent.change(screen.getByLabelText('Model IDs (one per line)'), { target: { value: 'manual/model-id' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Make the first added model my default' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add models' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(bodies[0]).toMatchObject({
      providerId: 'nim',
      models: ['deepseek-ai/deepseek-v3.2', 'manual/model-id'],
      makeDefault: true,
    });
    expect(bodies[0]).not.toHaveProperty('newProvider');
  });

  it('creates a new provider from a friendly name and manual model IDs without discovery', async () => {
    const bodies: Record<string, unknown>[] = [];
    mockApi((body) => bodies.push(body));
    const onSaved = vi.fn();
    render(<AddModelPanel providers={PROVIDERS} onClose={() => {}} onSaved={onSaved} />);

    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'new' } });
    fireEvent.change(screen.getByLabelText('Provider name'), { target: { value: 'My NIM' } });
    fireEvent.change(screen.getByLabelText('Model IDs (one per line)'), { target: { value: 'vendor/model-a' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add models' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(bodies[0]).toMatchObject({
      providerId: 'my-nim',
      newProvider: true,
      name: 'My NIM',
      baseUrl: 'https://integrate.api.nvidia.com/v1',
      models: ['vendor/model-a'],
    });
  });
});
