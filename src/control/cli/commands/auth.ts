/**
 * UAS — `uas auth` command (IN-015): sign in to LLM subscription plans and key-sign-in providers.
 *
 *   uas auth list                                   plans, and why a plan is disabled
 *   uas auth login <id> [--save-to keychain|env]    official sign-in (device code, browser + PKCE, key exchange)
 *   uas auth logout <id>                            revoke at the provider and delete the token (one command)
 *
 * Tokens go to the OS keychain; a key from sign-in may go to ~/.uas/.env instead. Never printed.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { subscriptionPlans } from '../../../runtime/factory.js';
import { keyEnvName, providerKey } from '../../../runtime/provider-switches.js';
import { loadedFromEnvFile, parseEnvFile, writeEnvValue } from '../../../infrastructure/config/env-file.js';
import { disabledReason, revokeTokens, signIn } from '../../../intelligence/providers/subscription.js';
import { defaultFetch } from '../../../intelligence/providers/http.js';
import { KeychainTokenStore, type TokenStore } from '../../../security/token-store.js';
import { flagString, type Command, type ParsedArgs, type CliContext } from '../index.js';

const USAGE = 'uas auth <list | login <id> [--save-to keychain|env] | logout <id>>';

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

/** Spec D2: a key from sign-in goes to the keychain (default) or ~/.uas/.env, never both. */
async function saveSignInKey(
  ctx: CliContext,
  id: string,
  key: string,
  saveTo: string,
  store: TokenStore
): Promise<void> {
  const envPath = join(ctx.globalDir ?? join(homedir(), '.uas'), '.env');
  const name = keyEnvName(ctx.config, id) ?? `UAS_${id.toUpperCase()}_API_KEY`;
  const fromShell = process.env[name] !== undefined && !loadedFromEnvFile.has(name);
  if (saveTo === 'env') {
    writeEnvValue(envPath, name, key);
    await store.delete(id);
    ctx.out(`Signed in. The key is in ${envPath} as ${name}.`);
  } else {
    await store.set(id, { accessToken: key });
    if (existsSync(envPath) && parseEnvFile(readFileSync(envPath, 'utf8')).has(name)) {
      writeEnvValue(envPath, name, undefined);
      ctx.out(`Removed the old ${name} from ${envPath}.`);
    }
    ctx.out('Signed in. The key is in the OS keychain.');
  }
  if (fromShell) ctx.out(`Note: ${name} is set in your shell, and UAS uses that key first.`);
}

export const authCommand: Command = {
  name: 'auth',
  description: 'sign in to LLM plans and key-sign-in providers (OAuth)',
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
    const { adapter } = plan;
    try {
      if (action === 'login') {
        const saveTo = flagString(args, 'save-to') ?? 'keychain';
        if (saveTo !== 'keychain' && !(saveTo === 'env' && adapter.grant === 'key')) {
          ctx.err(
            adapter.grant === 'key'
              ? '--save-to must be "keychain" or "env"'
              : `${adapter.name} keeps its sign-in in the OS keychain only`
          );
          return 2;
        }
        const tokens = await signIn(adapter, {
          store,
          showCode: ({ userCode, verificationUri, verificationUriComplete }) =>
            ctx.out(`Open ${verificationUriComplete ?? verificationUri} and enter the code: ${userCode}`),
          openUrl: async (url) => {
            ctx.out(`Sign in in your browser. If it does not open, go to:\n  ${url}`);
            await (ctx.openUrl ?? openBrowser)(url);
          },
        });
        if (adapter.grant === 'key') {
          await saveSignInKey(ctx, adapter.id, tokens.accessToken, saveTo, store);
          return 0;
        }
        await store.set(adapter.id, tokens);
        ctx.out(`Signed in to ${adapter.name}. The token is in the OS keychain.`);
        return 0;
      }
      const tokens = await store.get(adapter.id);
      if (tokens !== undefined) {
        await revokeTokens(adapter.oauth, tokens, defaultFetch).catch((err: unknown) =>
          ctx.err(`Could not revoke at the provider (${err instanceof Error ? err.message : String(err)}).`)
        );
      }
      await store.delete(adapter.id);
      ctx.out(`Signed out of ${adapter.name}. The sign-in is removed from this machine.`);
      if (adapter.grant === 'key' && providerKey(ctx.config, adapter.id) !== undefined) {
        ctx.out(
          `${keyEnvName(ctx.config, adapter.id) ?? 'The key'} is still set (shell or ~/.uas/.env). UAS uses it until you remove it.`
        );
      }
      if (adapter.signOutNote !== undefined) ctx.out(adapter.signOutNote);
      return 0;
    } catch (err) {
      ctx.err(err instanceof Error ? err.message : String(err));
      return 1;
    }
  },
};
