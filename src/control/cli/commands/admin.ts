/**
 * UAS — `uas admin` (SG-006/SG-018 users, roles, keys) and `uas secrets` (SG-005).
 *
 *   uas admin init --org <name> --admin <name> [--email <e>]   first org + admin + API key
 *   uas admin users
 *   uas admin add-user <name> [--role developer] [--email <e>] [--service]
 *   uas admin set-role <userId> <role>
 *   uas admin disable <userId> | enable <userId>
 *   uas admin add-key <userId> [--expires <ISO>]     key printed once
 *   uas admin revoke-key <keyId>
 *
 *   uas secrets list
 *   uas secrets set <name> [--scope user] [--expires <ISO>]   value from stdin (never argv)
 *   uas secrets get <name> [--scope <scope>]
 *   uas secrets rotate <name>                                  new value from stdin
 *   uas secrets delete <name> | purge | due [--days 90]
 *   uas secrets export --out <file> | import <file>           passphrase: $UAS_SECRETS_PASSPHRASE
 *
 * Both act on this machine's UAS home (the same storage `uas serve --server` uses).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { IdentityError, IdentityStore, isRole } from '../../../security/identity.js';
import { SecretStore, SecretsError, loadMasterKey } from '../../../security/secrets.js';
import { KeychainTokenStore } from '../../../security/token-store.js';
import { resolveHomeDir } from '../../../runtime/factory.js';
import { flagBool, flagString, runtimeFor } from '../index.js';
import type { CliContext, Command, ParsedArgs } from '../index.js';

const ADMIN_USAGE =
  'uas admin <init --org <name> --admin <name> | users | add-user <name> [--role r] [--service] | set-role <userId> <role> | disable <userId> | enable <userId> | add-key <userId> [--expires ISO] | revoke-key <keyId>>';

export const adminCommand: Command = {
  name: 'admin',
  description: 'server users, roles, and API keys',
  usage: ADMIN_USAGE,
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const [action = 'users', a, b] = args.positionals;
    const { runtime, close } = runtimeFor(ctx);
    const identity = new IdentityStore({ storage: runtime.storage, audit: runtime.audit });
    const actor = 'cli';
    try {
      switch (action) {
        case 'init': {
          const orgName = flagString(args, 'org');
          const adminName = flagString(args, 'admin');
          if (orgName === undefined || adminName === undefined) {
            ctx.err('uas admin init --org <name> --admin <name> [--email <e>]');
            return 2;
          }
          if (identity.orgs().length > 0) {
            ctx.err('Already initialized. Add users with: uas admin add-user <name> --role admin');
            return 1;
          }
          const org = identity.createOrg(orgName, actor);
          const email = flagString(args, 'email');
          const admin = identity.createUser(
            { name: adminName, role: 'admin', orgId: org.id, ...(email !== undefined ? { email } : {}) },
            actor
          );
          const { key } = identity.createApiKey(admin.id, {}, actor);
          ctx.out(`org   ${org.id}  ${org.name}`);
          ctx.out(`admin ${admin.id}  ${admin.name}`);
          ctx.out(`API key (shown once, store it now): ${key}`);
          return 0;
        }
        case 'users':
          for (const u of identity.users()) {
            ctx.out(`${u.id}  ${u.role.padEnd(15)} ${u.kind.padEnd(7)} ${u.disabled ? 'disabled ' : ''}${u.name}`);
          }
          return 0;
        case 'add-user': {
          const orgId = identity.orgs()[0]?.id;
          if (a === undefined || orgId === undefined) {
            ctx.err(orgId === undefined ? 'Run uas admin init first' : ADMIN_USAGE);
            return 2;
          }
          const role = flagString(args, 'role') ?? 'developer';
          if (!isRole(role)) throw new IdentityError(`Bad role "${role}"`);
          const email = flagString(args, 'email');
          const user = flagBool(args, 'service')
            ? identity.createServiceAccount(a, orgId, actor)
            : identity.createUser({ name: a, role, orgId, ...(email !== undefined ? { email } : {}) }, actor);
          ctx.out(`${user.id}  ${user.role}  ${user.name}`);
          return 0;
        }
        case 'set-role':
          if (a === undefined || b === undefined || !isRole(b)) {
            ctx.err('uas admin set-role <userId> <viewer|developer|admin|service-account>');
            return 2;
          }
          ctx.out(`${identity.setRole(a, b, actor).id} is now ${b}`);
          return 0;
        case 'disable':
        case 'enable':
          if (a === undefined) {
            ctx.err(ADMIN_USAGE);
            return 2;
          }
          identity.setDisabled(a, action === 'disable', actor);
          ctx.out(`${a} ${action}d`);
          return 0;
        case 'add-key': {
          if (a === undefined) {
            ctx.err('uas admin add-key <userId> [--expires ISO]');
            return 2;
          }
          const expiresAt = flagString(args, 'expires');
          const { id, key } = identity.createApiKey(a, expiresAt !== undefined ? { expiresAt } : {}, actor);
          ctx.out(`key ${id}: ${key}`);
          ctx.out('Shown once: store it now.');
          return 0;
        }
        case 'revoke-key':
          if (a === undefined || !identity.revokeApiKey(a, actor)) {
            ctx.err(a === undefined ? ADMIN_USAGE : `No key "${a}"`);
            return a === undefined ? 2 : 1;
          }
          ctx.out(`revoked ${a}`);
          return 0;
        default:
          ctx.err(ADMIN_USAGE);
          return 2;
      }
    } catch (err) {
      if (err instanceof IdentityError) {
        ctx.err(err.message);
        return 1;
      }
      throw err;
    } finally {
      if (close) runtime.close();
    }
  },
};

/** Read all of stdin (secret values never go on the command line, where `ps` shows them). */
async function readAll(input: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of input) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  return Buffer.concat(chunks)
    .toString('utf8')
    .replace(/\r?\n$/, '');
}

