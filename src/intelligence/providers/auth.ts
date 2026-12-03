/**
 * UAS — Universal provider auth interface (IN-014).
 *
 * One pluggable auth contract that every provider adapter sources its
 * credentials from. P0 delivers the interface + the API-key method only;
 * the seam is designed so P1 subscription sign-in adapters (IN-015:
 * OAuth / device-code) plug in with **no core changes** — a new
 * `ProviderAuth` implementation is all that is needed.
 *
 * Design notes:
 * - `headers()` is synchronous and pure for P0 (API keys are static).
 *   Subscription adapters that must refresh an expired token can be added
 *   later by extending the contract (e.g. an async `authenticate()`)
 *   without changing how providers consume auth today.
 * - Auth material is only ever passed into request headers — never logged,
 *   never written to memory/traces/config (SG-011/SG-012 boundary).
 * - API keys remain the default method; local-first providers (Ollama) use
 *   `NoAuth` and are unaffected offline.
 */

/** The class of credential an auth implementation provides. */
export type AuthKind = 'apiKey' | 'subscription' | 'none';

/**
 * Pluggable provider auth (IN-014).
 *
 * Implementations produce the request headers that carry the credential.
 * Providers merge these into their base headers; they do not inspect or
 * interpret the values.
 */
export interface ProviderAuth {
  /** Discriminator: which credential class this is. */
  readonly kind: AuthKind;
  /**
   * Headers carrying the credential (e.g. `x-api-key`, `authorization`).
   * Must not include content-type or other non-auth headers.
   */
  headers(): Record<string, string>;
}

/**
 * API-key auth (IN-014, P0 default method).
 *
 * Supports the two common wire formats:
 * - a custom header (e.g. Anthropic's `x-api-key`), and
 * - the `Authorization: Bearer <key>` format (e.g. OpenAI).
 */
export class ApiKeyAuth implements ProviderAuth {
  readonly kind: AuthKind = 'apiKey';
  private readonly key: string;
  private readonly headerName: string;
  private readonly prefix: string;

  /**
   * @param key the API key (from config/secrets). Never logged.
   * @param headerName the header to send. Defaults to `authorization`
   *   with a `Bearer ` prefix (OpenAI-style). Pass e.g. `x-api-key`
   *   (Anthropic-style) for a raw-value header.
   */
  constructor(key: string, headerName = 'authorization') {
    this.key = key;
    this.headerName = headerName.toLowerCase();
    // Bearer only for the conventional authorization header; custom headers
    // (x-api-key, etc.) carry the raw key.
    this.prefix = this.headerName === 'authorization' ? 'Bearer ' : '';
  }

  headers(): Record<string, string> {
    return { [this.headerName]: `${this.prefix}${this.key}` };
  }
}

/**
 * No-auth (local-first providers such as Ollama). Present so every provider
 * speaks the same auth contract; contributes no headers.
 */
export class NoAuth implements ProviderAuth {
  readonly kind: AuthKind = 'none';
  headers(): Record<string, string> {
    return {};
  }
}

/**
 * Convenience: build the default auth for a provider from an optional API
 * key. Returns `NoAuth` when no key is given (local-first default).
 */
export function apiKeyAuth(key: string | undefined, headerName?: string): ProviderAuth {
  if (key === undefined || key.length === 0) return new NoAuth();
  return new ApiKeyAuth(key, headerName);
}
