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
 * ponytail: per-process memory, LRU by insertion; move to shared storage
 * if several server nodes must share one cache.
 */
import type { ChatRequest, ChatResponse } from './providers/interface.js';
import type { InferenceEngine } from '../runtime/agent-loop.js';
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
  readonly expires: number;
}

export class TeamCache {
  private readonly entries = new Map<string, Entry>();
  private readonly ttl: number;
  private readonly max: number;
  private readonly now: () => number;
  hits = 0;
  misses = 0;

  constructor(options: { ttlMs?: number; maxEntries?: number; now?: () => number } = {}) {
    this.ttl = options.ttlMs ?? 3_600_000;
    this.max = options.maxEntries ?? 1000;
    this.now = options.now ?? Date.now;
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
    return sha256(`${tenant}\n${body}`);
  }

  get(ctx: CacheContext, request: ChatRequest): ChatResponse | undefined {
    const e = this.entries.get(this.key(ctx.tenant, request));
    const ok =
      e !== undefined && e.tenant === ctx.tenant && e.expires > this.now() && ROLE_RANK[ctx.role] >= ROLE_RANK[e.role];
    if (ok) this.hits++;
    else this.misses++;
    return ok ? e.response : undefined;
  }

  set(ctx: CacheContext, request: ChatRequest, response: ChatResponse): void {
    const k = this.key(ctx.tenant, request);
    const old = this.entries.get(k);
    // Keep the entry the most members may use: a lower-role entry is not replaced by a higher one.
    if (old && old.expires > this.now() && ROLE_RANK[old.role] < ROLE_RANK[ctx.role]) return;
    this.entries.delete(k);
    this.entries.set(k, { tenant: ctx.tenant, role: ctx.role, response, expires: this.now() + this.ttl });
    if (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value!);
  }

  clear(tenant?: string): void {
    if (tenant === undefined) this.entries.clear();
    else for (const [k, e] of this.entries) if (e.tenant === tenant) this.entries.delete(k);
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
