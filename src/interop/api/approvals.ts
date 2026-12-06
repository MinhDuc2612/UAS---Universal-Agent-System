/**
 * UAS — approvals for API-started tasks (CC-002 approval gate).
 *
 * A tool call that needs approval (e.g. a write to package.json) waits here
 * until the user decides in the dashboard: approve, deny, or stop the task.
 * No answer in time = deny (default-deny). The runtime gets `approver`; the
 * API server lists and decides, and streams changes to the task.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { ApprovalAnswer, Approver } from '../../runtime/tool-executor.js';
import type { Operation } from '../../security/permissions.js';

export type ApprovalDecision = 'approve' | 'deny' | 'stop';

export interface PendingApproval {
  readonly id: string;
  /** The API task that asked (absent for a call made outside a task). */
  readonly taskId?: string;
  readonly kind: Operation['kind'];
  readonly action?: string;
  readonly target: string;
  /** Why the policy asks (the rule or gate that matched). */
  readonly reason: string;
  /** What happens when it is approved. */
  readonly impact: string;
  readonly createdAt: number;
}

export type ApprovalEvent =
  | { readonly type: 'approval'; readonly approval: PendingApproval }
  | {
      readonly type: 'approval-closed';
      readonly id: string;
      readonly taskId?: string;
      readonly decision: ApprovalDecision | 'timeout';
    };

function impactOf(op: Operation): string {
  switch (op.kind) {
    case 'file':
      return op.action === 'read' ? `Reads ${op.target}` : `Changes ${op.target} on disk`;
    case 'command':
      return `Runs a shell command on this machine: ${op.target}`;
    case 'network':
      return `Sends data to ${op.target}`;
    default:
      return `${op.kind} ${op.action ?? ''} ${op.target}`.replace(/\s+/g, ' ').trim();
  }
}

export class ApprovalQueue {
  /** Called when an approval opens or closes (the API server streams it). */
  onChange: ((event: ApprovalEvent) => void) | undefined;
  /** Called when the user picks "stop" (the API server cancels the task). */
  onStop: ((taskId: string) => void) | undefined;

  private readonly open = new Map<string, (decision: ApprovalDecision | 'timeout') => void>();
  private readonly items = new Map<string, PendingApproval>();
  private readonly task = new AsyncLocalStorage<string>();

  constructor(private readonly timeoutMs = 10 * 60_000) {}

  /** Run `fn` as part of API task `taskId`, so its approvals name the task. */
  runFor<T>(taskId: string, fn: () => T): T {
    return this.task.run(taskId, fn);
  }

  /** Waiting approvals, oldest first. */
  list(): PendingApproval[] {
    return [...this.items.values()];
  }

  /** The runtime's approver: waits for the user's decision. Approve = this one call only. */
  readonly approver: Approver = (op, reason) =>
    new Promise<ApprovalAnswer>((resolve) => {
      const taskId = this.task.getStore();
      const approval: PendingApproval = {
        id: randomUUID(),
        ...(taskId !== undefined ? { taskId } : {}),
        kind: op.kind,
        ...(op.action !== undefined ? { action: op.action } : {}),
        target: op.target,
        reason: reason ?? 'The policy asks for approval.',
        impact: impactOf(op),
        createdAt: Date.now(),
      };
      const settle = (decision: ApprovalDecision | 'timeout'): void => {
        clearTimeout(timer);
        this.open.delete(approval.id);
        this.items.delete(approval.id);
        this.onChange?.({
          type: 'approval-closed',
          id: approval.id,
          ...(taskId !== undefined ? { taskId } : {}),
          decision,
        });
        if (decision === 'stop' && taskId !== undefined) this.onStop?.(taskId);
        resolve(decision === 'approve' ? 'once' : false);
      };
      // settle() runs only after this line (on timeout or decide()), so `timer` is set by then.
      const timer = setTimeout(() => settle('timeout'), this.timeoutMs);
      timer.unref();
      this.open.set(approval.id, settle);
      this.items.set(approval.id, approval);
      this.onChange?.({ type: 'approval', approval });
    });

  /** Apply the user's decision. False when the id is unknown (already decided or timed out). */
  decide(id: string, decision: ApprovalDecision): boolean {
    const settle = this.open.get(id);
    if (settle === undefined) return false;
    settle(decision);
    return true;
  }

  /** Deny everything still waiting (server shutdown). */
  close(): void {
    for (const settle of [...this.open.values()]) settle('deny');
  }
}
