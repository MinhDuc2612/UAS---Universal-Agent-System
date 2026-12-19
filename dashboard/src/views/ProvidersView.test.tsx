import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ProvidersView } from './ProvidersView';
import type { SettingsInfo } from '../api/types';

const BASE: SettingsInfo = {
  defaultModel: null,
  spendingLimit: {},
  providers: [
    {
      id: 'ollama',
      name: 'Ollama (local)',
      group: 'ollama',
      way: 'local',
      kind: 'local',
      enabled: false,
      locked: false,
      credential: 'not-needed',
    },
    {
      id: 'claude',
      name: 'Claude plan (Pro/Max)',
      group: 'anthropic',
      way: 'plan',
      kind: 'plan',
      enabled: false,
      locked: true,
      credential: 'none',
      note: "Anthropic's terms do not allow other apps to use Claude plan sign-in. Use an Anthropic API key instead.",
    },
    {
      id: 'testplan',
      name: 'Test plan',
      group: 'custom',
      way: 'plan',
      kind: 'plan',
      enabled: false,
      locked: false,
      credential: 'none',
    },
  ],
};

function mockApi(info: SettingsInfo, onCall?: (method: string, url: string) => void): void {
  let planSignedIn = false;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      onCall?.(method, url);
      if (url.endsWith('/api/v1/settings')) {
        return Response.json({
          ...info,
          providers: info.providers.map((row) =>
            row.id === 'testplan' && planSignedIn ? { ...row, credential: 'login' } : row
          ),
        });
      }
      if (url.endsWith('/api/v1/models/ollama/pull') && method === 'POST') {
        return Response.json({ state: 'downloading', received: 50, total: 100 });
      }
      if (url.includes('/api/v1/models/ollama/pull?'))
        return Response.json({ state: 'done', received: 100, total: 100 });
      if (url.endsWith('/sign-in') && method === 'POST') {
        return Response.json({
          state: 'pending',
          userCode: 'CODE-1',
          verificationUrl: 'https://auth.example/activate',
        });
      }
      if (url.endsWith('/sign-in') && method === 'GET') {
        planSignedIn = true;
        return new Promise((resolve) => setTimeout(() => resolve(Response.json({ state: 'signed-in' })), 1500));
      }
      if (url.endsWith('/sign-in') && method === 'DELETE') {
        return Response.json({ state: 'signed-out', note: 'To cancel it, go to https://openrouter.ai/keys' });
      }
      return Response.json({ ok: true });
    })
  );
}

describe('ProvidersView', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps locked plans locked, toggles Ollama, and downloads a model with progress', async () => {
    const calls: string[] = [];
    mockApi(BASE, (method, url) => calls.push(`${method} ${url}`));
    render(<ProvidersView />);
    expect(await screen.findByText(/Anthropic's terms do not allow/)).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Turn on Claude plan (Pro/Max)' })).toBeDisabled();

    fireEvent.click(screen.getByRole('switch', { name: 'Turn on Ollama (local)' }));
    await waitFor(() => expect(calls).toContain('POST /api/v1/settings/providers/ollama'));
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    expect(
      await screen.findByText('Downloaded qwen3:8b. It is ready in Ollama.', {}, { timeout: 2500 })
    ).toBeInTheDocument();
  });

  it('shows an official plan sign-in code and completes without exposing tokens', async () => {
    mockApi(BASE);
    render(<ProvidersView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText(/CODE-1/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open the sign-in page' })).toHaveAttribute(
      'href',
      'https://auth.example/activate'
    );
    expect(await screen.findByText('Signed in', {}, { timeout: 2500 })).toBeInTheDocument();
  });

  const openrouter = (credential: 'none' | 'keychain'): SettingsInfo => ({
    ...BASE,
    providers: [
      BASE.providers[1]!, // Claude (anthropic)
      {
        id: 'openrouter',
        name: 'OpenRouter',
        group: 'openrouter',
        way: 'key-sign-in',
        kind: 'api',
        enabled: false,
        locked: false,
        credential,
        keyEnv: 'OPENROUTER_API_KEY',
      },
      BASE.providers[0]!, // Ollama
      BASE.providers[2]!, // Test plan (custom)
    ],
  });
  const row = (name: string): HTMLElement =>
    screen.getByText(name, { selector: 'b' }).closest('.provider-setting') as HTMLElement;

  it('groups rows by company; OpenRouter without a key offers both a key and sign-in', async () => {
    mockApi(openrouter('none'));
    render(<ProvidersView />);
    expect(await screen.findByRole('heading', { name: 'OpenRouter' })).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual([
      'Anthropic',
      'OpenRouter',
      'Ollama',
      'Custom endpoints',
    ]);
    expect(within(row('OpenRouter')).getByRole('button', { name: 'Set key' })).toBeInTheDocument();
    expect(within(row('OpenRouter')).getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
  });

  it('OpenRouter with a key from sign-in: shows the keychain, signs out, shows where to cancel the key', async () => {
    mockApi(openrouter('keychain'));
    render(<ProvidersView />);
    expect(await screen.findByText('Key from sign-in (keychain)')).toBeInTheDocument();
    expect(within(row('OpenRouter')).queryByRole('button', { name: 'Set key' })).toBeNull();
    fireEvent.click(within(row('OpenRouter')).getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByText(/openrouter\.ai\/keys/)).toBeInTheDocument();
  });
});
