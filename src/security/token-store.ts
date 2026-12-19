/**
 * UAS — Subscription token store (IN-015, SG-005 subscription tokens).
 *
 * Sign-in tokens live only in the OS keychain: macOS `security`, Linux
 * `secret-tool` (libsecret). The secret goes to the tool on stdin, never in
 * argv (other local users can read argv with `ps`). Tokens are never written
 * to config, memory, traces or logs. On a platform without a keychain the
 * store refuses; it never falls back to a plain file.
 */
import { spawn } from 'node:child_process';

export interface TokenSet {
  readonly accessToken: string;
  readonly refreshToken?: string;
  /** Epoch milliseconds. Unknown → treated as not expiring. */
  readonly expiresAt?: number;
  /** The client id the provider issued (dynamic registration). Refresh and revoke use it. */
  readonly clientId?: string;
}

export interface TokenStore {
  get(id: string): Promise<TokenSet | undefined>;
  set(id: string, tokens: TokenSet): Promise<void>;
  delete(id: string): Promise<void>;
}

/** Process-memory store (tests, or a session that must not persist). */
export class MemoryTokenStore implements TokenStore {
  private readonly tokens = new Map<string, TokenSet>();
  get(id: string): Promise<TokenSet | undefined> {
    return Promise.resolve(this.tokens.get(id));
  }
  set(id: string, tokens: TokenSet): Promise<void> {
    this.tokens.set(id, tokens);
    return Promise.resolve();
  }
  delete(id: string): Promise<void> {
    this.tokens.delete(id);
    return Promise.resolve();
  }
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  stdin?: string
) => Promise<{ code: number; stdout: string }>;

const runCommand: CommandRunner = (command, args, stdin) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'ignore'] });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, stdout }));
    child.stdin.end(stdin ?? '');
  });

const SERVICE = 'uas-subscription';

function account(id: string): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) throw new Error(`Bad subscription id "${id}"`);
  return id;
}

// base64 keeps the secret free of spaces and quotes for `security -i`.
const encode = (tokens: TokenSet): string => Buffer.from(JSON.stringify(tokens), 'utf8').toString('base64');
function decode(text: string): TokenSet | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(text, 'base64').toString('utf8')) as Partial<TokenSet>;
    return typeof parsed.accessToken === 'string' ? (parsed as TokenSet) : undefined;
  } catch {
    return undefined;
  }
}

/** The OS keychain (macOS Keychain, Linux Secret Service). */
export class KeychainTokenStore implements TokenStore {
  constructor(
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly run: CommandRunner = runCommand
  ) {}

  async get(id: string): Promise<TokenSet | undefined> {
    const out = await this.call(
      ['find-generic-password', '-s', SERVICE, '-a', account(id), '-w'],
      ['lookup', 'service', SERVICE, 'account', account(id)]
    );
    return out.code === 0 ? decode(out.stdout.trim()) : undefined;
  }

  async set(id: string, tokens: TokenSet): Promise<void> {
    const secret = encode(tokens);
    const out = await this.call(
      ['-i'],
      ['store', '--label', `UAS ${id}`, 'service', SERVICE, 'account', account(id)],
      this.platform === 'darwin' ? `add-generic-password -U -s ${SERVICE} -a ${account(id)} -w ${secret}\n` : secret
    );
    if (out.code !== 0) throw new Error(`Could not save the "${id}" sign-in in the OS keychain`);
  }

  async delete(id: string): Promise<void> {
    await this.call(
      ['delete-generic-password', '-s', SERVICE, '-a', account(id)],
      ['clear', 'service', SERVICE, 'account', account(id)]
    );
  }

  private call(macArgs: string[], linuxArgs: string[], stdin?: string): Promise<{ code: number; stdout: string }> {
    if (this.platform === 'darwin') return this.run('security', macArgs, stdin);
    if (this.platform === 'linux') return this.run('secret-tool', linuxArgs, stdin);
    return Promise.reject(
      new Error(`No supported OS keychain on ${this.platform}: subscription sign-in is not available here`)
    );
  }
}
