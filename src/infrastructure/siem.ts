/**
 * UAS — SIEM / security-log export (IF-013, absorbs SG-022).
 *
 * Every audit entry (SG-012) becomes a security event with timestamp, actor,
 * action, target, outcome, and severity, and is sent to each configured target
 * whose `events` (action prefixes, e.g. ["dlp.", "killswitch."]) match. Formats:
 * JSON lines, CEF (ArcSight), or Syslog RFC 5424. Transports: file, UDP, TCP
 * (newline framed), HTTP POST. A failed export raises an alert (SG-015) — at
 * most one per target per minute, so a dead collector cannot flood the alerts.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { createSocket } from 'node:dgram';
import { hostname } from 'node:os';
import { connect, type Socket } from 'node:net';
import { dirname } from 'node:path';
import type { AuditEntry, AuditLog } from '../security/audit-log.js';
import type { AlertCenter } from '../security/alerts.js';

export type Severity = 'low' | 'medium' | 'high' | 'critical';

export interface SecurityEvent {
  readonly timestamp: string;
  readonly actor: string;
  readonly action: string;
  readonly target: string;
  readonly outcome: string;
  readonly severity: Severity;
  readonly context?: Record<string, unknown>;
}

export interface SiemTarget {
  readonly format: 'json' | 'cef' | 'syslog';
  readonly transport: 'file' | 'udp' | 'tcp' | 'http';
  readonly path?: string | undefined;
  readonly host?: string | undefined;
  readonly port?: number | undefined;
  readonly url?: string | undefined;
  /** Action prefixes to export. Absent = every event. */
  readonly events?: readonly string[] | undefined;
}

const CRITICAL = ['killswitch.engage', 'alert.raised'];
const HIGH = ['policy.violation', 'classification.block', 'killswitch.', 'access.denied', 'secret.access'];
const MEDIUM = ['role.change', 'apikey.', 'secret.', 'policy.', 'user.', 'approval.', 'classification.change', 'login'];
const BAD_OUTCOMES = new Set(['denied', 'blocked', 'failed', 'block', 'high', 'critical']);

/** The severity of an audit entry (actions first, then a bad outcome lifts it to high). */
export function severityOf(entry: AuditEntry): Severity {
  const a = entry.action;
  if (CRITICAL.some((p) => a.startsWith(p))) return 'critical';
  if (HIGH.some((p) => a.startsWith(p))) return 'high';
  if (entry.context?.['blocked'] === true || BAD_OUTCOMES.has(entry.outcome ?? '')) return 'high';
  if (MEDIUM.some((p) => a.startsWith(p))) return 'medium';
  return 'low';
}

export function toSecurityEvent(entry: AuditEntry): SecurityEvent {
  return {
    timestamp: entry.ts,
    actor: entry.actor ?? 'system',
    action: entry.action,
    target: entry.target ?? '',
    outcome: entry.outcome ?? 'ok',
    severity: severityOf(entry),
    ...(entry.context !== undefined ? { context: entry.context } : {}),
  };
}

const CEF_SEVERITY: Record<Severity, number> = { low: 2, medium: 5, high: 8, critical: 10 };
const SYSLOG_SEVERITY: Record<Severity, number> = { low: 6, medium: 5, high: 3, critical: 2 };
/** Facility 10 = security/authorization (authpriv). */
const SYSLOG_FACILITY = 10;

const cefHeader = (s: string): string =>
  s
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/[\r\n]/g, ' ');
const cefValue = (s: string): string => s.replace(/\\/g, '\\\\').replace(/=/g, '\\=').replace(/\r?\n/g, '\\n');

export function formatEvent(event: SecurityEvent, format: SiemTarget['format'], version = '0.1.0'): string {
  if (format === 'json') return JSON.stringify(event);
  if (format === 'cef') {
    const ext = [
      `rt=${Date.parse(event.timestamp)}`,
      `suser=${cefValue(event.actor)}`,
      `act=${cefValue(event.action)}`,
      `outcome=${cefValue(event.outcome)}`,
      `cs1Label=target cs1=${cefValue(event.target)}`,
      ...(event.context !== undefined ? [`msg=${cefValue(JSON.stringify(event.context))}`] : []),
    ].join(' ');
    return `CEF:0|UAS|UAS|${cefHeader(version)}|${cefHeader(event.action)}|${cefHeader(event.action)}|${CEF_SEVERITY[event.severity]}|${ext}`;
  }
  // RFC 5424: <PRI>VERSION TIMESTAMP HOSTNAME APP-NAME PROCID MSGID SD MSG
  const pri = SYSLOG_FACILITY * 8 + SYSLOG_SEVERITY[event.severity];
  const msgid = event.action.replace(/[^\x21-\x7e]/g, '_').slice(0, 32) || '-';
  return `<${pri}>1 ${event.timestamp} ${hostname() || '-'} uas ${process.pid} ${msgid} - ${JSON.stringify(event)}`;
}

