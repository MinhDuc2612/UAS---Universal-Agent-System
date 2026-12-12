/**
 * UAS — Notifications (IF-004).
 *
 * Audit events (SG-012) become desktop pop-ups or webhook POSTs. Each channel
 * picks the events it wants by action prefix (`events`). A failing channel
 * never stops the others. Only the entry's basic fields go out — never its
 * `context` (it can hold conversation text) — and they are secret-scrubbed.
 */
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import type { AuditEntry, AuditLog } from '../../security/audit-log.js';
import { scrubSecrets } from '../observability/scrub.js';

/** The audit action prefixes a channel wants by default. */
export const DEFAULT_NOTIFY_EVENTS = ['alert.raised', 'killswitch.', 'spending.breach'] as const;

/** One notification: the entry's basic fields, never its `context`. */
export interface Notification {
  readonly ts: string;
  readonly action: string;
  readonly actor: string;
  readonly target: string;
  readonly outcome: string;
  readonly title: string;
  readonly message: string;
}

/** Turn an audit entry into a notification, secret-scrubbed. */
export function toNotification(entry: AuditEntry): Notification {
  const actor = entry.actor ?? 'unknown';
  const action = entry.action;
  const target = entry.target ?? '';
  const outcome = entry.outcome ?? '';
  const n: Notification = {
    ts: entry.ts,
    action,
    actor,
    target,
    outcome,
    title: `UAS: ${action}`,
    message: `${actor} ${action} ${target} (${outcome})`,
  };
  // `context` is deliberately left out: it can hold conversation text.
  return scrubSecrets(n) as Notification;
}

export interface NotificationChannelConfig {
  readonly type: 'desktop' | 'webhook';
  readonly url?: string | undefined;
  readonly events: readonly string[];
}

export interface NotificationChannel {
  readonly type: 'desktop' | 'webhook';
  readonly events: readonly string[];
  send(n: Notification): Promise<void>;
}

interface NotificationDeps {
  readonly fetchFn?: typeof fetch;
  readonly execFileFn?: (file: string, args: readonly string[]) => Promise<unknown>;
  readonly platform?: NodeJS.Platform;
}

/** Build channels from config `notifications.channels`. Never uses a shell. */
export function notificationChannels(
  configs: readonly NotificationChannelConfig[],
  deps: NotificationDeps = {}
): NotificationChannel[] {
  const fetchFn = deps.fetchFn ?? fetch;
  const execFileFn = deps.execFileFn ?? promisify(execFile);
  const platform = deps.platform ?? process.platform;
  return configs.map((c): NotificationChannel => {
    if (c.type === 'webhook') {
      const url = c.url;
      if (url === undefined) throw new Error('notifications: a webhook channel needs "url"');
      return {
        type: 'webhook',
        events: c.events,
        async send(n) {
          const res = await fetchFn(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(n),
          });
          if (!res.ok) throw new Error(`webhook answered ${res.status}`);
        },
      };
    }
    return {
      type: 'desktop',
      events: c.events,
      async send(n) {
        if (platform === 'darwin') {
          // The event text goes only in the last two arguments, never inside a
          // script line (else a target like `"; do shell script "…"` runs code).
          await execFileFn('osascript', [
            '-e',
            'on run argv',
            '-e',
            'display notification (item 2 of argv) with title (item 1 of argv)',
            '-e',
            'end run',
            n.title,
            n.message,
          ]);
        } else if (platform === 'linux') {
          await execFileFn('notify-send', [n.title, n.message]);
        } else {
          throw new Error('desktop notifications need macOS or Linux');
        }
      },
    };
  });
}

/** Deliver audit entries to the channels that want them. Never writes to the audit log (loop). */
export class Notifier {
  private readonly audit: AuditLog;
  private readonly channels: readonly NotificationChannel[];

  constructor(options: { audit: AuditLog; channels: readonly NotificationChannel[] }) {
    this.audit = options.audit;
    this.channels = options.channels;
  }

  /** Send one entry to every channel whose `events` match its action. Never rejects. */
  async notify(entry: AuditEntry): Promise<void> {
    const n = toNotification(entry);
    const targets = this.channels.filter((c) => c.events.some((p) => entry.action.startsWith(p)));
    await Promise.all(
      targets.map(async (c) => {
        try {
          await c.send(n);
        } catch (err) {
          process.stderr.write(
            `UAS: notification channel failed: ${err instanceof Error ? err.message : String(err)}\n`
          );
        }
      })
    );
  }

  /** Follow the audit log. Returns a function that stops it. */
  watch(): () => void {
    return this.audit.subscribe((e) => void this.notify(e));
  }
}
