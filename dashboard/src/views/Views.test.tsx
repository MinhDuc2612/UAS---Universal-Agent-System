import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ModelsView } from './ModelsView';
import { StatusView } from './StatusView';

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
    expect(screen.getByText('ollama')).toBeInTheDocument();
    expect(screen.getByText('anthropic')).toBeInTheDocument();
    // Capability badges render.
    expect(screen.getAllByText('tools').length).toBeGreaterThanOrEqual(2);
  });
});

describe('StatusView', () => {
  beforeEach(() => mockFetch());
  afterEach(() => vi.unstubAllGlobals());

  it('renders runtime status counts and the CLI hint', async () => {
    render(<StatusView />);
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
