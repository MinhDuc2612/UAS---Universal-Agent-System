/**
 * UAS — Code review orchestration (SE-010) with adversarial verification (RT-010).
 *
 * Pipeline: one reviewer per dimension runs in parallel (fan-out) → their
 * findings are deduplicated (same file + line + title) → each CRITICAL/HIGH
 * finding goes to independent verifiers told to refute it. A finding stays
 * only when every verifier answers CONFIRMED; anything else (REFUTED, an
 * unclear answer, an error) refutes it: default refuted on uncertainty.
 * MEDIUM/LOW findings are kept, marked unverified.
 */
import { fanOut } from './fan-out.js';
import type { SubAgentRunner } from './types.js';

export type Severity = 'critical' | 'high' | 'medium' | 'low';
const RANK: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };

export interface Finding {
  readonly severity: Severity;
  readonly title: string;
  readonly file?: string;
  readonly line?: number;
  readonly detail?: string;
  /** Reviewer dimensions that reported it. */
  readonly reviewers: readonly string[];
}

export interface Vote {
  readonly verdict: 'confirmed' | 'refuted';
  readonly reason: string;
}

export interface VerifiedFinding extends Finding {
  readonly status: 'confirmed' | 'refuted' | 'unverified';
  readonly votes: readonly Vote[];
}

export const DEFAULT_DIMENSIONS = ['correctness', 'security', 'performance', 'maintainability'] as const;

/** Parse a reviewer's reply: the first JSON array in it. Bad items are dropped. */
export function parseFindings(text: string, reviewer: string): Finding[] {
  const json = /\[[\s\S]*\]/.exec(text)?.[0];
  if (json === undefined) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out: Finding[] = [];
  for (const r of raw as Record<string, unknown>[]) {
    const severity = String(r['severity'] ?? '').toLowerCase() as Severity;
    const title = typeof r['title'] === 'string' ? r['title'].trim() : '';
    if (!(severity in RANK) || title === '') continue;
    out.push({
      severity,
      title,
      ...(typeof r['file'] === 'string' ? { file: r['file'] } : {}),
      ...(typeof r['line'] === 'number' ? { line: r['line'] } : {}),
      ...(typeof r['detail'] === 'string' ? { detail: r['detail'] } : {}),
      reviewers: [reviewer],
    });
  }
  return out;
}

const key = (f: Finding): string =>
  `${f.file ?? ''}|${f.line ?? ''}|${f.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()}`;

/** Merge duplicates: keep the highest severity and every reviewer that saw it. */
export function dedupe(findings: readonly Finding[]): Finding[] {
  const by = new Map<string, Finding>();
  for (const f of findings) {
    const prev = by.get(key(f));
    if (prev === undefined) {
      by.set(key(f), f);
      continue;
    }
    const top = RANK[f.severity] < RANK[prev.severity] ? f : prev;
    by.set(key(f), { ...top, reviewers: [...new Set([...prev.reviewers, ...f.reviewers])] });
  }
  return [...by.values()].sort((a, b) => RANK[a.severity] - RANK[b.severity]);
}

const VERIFY = `You are a skeptical, independent verifier. Try to REFUTE this code review finding.
Check it against the diff. Confirm it only if it is clearly real.
Answer with one line: "CONFIRMED: <reason>" or "REFUTED: <reason>". If unsure, answer REFUTED.

Finding ({severity}) {where}: {title}
{detail}

Diff:
{diff}`;

/** RT-010: all verifiers must confirm; anything else refutes. */
export async function adversarialVerify(
  finding: Finding,
  diff: string,
  verifiers: readonly SubAgentRunner[]
): Promise<{ status: 'confirmed' | 'refuted'; votes: Vote[] }> {
  const prompt = VERIFY.replace('{severity}', finding.severity)
    .replace('{where}', finding.file ? `${finding.file}${finding.line ? `:${finding.line}` : ''}` : '')
    .replace('{title}', finding.title)
    .replace('{detail}', finding.detail ?? '')
    .replace('{diff}', diff.slice(0, 100_000));
  const votes = await Promise.all(
    verifiers.map(async (v): Promise<Vote> => {
      try {
        const r = await v.run(prompt);
        const m = /^\s*(CONFIRMED|REFUTED)\s*:?\s*(.*)$/im.exec(r.output);
        if (r.ok && m?.[1]?.toUpperCase() === 'CONFIRMED') return { verdict: 'confirmed', reason: m[2] ?? '' };
        return { verdict: 'refuted', reason: m?.[2] ?? r.error ?? 'unclear answer' };
      } catch (err) {
        return { verdict: 'refuted', reason: `verifier failed: ${String(err)}` };
      }
    })
  );
  const confirmed = votes.length > 0 && votes.every((v) => v.verdict === 'confirmed');
  return { status: confirmed ? 'confirmed' : 'refuted', votes };
}

const REVIEW = `Review this diff for {dimension} problems only.
Reply with a JSON array (empty if none):
[{"severity":"critical|high|medium|low","file":"path","line":123,"title":"short","detail":"why"}]

{diff}`;

export interface CodeReviewOptions {
  readonly diff: string;
  /** Runs each reviewer (fresh context per call). */
  readonly reviewer: SubAgentRunner;
  /** Independent verifiers for CRITICAL/HIGH findings (default: the reviewer, twice). */
  readonly verifiers?: readonly SubAgentRunner[];
  readonly dimensions?: readonly string[];
  readonly maxConcurrency?: number;
}

export interface CodeReviewResult {
  /** Confirmed + unverified findings, most severe first. */
  readonly findings: readonly VerifiedFinding[];
  readonly refuted: readonly VerifiedFinding[];
  /** Findings before dedup. */
  readonly raw: number;
  readonly failedReviewers: readonly string[];
}

export async function reviewPipeline(options: CodeReviewOptions): Promise<CodeReviewResult> {
  const dimensions = options.dimensions ?? DEFAULT_DIMENSIONS;
  const tasks = dimensions.map((d) =>
    REVIEW.replace('{dimension}', d).replace('{diff}', options.diff.slice(0, 200_000))
  );
  const fan = await fanOut({
    runner: options.reviewer,
    tasks,
    failFast: false,
    ...(options.maxConcurrency !== undefined ? { maxConcurrency: options.maxConcurrency } : {}),
  });
  const failedReviewers: string[] = [];
  const all = fan.results.flatMap((r, i) => {
    if (!r.ok) failedReviewers.push(dimensions[i]!);
    return r.ok ? parseFindings(r.output, dimensions[i]!) : [];
  });
  const verifiers = options.verifiers ?? [options.reviewer, options.reviewer];
  const checked = await Promise.all(
    dedupe(all).map(async (f): Promise<VerifiedFinding> => {
      if (RANK[f.severity] > RANK.high) return { ...f, status: 'unverified', votes: [] };
      return { ...f, ...(await adversarialVerify(f, options.diff, verifiers)) };
    })
  );
  return {
    findings: checked.filter((f) => f.status !== 'refuted'),
    refuted: checked.filter((f) => f.status === 'refuted'),
    raw: all.length,
    failedReviewers,
  };
}
