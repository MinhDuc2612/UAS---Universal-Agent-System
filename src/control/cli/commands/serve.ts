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
import { flagBool, flagString, runtimeFor } from '../index.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';
import type { ApiServerOptions } from '../../../interop/api/server.js';
import { buildProviderRouter, createRuntime, resolveHomeDir, type UasRuntime } from '../../../runtime/factory.js';
import { pullOrgPolicy } from '../../../security/org-policy.js';
import { applyRetention } from '../../../security/compliance.js';
import { IdentityStore, type Workspace } from '../../../security/identity.js';
import { OidcClient } from '../../../security/oidc.js';
import { SamlSso } from '../../../security/saml.js';
import { TenantEngines } from '../../../infrastructure/tenant-engines.js';

/**
 * IF-011 server mode: multi-user identity (SG-006) + RBAC (SG-018) + SSO, and
 * one runtime per shared workspace project (same storage, audit, and approvals
 * as the main runtime, so sessions and the audit trail stay in one place).
 */
/**
 * SG-017: with `orgPolicy.url` set, pull the org policy now and every 15 min,
 * so a published update reaches this instance without a restart. The policy
 * running server applies it at once (runtime.reloadPolicy).
 */
function keepOrgPolicyFresh(runtime: UasRuntime, ctx: CliContext): () => void {
  const { url, publicKey } = ctx.config.orgPolicy;
  if (url === undefined || publicKey === undefined) return () => undefined;
  const pull = (): void =>
    void pullOrgPolicy(url, {
      homeDir: resolveHomeDir(ctx.config),
      publicKey,
      audit: runtime.audit,
      actor: 'org-policy-sync',
      ...(process.env.UAS_ORG_TOKEN ? { token: process.env.UAS_ORG_TOKEN } : {}),
    })
      .then((r) => {
        if (!r.installed) return;
        runtime.reloadPolicy();
        ctx.out(`Org policy v${r.version} installed and applied.`);
      })
      .catch((err: unknown) => ctx.err(`Org policy pull failed: ${err instanceof Error ? err.message : String(err)}`));
  pull();
  const timer = setInterval(pull, 15 * 60_000).unref();
  return () => clearInterval(timer);
}

export function serverModeOptions(
  runtime: UasRuntime,
  ctx: CliContext,
  approvals: ApprovalQueue
): Pick<ApiServerOptions, 'identity' | 'oidc' | 'saml' | 'engines' | 'workspaceRuntime'> {
  const identity = new IdentityStore({ storage: runtime.storage, audit: runtime.audit });
  if (identity.orgs().length === 0) {
    ctx.err('Server mode: no users yet. Create the first admin: uas admin init --org <name> --admin <your name>');
  }
  const oidcConfig = ctx.config.server.oidc;
  const orgId = ctx.config.server.orgId ?? identity.orgs()[0]?.id;
  const samlConfig = ctx.config.server.saml;
  let oidc: ApiServerOptions['oidc'];
  let saml: ApiServerOptions['saml'];
  if (oidcConfig !== undefined || samlConfig !== undefined) {
    if (orgId === undefined) {
      ctx.err('SSO is configured but no org exists yet: SSO stays off until `uas admin init` runs.');
    } else {
      const secret = process.env.UAS_OIDC_CLIENT_SECRET;
      if (oidcConfig !== undefined) {
        oidc = { orgId, client: new OidcClient({ ...oidcConfig, ...(secret ? { clientSecret: secret } : {}) }) };
      }
      if (samlConfig !== undefined) saml = { orgId, sso: new SamlSso(samlConfig) };
    }
  }
  const engines = new TenantEngines(
    (ctx.config.server.engines ?? []).filter((e) => {
      const known = identity.org(e.orgId) !== undefined;
      if (!known) ctx.err(`server.engines: no org "${e.orgId}"; its engine is not started.`);
      return known;
    }),
    { audit: runtime.audit, log: (line) => ctx.err(line) }
  );
  const perWorkspace = new Map<string, UasRuntime>();
  const workspaceRuntime = (ws: Workspace): UasRuntime => {
    const dir = ws.projectDir!;
    let rt = perWorkspace.get(dir);
    if (rt === undefined) {
      rt = createRuntime({
        provider: buildProviderRouter(ctx.config, runtime.audit),
        cwd: dir,
        config: ctx.config,
        storage: runtime.storage,
        audit: runtime.audit,
        approver: approvals.approver,
      });
      perWorkspace.set(dir, rt);
    }
    return rt;
  };
  return {
    identity,
    engines,
    workspaceRuntime,
    ...(oidc !== undefined ? { oidc } : {}),
    ...(saml !== undefined ? { saml } : {}),
  };
}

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
  usage:
    'uas serve [--port 8787] [--host 127.0.0.1] [--static <dir>] [--server]   (key: $UAS_API_KEY or a new random one; --server = multi-user mode: users, roles, SSO)',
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

    const serverMode: Partial<ApiServerOptions> = flagBool(args, 'server')
      ? serverModeOptions(runtime, ctx, approvals)
      : {};
    const server = new UasApiServer({
      runtime,
      host,
      port,
      apiKey,
      approvals,
      ...serverMode,
      ...(effectiveStaticDir !== undefined ? { staticDir: effectiveStaticDir } : {}),
    });
    try {
      const bound = await server.listen();
      serverMode.engines?.start();
      const base = `http://${host}:${bound}`;
      ctx.out(`UAS API:        ${base}/api/v1   (header: Authorization: Bearer <key>)`);
      ctx.out(`UAS health:     ${base}/health`);
      if (effectiveStaticDir !== undefined) ctx.out(`UAS dashboard:  ${base}/#token=${apiKey}`);
      if (!process.env.UAS_API_KEY) ctx.out('Key is new each start; set UAS_API_KEY to keep one.');
      ctx.out('Press Ctrl+C to stop.');
      const stopPull = keepOrgPolicyFresh(runtime, ctx);
      // SG-007: enforce retention at start and once a day.
      const purge = (): void => void applyRetention(ctx.config.retention, runtime);
      purge();
      const retention = setInterval(purge, 86_400_000).unref();

      // Run until SIGINT/SIGTERM.
      await new Promise<void>((r) => {
        const stop = (): void => r();
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
      stopPull();
      clearInterval(retention);
      return 0;
    } finally {
      await server.close();
      await serverMode.engines?.close();
      if (close) runtime.close();
    }
  },
};
