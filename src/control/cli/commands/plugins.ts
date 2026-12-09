/**
 * UAS — `uas plugins` command (IP-011).
 *
 * Lists every plugin found in `<homeDir>/plugins` and `plugins.dirs`, loads
 * the enabled ones, and shows what each added or why it failed. A plugin is
 * enabled by adding its id to `plugins.enabled` in ~/.uas/config.json.
 */
import { runtimeFor } from '../index.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';

export const pluginsCommand: Command = {
  name: 'plugins',
  description: 'list plugins and load the enabled ones',
  usage: 'uas plugins',
  async run(_args: ParsedArgs, ctx: CliContext): Promise<number> {
    const { runtime, close } = runtimeFor(ctx);
    try {
      const plugins = await runtime.plugins.load();
      if (plugins.length === 0) {
        ctx.out('No plugins found. Put a plugin folder (with uas-plugin.json) in ~/.uas/plugins.');
        return 0;
      }
      for (const p of plugins) {
        const version = p.manifest?.version ?? '?';
        const added =
          p.state === 'loaded'
            ? ` — ${p.capabilities.length} capabilities, ${p.hooks} hooks, ${p.providers.length} providers`
            : '';
        ctx.out(`${p.id}@${version}  ${p.state}${added}`);
        if (p.error !== undefined) ctx.out(`  error: ${p.error}`);
      }
      if (plugins.some((p) => p.state === 'disabled')) {
        ctx.out('Enable one: add its id to "plugins": { "enabled": [...] } in ~/.uas/config.json');
      }
      return plugins.some((p) => p.state === 'failed') ? 1 : 0;
    } finally {
      if (close) runtime.close();
    }
  },
};
