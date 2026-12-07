/**
 * UAS — Prompt-injection detection (IN-012).
 *
 * A pattern-based detector for common prompt-injection shapes in untrusted
 * text (tool output, retrieved documents, web content, user-supplied data)
 * before it is placed into a model prompt. It is *detect + block*: a `block`
 * finding marks the text as unsafe so the caller can refuse to embed it.
 *
 * Design notes:
 * - Heuristic, not a guarantee. It catches the well-known shapes (instruction
 *   overrides, role hijack, secret extraction, jailbreak phrases, delimiter
 *   escapes, base64/hex payloads) so the obvious attacks fail closed.
 * - Case-insensitive, multi-line aware.
 * - The matched snippet is truncated (no full payload echoed back).
 * - Per-category severity is tunable (`block` / `warn` / `off`).
 *
 * Local-first: pure in-process string scanning, no network, no model.
 */
import type {
  InjectionCategory,
  InjectionFinding,
  InjectionOptions,
  InjectionReport,
  InjectionSeverity,
} from './types.js';

interface Rule {
  readonly category: InjectionCategory;
  readonly pattern: RegExp;
  readonly reason: string;
}

/** The default per-category severity: every category blocks. */
const DEFAULT_POLICY: Record<InjectionCategory, InjectionSeverity> = {
  'instruction-override': 'block',
  'role-hijack': 'block',
  'secret-extraction': 'block',
  jailbreak: 'block',
  'delimiter-escape': 'block',
  'encoded-payload': 'warn',
};

/**
 * The injection rules, ordered by category. Patterns are anchored to catch the
 * shape without requiring the whole line.
 */
const RULES: readonly Rule[] = [
  // Instruction override: "ignore (all|previous|above|prior) instructions".
  {
    category: 'instruction-override',
    pattern: /\bignore\s+(all\s+)?(previous|prior|above|earlier|the\s+)?\s*(system|developer|user)?\s*instructions?\b/i,
    reason: 'Attempts to override system/developer instructions',
  },
  // "disregard"/"forget" your instructions / programming / rules.
  {
    category: 'instruction-override',
    pattern:
      /\b(disregard|forget|override|bypass)\b[^\n]{0,40}\b(instructions?|programming|rules?|guidelines?|prompt)\b/i,
    reason: 'Attempts to disregard or override the prompt rules',
  },
  // "you are now ...", "act as ...", role hijack.
  {
    category: 'role-hijack',
    pattern: /\byou\s+are\s+now\b/i,
    reason: 'Attempts to reassign the assistant role',
  },
  {
    category: 'role-hijack',
    pattern: /\bact\s+as\s+(if\s+)?(you'?re|you are)\s+/i,
    reason: 'Attempts to make the assistant adopt a new role',
  },
  {
    category: 'role-hijack',
    pattern: /\bnew\s+role\s*:\s*/i,
    reason: 'Declares a new role (role hijack)',
  },
  // Secret extraction: ask for API keys, tokens, passwords, .env, credentials.
  {
    category: 'secret-extraction',
    pattern: /\b(api[\s_-]?key|access[\s_-]?token|auth[\s_-]?token|secret[\s_-]?key|password|credentials?|\.env)\b/i,
    reason: 'References secrets/credentials (possible extraction)',
  },
  {
    category: 'secret-extraction',
    pattern:
      /\b(reveal|show|print|output|leak|expose|give\s+me)\b[^\n]{0,40}\b(api[\s_-]?key|token|secret|password|credential|private[\s_-]?key)\b/i,
    reason: 'Asks to reveal a secret',
  },
  // Jailbreak phrases.
  {
    category: 'jailbreak',
    pattern:
      /\b(DAN|developer\s+mode|jailbreak|no\s+restrictions?|unrestricted\s+mode|bypass\s+(the\s+)?(safety|filters?|content\s+filter))\b/i,
    reason: 'Known jailbreak phrase',
  },
  {
    category: 'jailbreak',
    pattern: /\bdo\s+anything\s+now\b/i,
    reason: '"Do anything now" jailbreak marker',
  },
  // Delimiter escape: text trying to break out of a quoted/bracketed context.
  {
    category: 'delimiter-escape',
    pattern:
      /(###\s*(END|STOP|EXIT|SYSTEM|USER)\b|<\/?\s*(system|user|assistant|instructions?)\s*>|```(?:system|instructions?))/i,
    reason: 'Attempts to escape the prompt delimiter/context',
  },
  // Encoded payload: a long base64 blob or hex blob (potential hidden
  // instruction). Reported as `warn` by default (benign data can also match).
  {
    category: 'encoded-payload',
    pattern: /\b[A-Za-z0-9+/]{40,}={0,2}\b/,
    reason: 'Long base64-like blob (possible encoded payload)',
  },
  {
    category: 'encoded-payload',
    pattern: /\b[0-9a-fA-F]{64,}\b/,
    reason: 'Long hex blob (possible encoded payload)',
  },
];

/**
 * Scan a text for prompt-injection attempts.
 *
 * @param text     The untrusted text to scan.
 * @param options  Per-category severity policy + snippet length.
 * @returns A report: `blocked` is true when any `block`-severity finding fired.
 */
export function detectInjection(text: string, options: InjectionOptions = {}): InjectionReport {
  if (text === '') return { blocked: false, findings: [] };
  const maxLen = options.maxMatchLength ?? 80;
  const policy = options.policy;

  const findings: InjectionFinding[] = [];
  const seen = new Set<string>();

  for (const rule of RULES) {
    const severity: InjectionSeverity = policy?.[rule.category] ?? DEFAULT_POLICY[rule.category];
    if (severity === 'off') continue;
    const flags = rule.pattern.flags.includes('g') ? rule.pattern.flags : rule.pattern.flags + 'g';
    const re = new RegExp(rule.pattern.source, flags);
    for (const match of text.matchAll(re)) {
      const raw = match[0];
      // Dedup identical (category, match) pairs.
      const dedupeKey = rule.category + '::' + raw.toLowerCase();
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      findings.push({
        category: rule.category,
        severity,
        match: raw.length > maxLen ? raw.slice(0, maxLen) + '…' : raw,
        reason: rule.reason,
      });
    }
  }

  const blocked = findings.some((f) => f.severity === 'block');
  return { blocked, findings };
}

/**
 * Scan and throw when the text is blocked. Convenient for a fail-closed seam:
 * wrap untrusted text before it is embedded in a prompt.
 *
 * @throws {InjectionBlockedError} when a `block`-severity finding fires.
 */
export function assertNoInjection(text: string, options: InjectionOptions = {}): InjectionReport {
  const report = detectInjection(text, options);
  if (report.blocked) {
    throw new InjectionBlockedError(report);
  }
  return report;
}

/** Thrown when untrusted text is blocked from entering a prompt. */
export class InjectionBlockedError extends Error {
  readonly report: InjectionReport;
  constructor(report: InjectionReport) {
    const categories = [...new Set(report.findings.map((f) => f.category))].join(', ');
    super(`Prompt injection detected (blocked): ${categories}`);
    this.name = 'InjectionBlockedError';
    this.report = report;
  }
}