type Send = ((line: string) => Promise<void>) & { close?: () => void };

function transportFor(target: SiemTarget, fetchFn: typeof fetch): Send {
  switch (target.transport) {
    case 'file': {
      const path = target.path;
      if (path === undefined) throw new Error('siem: a file target needs "path"');
      return async (line) => {
        mkdirSync(dirname(path), { recursive: true });
        appendFileSync(path, `${line}\n`, { mode: 0o600 });
      };
    }
    case 'udp': {
      const { host = '127.0.0.1', port = 514 } = target;
      return (line) =>
        new Promise((resolve, reject) => {
          const socket = createSocket(host.includes(':') ? 'udp6' : 'udp4');
          socket.send(Buffer.from(line), port, host, (err) => {
            socket.close();
            if (err) reject(err);
            else resolve();
          });
        });
    }
    case 'tcp': {
      // One connection, kept open and reused; opened again after the collector drops it.
      const { host = '127.0.0.1', port = 514 } = target;
      let open: Promise<Socket> | undefined;
      const socket = (): Promise<Socket> =>
        (open ??= new Promise<Socket>((resolve, reject) => {
          const s = connect({ host, port }, () => {
            s.setTimeout(0);
            resolve(s);
          });
          s.setTimeout(5000, () => s.destroy(new Error('siem tcp timeout')));
          s.on('error', reject);
          s.on('close', () => (open = undefined));
          s.unref(); // an idle export connection does not keep the process alive
        }));
      const write = async (line: string): Promise<void> => {
        const s = await socket();
        await new Promise<void>((resolve, reject) => s.write(`${line}\n`, (err) => (err ? reject(err) : resolve())));
      };
      const send = (async (line) => {
        try {
          await write(line);
        } catch {
          open = undefined; // the kept connection broke: one new connection, one retry
          await write(line);
        }
      }) as Send;
      send.close = () => void open?.then((s) => s.end()).catch(() => undefined);
      return send;
    }
    case 'http': {
      const url = target.url;
      if (url === undefined) throw new Error('siem: an http target needs "url"');
      return async (line) => {
        const res = await fetchFn(url, {
          method: 'POST',
          headers: { 'content-type': target.format === 'json' ? 'application/json' : 'text/plain' },
          body: line,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      };
    }
  }
}

const describe = (t: SiemTarget): string =>
  t.path ?? t.url ?? `${t.transport}://${t.host ?? '127.0.0.1'}:${t.port ?? 514}`;

export class SiemExporter {
  private readonly targets: { target: SiemTarget; send: Send; lastAlert: number }[];
  private readonly alerts: AlertCenter | undefined;
  private readonly version: string;

  constructor(options: {
    targets: readonly SiemTarget[];
    alerts?: AlertCenter;
    fetch?: typeof fetch;
    version?: string;
  }) {
    const f = options.fetch ?? fetch;
    this.targets = options.targets.map((target) => ({ target, send: transportFor(target, f), lastAlert: 0 }));
    this.alerts = options.alerts;
    this.version = options.version ?? '0.1.0';
  }

  /** Export every new audit entry. Returns a function that stops it (and closes connections). */
  watch(audit: AuditLog): () => void {
    const stop = audit.subscribe((entry) => void this.export(entry));
    return () => {
      stop();
      this.close();
    };
  }

  /** Close kept connections (TCP). */
  close(): void {
    for (const t of this.targets) t.send.close?.();
  }

  /** Send one entry to every target that wants it. Resolves when all sends settle. */
  async export(entry: AuditEntry): Promise<void> {
    const event = toSecurityEvent(entry);
    await Promise.all(
      this.targets.map(async (t) => {
        const events = t.target.events;
        if (events !== undefined && !events.some((p) => entry.action.startsWith(p))) return;
        try {
          await t.send(formatEvent(event, t.target.format, this.version));
        } catch (err) {
          const now = Date.now();
          if (now - t.lastAlert < 60_000) return;
          t.lastAlert = now;
          await this.alerts?.raise({
            ts: new Date(now).toISOString(),
            kind: 'export-failure',
            severity: 'high',
            actor: 'system',
            dataType: 'security events',
            destination: describe(t.target),
            policy: 'SIEM export (IF-013)',
            message: `SIEM export to ${describe(t.target)} failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      })
    );
  }
}
