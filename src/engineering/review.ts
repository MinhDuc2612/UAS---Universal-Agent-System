/**
 * UAS — Independent second-model review for high-risk changes (SG-023).
 *
 * A diff is high-risk when it touches a high-risk path (config
 * `review.paths`: auth, security, keys, CI, migrations, ...) or changes more
 * than `review.maxLines` lines. A high-risk diff is sent to a reviewer model
 * that differs from the model that wrote it; the verdict (approve/reject +
 * rationale) is audited as `review.second-model`. A reject, or no
 * independent reviewer, blocks the merge. Only an admin override with a
 * reason gets past it, and the override is audited as `review.override`.
 */
import type { InferenceEngine } from '../runtime/agent-loop.js';
import type { AuditLog } from '../security/audit-log.js';
import { matchGlob } from '../security/permissions.js';

export interface ReviewConfig {
  readonly models: readonly string[];
  readonly maxLines: number;
  readonly paths: readonly string[];
}

export interface RiskAssessment {
  readonly highRisk: boolean;
  readonly reasons: readonly string[];
  readonly files: readonly string[];
  readonly changedLines: number;
}

export interface ReviewResult {
  readonly decision: 'approve' | 'reject';
  readonly rationale: string;
  readonly reviewer?: string;
  readonly generator?: string;
}

export interface ReviewOverride {
  readonly actor: string;
  readonly role: string;
  readonly reason: string;
}

export class ReviewBlocked extends Error {
  constructor(
    readonly target: string,
    readonly rationale: string
  ) {
    super(`Second-model review blocked ${target}: ${rationale}`);
  }
}

export function assessRisk(diff: string, config: Pick<ReviewConfig, 'maxLines' | 'paths'>): RiskAssessment {
  const files = [...diff.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)].map((m) => m[2]!);
  const changedLines = diff
    .split('\n')
    .filter((l) => (l.startsWith('+') && !l.startsWith('+++')) || (l.startsWith('-') && !l.startsWith('---'))).length;
  const reasons: string[] = [];
  for (const f of files) {
    const hit = config.paths.find((p) => matchGlob(p, f));
    if (hit !== undefined) reasons.push(`${f} matches high-risk path ${hit}`);
  }
  if (changedLines > config.maxLines) reasons.push(`${changedLines} changed lines > ${config.maxLines}`);
  return { highRisk: reasons.length > 0, reasons, files, changedLines };
}

const PROMPT = `You are an independent code reviewer. Another model wrote the change below.
It was flagged high-risk for these reasons:
{reasons}

Review it for security problems, data loss, broken behavior, and secrets.
Reply with JSON only: {"decision":"approve"|"reject","rationale":"<one paragraph>"}.
Reject when unsure.

{diff}`;

/** Ask a reviewer model (never the generating one). Fails closed: anything unclear is a reject. */
export async function secondModelReview(options: {
  readonly diff: string;
  readonly risk: RiskAssessment;
  readonly provider: InferenceEngine;
  readonly models: readonly string[];
  readonly generator?: string | undefined;
}): Promise<ReviewResult> {
  const reviewer = options.models.find((m) => m !== options.generator);
  const generator = options.generator !== undefined ? { generator: options.generator } : {};
  if (reviewer === undefined) {
    return {
      decision: 'reject',
      rationale: 'no independent reviewer model: set config review.models to a model other than the generating one',
      ...generator,
    };
  }
  const text = PROMPT.replace('{reasons}', options.risk.reasons.map((r) => `- ${r}`).join('\n')).replace(
    '{diff}',
    options.diff.slice(0, 200_000)
  );
  try {
    const res = await options.provider.chat({
      model: reviewer,
      messages: [{ role: 'user', content: [{ type: 'text', text }] }],
      maxTokens: 1024,
      temperature: 0,
    });
    const out = res.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
    const json = /\{[\s\S]*\}/.exec(out)?.[0];
    const parsed = json ? (JSON.parse(json) as { decision?: unknown; rationale?: unknown }) : {};
    const decision = parsed.decision === 'approve' ? 'approve' : 'reject';
    const rationale = typeof parsed.rationale === 'string' ? parsed.rationale : out.slice(0, 500) || 'no rationale';
    return { decision, rationale, reviewer, ...generator };
  } catch (err) {
    return { decision: 'reject', rationale: `review failed: ${String(err)}`, reviewer, ...generator };
  }
}

export interface GateVerdict {
  readonly allowed: boolean;
  readonly risk: RiskAssessment;
  readonly review?: ReviewResult;
  readonly overridden?: boolean;
}

export class ReviewGate {
  constructor(
    private readonly options: { config: ReviewConfig; provider: InferenceEngine; audit?: AuditLog | undefined }
  ) {}

  async check(
    diff: string,
    ctx: { target: string; generator?: string; actor?: string; override?: ReviewOverride }
  ): Promise<GateVerdict> {
    const risk = assessRisk(diff, this.options.config);
    if (!risk.highRisk) return { allowed: true, risk };
    const audit = this.options.audit;
    const review = await secondModelReview({
      diff,
      risk,
      provider: this.options.provider,
      models: this.options.config.models,
      generator: ctx.generator,
    });
    audit?.record({
      ...(ctx.actor !== undefined ? { actor: ctx.actor } : {}),
      action: 'review.second-model',
      target: ctx.target,
      outcome: review.decision,
      context: { ...review, reasons: risk.reasons, changedLines: risk.changedLines },
    });
    if (review.decision === 'approve') return { allowed: true, risk, review };
    const o = ctx.override;
    if (o === undefined) return { allowed: false, risk, review };
    if (o.role !== 'admin' || o.reason.trim() === '') {
      audit?.record({
        actor: o.actor,
        action: 'review.override',
        target: ctx.target,
        outcome: 'denied',
        context: { role: o.role },
      });
      return { allowed: false, risk, review };
    }
    audit?.record({
      actor: o.actor,
      action: 'review.override',
      target: ctx.target,
      outcome: 'ok',
      context: { reason: o.reason, rejected: review.rationale },
    });
    return { allowed: true, risk, review, overridden: true };
  }
}
