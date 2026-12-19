/** `uas provider`: list providers and explicitly turn them on or off. */
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Command } from '../index.js';
import { providerRows } from '../../../runtime/provider-settings.js';
import { setProviderOn } from '../../../runtime/provider-switches.js';
import { KeychainTokenStore } from '../../../security/token-store.js';

const USAGE = 'uas provider <list | on <id> | off <id>>';

export const providerCommand: Command = {
  name: 'provider',
  description: 'list providers and turn them on or off',
  usage: USAGE,
  async run(args, ctx) {
    const [action = 'list', id] = args.positionals;
    const globalDir = ctx.globalDir ?? join(homedir(), '.uas');
    const store = ctx.tokenStore ?? new KeychainTokenStore();
    const rows = await providerRows(ctx.config, {
      signedIn: async (planId) => (await store.get(planId).catch(() => undefined)) !== undefined,
    });
    if (action === 'list') {
      let group = '';
      for (const row of rows) {
        if (row.group !== group) {
          group = row.group;
          ctx.out(`${group}:`);
        }
        const state = row.enabled ? 'on' : 'off';
        ctx.out(`  ${row.id.padEnd(14)} ${state.padEnd(4)} ${row.way.padEnd(12)} ${row.note ?? row.credential}`);
      }
      return 0;
    }
    if (id === undefined || (action !== 'on' && action !== 'off')) {
      ctx.err(USAGE);
      return 2;
    }
    if (!rows.some((row) => row.id === id)) {
      ctx.err(`Unknown provider "${id}". See: uas provider list`);
      return 2;
    }
    setProviderOn(globalDir, id, action === 'on');
    ctx.out(`${id}: ${action}`);
    return 0;
  },
};
