/**
 * UAS — Permission-aware team caching (IN-018).
 *
 * Model responses are shared across the members of one tenant (org). Every
 * entry carries the permission context it was made in: the tenant and the
 * role of the caller. A hit is served only to a caller of the same tenant
 * whose role is the same or higher, so a response made with admin-level
 * context never reaches a viewer, and nothing crosses tenants (the tenant
 * is part of the key as well as checked). Sampled requests (temperature > 0)
 * are not cached.
 *
 * Entries live in the runtime's storage (`team-cache/<key>`), so they survive
 * a restart and are shared by every process that uses the same database.
 */
import type { ChatRequest, ChatResponse } from './providers/interface.js';
import type { InferenceEngine } from '../runtime/agent-loop.js';
import { createStorage, type StorageBackend } from '../runtime/storage/index.js';
import { ROLE_RANK, type Role } from '../security/identity.js';
import { sha256 } from '../security/signature.js';

export interface CacheContext {
  readonly tenant: string;
  readonly role: Role;
}

interface Entry {
  readonly tenant: string;
  readonly role: Role;
  readonly response: ChatResponse;
  readonly at: number;
  readonly expires: number;
}

const PREFIX = 'team-cache/';

export class TeamCache {
  private readonly store: StorageBackend;
  private readonly ttl: number;
  private readonly max: number;
  private readonly now: () => number;
  hits = 0;
  misses = 0;

  constructor(options: { ttlMs?: number; maxEntries?: number; now?: () => number; storage?: StorageBackend } = {}) {
    this.ttl = options.ttlMs ?? 3_600_000;
    this.max = options.maxEntries ?? 1000;
    this.now = options.now ?? Date.now;
    this.store = options.storage ?? createStorage({ backend: 'memory' });
  }

  static cacheable(request: ChatRequest): boolean {
    return request.temperature === undefined || request.temperature === 0;
  }

  private key(tenant: string, request: ChatRequest): string {
    // signal + requestId differ per call and say nothing about the answer.
    // Top level only: a tool input may have its own "signal" key that must count.
    const body = JSON.stringify(request, function (this: unknown, k: string, v: unknown) {
      return this === request && (k === 'signal' || k === 'requestId') ? undefined : v;
    });
    return PREFIX + sha256(`${tenant}\n${body}`);
  }

  get(ctx: CacheContext, request: ChatRequest): ChatResponse | undefined {
    const e = this.store.get<Entry>(this.key(ctx.tenant, request));
    const ok =
      e !== undefined && e.tenant === ctx.tenant && e.expires > this.now() && ROLE_RANK[ctx.role] >= ROLE_RANK[e.role];
    if (ok) this.hits++;
    else this.misses++;
    return ok ? e.response : undefined;
  }

  set(ctx: CacheContext, request: ChatRequest, response: ChatResponse): void {
    const k = this.key(ctx.tenant, request);
    const old = this.store.get<Entry>(k);
    const now = this.now();
    // Keep the entry the most members may use: a lower-role entry is not replaced by a higher one.
    if (old && old.expires > now && ROLE_RANK[old.role] < ROLE_RANK[ctx.role]) return;
    this.store.set(k, { tenant: ctx.tenant, role: ctx.role, response, at: now, expires: now + this.ttl });
    const keys = this.store.keys(PREFIX);
    if (keys.length > this.max) this.evict(keys, now);
  }

  /** Over the cap: drop expired entries, then the oldest, down to 90 % of the cap. */
  private evict(keys: string[], now: number): void {
    const live: [string, number][] = [];
    for (const k of keys) {
      const e = this.store.get<Entry>(k);
      if (e === undefined || e.expires <= now) this.store.delete(k);
      else live.push([k, e.at]);
    }
    live.sort((a, b) => a[1] - b[1]);
    for (const [k] of live.slice(0, Math.max(0, live.length - Math.floor(this.max * 0.9)))) this.store.delete(k);
  }

  clear(tenant?: string): void {
    for (const k of this.store.keys(PREFIX)) {
      if (tenant === undefined || this.store.get<Entry>(k)?.tenant === tenant) this.store.delete(k);
    }
  }
}

/** Serve cached responses when the caller's context allows; store fresh ones. */
export function withTeamCache(
  engine: InferenceEngine,
  cache: TeamCache,
  context: () => CacheContext | undefined
): InferenceEngine {
  return {
    async chat(request) {
      const ctx = context();
      if (ctx === undefined || !TeamCache.cacheable(request)) return engine.chat(request);
      const hit = cache.get(ctx, request);
      if (hit !== undefined) return hit;
      const response = await engine.chat(request);
      if (response.stopReason !== 'error') cache.set(ctx, request, response);
      return response;
    },
  };
}
