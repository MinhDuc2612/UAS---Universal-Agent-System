/**
 * UAS — Local privacy filtering + DLP (SG-011).
 *
 * Every outbound cloud call passes through this **local** DLP filter *before*
 * the data leaves the machine. It detects and redacts/blocks:
 *
 * - **Secrets** — API keys, tokens, passwords, private keys. Reuses the SG-003
 *   `SECRET_PATTERNS` (known provider shapes) so the two stay in lockstep.
 * - **PII** — emails, phone numbers, SSNs, addresses, health data, and (off by
 *   default) personal names.
 *
 * The filter is **local-first**: it runs entirely in-process with no network
 * and no external service, so it works offline.
 *
 * Behavior is **tunable** via a `DlpPolicy`: each category maps to an action —
 * `block` (fail closed, nothing leaves), `redact` (replace the match with a
 * marker), or `allow` (pass through, e.g. a category disabled to cut
 * false positives). The default policy blocks secrets + SSNs and redacts the
 * rest; `name` is disabled by default because reliable name detection needs NER
 * and a regex is a false-positive source.
 *
 * Every decision is recorded in the SG-012 audit log as a `dlp.decision` entry
 * (when an `AuditLog` is supplied), so DLP activity is forensically auditable.
 *
 * This is a first line of defense, not a guarantee: unknown secret formats and
 * novel PII phrasings can still slip through.
 */
import { SECRET_PATTERNS } from '../runtime/memory/secret-scanner.js';
import type { AuditLog } from './audit-log.js';

/** The categories of sensitive data the DLP filter can detect. */
export type DlpCategory = 'secret' | 'email' | 'phone' | 'ssn' | 'address' | 'health' | 'name';

/** What the filter does with a detected category. */
export type DlpAction = 'redact' | 'block' | 'allow';

/** The overall decision for a value. */
export type DlpDecision = 'allow' | 'redact' | 'block';

/**
 * Tunable DLP policy: maps each category to an action. Categories not listed
 * default to `allow` (pass through).
 */
export interface DlpPolicy {
  readonly actions: Readonly<Partial<Record<DlpCategory, DlpAction>>>;
}

/**
 * The default policy: block secrets + SSNs (fail closed), redact the other PII,
 * and leave `name` disabled (high false-positive risk without NER).
 */
export const DEFAULT_DLP_POLICY: DlpPolicy = Object.freeze({
  actions: Object.freeze({
    secret: 'block' as const,
    ssn: 'block' as const,
    email: 'redact' as const,
    phone: 'redact' as const,
    address: 'redact' as const,
    health: 'redact' as const,
    name: 'allow' as const,
  }),
});

interface DlpPattern {
  readonly category: DlpCategory;
  readonly label: string;
  readonly pattern: RegExp;
}

/** Clone a pattern with the global flag (preserving the original flags). */
function withGlobal(pattern: RegExp): RegExp {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  return new RegExp(pattern.source, flags);
}