const SECRETS_USAGE =
  'uas secrets <list | set <name> [--scope s] [--expires ISO] | get <name> [--scope s] | rotate <name> | delete <name> | purge | due [--days 90] | export --out <file> | import <file>>   (values from stdin; passphrase $UAS_SECRETS_PASSPHRASE)';

/** The secrets store under the UAS home, with the master key from env / keychain / key file. */
export async function openSecretStore(
  ctx: CliContext,
  audit?: import('../../../security/audit-log.js').AuditLog
): Promise<SecretStore> {
  const home = resolveHomeDir(ctx.config);
  const key = await loadMasterKey({ homeDir: home, keychain: ctx.tokenStore ?? new KeychainTokenStore() });
  return new SecretStore({
    path: join(home, 'secrets.json'),
    key,
    actor: 'cli',
    ...(audit !== undefined ? { audit } : {}),
  });
}

export const secretsCommand: Command = {
  name: 'secrets',
  description: 'encrypted credentials: set, get, rotate, expire, export',
  usage: SECRETS_USAGE,
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const [action = 'list', name] = args.positionals;
    const input = ctx.stdio?.input ?? process.stdin;
    const store = await openSecretStore(ctx, ctx.runtime?.audit);
    const passphrase = process.env.UAS_SECRETS_PASSPHRASE ?? '';
    try {
      switch (action) {
        case 'list':
          for (const s of store.list()) {
            ctx.out(
              `${s.name.padEnd(30)} ${s.scope.padEnd(24)} v${s.version}  updated ${s.updatedAt}${s.expiresAt ? `  expires ${s.expiresAt}` : ''}`
            );
          }
          return 0;
        case 'set':
        case 'rotate': {
          if (name === undefined) break;
          const value = await readAll(input);
          if (value === '') {
            ctx.err('No value on stdin. Example: printf %s "$TOKEN" | uas secrets set NAME');
            return 2;
          }
          const scope = flagString(args, 'scope');
          const expiresAt = flagString(args, 'expires');
          const info =
            action === 'rotate'
              ? store.rotate(name, value)
              : store.set(name, value, {
                  ...(scope !== undefined ? { scope } : {}),
                  ...(expiresAt !== undefined ? { expiresAt } : {}),
                });
          ctx.out(`${info.name} v${info.version} (${info.scope})`);
          return 0;
        }
        case 'get': {
          if (name === undefined) break;
          const value = store.get(name, { scopes: [flagString(args, 'scope') ?? 'user'] });
          if (value === undefined) {
            ctx.err(`No secret "${name}" (or it expired)`);
            return 1;
          }
          ctx.out(value);
          return 0;
        }
        case 'delete':
          if (name === undefined) break;
          ctx.out(store.delete(name) ? `deleted ${name}` : `no secret "${name}"`);
          return 0;
        case 'purge':
          ctx.out(`purged ${store.purgeExpired().length} expired secret(s)`);
          return 0;
        case 'due':
          for (const n of store.dueForRotation(Number(flagString(args, 'days') ?? 90))) ctx.out(n);
          return 0;
        case 'export': {
          const out = flagString(args, 'out');
          if (out === undefined) break;
          writeFileSync(out, store.exportBundle(passphrase), { mode: 0o600 });
          ctx.out(`exported to ${out} (encrypted with $UAS_SECRETS_PASSPHRASE)`);
          return 0;
        }
        case 'import':
          if (name === undefined) break;
          ctx.out(`imported ${store.importBundle(readFileSync(name, 'utf8'), passphrase)} secret(s)`);
          return 0;
      }
      ctx.err(SECRETS_USAGE);
      return 2;
    } catch (err) {
      if (err instanceof SecretsError) {
        ctx.err(err.message);
        return 1;
      }
      throw err;
    }
  },
};
