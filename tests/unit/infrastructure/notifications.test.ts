/**
 * UAS — Notifications (IF-004). Job 4 for the local model (see `memory.md`).
 *
 * Audit events → desktop pop-up or webhook. Each channel picks the events it
 * wants by action prefix. A failing channel never stops the others. Only the
 * event's basic fields go out, never its `context`, and secrets are scrubbed.
 * Loopback HTTP and temp dirs only; the desktop channel uses a fake execFile.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { notifyCommand } from '../../../src/control/cli/commands/notify.js';
import { parseArgs, type CliContext } from '../../../src/control/cli/index.js';
import { loadConfig, UasConfigSchema, type UasConfig } from '../../../src/infrastructure/config/index.js';
import {
  DEFAULT_NOTIFY_EVENTS,
  notificationChannels,
  Notifier,
  toNotification,
  type Notification,
  type NotificationChannel,
} from '../../../src/infrastructure/notifications/index.js';
import { createRuntime } from '../../../src/runtime/factory.js';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { AuditLog, type AuditEntry } from '../../../src/security/audit-log.js';
import { mockProvider } from '../runtime/mock-provider.js';

let root: string;
let server: Server | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'uas-notify-'));
});
afterEach(async () => {
  if (server !== undefined) await new Promise((r) => server?.close(r));
  server = undefined;
  rmSync(root, { recursive: true, force: true });
});

const entry = (over: Partial<AuditEntry>): AuditEntry => ({
  seq: 1,
  ts: '2026-12-12T10:00:00.000Z',
  actor: 'agent-1',
  action: 'alert.raised',
  target: 'https://api.example.com',
  outcome: 'high',
  ...over,
});

/** A loopback webhook that keeps every JSON body it gets. */
async function webhook(status = 200): Promise<{ url: string; bodies: unknown[] }> {
  const bodies: unknown[] = [];
  server = createServer((req: IncomingMessage, res) => {
    let data = '';
    req.on('data', (c: Buffer) => (data += c.toString()));
    req.on('end', () => {
      bodies.push({ method: req.method, type: req.headers['content-type'], body: JSON.parse(data) as unknown });
      res.statusCode = status;
      res.end();
    });
  });
  await new Promise<void>((r) => server?.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/hook`, bodies };
}

/** A channel that records what it was sent. */
function recorder(events: readonly string[]): NotificationChannel & { got: Notification[] } {
  const got: Notification[] = [];
  return { type: 'webhook', events, got, send: async (n) => void got.push(n) };
}

describe('IF-004: toNotification', () => {
  it('keeps the basic fields and leaves context out', () => {
    const n = toNotification(entry({ context: { body: 'the whole conversation' } }));
    expect(n).toMatchObject({
      ts: '2026-12-12T10:00:00.000Z',
      action: 'alert.raised',
      actor: 'agent-1',
      target: 'https://api.example.com',
      outcome: 'high',
      title: 'UAS: alert.raised',
    });
    expect(n.message).toContain('agent-1');
    expect(n.message).toContain('https://api.example.com');
    expect(JSON.stringify(n)).not.toContain('the whole conversation');
  });

  it('scrubs secrets from the message and the target', () => {
    const key = 'AKIA' + 'ABCDEFGHIJKLMNOP'; // built at run time so gitleaks does not flag this file
    const n = toNotification(entry({ target: `s3://bucket?key=${key}` }));
    expect(JSON.stringify(n)).not.toContain(key);
  });
});

