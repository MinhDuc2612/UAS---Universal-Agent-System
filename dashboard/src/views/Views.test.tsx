import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { ModelsView } from './ModelsView';
import { SessionsView } from './SessionsView';
import { StatusView } from './StatusView';
import { ResourcesCard } from './ResourcesCard';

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
