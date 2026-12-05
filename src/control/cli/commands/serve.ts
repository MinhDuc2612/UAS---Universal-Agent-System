/**
 * UAS — `uas serve` command (CC-002, M10).
 *
 * Start the native API server (IP-004) and serve the built dashboard
 * (`dashboard/dist`) from the same origin, so the dashboard can use relative
 * URLs with no CORS. Binds localhost by default (local-first). Runs until
 * SIGINT/SIGTERM.
 *
 *   uas serve [--port 8787] [--host 127.0.0.1] [--static <dir>]
 *
 * Every API call needs `Authorization: Bearer <key>`. The key is
 * `$UAS_API_KEY`, or a new random one per start; the printed dashboard link
 * carries it (`/#token=<key>`) so another local user or a web page cannot
 * drive the agent.
 *
 * The dashboard is NOT required for runtime operation — `uas run` works without
 * it. This command simply hosts the API + the static dashboard together.
 */
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { ApprovalQueue } from '../../../interop/api/approvals.js';
import { UasApiServer } from '../../../interop/api/server.js';
import { flagString, runtimeFor } from '../index.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';

/** Default dashboard static dir: `<repo>/dashboard/dist` (resolved from this compiled file). */
function defaultStaticDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // <repo>/dist/src/control/cli/commands → 5 up = <repo>
  const repoRoot = resolve(here, '..', '..', '..', '..', '..');
  return join(repoRoot, 'dashboard', 'dist');
}

export const serveCommand: Command = {
  name: 'serve',
  description: 'serve the UAS API + dashboard (localhost)',
  usage: 'uas serve [--port 8787] [--host 127.0.0.1] [--static <dir>]   (key: $UAS_API_KEY or a new random one)',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const host = flagString(args, 'host') ?? '127.0.0.1';
    const portFlag = flagString(args, 'port') ?? '8787';
    const port = Number(portFlag);
    if (portFlag.trim() === '' || !Number.isInteger(port) || port < 0 || port > 65535) {
      ctx.err(`Invalid --port "${portFlag}": use a whole number from 0 to 65535.`);
      return 2;
    }
    const apiKey = process.env.UAS_API_KEY || randomBytes(24).toString('base64url');
    // Tool calls that need approval wait for the dashboard (none in 10 min = deny).
    const approvals = new ApprovalQueue();
    const { runtime, close } = runtimeFor(ctx, approvals.approver);
    const staticDir = flagString(args, 'static') ?? defaultStaticDir();

    let effectiveStaticDir: string | undefined;
    if (existsSync(staticDir)) {
      effectiveStaticDir = staticDir;
    } else {
      ctx.err(`dashboard build not found at ${staticDir} — serving API only (run: npm run build in dashboard/)`);
    }

    const server = new UasApiServer({
      runtime,
      host,
      port,
      apiKey,
      approvals,
      ...(effectiveStaticDir !== undefined ? { staticDir: effectiveStaticDir } : {}),
    });
    try {
      const bound = await server.listen();
      const base = `http://${host}:${bound}`;
      ctx.out(`UAS API:        ${base}/api/v1   (header: Authorization: Bearer <key>)`);
      ctx.out(`UAS health:     ${base}/health`);
      if (effectiveStaticDir !== undefined) ctx.out(`UAS dashboard:  ${base}/#token=${apiKey}`);
      if (!process.env.UAS_API_KEY) ctx.out('Key is new each start; set UAS_API_KEY to keep one.');
      ctx.out('Press Ctrl+C to stop.');

      // Run until SIGINT/SIGTERM.
      await new Promise<void>((r) => {
        const stop = (): void => r();
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
      return 0;
    } finally {
      await server.close();
      if (close) runtime.close();
    }
  },
};
