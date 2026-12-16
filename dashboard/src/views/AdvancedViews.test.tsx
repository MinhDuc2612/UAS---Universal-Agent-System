import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { AgentsView, agentState } from './AgentsView';
import { MemoryView } from './MemoryView';
import { MonitorView } from './MonitorView';
import { PermissionsView } from './PermissionsView';
import { ProjectView } from './ProjectView';
import { RoutingCard } from './RoutingCard';
import { WorkflowsView, toStages } from './WorkflowsView';

interface Call {
  method: string;
  path: string;
  body: unknown;
}
let calls: Call[] = [];

/** Fake API. Keys are "METHOD /path-prefix"; the first match answers, so list specific paths first. */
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

const sent = (method: string, path: string): Call | undefined =>
  calls.find((c) => c.method === method && c.path === path);

afterEach(() => vi.unstubAllGlobals());

const WAITING = {
  id: 'wf1',
  name: 'plan-build',
  status: 'waiting',
  createdAt: 0,
  updatedAt: 0,
  stages: [
    {
      id: 's0',
      kind: 'fanOut',
      label: '1 task',
      state: 'done',
      results: [{ task: 'plan it', ok: true, output: 'the plan' }],
    },
    { id: 's1', kind: 'gate', label: 'review', state: 'waiting' },
  ],
  gate: { stageId: 's1', name: 'review', proposal: 'the plan' },
};