describe('IF-004: channels', () => {
  it('desktop on macOS: osascript gets title and message as arguments, not inside the script', async () => {
    const calls: { file: string; args: readonly string[] }[] = [];
    const [desktop] = notificationChannels([{ type: 'desktop', events: ['alert.'] }], {
      platform: 'darwin',
      execFileFn: async (file, args) => void calls.push({ file, args }),
    });
    const n = toNotification(entry({ target: '"; do shell script "rm -rf ~" --' }));
    await desktop?.send(n);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.file).toBe('osascript');
    const args = calls[0]?.args ?? [];
    expect(args.slice(-2)).toEqual([n.title, n.message]);
    // The script lines (after each -e) never hold the event text.
    const scripts = args.filter((_, i) => args[i - 1] === '-e');
    expect(scripts.length).toBeGreaterThan(0);
    for (const s of scripts) expect(s).not.toContain('rm -rf');
  });

  it('desktop on Linux uses notify-send', async () => {
    const calls: { file: string; args: readonly string[] }[] = [];
    const [desktop] = notificationChannels([{ type: 'desktop', events: ['alert.'] }], {
      platform: 'linux',
      execFileFn: async (file, args) => void calls.push({ file, args }),
    });
    const n = toNotification(entry({}));
    await desktop?.send(n);
    expect(calls).toEqual([{ file: 'notify-send', args: [n.title, n.message] }]);
  });

  it('desktop on another system fails with a clear message', async () => {
    const [desktop] = notificationChannels([{ type: 'desktop', events: ['alert.'] }], {
      platform: 'win32',
      execFileFn: async () => undefined,
    });
    await expect(desktop?.send(toNotification(entry({})))).rejects.toThrow(/macOS or Linux/);
  });

  it('webhook POSTs the notification as JSON', async () => {
    const hook = await webhook();
    const [channel] = notificationChannels([{ type: 'webhook', url: hook.url, events: ['alert.'] }]);
    const n = toNotification(entry({}));
    await channel?.send(n);
    expect(hook.bodies).toEqual([{ method: 'POST', type: 'application/json', body: n }]);
  });

  it('webhook fails when the server answers an error', async () => {
    const hook = await webhook(500);
    const [channel] = notificationChannels([{ type: 'webhook', url: hook.url, events: ['alert.'] }]);
    await expect(channel?.send(toNotification(entry({})))).rejects.toThrow(/500/);
  });

  it('a webhook channel without url is refused', () => {
    expect(() => notificationChannels([{ type: 'webhook', events: ['alert.'] }])).toThrow(/url/);
  });
});

describe('IF-004: Notifier', () => {
  it('sends each event only to the channels whose prefixes match', async () => {
    const alerts = recorder(['alert.raised']);
    const kill = recorder(['killswitch.']);
    const notifier = new Notifier({ audit: new AuditLog({ dir: join(root, 'audit') }), channels: [alerts, kill] });
    await notifier.notify(entry({ action: 'alert.raised' }));
    await notifier.notify(entry({ action: 'killswitch.engage' }));
    await notifier.notify(entry({ action: 'file.read' }));
    expect(alerts.got.map((n) => n.action)).toEqual(['alert.raised']);
    expect(kill.got.map((n) => n.action)).toEqual(['killswitch.engage']);
  });

  it('a failing channel never stops the others', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const broken: NotificationChannel = {
      type: 'webhook',
      events: ['alert.'],
      send: () => Promise.reject(new Error('down')),
    };
    const good = recorder(['alert.']);
    const notifier = new Notifier({ audit: new AuditLog({ dir: join(root, 'audit') }), channels: [broken, good] });
    await expect(notifier.notify(entry({}))).resolves.toBeUndefined();
    expect(good.got).toHaveLength(1);
    expect(stderr.mock.calls.join('')).toContain('down');
    stderr.mockRestore();
  });

  it('watch() follows the audit log until stopped', async () => {
    const audit = new AuditLog({ dir: join(root, 'audit') });
    const channel = recorder(['alert.']);
    const stop = new Notifier({ audit, channels: [channel] }).watch();
    audit.record({ actor: 'a', action: 'alert.raised', target: 't', outcome: 'high' });
    await vi.waitFor(() => expect(channel.got).toHaveLength(1));
    stop();
    audit.record({ actor: 'a', action: 'alert.raised', target: 't', outcome: 'high' });
    await new Promise((r) => setTimeout(r, 20));
    expect(channel.got).toHaveLength(1);
  });
});

