/**
 * UAS — `uas auth` command (IN-015): sign in to LLM subscription plans.
 *
 *   uas auth list            plans, and why a plan is disabled
 *   uas auth login <id>      official OAuth sign-in (device code or browser + PKCE)
 *   uas auth logout <id>     revoke at the provider and delete the token (one command)
 *
 * Tokens go to the OS keychain only; this command never prints them.
 */
import { spawn } from 'node:child_process';
import { subscriptionPlans } from '../../../runtime/factory.js';
import { disabledReason, revokeTokens, signIn } from '../../../intelligence/providers/subscription.js';
import { defaultFetch } from '../../../intelligence/providers/http.js';
import { KeychainTokenStore } from '../../../security/token-store.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';

const USAGE = 'uas auth <list | login <id> | logout <id>>';

/** Best effort: open the sign-in page in the default browser (no shell). */
function openBrowser(url: string): void {
  const [cmd, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
        : ['xdg-open', [url]];
  spawn(cmd as string, args as string[], { stdio: 'ignore', detached: true })
    .on('error', () => undefined)
    .unref();
}

export const authCommand: Command = {
  name: 'auth',
  description: 'sign in to LLM subscription plans (OAuth)',
  usage: USAGE,
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const [action = 'list', id] = args.positionals;
    const plans = subscriptionPlans(ctx.config);
    const store = ctx.tokenStore ?? new KeychainTokenStore();

    if (action === 'list') {
      for (const { adapter } of plans) {
        const reason = disabledReason(adapter);
        const signedIn = reason === undefined && (await store.get(adapter.id).catch(() => undefined)) !== undefined;
        ctx.out(`${adapter.id.padEnd(12)} ${adapter.name}: ${reason ?? (signedIn ? 'signed in' : 'not signed in')}`);
      }
      return 0;
    }

    const plan = plans.find((p) => p.adapter.id === id);
    if (id === undefined || plan === undefined || (action !== 'login' && action !== 'logout')) {
      ctx.err(id !== undefined && plan === undefined ? `Unknown plan "${id}". See: uas auth list` : USAGE);
      return 2;
    }
    try {
      if (action === 'login') {
        const tokens = await signIn(plan.adapter, {
          store,
          showCode: ({ userCode, verificationUri, verificationUriComplete }) =>
            ctx.out(`Open ${verificationUriComplete ?? verificationUri} and enter the code: ${userCode}`),
          openUrl: (url) => {
            ctx.out(`Sign in in your browser. If it does not open, go to:\n  ${url}`);
            openBrowser(url);
          },
        });
        await store.set(plan.adapter.id, tokens);
        ctx.out(`Signed in to ${plan.adapter.name}. The token is in the OS keychain.`);
        return 0;
      }
      const tokens = await store.get(plan.adapter.id);
      if (tokens !== undefined) {
        await revokeTokens(plan.adapter.oauth, tokens, defaultFetch).catch((err: unknown) =>
          ctx.err(`Could not revoke at the provider (${err instanceof Error ? err.message : String(err)}).`)
        );
      }
      await store.delete(plan.adapter.id);
      ctx.out(`Signed out of ${plan.adapter.name}. The token is removed from this machine.`);
      return 0;
    } catch (err) {
      ctx.err(err instanceof Error ? err.message : String(err));
      return 1;
    }
  },
};
