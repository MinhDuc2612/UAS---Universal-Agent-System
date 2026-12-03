/**
 * UAS — Data residency enforcement (IN-017).
 *
 * Data stays on the machine, or on endpoints the user explicitly chooses. There
 * are no mandatory cloud services.
 *
 * This module enforces the **destination** half of residency:
 *
 * - **Local** destinations (the machine itself: loopback `localhost` /
 *   `127.0.0.1` / `::1`, and `file://`) are always allowed — no data leaves the
 *   machine, so no configuration is required. This is what keeps offline and
 *   local-model operation (e.g. a local Ollama server) working with zero setup.
 *
 * - **Remote** destinations (anything that would send data off the machine) are
 *   allowed **only** if the user has explicitly chosen that endpoint. With no
 *   endpoints configured, **no** remote call is permitted (fail closed).
 *
 * Every decision is recorded in the SG-012 audit log (when an `AuditLog` is
 * supplied): an allowed call is a `network.call`; a blocked remote call is a
 * `policy.violation`. The matched destination (origin) is recorded — never the
 * payload.
 *
 * Compose with SG-011 DLP for the **content** half: run
 * `DlpFilter.checkOutbound` on the request body before the call, and wrap the
 * provider `fetch` with `residencyFetch` here for the destination. Together
 * they guarantee that no sensitive data leaves the machine for an unchosen
 * endpoint.
 */
import type { AuditLog } from './audit-log.js';

/** The outcome of a residency check. */
export interface ResidencyDecision {
  readonly allowed: boolean;
  /** True when the destination is on the machine (loopback / file). */
  readonly local: boolean;
  /** The canonical origin of the destination (e.g. `https://api.anthropic.com`). */
  readonly origin: string;
  /** Why the decision was made (for errors + audit). */
  readonly reason: string;
}

export interface ResidencyGuardOptions {
  /**
   * The endpoints the user has explicitly chosen. Remote calls are only
   * permitted to these (matched by origin). Defaults to none (no remote calls
   * allowed).
   */
  readonly allowedEndpoints?: readonly string[];
  /** When provided, decisions are recorded to the SG-012 audit log. */
  readonly audit?: AuditLog;
  /** The actor recorded on audit entries, when known. */
  readonly actor?: string;
}

/** Parse a URL into its origin (`protocol://host:port`), or `undefined` if it is not a URL. */
export function urlOrigin(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

/**
 * Whether a destination is *local* — i.e. data stays on the machine. Loopback
 * hosts and `file://` URLs are local.
 */
export function isLocalDestination(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol === 'file:') return true;
    // IPv6 loopback is parsed with brackets (`[::1]`); strip them for comparison.
    const h = u.hostname.replace(/^\[|\]$/g, '');
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0.0.0.0' || h.endsWith('.localhost');
  } catch {
    return false;
  }
}

/**
 * Extract the user-chosen remote endpoints from a provider config map (the
 * `providers` section of the UAS config). Each provider's `baseUrl` (when a
 * non-empty string) is a user-chosen endpoint.
 */
export function endpointsFromProviders(providers: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const value of Object.values(providers)) {
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const baseUrl = (value as Record<string, unknown>).baseUrl;
      if (typeof baseUrl === 'string' && baseUrl.length > 0) out.push(baseUrl);
    }
  }
  return out;
}

/**
 * Data residency guard (IN-017). Fail closed: a remote destination is allowed
 * only when the user explicitly chose it; local destinations are always allowed.
 */
export class ResidencyGuard {
  private readonly allowedOrigins: ReadonlySet<string>;
  private readonly audit: AuditLog | undefined;
  private readonly actor: string | undefined;

  constructor(options: ResidencyGuardOptions = {}) {
    this.allowedOrigins = new Set(
      (options.allowedEndpoints ?? []).map(urlOrigin).filter((o): o is string => o !== undefined)
    );
    this.audit = options.audit;
    this.actor = options.actor;
  }

  /** The user-chosen remote endpoints (normalized to origins). */
  get allowedEndpoints(): readonly string[] {
    return [...this.allowedOrigins];
  }

  /**
   * Decide whether a destination is permitted, and record the decision in the
   * audit log (when configured). Local destinations are always allowed; remote
   * destinations are allowed only when the user chose them.
   */
  checkOutbound(url: string, info: { readonly actor?: string } = {}): ResidencyDecision {
    const origin = urlOrigin(url) ?? url;
    const local = isLocalDestination(url);

    let allowed: boolean;
    let reason: string;
    if (local) {
      allowed = true;
      reason = 'local destination (data stays on the machine)';
    } else if (this.allowedOrigins.has(origin)) {
      allowed = true;
      reason = 'user-chosen endpoint';
    } else {
      allowed = false;
      reason = `destination ${origin} is not a user-chosen endpoint (data residency: no data leaves the machine without an explicit endpoint)`;
    }

    const actor = info.actor ?? this.actor;
    if (allowed) {
      this.audit?.recordAction('network.call', {
        ...(actor !== undefined ? { actor } : {}),
        target: origin,
        outcome: 'allowed',
        context: { local },
      });
    } else {
      this.audit?.recordAction('policy.violation', {
        ...(actor !== undefined ? { actor } : {}),
        target: origin,
        outcome: 'blocked',
        context: { reason, local: false },
      });
    }

    return { allowed, local, origin, reason };
  }
}

/**
 * Structural fetch type (matches the provider `FetchFn`) so this module stays
 * self-contained (no cross-domain import). A provider `FetchFn` is assignable
 * here, and the returned wrapper is assignable back to a provider `FetchFn`.
 */
export type ResidencyFetchFn = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }
) => Promise<Response>;

/**
 * Wrap a provider `fetch` so every outbound call is residency-checked first. A
 * blocked call rejects with a `ProviderError`-shaped value (so the adapter's
 * existing `toProviderErrorFromUnknown` handles it) and the inner fetch is
 * never invoked.
 */
export function residencyFetch(guard: ResidencyGuard, inner: ResidencyFetchFn): ResidencyFetchFn {
  return async (url, init) => {
    const decision = guard.checkOutbound(url);
    if (!decision.allowed) {
      throw { code: 'unknown', message: decision.reason, retryable: false };
    }
    return inner(url, init);
  };
}
