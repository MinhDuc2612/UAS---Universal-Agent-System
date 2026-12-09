/**
 * UAS — Security alerts (SG-015).
 *
 * Watches the audit log (SG-012) and raises an alert the moment an agent tries
 * to send data a policy forbids:
 *   - DLP block (SG-011)                 `dlp.decision` with blocked: true
 *   - data residency (IN-017)            `policy.violation` on a remote endpoint
 *   - file classification (SG-013)       `classification.block`
 * Other parts raise alerts directly (SIEM export failures, IF-013).
 *
 * Each alert names actor, data type, destination, and the policy violated; it
 * is recorded in the audit log (`alert.raised`) and sent to every configured
 * channel: stderr, a JSONL file, or a webhook. A failing channel never stops
 * the others.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AuditEntry, AuditLog } from './audit-log.js';

export type AlertSeverity = 'medium' | 'high' | 'critical';

export interface Alert {
  readonly ts: string;
  readonly kind: 'unauthorized-transmission' | 'export-failure' | string;
  readonly severity: AlertSeverity;
  readonly actor: string;
  /** What kind of data (DLP categories, classified files, ...). */
  readonly dataType: string;
  readonly destination: string;
  readonly policy: string;
  readonly message: string;
}

export type AlertChannel = (alert: Alert) => void | Promise<void>;

export interface AlertChannelConfig {
  readonly type: 'stderr' | 'file' | 'webhook';
  readonly path?: string | undefined;
  readonly url?: string | undefined;
}

/** Build channels from config `alerts.channels`. `defaultFile` = `<cwd>/.uas/alerts.jsonl`. */
export function alertChannels(
  configs: readonly AlertChannelConfig[],
  defaultFile: string,
  fetchFn: typeof fetch = fetch
): AlertChannel[] {
  return configs.map((c): AlertChannel => {
    if (c.type === 'file') {
      const path = c.path ?? defaultFile;
      return (alert) => {
        mkdirSync(dirname(path), { recursive: true });
        appendFileSync(path, `${JSON.stringify(alert)}\n`, { mode: 0o600 });
      };
    }
    if (c.type === 'webhook') {
      const url = c.url;
      if (url === undefined) throw new Error('alerts: a webhook channel needs "url"');
      return async (alert) => {
        const res = await fetchFn(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(alert),
        });
        if (!res.ok) throw new Error(`webhook answered ${res.status}`);
      };
    }
    return (alert) => {
      process.stderr.write(`UAS ALERT [${alert.severity}] ${alert.message}\n`);
    };
  });
}

/** Turn an audit entry into an alert, or undefined when it is not a forbidden transmission. */
export function transmissionAlert(entry: AuditEntry): Alert | undefined {
  const ctx = (entry.context ?? {}) as Record<string, unknown>;
  const actor = entry.actor ?? 'unknown';
  const destination = entry.target ?? 'unknown';
  let dataType: string;
  let policy: string;
  if (entry.action === 'dlp.decision' && ctx['blocked'] === true) {
    dataType = ((ctx['categories'] as string[] | undefined) ?? []).join(', ') || 'sensitive data';
    policy = 'DLP (SG-011)';
  } else if (entry.action === 'policy.violation' && ctx['local'] === false) {
    dataType = 'model request';
    policy = 'data residency (IN-017)';
  } else if (entry.action === 'classification.block') {
    dataType = `classified files: ${((ctx['files'] as string[] | undefined) ?? []).join(', ')}`;
    policy = 'file classification (SG-013)';
  } else {
    return undefined;
  }
  return {
    ts: entry.ts,
    kind: 'unauthorized-transmission',
    severity: 'high',
    actor,
    dataType,
    destination,
    policy,
    message: `${actor} tried to send ${dataType} to ${destination}; blocked by ${policy}`,
  };
}

export class AlertCenter {
  private readonly audit: AuditLog;
  private readonly channels: readonly AlertChannel[];

  constructor(options: { audit: AuditLog; channels: readonly AlertChannel[] }) {
    this.audit = options.audit;
    this.channels = options.channels;
  }

  /** Start watching the audit log. Returns a function that stops it. */
  watch(): () => void {
    return this.audit.subscribe((entry) => {
      const alert = transmissionAlert(entry);
      if (alert !== undefined) void this.raise(alert);
    });
  }

  /** Record and deliver one alert. */
  async raise(alert: Alert): Promise<void> {
    this.audit.record({
      actor: alert.actor,
      action: 'alert.raised',
      target: alert.destination,
      outcome: alert.severity,
      context: { kind: alert.kind, dataType: alert.dataType, policy: alert.policy },
    });
    await Promise.all(
      this.channels.map(async (send) => {
        try {
          await send(alert);
        } catch (err) {
          // The audit entry above still holds the alert.
          process.stderr.write(`UAS: alert channel failed: ${err instanceof Error ? err.message : String(err)}\n`);
        }
      })
    );
  }
}
