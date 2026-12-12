/**
 * UAS — AURA trust check (ECC `integrations/aura` parity).
 *
 * Opt-in and read-only: one `GET /check?did=…` to the AURA endpoint, and only
 * when the user runs `uas ecc trust <did>`. No key, no auth, nothing stored.
 * A network or parse failure gives `unknown`, never an exception, so the
 * caller's policy (`trustGate`) decides.
 */
export const AURA_URL = 'https://agent.auraopenprotocol.org';
export const AURA_VERDICTS = ['trusted', 'caution', 'high_risk', 'new', 'unknown'] as const;
export type AuraVerdictKind = (typeof AURA_VERDICTS)[number];
export const AURA_DEFAULT_ALLOW: readonly AuraVerdictKind[] = ['trusted', 'caution'];

export interface AuraVerdict {
  readonly did: string;
  readonly verdict: AuraVerdictKind;
  readonly reason: string;
  /** Composite 0..1; absent when the agent has no history. */
  readonly score?: number;
  /** False only when AURA could not be reached (transport failure). */
  readonly reachable: boolean;
}

export async function auraVerdict(
  did: string,
  options: { readonly baseUrl?: string; readonly fetch?: typeof fetch; readonly timeoutMs?: number } = {}
): Promise<AuraVerdict> {
  if (!did.startsWith('did:')) throw new Error(`Not a DID: "${did}" (it must start with "did:").`);
  const base = options.baseUrl ?? AURA_URL;
  if (!base.startsWith('https://')) throw new Error(`The AURA address must use https: ${base}`);
  const url = `${base.replace(/\/+$/, '')}/check?${new URLSearchParams({ did }).toString()}`;
  const unknown = (reason: string, reachable = true): AuraVerdict => ({ did, verdict: 'unknown', reason, reachable });
  let res: Response;
  try {
    res = await (options.fetch ?? fetch)(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(options.timeoutMs ?? 8000),
    });
  } catch (err) {
    return unknown(`AURA unreachable: ${(err as Error).message}`, false);
  }
  if (!res.ok) return unknown(`AURA returned HTTP ${res.status}`);
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return unknown('AURA returned non-JSON');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    return unknown('AURA returned an unexpected shape');
  const b = body as Record<string, unknown>;
  const verdict = (AURA_VERDICTS as readonly unknown[]).includes(b['verdict'])
    ? (b['verdict'] as AuraVerdictKind)
    : 'unknown';
  return {
    did,
    verdict,
    reason: typeof b['reason'] === 'string' ? b['reason'] : '',
    ...(typeof b['score'] === 'number' ? { score: b['score'] } : {}),
    reachable: true,
  };
}

/**
 * ECC `before_settle`: pass when the verdict is allowed. `failOpen` excuses only
 * an unreachable AURA, never a reachable `unknown` (no evidence is not trust).
 */
export function trustGate(v: AuraVerdict, allow: readonly string[] = AURA_DEFAULT_ALLOW, failOpen = false): boolean {
  return allow.includes(v.verdict) || (failOpen && !v.reachable);
}