describe('WorkflowsView (CC-007)', () => {
  it('toStages splits tasks per line and drops empty stages', () => {
    expect(
      toStages([
        { kind: 'fanOut', tasks: ' a \n\n b ' },
        { kind: 'fanOut', tasks: '  ' },
        { kind: 'gate', name: ' review ' },
        { kind: 'gate', name: '' },
      ])
    ).toEqual([
      { kind: 'fanOut', tasks: ['a', 'b'] },
      { kind: 'gate', name: 'review' },
    ]);
  });

  it('shows a waiting gate with its proposal and approves it', async () => {
    serve({
      'GET /api/v1/workflows': { workflows: [WAITING] },
      'GET /api/v1/agents': { agents: [] },
      'POST /api/v1/workflows/wf1/gate': { ok: true },
    });
    render(<WorkflowsView connection="connected" />);
    fireEvent.click(await screen.findByText('plan-build'));
    const gate = screen.getByRole('group', { name: 'Gate decision' });
    expect(within(gate).getByText('the plan')).toBeInTheDocument();
    fireEvent.click(within(gate).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(sent('POST', '/api/v1/workflows/wf1/gate')?.body).toEqual({ decision: 'approve' }));
  });

  it('locks gate and stop actions while disconnected', async () => {
    serve({ 'GET /api/v1/workflows': { workflows: [WAITING] }, 'GET /api/v1/agents': { agents: [] } });
    render(<WorkflowsView connection="disconnected" />);
    fireEvent.click(await screen.findByText('plan-build'));
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Stop workflow' })).toBeDisabled();
  });

  it('starts a workflow from the stage editor', async () => {
    serve({
      'GET /api/v1/workflows': { workflows: [] },
      'GET /api/v1/agents': { agents: [] },
      'POST /api/v1/workflows': { workflow: { ...WAITING, id: 'wf2' } },
    });
    render(<WorkflowsView connection="connected" />);
    await screen.findByText('No workflows yet.');
    fireEvent.click(screen.getByRole('button', { name: '+ New workflow' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'two-step' } });
    fireEvent.change(screen.getByLabelText(/Stage 1/), { target: { value: 'task A\ntask B' } });
    fireEvent.click(screen.getByRole('button', { name: '+ Approval gate' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() =>
      expect(sent('POST', '/api/v1/workflows')?.body).toEqual({
        name: 'two-step',
        stages: [
          { kind: 'fanOut', tasks: ['task A', 'task B'] },
          { kind: 'gate', name: 'review' },
        ],
      })
    );
  });
});

describe('MemoryView (CC-008)', () => {
  const ENTRY = {
    id: 'm1',
    title: 'Use pnpm',
    kind: 'decision',
    scope: 'project',
    status: 'active',
    tags: [],
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  };

  it('opens a memory and saves a new version of it', async () => {
    serve({
      'GET /api/v1/memory/m1': { memory: { ...ENTRY, body: 'We use pnpm.' }, status: 'active' },
      'GET /api/v1/memory/m2': { memory: { ...ENTRY, id: 'm2', body: 'We use npm.' }, status: 'active' },
      'GET /api/v1/memory': { entries: [ENTRY] },
      'POST /api/v1/memory/m1/supersede': { id: 'm2' },
    });
    render(<MemoryView connection="connected" />);
    fireEvent.click(await screen.findByText('Use pnpm'));
    expect(await screen.findByText('We use pnpm.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Replace with new version' }));
    expect(screen.getByLabelText('Title')).toHaveValue('Use pnpm');
    fireEvent.change(screen.getByLabelText('Body (Markdown)'), { target: { value: 'We use npm.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save new version' }));
    await waitFor(() =>
      expect(sent('POST', '/api/v1/memory/m1/supersede')?.body).toEqual({
        title: 'Use pnpm',
        body: 'We use npm.',
        kind: 'decision',
        scope: 'project',
      })
    );
    expect(await screen.findByText('We use npm.', { selector: 'pre' })).toBeInTheDocument();
  });

  it('searches and shows the match excerpt', async () => {
    serve({
      'GET /api/v1/memory?query=pnpm': {
        results: [
          {
            memory: { id: 'm1', title: 'Use pnpm', kind: 'decision', scope: 'project' },
            score: 1,
            excerpt: 'use **pnpm**',
          },
        ],
      },
      'GET /api/v1/memory': { entries: [] },
    });
    render(<MemoryView connection="connected" />);
    await screen.findByText('The vault is empty.');
    fireEvent.change(screen.getByLabelText('Search memory'), { target: { value: 'pnpm' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByText('use **pnpm**')).toBeInTheDocument();
  });
});

describe('MonitorView (CC-009)', () => {
  it('lists runs and shows a trace with risk events marked', async () => {
    const run = { id: 'r1', note: 'fix the bug', state: 'completed', events: 3, toolCalls: 1, risks: 1 };
    serve({
      'GET /api/v1/runs/r1': {
        run,
        events: [
          { seq: 1, ts: '2026-12-08T10:00:00Z', runId: 'r1', kind: 'tool.call', data: { tool: 'write_file' } },
          {
            seq: 2,
            ts: '2026-12-08T10:00:01Z',
            runId: 'r1',
            kind: 'risk',
            data: { category: 'file', action: 'write', target: 'package.json' },
          },
        ],
      },
      'GET /api/v1/runs': { runs: [run] },
    });
    render(<MonitorView />);
    fireEvent.click(await screen.findByText('fix the bug'));
    const trace = screen.getByRole('complementary', { name: 'Run trace' });
    expect(await within(trace).findByText('write_file')).toBeInTheDocument();
    expect(within(trace).getByText('file · write · package.json').closest('li')).toHaveClass('risk');
    // v3 state: glyph + colour; the panel closes with its × (CC-024).
    expect(within(trace).getByText('completed').parentElement).toHaveClass('st-done');
    fireEvent.click(within(trace).getByRole('button', { name: 'Close' }));
    expect(within(trace).getByText('Select a run to see its trace.')).toBeInTheDocument();
  });
});

describe('ProjectView (CC-006)', () => {
  it('shows worktrees and deletes a session only after confirm', async () => {
    serve({
      'GET /api/v1/project': {
        cwd: '/work/app',
        name: 'app',
        git: { branch: 'main', worktrees: [{ path: '/work/app', branch: 'main', head: 'abcdef123456' }] },
        sessions: 1,
        tasks: 0,
      },
      'GET /api/v1/sessions': { sessions: [{ id: 'sess-1234567890', createdAt: 0, updatedAt: 0, messageCount: 2 }] },
      'DELETE /api/v1/sessions/sess-1234567890': { ok: true },
    });
    render(<ProjectView connection="connected" />);
    expect(await screen.findByText('abcdef12')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    expect(sent('DELETE', '/api/v1/sessions/sess-1234567890')).toBeUndefined();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm delete' }));
    await waitFor(() => expect(sent('DELETE', '/api/v1/sessions/sess-1234567890')).toBeDefined());
  });
});

describe('PermissionsView', () => {
  it('shows rules by layer and the protected files', async () => {
    serve({
      'GET /api/v1/permissions': {
        layers: [{ name: 'org', rules: [{ name: 'no-rm', effect: 'deny', kind: 'shell', match: 'rm -rf' }] }],
        resourceLimits: { maxCostUsd: 5 },
        protectedConfigs: ['package.json'],
        gatedOps: ['git push'],
        delegation: {},
      },
    });
    render(<PermissionsView />);
    expect(await screen.findByText('no-rm')).toBeInTheDocument();
    expect(screen.getByText('rm -rf')).toBeInTheDocument();
    expect(screen.getByText('package.json')).toBeInTheDocument();
    expect(screen.getByText('maxCostUsd')).toBeInTheDocument();
  });

  it('no limits set: one line, no box (Phase 7e)', async () => {
    serve({
      'GET /api/v1/permissions': { layers: [], resourceLimits: {}, protectedConfigs: [], gatedOps: [], delegation: {} },
    });
    render(<PermissionsView />);
    expect(await screen.findByText('Resource limits: No limits set.')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Resource limits' })).toBeNull();
  });
});

describe('AgentsView (CC-004)', () => {
  const AGENT = { id: 'reviewer', name: 'Reviewer', profile: 'review', createdAt: 0, updatedAt: 0 };

  it('creates an agent without sending empty fields', async () => {
    serve({
      'GET /api/v1/models': { models: [] },
      'GET /api/v1/agents': { agents: [] },
      'POST /api/v1/agents': { agent: AGENT },
    });
    render(<AgentsView connection="connected" tasks={[]} onDone={vi.fn()} onGo={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: '+ New agent' }));
    fireEvent.change(screen.getByLabelText(/^Id/), { target: { value: 'Reviewer' } });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Reviewer' } });
    fireEvent.change(screen.getByLabelText(/^System prompt/), { target: { value: '   ' } });
    fireEvent.change(screen.getByLabelText('Max steps'), { target: { value: '5' } });
    fireEvent.change(screen.getByLabelText('Max steps'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save agent' }));
    await waitFor(() =>
      expect(sent('POST', '/api/v1/agents')?.body).toEqual({ id: 'reviewer', name: 'Reviewer', profile: 'dev' })
    );
  });

  it('the task form is closed until + New task (Phase 7e)', async () => {
    serve({ 'GET /api/v1/models': { models: [] }, 'GET /api/v1/agents': { agents: [] } });
    render(<AgentsView connection="connected" tasks={[]} onDone={vi.fn()} onGo={vi.fn()} />);
    await screen.findByText('No saved agents. An agent is a name + model + prompt you can reuse.');
    expect(screen.queryByLabelText('Task')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '+ New task' }));
    expect(screen.getByLabelText('Task')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '+ New task' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('Start on a row picks that agent for the task form; Run starts the task (CC-023)', async () => {
    serve({
      'GET /api/v1/models': { models: [] },
      'GET /api/v1/agents': { agents: [AGENT] },
      'POST /api/v1/tasks': { taskId: 'task_9' },
    });
    const onDone = vi.fn();
    render(<AgentsView connection="connected" tasks={[]} onDone={onDone} onGo={vi.fn()} />);
    await screen.findByText('reviewer');
    expect(screen.getByText('○ idle')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Start reviewer' }));
    expect(screen.getByLabelText('Agent (optional)')).toHaveValue('reviewer');
    expect(screen.getByLabelText('Task')).toHaveFocus();
    expect(screen.getByText(/uas run "task" --agent reviewer/)).toBeInTheDocument();
    expect(screen.getByText(/uas run "task" --agent reviewer/).closest('details')).not.toHaveAttribute('open');
    fireEvent.change(screen.getByLabelText('Task'), { target: { value: 'review the diff' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    await waitFor(() =>
      expect(sent('POST', '/api/v1/tasks')?.body).toEqual({ task: 'review the diff', agent: 'reviewer' })
    );
    expect(onDone).toHaveBeenCalledWith('Started task_9');
  });

  it('shows a busy agent as running and Stop stops its open tasks; the policy line names the gated ops', async () => {
    serve({
      'GET /api/v1/models': { models: [] },
      'GET /api/v1/agents': { agents: [AGENT] },
      'GET /api/v1/permissions': { gatedOps: ['delete', 'rm'] },
      'POST /api/v1/tasks/task_1/stop': { id: 'task_1', stopping: true },
    });
    const onDone = vi.fn();
    const onGo = vi.fn();
    const tasks = [
      { id: 'task_1', task: 'review', agent: 'reviewer', state: 'running' as const, iteration: 2, startedAt: 0 },
      { id: 'task_0', task: 'old', agent: 'reviewer', state: 'done' as const, iteration: 4, startedAt: 0 },
    ];
    render(<AgentsView connection="connected" tasks={tasks} onDone={onDone} onGo={onGo} />);
    expect(await screen.findByText('▶ running')).toBeInTheDocument();
    expect(await screen.findByText('delete · rm')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open Permissions' }));
    expect(onGo).toHaveBeenCalledWith('permissions');
    fireEvent.click(screen.getByRole('button', { name: 'Stop reviewer' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('Stopped reviewer'));
    expect(sent('POST', '/api/v1/tasks/task_1/stop')).toBeDefined();
    expect(sent('POST', '/api/v1/tasks/task_0/stop')).toBeUndefined();
  });

  it('agentState: a waiting task wins over a running one; finished tasks leave the agent idle', () => {
    const task = (state: 'running' | 'blocked' | 'done', agent = 'a') => ({
      id: state,
      task: '',
      agent,
      state,
      iteration: 0,
      startedAt: 0,
    });
    expect(agentState('a', [task('running'), task('blocked')])).toBe('blocked');
    expect(agentState('a', [task('running'), task('done')])).toBe('running');
    expect(agentState('a', [task('done'), task('running', 'b')])).toBe('idle');
  });
});

describe('RoutingCard (CC-005)', () => {
  const ROUTING = {
    active: { defaultModel: 'ollama:a', routes: [] },
    saved: { defaultModel: 'ollama:a', routes: [] },
  };

  it('refuses bad JSON without calling the server', async () => {
    serve({});
    render(<RoutingCard models={[]} info={ROUTING} onSaved={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText(/Routes \(JSON\)/), { target: { value: '[{' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save routing' }));
    expect(await screen.findByText('Routes must be valid JSON (a list).')).toBeInTheDocument();
    expect(sent('POST', '/api/v1/routing')).toBeUndefined();
  });

  it('saves an empty default model as null and says to restart', async () => {
    serve({ 'POST /api/v1/routing': { ok: true, restartRequired: true } });
    const onSaved = vi.fn();
    render(<RoutingCard models={[]} info={ROUTING} onSaved={onSaved} />);
    fireEvent.change(await screen.findByLabelText('Default model'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save routing' }));
    await waitFor(() => expect(sent('POST', '/api/v1/routing')?.body).toEqual({ defaultModel: null, routes: [] }));
    expect(await screen.findByText(/Restart `uas serve` to apply/)).toBeInTheDocument();
    expect(onSaved).toHaveBeenCalled();
  });
});
