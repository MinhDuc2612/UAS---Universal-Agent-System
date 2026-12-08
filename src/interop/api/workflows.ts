/**
 * UAS — Dashboard workflows (CC-007).
 *
 * Create, watch and control a pipeline from the dashboard. A workflow is the
 * existing orchestrator (RT-006 fan-out, RT-007 gates) with:
 *   - each subagent task run through `runtime.runTask` (so it gets the same
 *     permissions, approvals, budget and a trace the Monitor view shows),
 *   - gates decided over the API (approve / reject),
 *   - stop: cancels running tasks and rejects a waiting gate.
 *
 * State is in memory for the life of the server (the last `MAX_KEPT` runs).
 * ponytail: no resume after a server restart; RT-009 checkpoints exist if that is needed.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AgentResult } from '../../runtime/agent-loop.js';
import type { RunTaskOptions } from '../../runtime/factory.js';
import { Orchestrator } from '../../runtime/orchestration/orchestrator.js';
import type {
  FanOutResult,
  GateDecision,
  GateResult,
  Stage,
  StageRecord,
  SubAgentRunner,
} from '../../runtime/orchestration/types.js';

const MAX_KEPT = 50;
/** Most text a gate proposal shows from earlier stages. */
const PROPOSAL_CHARS = 4000;

const StageInputSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('fanOut'),
    tasks: z.array(z.string().trim().min(1).max(10_000)).min(1).max(20),
    maxConcurrency: z.number().int().min(1).max(8).optional(),
  }),
  z.object({
    kind: z.literal('gate'),
    name: z.string().trim().min(1).max(100),
    /** Shown to the approver; none = the outputs of the stages before it. */
    proposal: z.string().max(10_000).optional(),
  }),
]);

export const WorkflowSpecSchema = z.object({
  name: z.string().trim().min(1).max(100),
  stages: z.array(StageInputSchema).min(1).max(20),
  agent: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
});

export type WorkflowSpec = z.infer<typeof WorkflowSpecSchema>;
export type WorkflowStatus = 'running' | 'waiting' | 'completed' | 'failed' | 'rejected' | 'stopped';
export type StageState = 'pending' | 'running' | 'waiting' | 'done' | 'failed' | 'approved' | 'rejected';

export interface WorkflowStageView {
  readonly id: string;
  readonly kind: 'fanOut' | 'gate';
  readonly label: string;
  state: StageState;
  results?: { readonly task: string; readonly ok: boolean; readonly output: string; readonly error?: string }[];
}

export interface WorkflowView {
  readonly id: string;
  readonly name: string;
  status: WorkflowStatus;
  readonly createdAt: number;
  updatedAt: number;
  readonly stages: WorkflowStageView[];
  /** The gate waiting for a decision. */
  gate?: { readonly stageId: string; readonly name: string; readonly proposal: string };
  error?: string;
}

interface Run {
  readonly view: WorkflowView;
  readonly abort: AbortController;
  decide?: ((decision: GateDecision) => void) | undefined;
  stopped: boolean;
}

/** Text of the stages run so far, for a gate with no proposal of its own. */
function priorOutputs(prior: readonly StageRecord[]): string {
  const text = prior
    .flatMap((r) => (r.kind === 'fanOut' ? (r.result as FanOutResult).results.map((x) => x.output) : []))
    .filter((t) => t !== '')
    .join('\n\n---\n\n');
  if (text === '') return 'No output from earlier stages.';
  return text.length > PROPOSAL_CHARS ? `${text.slice(0, PROPOSAL_CHARS)}\n… (cut)` : text;
}

export class WorkflowManager {
  private readonly runs = new Map<string, Run>();

  /** `runTask` gets the workflow id too, so approvals asked by its tasks can name the workflow. */
  constructor(private readonly runTask: (options: RunTaskOptions, workflowId: string) => Promise<AgentResult>) {}