describe('IF-004: config', () => {
  it('has no channels by default', () => {
    expect(UasConfigSchema.parse({}).notifications).toEqual({ channels: [] });
  });

  it('fills in the default events', () => {
    const cfg = UasConfigSchema.parse({ notifications: { channels: [{ type: 'desktop' }] } });
    expect(cfg.notifications.channels[0]?.events).toEqual([...DEFAULT_NOTIFY_EVENTS]);
  });

  it('refuses a plain-http webhook to another host', () => {
    const r = UasConfigSchema.safeParse({
      notifications: { channels: [{ type: 'webhook', url: 'http://example.com/hook' }] },
    });
    expect(r.success).toBe(false);
  });
});

describe('IF-004: runtime wiring', () => {
  it('an audit event of the runtime reaches the configured webhook', async () => {
    const hook = await webhook();
    const runtime = createRuntime({
      provider: mockProvider({ responses: [] }),
      cwd: root,
      storage: createStorage({ backend: 'memory' }),
      config: loadConfig({
        cwd: root,
        globalDir: join(root, 'no-global'),
        env: {},
        session: {
          homeDir: join(root, 'home'),
          notifications: { channels: [{ type: 'webhook', url: hook.url, events: ['killswitch.'] }] },
        } as Partial<UasConfig>,
      }),
      audit: new AuditLog({ dir: join(root, 'audit') }),
    });
    try {
      runtime.audit.record({ actor: 'admin', action: 'killswitch.engage', target: 'all', outcome: 'ok' });
      await vi.waitFor(() => expect(hook.bodies).toHaveLength(1));
      expect(hook.bodies[0]).toMatchObject({ body: { action: 'killswitch.engage', actor: 'admin' } });
    } finally {
      runtime.close();
    }
  });
});

describe('IF-004: uas notify test', () => {
  function ctxFor(config: UasConfig, out: string[], err: string[]): CliContext {
    return { cwd: root, config, out: (l) => out.push(l), err: (l) => err.push(l) };
  }

  it('says so and exits 2 when no channel is set up', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const config = loadConfig({ cwd: root, globalDir: join(root, 'no-global'), env: {} });
    const code = await notifyCommand.run(parseArgs(['test']), ctxFor(config, out, err));
    expect(code).toBe(2);
    expect(err.join('\n')).toMatch(/No notification channels/);
  });

  it('sends one test notification to every channel and reports each', async () => {
    const hook = await webhook();
    const config = loadConfig({
      cwd: root,
      globalDir: join(root, 'no-global'),
      env: {},
      session: {
        notifications: { channels: [{ type: 'webhook', url: hook.url, events: ['alert.'] }] },
      } as Partial<UasConfig>,
    });
    const out: string[] = [];
    const err: string[] = [];
    const code = await notifyCommand.run(parseArgs(['test']), ctxFor(config, out, err));
    expect(code).toBe(0);
    expect(hook.bodies).toHaveLength(1);
    expect(hook.bodies[0]).toMatchObject({ body: { action: 'notify.test' } });
    expect(out.join('\n')).toMatch(/webhook: ok/);
  });

  it('exits 1 when a channel fails', async () => {
    const hook = await webhook(500);
    const config = loadConfig({
      cwd: root,
      globalDir: join(root, 'no-global'),
      env: {},
      session: {
        notifications: { channels: [{ type: 'webhook', url: hook.url, events: ['alert.'] }] },
      } as Partial<UasConfig>,
    });
    const out: string[] = [];
    const err: string[] = [];
    const code = await notifyCommand.run(parseArgs(['test']), ctxFor(config, out, err));
    expect(code).toBe(1);
    expect(out.join('\n')).toMatch(/webhook: failed/);
  });
});
