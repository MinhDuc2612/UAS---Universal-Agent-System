/**
 * UAS — Execution replay (RT-014).
 *
 * `reconstruct` turns a run's trace (IF-002: `.uas/traces/<runId>.jsonl`)
 * into steps: per iteration, the model text and each tool call with its
 * input and recorded result. `replay` drives a fresh agent loop with a
 * provider that answers from the trace and an executor that returns the
 * recorded tool results. No tool runs, no model is called, nothing on disk
 * changes: safe for debugging and evaluation. A tool call that differs from
 * the trace is reported as a divergence.
 */
import type { ChatResponse, ContentBlock, ToolDefinition } from '../../intelligence/providers/interface.js';
import type { TraceEvent } from '../../infrastructure/observability/types.js';
import type { InferenceEngine } from '../agent-loop.js';
import type { Executor, ToolResult } from '../tool-executor.js';
import { agentLoopRunner } from './orchestrator.js';

export interface ReplayToolCall {
  readonly tool: string;
  readonly input: Record<string, unknown>;
  readonly ok: boolean;
  readonly output: string;
  readonly error?: string;
}

export interface ReplayStep {
  readonly iteration: number;
  readonly text: string;
  readonly toolCalls: readonly ReplayToolCall[];
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface Reconstruction {
  readonly runId: string;
  readonly task?: string;
  readonly ok?: boolean;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly steps: readonly ReplayStep[];
}

export function reconstruct(events: readonly TraceEvent[]): Reconstruction {
  const steps: {
    iteration: number;
    text: string;
    toolCalls: ReplayToolCall[];
    inputTokens: number;
    outputTokens: number;
  }[] = [];
  let pending: { tool: string; input: Record<string, unknown> } | undefined;
  let start: TraceEvent | undefined;
  let end: TraceEvent | undefined;
  for (const e of events) {
    const d = e.data;
    if (e.kind === 'run.start') start = e;
    else if (e.kind === 'run.end') end = e;
    else if (e.kind === 'iteration') {
      steps.push({
        iteration: Number(d['iteration'] ?? steps.length),
        text: typeof d['text'] === 'string' ? d['text'] : '',
        toolCalls: [],
        inputTokens: Number(d['inputTokens'] ?? 0),
        outputTokens: Number(d['outputTokens'] ?? 0),
      });
    } else if (e.kind === 'tool.call') {
      pending = { tool: String(d['tool']), input: (d['input'] as Record<string, unknown> | undefined) ?? {} };
    } else if (e.kind === 'tool.result' && pending) {
      steps.at(-1)?.toolCalls.push({
        ...pending,
        ok: d['ok'] === true,
        output: typeof d['output'] === 'string' ? d['output'] : '',
        ...(typeof d['error'] === 'string' ? { error: d['error'] } : {}),
      });
      pending = undefined;
    }
  }
  const note = start?.data['note'];
  return {
    runId: events[0]?.runId ?? '',
    ...(typeof note === 'string' ? { task: note } : {}),
    ...(end ? { ok: end.data['ok'] === true, endedAt: end.ts } : {}),
    ...(start ? { startedAt: start.ts } : {}),
    steps,
  };
}

export interface ReplayResult {
  readonly finalText: string;
  readonly iterations: number;
  /** Tool calls the replayed loop made that the trace does not show. */
  readonly divergences: readonly string[];
}

/** Re-run the loop against the recording. Every answer comes from the trace. */
export async function replay(rec: Reconstruction, model = 'replay'): Promise<ReplayResult> {
  let turn = 0;
  const provider: InferenceEngine = {
    async chat(): Promise<ChatResponse> {
      const step = rec.steps[turn];
      const i = turn++;
      if (step === undefined) {
        return {
          model,
          content: [{ type: 'text', text: '' }],
          stopReason: 'end',
          usage: { inputTokens: 0, outputTokens: 0 },
        };
      }
      const content: ContentBlock[] = [
        ...(step.text !== '' ? [{ type: 'text' as const, text: step.text }] : []),
        ...step.toolCalls.map((c, n) => ({
          type: 'toolCall' as const,
          id: `r${i}-${n}`,
          name: c.tool,
          input: c.input,
        })),
      ];
      return {
        model,
        content,
        stopReason: step.toolCalls.length > 0 ? 'toolCall' : 'end',
        usage: { inputTokens: step.inputTokens, outputTokens: step.outputTokens },
      };
    },
  };
  const recorded = rec.steps.flatMap((s) => s.toolCalls);
  const divergences: string[] = [];
  let next = 0;
  const tools = [...new Set(recorded.map((c) => c.tool))];
  const executor: Executor = {
    definitions: (): ToolDefinition[] =>
      tools.map((name) => ({ name, description: `recorded ${name}`, parameters: { type: 'object' } })),
    async execute(name, input): Promise<ToolResult> {
      const want = recorded[next++];
      if (want === undefined || want.tool !== name || JSON.stringify(want.input) !== JSON.stringify(input)) {
        divergences.push(`call ${next}: ${name} ${JSON.stringify(input).slice(0, 200)}`);
        return { ok: false, output: '', error: 'replay: not in the recording' };
      }
      return { ok: want.ok, output: want.output, ...(want.error !== undefined ? { error: want.error } : {}) };
    },
  };
  const result = await agentLoopRunner({ provider, executor, model, maxIterations: rec.steps.length + 1 }).run(
    rec.task ?? '(replay)'
  );
  return { finalText: result.output, iterations: result.iterations ?? turn, divergences };
}