  /** Start a workflow. `spec` must already be valid (`WorkflowSpecSchema`). */
  start(spec: WorkflowSpec): WorkflowView {
    const id = `wf_${randomUUID()}`;
    const now = Date.now();
    const stages: Stage[] = spec.stages.map((s, i) =>
      s.kind === 'fanOut'
        ? {
            kind: 'fanOut',
            id: `s${i + 1}`,
            spec: { tasks: s.tasks, ...(s.maxConcurrency !== undefined ? { maxConcurrency: s.maxConcurrency } : {}) },
          }
        : { kind: 'gate', id: `s${i + 1}`, spec: { name: s.name, proposal: s.proposal ?? priorOutputs } }
    );
    const view: WorkflowView = {
      id,
      name: spec.name,
      status: 'running',
      createdAt: now,
      updatedAt: now,
      stages: spec.stages.map((s, i) => ({
        id: `s${i + 1}`,
        kind: s.kind,
        label: s.kind === 'fanOut' ? `${s.tasks.length} task${s.tasks.length === 1 ? '' : 's'}` : s.name,
        state: i === 0 ? 'running' : 'pending',
      })),
    };
    const run: Run = { view, abort: new AbortController(), stopped: false };
    this.runs.set(id, run);
    this.trim();

    const touch = (): void => {
      view.updatedAt = Date.now();
    };
    const runner: SubAgentRunner = {
      run: async (task) => {
        const r = await this.runTask(
          {
            task,
            signal: run.abort.signal,
            ...(spec.agent !== undefined ? { agent: spec.agent } : {}),
            ...(spec.model !== undefined ? { model: spec.model } : {}),
          },
          id
        );
        return {
          ok: r.ok,
          output: r.finalText,
          iterations: r.iterations,
          usage: r.usage,
          ...(r.error !== undefined ? { error: r.error } : {}),
        };
      },
    };

    const orchestrator = new Orchestrator({
      runner,
      stages,
      approver: (info) => {
        // A stopped run never waits on a gate.
        if (run.stopped) return 'reject';
        const stage = view.stages.find((s) => s.kind === 'gate' && s.state === 'running');
        if (stage !== undefined) stage.state = 'waiting';
        view.status = 'waiting';
        view.gate = { stageId: stage?.id ?? '', name: info.name, proposal: info.proposal };
        touch();
        return new Promise<GateDecision>((resolve) => {
          run.decide = (decision) => {
            run.decide = undefined;
            delete view.gate;
            if (!run.stopped) view.status = 'running';
            touch();
            resolve(decision);
          };
        });
      },
      onStage: (event) => {
        const stage = view.stages[event.index];
        if (stage === undefined) return;
        if (event.kind === 'fanOut') {
          const result = event.result as FanOutResult;
          const input = spec.stages[event.index];
          const tasks = input?.kind === 'fanOut' ? input.tasks : [];
          stage.state = result.ok ? 'done' : 'failed';
          stage.results = result.results.map((x, i) => ({
            task: tasks[i] ?? '',
            ok: x.ok,
            output: x.output,
            ...(x.error !== undefined ? { error: x.error } : {}),
          }));
        } else {
          stage.state = (event.result as GateResult).ok ? 'approved' : 'rejected';
        }
        const next = view.stages[event.index + 1];
        if (next !== undefined && stage.state !== 'failed' && stage.state !== 'rejected') next.state = 'running';
        touch();
      },
    });

    orchestrator.run().then(
      (result) => {
        view.status = run.stopped
          ? 'stopped'
          : result.ok
            ? 'completed'
            : result.rejectedAt !== undefined
              ? 'rejected'
              : 'failed';
        touch();
      },
      (err: unknown) => {
        view.status = run.stopped ? 'stopped' : 'failed';
        view.error = String(err);
        touch();
      }
    );
    return view;
  }

  list(): WorkflowView[] {
    return [...this.runs.values()].map((r) => r.view).sort((a, b) => b.createdAt - a.createdAt);
  }

  get(id: string): WorkflowView | undefined {
    return this.runs.get(id)?.view;
  }

  /** Decide the waiting gate. False when the run has no waiting gate. */
  decide(id: string, decision: GateDecision): boolean {
    const run = this.runs.get(id);
    if (run?.decide === undefined) return false;
    run.decide(decision);
    return true;
  }

  /** Stop a run: cancel its tasks and reject a waiting gate. False when it is unknown or finished. */
  stop(id: string): boolean {
    const run = this.runs.get(id);
    if (run === undefined || (run.view.status !== 'running' && run.view.status !== 'waiting')) return false;
    run.stopped = true;
    run.abort.abort();
    run.decide?.('reject');
    run.view.updatedAt = Date.now();
    return true;
  }

  /** Stop every run (server shutdown). */
  close(): void {
    for (const id of this.runs.keys()) this.stop(id);
  }

  /** Forget the oldest finished runs past `MAX_KEPT`. */
  private trim(): void {
    const finished = this.list()
      .filter((v) => v.status !== 'running' && v.status !== 'waiting')
      .reverse();
    while (this.runs.size > MAX_KEPT && finished.length > 0) this.runs.delete(finished.shift()!.id);
  }
}
