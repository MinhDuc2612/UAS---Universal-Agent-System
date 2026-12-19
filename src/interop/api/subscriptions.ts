import type { UasConfig } from '../../infrastructure/config/index.js';
import { saveKeyToKeychain } from '../../infrastructure/config/env-file.js';
import { defaultFetch, type FetchFn } from '../../intelligence/providers/http.js';
import {
  disabledReason,
  revokeTokens,
  signIn,
  type SubscriptionAdapter,
} from '../../intelligence/providers/subscription.js';
import { subscriptionPlans } from '../../runtime/factory.js';
import { keyEnvName } from '../../runtime/provider-switches.js';
import { KeychainTokenStore, type TokenStore } from '../../security/token-store.js';
import type { AuditLog } from '../../security/audit-log.js';

export interface SubscriptionStatus {
  readonly state: 'pending' | 'signed-in' | 'signed-out' | 'error';
  readonly userCode?: string;
  readonly verificationUrl?: string;
  readonly expiresAt?: number;
  readonly error?: string;
  /** After sign-out: what the user may still need to do (e.g. cancel a key at the provider). */
  readonly note?: string;
}

interface Pending {
  readonly abort: AbortController;
  readonly prompt: Promise<void>;
  readonly complete: Promise<void>;
  readonly markPrompt: () => void;
}

export class SubscriptionSessionError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

/** Dashboard OAuth operations. Tokens only touch the OS keychain, never API responses. */
export class SubscriptionSessions {
  private readonly pending = new Map<string, Pending>();
  private readonly statuses = new Map<string, SubscriptionStatus>();

  constructor(
    private readonly store: TokenStore = new KeychainTokenStore(),
    private readonly fetch: FetchFn = defaultFetch,
    private readonly audit?: AuditLog,
    /** The global `.env`: a key from sign-in lives in the keychain, so an old copy here is removed (D2). */
    private readonly envPath?: string
  ) {}

  async start(config: UasConfig, id: string): Promise<SubscriptionStatus> {
    const adapter = subscriptionPlans(config).find((entry) => entry.adapter.id === id)?.adapter;
    if (adapter === undefined) throw new SubscriptionSessionError(404, 'Unknown subscription plan');
    const reason = disabledReason(adapter);
    if (reason !== undefined) throw new SubscriptionSessionError(409, adapter.termsNote || reason);
    const current = this.pending.get(id);
    if (current !== undefined) return this.status(id);
    const abort = new AbortController();
    let markPrompt!: () => void;
    const prompt = new Promise<void>((resolve) => (markPrompt = resolve));
    const pending: Pending = {
      abort,
      prompt,
      markPrompt,
      complete: this.run(config, adapter, abort.signal, markPrompt),
    };
    this.pending.set(id, pending);
    this.statuses.set(id, { state: 'pending' });
    await Promise.race([prompt, pending.complete]);
    return this.status(id);
  }

  async signedIn(id: string): Promise<boolean> {
    return (await this.status(id)).state === 'signed-in';
  }

  /** D2: a key saved by hand replaces a sign-in key, so the keychain copy of a key grant goes. */
  async dropKeyCopy(config: UasConfig, id: string): Promise<void> {
    const adapter = subscriptionPlans(config).find((entry) => entry.adapter.id === id)?.adapter;
    if (adapter?.grant === 'key') await this.store.delete(id).catch(() => undefined);
  }

  async status(id: string): Promise<SubscriptionStatus> {
    const current = this.statuses.get(id);
    if (current !== undefined) return current;
    try {
      return { state: (await this.store.get(id)) === undefined ? 'signed-out' : 'signed-in' };
    } catch (err) {
      return { state: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  }

  async logout(config: UasConfig, id: string): Promise<SubscriptionStatus> {
    const pending = this.pending.get(id);
    if (pending !== undefined) {
      pending.abort.abort();
      await pending.complete;
    }
    try {
      const tokens = await this.store.get(id);
      const adapter = subscriptionPlans(config).find((entry) => entry.adapter.id === id)?.adapter;
      if (tokens !== undefined && adapter !== undefined) {
        await revokeTokens(adapter.oauth, tokens, this.fetch).catch(() => {});
      }
      await this.store.delete(id);
      this.audit?.record({ action: 'token.revoke', target: id, outcome: 'ok' });
      this.statuses.set(id, {
        state: 'signed-out',
        ...(adapter?.signOutNote !== undefined ? { note: adapter.signOutNote } : {}),
      });
    } catch (err) {
      this.statuses.set(id, { state: 'error', error: err instanceof Error ? err.message : String(err) });
    }
    return this.status(id);
  }

  async close(): Promise<void> {
    for (const pending of this.pending.values()) pending.abort.abort();
    await Promise.all([...this.pending.values()].map((pending) => pending.complete));
  }

  private run(
    config: UasConfig,
    adapter: SubscriptionAdapter,
    signal: AbortSignal,
    markPrompt: () => void
  ): Promise<void> {
    return (async () => {
      try {
        const tokens = await signIn(adapter, {
          fetch: this.fetch,
          store: this.store,
          signal,
          showCode: ({ userCode, verificationUri, verificationUriComplete, expiresAt }) => {
            this.statuses.set(adapter.id, {
              state: 'pending',
              userCode,
              verificationUrl: verificationUriComplete ?? verificationUri,
              ...(expiresAt !== undefined ? { expiresAt } : {}),
            });
            markPrompt();
          },
          openUrl: (url) => {
            this.statuses.set(adapter.id, { state: 'pending', verificationUrl: url });
            markPrompt();
          },
        });
        if (signal.aborted) return;
        if (adapter.grant === 'key' && this.envPath !== undefined) {
          const name = keyEnvName(config, adapter.id) ?? `UAS_${adapter.id.toUpperCase()}_API_KEY`;
          await saveKeyToKeychain(this.store, adapter.id, tokens.accessToken, this.envPath, name);
        } else await this.store.set(adapter.id, tokens);
        this.audit?.record({ action: 'subscription.signin', target: adapter.id, outcome: 'ok' });
        this.statuses.set(adapter.id, { state: 'signed-in' });
      } catch (err) {
        this.statuses.set(
          adapter.id,
          signal.aborted
            ? { state: 'signed-out' }
            : {
                state: 'error',
                error: err instanceof Error ? err.message : String(err),
              }
        );
      } finally {
        this.pending.delete(adapter.id);
      }
    })();
  }
}
