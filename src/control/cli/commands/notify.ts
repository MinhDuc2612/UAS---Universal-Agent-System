/**
 * UAS — `uas notify` command (IF-004).
 *
 *   uas notify test
 *
 * Sends one test notification to every configured channel and reports each.
 * No runtime: it only needs the config.
 */
import { notificationChannels, toNotification } from '../../../infrastructure/notifications/index.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';

const USAGE = 'uas notify test';

export const notifyCommand: Command = {
  name: 'notify',
  description: 'notifications: send a test to every configured channel',
  usage: USAGE,
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const [action] = args.positionals;
    if (action !== 'test') {
      ctx.err(`usage: ${this.usage}`);
      return 2;
    }
    const configs = ctx.config.notifications.channels;
    if (configs.length === 0) {
      ctx.err(
        'No notification channels. Add "notifications": {"channels": [{"type": "desktop"}]} to ~/.uas/config.json.'
      );
      return 2;
    }
    const channels = notificationChannels(configs);
    const n = toNotification({
      seq: 0,
      ts: new Date().toISOString(),
      actor: 'uas',
      action: 'notify.test',
      target: 'this computer',
      outcome: 'ok',
    });
    let allOk = true;
    for (const c of channels) {
      try {
        await c.send(n);
        ctx.out(`${c.type}: ok`);
      } catch (err) {
        allOk = false;
        ctx.out(`${c.type}: failed (${err instanceof Error ? err.message : String(err)})`);
      }
    }
    return allOk ? 0 : 1;
  },
};
