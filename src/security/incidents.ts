/**
 * UAS — Incident log (IF-010, SG-009).
 *
 * An incident is computed from the audit log (SG-012), never stored apart:
 *   - every `alert.raised` (SG-015) and `killswitch.engage` (SG-016) opens one;
 *     more alerts of the same kind by the same actor join the open incident
 *     (a flood of blocks is one incident, not a thousand);
 *   - `incident.open` (a person reports one) always opens a new one;
 *   - `incident.resolve` closes one, with a note.
 * So incidents keep the audit log's retention, SIEM export and evidence
 * reports, and work over logs written before this existed.
 */
import type { AlertSeverity } from './alerts.js';
import type { AuditEntry } from './audit-log.js';

export const INCIDENT_SEVERITIES: readonly AlertSeverity[] = ['medium', 'high', 'critical'];

export interface Incident {
  /** `inc-<seq of the entry that opened it>`. */
  readonly id: string;
  readonly title: string;
  /** The highest severity of its events. */
  readonly severity: AlertSeverity;
  readonly status: 'open' | 'resolved';
  readonly openedAt: string;
  readonly openedBy: string;
  /** The audit entries that opened it or joined it. */
  readonly events: readonly AuditEntry[];
  readonly resolvedAt?: string;
  readonly resolvedBy?: string;
  readonly resolution?: string;
}

const asSeverity = (v: unknown): AlertSeverity =>
  INCIDENT_SEVERITIES.includes(v as AlertSeverity) ? (v as AlertSeverity) : 'medium';

/** What an entry opens: the key that later entries join on, a title, a severity. */
function opener(e: AuditEntry): { key: string; title: string; severity: AlertSeverity } | undefined {
  const who = e.actor ?? 'unknown';
  switch (e.action) {
    case 'alert.raised': {
      const kind = typeof e.context?.kind === 'string' ? e.context.kind : 'alert';
      return {
        key: `alert:${kind}:${who}`,
        title: `${kind} by ${who} to ${e.target ?? '?'}`,
        severity: asSeverity(e.outcome),
      };
    }
    case 'killswitch.engage': {
      const reason = typeof e.context?.reason === 'string' ? `: ${e.context.reason}` : '';
      return { key: 'killswitch', title: `Kill switch engaged by ${who}${reason}`, severity: 'critical' };
    }
    case 'incident.open':
      return {
        key: `manual:${e.seq}:${e.ts}`,
        title: typeof e.context?.title === 'string' ? e.context.title : 'incident',
        severity: asSeverity(e.context?.severity),
      };
    default:
      return undefined;
  }
}

type Mutable = { -readonly [K in keyof Incident]: Incident[K] } & { events: AuditEntry[]; key: string };
const RANK: Record<AlertSeverity, number> = { medium: 1, high: 2, critical: 3 };

/** All incidents in the log, oldest first. */
export function incidents(entries: readonly AuditEntry[]): Incident[] {
  const byId = new Map<string, Mutable>();
  const openByKey = new Map<string, Mutable>();
  for (const e of entries) {
    const o = opener(e);
    if (o !== undefined) {
      const open = openByKey.get(o.key);
      if (open !== undefined) {
        open.events.push(e);
        if (RANK[o.severity] > RANK[open.severity]) open.severity = o.severity;
        continue;
      }
      // The audit seq is per process: two writers can repeat one.
      let id = `inc-${e.seq}`;
      for (let n = 2; byId.has(id); n++) id = `inc-${e.seq}-${n}`;
      const inc: Mutable = {
        id,
        key: o.key,
        title: o.title,
        severity: o.severity,
        status: 'open',
        openedAt: e.ts,
        openedBy: e.actor ?? 'unknown',
        events: [e],
      };
      byId.set(id, inc);
      openByKey.set(o.key, inc);
    } else if (e.action === 'incident.resolve' && e.target !== undefined) {
      const inc = byId.get(e.target);
      if (inc === undefined || inc.status !== 'open') continue;
      inc.status = 'resolved';
      inc.resolvedAt = e.ts;
      inc.resolvedBy = e.actor ?? 'unknown';
      if (typeof e.context?.note === 'string') inc.resolution = e.context.note;
      openByKey.delete(inc.key);
    }
  }
  return [...byId.values()].map(({ key: _key, ...inc }) => inc);
}