/** PII patterns (conservative, to keep the false-positive rate low). */
const PII_PATTERNS: readonly DlpPattern[] = Object.freeze([
  { category: 'email', label: 'email', pattern: withGlobal(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/) },
  { category: 'phone', label: 'phone (E.164)', pattern: withGlobal(/\+\d{7,15}\b/) },
  {
    category: 'phone',
    label: 'phone (US)',
    pattern: withGlobal(/\b(?:\+?1[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]?\d{3}[\s.-]?\d{4}\b/),
  },
  { category: 'ssn', label: 'SSN', pattern: withGlobal(/\b\d{3}-\d{2}-\d{4}\b/) },
  {
    category: 'address',
    label: 'address',
    pattern: withGlobal(
      /\b\d{1,6}\s+[A-Za-z0-9]+(?:\s+[A-Za-z0-9]+)*\s+(?:St|Street|Ave|Avenue|Blvd|Boulevard|Rd|Road|Dr|Drive|Ln|Lane|Way|Ct|Court|Pl|Place|Ter|Terrace|Hwy|Highway)\b\.?/i
    ),
  },
  {
    category: 'health',
    label: 'health',
    pattern: withGlobal(
      /\b(?:diagnosis|diagnosed|symptom|symptoms|patient|prescription|prescribed|medication|medications|blood pressure|blood test|cancer|tumor|tumour|therapy|treatment|hospital|doctor|disease|disorder|mental health)\b/i
    ),
  },
  {
    category: 'name',
    label: 'name (honorific)',
    pattern: withGlobal(/\b(?:Mr|Mrs|Ms|Dr|Prof|Sir)\.?\s+[A-Z][a-z]+\s+[A-Z][a-z]+/),
  },
  { category: 'name', label: 'name (field)', pattern: withGlobal(/\bName\s*:\s*[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?/) },
]);

/** Secrets, mapped from the SG-003 patterns into DLP form (category `secret`). */
const SECRET_PATTERNS_DLP: readonly DlpPattern[] = SECRET_PATTERNS.map((p) => ({
  category: 'secret' as const,
  label: p.label,
  pattern: withGlobal(p.pattern),
}));

/** All patterns the filter scans with, in a stable order. */
const ALL_PATTERNS: readonly DlpPattern[] = Object.freeze([...SECRET_PATTERNS_DLP, ...PII_PATTERNS]);

/** A single detection. `index` is the offset within the specific string scanned. */
export interface DlpFinding {
  readonly category: DlpCategory;
  readonly label: string;
  /** The matched text. Never written to the audit log (see `checkOutbound`). */
  readonly value: string;
  readonly index: number;
}

/** The result of running the filter over a value. */
export interface DlpResult {
  readonly decision: DlpDecision;
  /** True when the policy blocked the value (nothing should be sent). */
  readonly blocked: boolean;
  /**
   * The safe value to send. `undefined` when blocked; the original when allowed;
   * the redacted structure when redacted.
   */
  readonly value: unknown;
  readonly findings: readonly DlpFinding[];
}

export interface DlpFilterOptions {
  /** The policy to apply. Defaults to `DEFAULT_DLP_POLICY`. */
  readonly policy?: DlpPolicy;
  /** When provided, `checkOutbound` records a `dlp.decision` audit entry. */
  readonly audit?: AuditLog;
}

/**
 * Local DLP/privacy filter (SG-011). Runs in-process, no network.
 */
export class DlpFilter {
  private readonly policy: DlpPolicy;
  private readonly audit: AuditLog | undefined;
  private readonly counts: Record<DlpCategory, number> = {
    secret: 0,
    email: 0,
    phone: 0,
    ssn: 0,
    address: 0,
    health: 0,
    name: 0,
  };

  constructor(options: DlpFilterOptions = {}) {
    this.policy = options.policy ?? DEFAULT_DLP_POLICY;
    this.audit = options.audit;
  }

  /** The action configured for a category (`allow` when unset). */
  actionFor(category: DlpCategory): DlpAction {
    return this.policy.actions[category] ?? 'allow';
  }

  /**
   * Detect sensitive data in a single string. Returns findings (with their
   * offsets within the string), sorted by position.
   */
  scanText(text: string): DlpFinding[] {
    const findings: DlpFinding[] = [];
    for (const p of ALL_PATTERNS) {
      for (const m of text.matchAll(p.pattern)) {
        findings.push({ category: p.category, label: p.label, value: m[0], index: m.index });
      }
    }
    findings.sort((a, b) => a.index - b.index);
    return findings;
  }

  /** Detect sensitive data across all string leaves of a JSON-like value. */
  scan(value: unknown): DlpFinding[] {
    const findings: DlpFinding[] = [];
    const walk = (v: unknown): void => {
      if (typeof v === 'string') {
        findings.push(...this.scanText(v));
      } else if (Array.isArray(v)) {
        for (const item of v) walk(item);
      } else if (v !== null && typeof v === 'object') {
        for (const item of Object.values(v)) walk(item);
      }
    };
    walk(value);
    return findings;
  }

  /**
   * Apply the policy to a value. Returns the decision, the safe value, and the
   * findings. Does **not** record an audit entry (use `checkOutbound` for that).
   */
  filter(value: unknown): DlpResult {
    const findings = this.scan(value);
    let decision: DlpDecision = 'allow';
    for (const f of findings) {
      const action = this.actionFor(f.category);
      if (action === 'block') {
        decision = 'block';
        break;
      }
      if (action === 'redact') decision = 'redact';
    }
    this.updateStats(findings);

    if (decision === 'block') {
      return { decision, blocked: true, value: undefined, findings };
    }
    const safeValue = decision === 'redact' ? this.redact(value) : value;
    return { decision, blocked: false, value: safeValue, findings };
  }

  /**
   * The outbound-call entry point: filter the value, record a `dlp.decision`
   * audit entry (when an `AuditLog` is configured), and return the result. The
   * caller must check `blocked` and must not send when it is true.
   */
  checkOutbound(value: unknown, options: { readonly destination?: string; readonly actor?: string } = {}): DlpResult {
    const result = this.filter(value);
    this.audit?.recordAction('dlp.decision', {
      ...(options.actor !== undefined ? { actor: options.actor } : {}),
      ...(options.destination !== undefined ? { target: options.destination } : {}),
      outcome: result.decision,
      context: {
        // Record categories + counts only — never the matched values (no PII/secret leakage).
        categories: [...new Set(result.findings.map((f) => f.category))],
        count: result.findings.length,
        blocked: result.blocked,
      },
    });
    return result;
  }

  /** Per-category detection counts (a false-positive measurement hook). */
  stats(): Record<DlpCategory, number> {
    return { ...this.counts };
  }

  private updateStats(findings: DlpFinding[]): void {
    for (const f of findings) this.counts[f.category] += 1;
  }

  /** Deep-copy a value, redacting matches whose category action is `redact`. */
  private redact(value: unknown): unknown {
    if (typeof value === 'string') return this.redactString(value);
    if (Array.isArray(value)) return value.map((v) => this.redact(v));
    if (value !== null && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(value)) out[key] = this.redact(val);
      return out;
    }
    return value;
  }

  /** Replace each redactable match in a string with a `[REDACTED:<label>]` marker. */
  private redactString(text: string): string {
    const redactable = ALL_PATTERNS.filter((p) => this.actionFor(p.category) === 'redact');
    if (redactable.length === 0) return text;

    const matches: { readonly index: number; readonly end: number; readonly label: string }[] = [];
    for (const p of redactable) {
      for (const m of text.matchAll(p.pattern)) {
        matches.push({ index: m.index, end: m.index + m[0].length, label: p.label });
      }
    }
    // Keep leftmost, longest non-overlapping matches (e.g. the E.164 phone
    // wins over the US pattern on the same number), then replace right-to-left
    // so earlier offsets stay valid.
    matches.sort((a, b) => a.index - b.index || b.end - a.end);
    const kept: typeof matches = [];
    let lastEnd = -1;
    for (const m of matches) {
      if (m.index < lastEnd) continue;
      kept.push(m);
      lastEnd = m.end;
    }
    kept.sort((a, b) => b.index - a.index);
    let result = text;
    for (const m of kept) {
      result = result.slice(0, m.index) + `[REDACTED:${m.label}]` + result.slice(m.end);
    }
    return result;
  }
}
