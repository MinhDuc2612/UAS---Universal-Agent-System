/**
 * UAS — Shared GPU/model servers with tenant isolation (IF-014).
 *
 * A tenant is an org. Tenants share one model server, but:
 * - models: each tenant sees and runs only its own models plus models an
 *   admin marked `shared`; another tenant's model id is "not found";
 * - data: each tenant has its own folder; paths cannot leave it;
 * - limits: VRAM + memory of the tenant's loaded models, its storage, and
 *   its concurrent requests are capped per tenant. Over the cap = refused.
 * Every refusal and change is audited (tenant.*).
 *
 * VRAM/memory: the declared size admits a model; after each call the engine's
 * real reading (Ollama `/api/ps`) replaces a smaller declared size, and a tenant
 * then over its cap is refused and the model unloaded. This is accounting on a
 * shared engine, not hardware partitioning: for hard isolation run one engine
 * per tenant (`endpoint`), or use GPU partitioning (MIG).
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import type { StorageBackend } from '../runtime/storage/index.js';
import type { AuditLog } from '../security/audit-log.js';

export interface TenantLimits {
  readonly vramMb: number;
  readonly memoryMb: number;
  readonly storageMb: number;
  readonly maxConcurrent: number;
}

export interface TenantModel {
  readonly id: string;
  readonly tenant: string;
  readonly name: string;
  readonly vramMb: number;
  readonly memoryMb: number;
  readonly shared: boolean;
  /** Own model server (e.g. one Ollama per GPU) instead of the shared one. Set by the server operator only. */
  readonly endpoint?: string;
  readonly createdAt: string;
}

export class TenantError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
  }
}

export const DEFAULT_TENANT_LIMITS: TenantLimits = {
  vramMb: 8192,
  memoryMb: 16384,
  storageMb: 10240,
  maxConcurrent: 4,
};
const TENANT_ID = /^[\w-]+$/;

export class TenantRegistry {
  /** tenant → loaded model ids (memory: what this server process has admitted). */
  private readonly loaded = new Map<string, Set<string>>();
  private readonly running = new Map<string, number>();

  constructor(
    private readonly o: {
      storage: StorageBackend;
      root: string;
      audit?: AuditLog | undefined;
      defaults?: TenantLimits;
      /** Reads real model sizes from the engine (see `ollamaMeter`). */
      meter?: ModelMeter;
    }
  ) {}

  private log(actor: string, action: string, target: string, outcome: string, context?: Record<string, unknown>): void {
    this.o.audit?.record({ actor, action, target, outcome, ...(context ? { context } : {}) });
  }

  private deny(tenant: string, what: string, message: string, status = 429): never {
    this.log(tenant, 'tenant.limit', what, 'denied', { tenant, reason: message });
    throw new TenantError(message, status);
  }

  limits(tenant: string): TenantLimits {
    return this.o.storage.get<TenantLimits>(`tenant/limits/${tenant}`) ?? this.o.defaults ?? DEFAULT_TENANT_LIMITS;
  }

  setLimits(tenant: string, patch: Partial<TenantLimits>, actor: string): TenantLimits {
    const next = { ...this.limits(tenant) };
    for (const k of ['vramMb', 'memoryMb', 'storageMb', 'maxConcurrent'] as const) {
      const v = patch[k];
      if (v !== undefined) {
        if (!Number.isFinite(v) || v < 0) throw new TenantError(`${k} must be a number ≥ 0`, 400);
        next[k as keyof TenantLimits] = v as never;
      }
    }
    this.o.storage.set(`tenant/limits/${tenant}`, next);
    this.log(actor, 'tenant.limits', tenant, 'ok', { ...next });
    return next;
  }

  registerModel(
    tenant: string,
    m: { name: string; vramMb: number; memoryMb: number; shared?: boolean; endpoint?: string },
    actor: string
  ): TenantModel {
    const model: TenantModel = {
      id: randomUUID(),
      tenant,
      name: m.name,
      vramMb: Math.max(0, m.vramMb),
      memoryMb: Math.max(0, m.memoryMb),
      shared: m.shared === true,
      ...(m.endpoint !== undefined ? { endpoint: checkEndpoint(m.endpoint) } : {}),
      createdAt: new Date().toISOString(),
    };
    this.o.storage.set(`tenant/model/${model.id}`, model);
    this.log(actor, 'tenant.model.register', model.id, 'ok', { tenant, name: m.name, shared: model.shared });
    return model;
  }

  /** The models a tenant may see: its own plus shared ones. */
  models(tenant: string): TenantModel[] {
    return this.o.storage
      .keys('tenant/model/')
      .map((k) => this.o.storage.get<TenantModel>(k)!)
      .filter((m) => m !== undefined && (m.tenant === tenant || m.shared));
  }

  /** A model the tenant may use; any other id is "not found" (no existence leak). */
  model(tenant: string, id: string): TenantModel {
    const m = this.o.storage.get<TenantModel>(`tenant/model/${id}`);
    if (!m || (m.tenant !== tenant && !m.shared)) {
      this.log(tenant, 'tenant.model.access', id, 'denied', { tenant });
      throw new TenantError('No such model', 404);
    }
    return m;
  }

  usage(tenant: string): { vramMb: number; memoryMb: number; storageMb: number; running: number; loaded: string[] } {
    const loaded = [...(this.loaded.get(tenant) ?? [])];
    const ms = loaded.map((id) => this.o.storage.get<TenantModel>(`tenant/model/${id}`)).filter((m) => m !== undefined);
    return {
      vramMb: ms.reduce((s, m) => s + m.vramMb, 0),
      memoryMb: ms.reduce((s, m) => s + m.memoryMb, 0),
      storageMb: dirBytes(this.dir(tenant)) / 1_048_576,
      running: this.running.get(tenant) ?? 0,
      loaded,
    };
  }

  /** Admit a model into the tenant's VRAM + memory budget. */
  load(tenant: string, id: string): void {
    const m = this.model(tenant, id);
    const set = this.loaded.get(tenant) ?? new Set<string>();
    if (set.has(id)) return;
    const u = this.usage(tenant);
    const lim = this.limits(tenant);
    if (u.vramMb + m.vramMb > lim.vramMb)
      this.deny(tenant, id, `VRAM limit: ${u.vramMb + m.vramMb} > ${lim.vramMb} MB`);
    if (u.memoryMb + m.memoryMb > lim.memoryMb) {
      this.deny(tenant, id, `memory limit: ${u.memoryMb + m.memoryMb} > ${lim.memoryMb} MB`);
    }
    set.add(id);
    this.loaded.set(tenant, set);
    this.log(tenant, 'tenant.model.load', id, 'ok', { tenant });
  }

  unload(tenant: string, id: string): boolean {
    return this.loaded.get(tenant)?.delete(id) ?? false;
  }

  /** Run one inference for a tenant: model visible, loaded (admitted), and a free slot. */
  async run<T>(tenant: string, id: string, fn: (model: TenantModel) => Promise<T>): Promise<T> {
    const m = this.model(tenant, id);
    this.load(tenant, id);
    const n = this.running.get(tenant) ?? 0;
    if (n >= this.limits(tenant).maxConcurrent) this.deny(tenant, id, `concurrency limit: ${n} running`);
    this.running.set(tenant, n + 1);
    try {
      const out = await fn(m);
      await this.checkRealSize(tenant, m);
      return out;
    } finally {
      this.running.set(tenant, (this.running.get(tenant) ?? 1) - 1);
    }
  }

  /**
   * After a call the model is loaded, so its engine can say how big it really is.
   * A real size above the declared one replaces it; if the tenant is then over
   * its cap, the model is refused from now on and unloaded (own models only:
   * a shared model may serve other tenants).
   */
  private async checkRealSize(tenant: string, m: TenantModel): Promise<void> {
    const real = await this.o.meter?.measure(m).catch(() => undefined);
    if (real === undefined || (real.vramMb <= m.vramMb && real.memoryMb <= m.memoryMb)) return;
    const fixed: TenantModel = {
      ...m,
      vramMb: Math.max(m.vramMb, real.vramMb),
      memoryMb: Math.max(m.memoryMb, real.memoryMb),
    };
    this.o.storage.set(`tenant/model/${m.id}`, fixed);
    this.log(tenant, 'tenant.model.measure', m.id, 'ok', {
      declared: { vramMb: m.vramMb, memoryMb: m.memoryMb },
      measured: real,
    });
    const u = this.usage(tenant);
    const lim = this.limits(tenant);
    if (u.vramMb <= lim.vramMb && u.memoryMb <= lim.memoryMb) return;
    this.loaded.get(tenant)?.delete(m.id);
    this.log(tenant, 'tenant.limit', m.id, 'denied', {
      tenant,
      reason: `measured size over limit: ${u.vramMb}/${lim.vramMb} MB VRAM, ${u.memoryMb}/${lim.memoryMb} MB memory`,
    });
    if (m.tenant === tenant && !m.shared) await this.o.meter?.unload(m).catch(() => undefined);
  }

  // ── per-tenant data ──────────────────────────────────────────────────────
  dir(tenant: string): string {
    if (!TENANT_ID.test(tenant)) throw new TenantError('bad tenant id', 400);
    return join(this.o.root, tenant);
  }

  /** A path inside the tenant's folder; anything that escapes it is refused. */
  path(tenant: string, rel: string): string {
    const base = this.dir(tenant);
    const p = resolve(base, rel);
    if (p !== base && !p.startsWith(base + sep)) {
      this.log(tenant, 'tenant.data.access', rel, 'denied', { tenant });
      throw new TenantError('Path outside the tenant folder', 403);
    }
    return p;
  }

  writeData(tenant: string, rel: string, data: string | Buffer): void {
    const p = this.path(tenant, rel);
    const after = this.usage(tenant).storageMb + Buffer.byteLength(data) / 1_048_576;
    if (after > this.limits(tenant).storageMb) this.deny(tenant, rel, `storage limit: ${after.toFixed(1)} MB`, 507);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, data);
  }

  readData(tenant: string, rel: string): Buffer {
    return readFileSync(this.path(tenant, rel));
  }
}

function dirBytes(dir: string): number {
  let total = 0;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    total += e.isDirectory() ? dirBytes(p) : e.isFile() ? statSync(p).size : 0;
  }
  return total;
}

// ── HTTP ──────────────────────────────────────────────────────────────────
export interface TenantReply {
  readonly status: number;
  readonly body: unknown;
}

/** Forwards a chat request to the shared model server (OpenAI-compatible). */
export type ModelForwarder = (model: TenantModel, body: Record<string, unknown>) => Promise<unknown>;

function checkEndpoint(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new TenantError('endpoint must be a URL', 400);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new TenantError('endpoint must be http(s)', 400);
  return u.href.replace(/\/$/, '');
}

/** Reads a loaded model's real size from its engine, and unloads it. */
export interface ModelMeter {
  measure(model: TenantModel): Promise<{ vramMb: number; memoryMb: number } | undefined>;
  unload(model: TenantModel): Promise<void>;
}

/**
 * Ollama meter: `/api/ps` gives each loaded model's `size` and `size_vram`
 * (bytes); `keep_alive: 0` unloads. Another engine (no `/api/ps`) gives no
 * reading, and the declared size stays in force.
 */
export function ollamaMeter(endpoint: () => string | undefined): ModelMeter {
  const base = (m: TenantModel): string | undefined => (m.endpoint ?? endpoint())?.replace(/\/v1$/, '');
  const MB = 1_048_576;
  return {
    async measure(m) {
      const b = base(m);
      if (b === undefined) return undefined;
      const res = await fetch(`${b}/api/ps`);
      if (!res.ok) return undefined;
      const { models = [] } = (await res.json()) as {
        models?: { name?: string; model?: string; size?: number; size_vram?: number }[];
      };
      const p = models.find((x) => [x.name, x.model].some((n) => n === m.name || n === `${m.name}:latest`));
      if (p?.size === undefined) return undefined;
      const vram = p.size_vram ?? 0;
      return { vramMb: Math.ceil(vram / MB), memoryMb: Math.ceil((p.size - vram) / MB) };
    },
    async unload(m) {
      const b = base(m);
      if (b === undefined) return;
      const res = await fetch(`${b}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: m.name, keep_alive: 0 }),
      });
      await res.body?.cancel();
    },
  };
}

export function openAiForwarder(endpoint: () => string | undefined): ModelForwarder {
  return async (model, body) => {
    const base = model.endpoint ?? endpoint();
    if (base === undefined) throw new TenantError('No model server is configured', 503);
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, model: model.name, stream: false }),
    });
    if (!res.ok) throw new TenantError(`Model server: HTTP ${res.status}`, 502);
    return res.json();
  };
}

/**
 * Routes:
 *   GET  /api/v1/tenant/models                 models the caller's org may use
 *   POST /api/v1/tenant/models/<id>/chat       run one chat on the shared server
 *   GET  /api/v1/admin/tenants/<org>           limits + usage        (admin, own org only)
 *   PUT  /api/v1/admin/tenants/<org>/limits    change limits         (admin, own org only)
 *   POST /api/v1/admin/tenants/<org>/models    register a model      (admin, own org only)
 */
export async function tenantRoute(
  method: string,
  path: string,
  caller: { id: string; orgId: string },
  body: () => Promise<unknown>,
  reg: TenantRegistry,
  forward: ModelForwarder
): Promise<TenantReply | undefined> {
  const b = async (): Promise<Record<string, unknown>> => ((await body()) as Record<string, unknown> | undefined) ?? {};
  const org = caller.orgId;
  // The server operator (bootstrap key, no org) acts on every tenant.
  const operator = org === '';
  try {
    if (path === '/api/v1/tenant/models' && method === 'GET') return { status: 200, body: { models: reg.models(org) } };
    const chat = /^\/api\/v1\/tenant\/models\/([\w-]+)\/chat$/.exec(path);
    if (chat && method === 'POST') {
      const x = await b();
      return { status: 200, body: await reg.run(org, chat[1]!, (m) => forward(m, x)) };
    }
    const adm = /^\/api\/v1\/admin\/tenants\/([\w-]+)(\/limits|\/models)?$/.exec(path);
    if (!adm) return undefined;
    // An org admin manages only their own tenant; another org looks absent.
    if (!operator && adm[1] !== org) return { status: 404, body: { error: 'No such tenant' } };
    const target = adm[1]!;
    if (!adm[2] && method === 'GET')
      return { status: 200, body: { limits: reg.limits(target), usage: reg.usage(target) } };
    if (adm[2] === '/limits' && method === 'PUT') {
      return { status: 200, body: { limits: reg.setLimits(target, (await b()) as Partial<TenantLimits>, caller.id) } };
    }
    if (adm[2] === '/models' && method === 'POST') {
      const x = await b();
      // A model URL from an org admin could reach internal hosts (SSRF): operator only.
      if (x['endpoint'] !== undefined && !operator)
        return { status: 403, body: { error: 'Only the server operator can set a model endpoint' } };
      if (typeof x['name'] !== 'string' || x['name'] === '')
        return { status: 400, body: { error: 'name is required' } };
      const model = reg.registerModel(
        target,
        {
          name: x['name'],
          vramMb: Number(x['vramMb'] ?? 0),
          memoryMb: Number(x['memoryMb'] ?? 0),
          shared: x['shared'] === true,
          ...(typeof x['endpoint'] === 'string' ? { endpoint: x['endpoint'] } : {}),
        },
        caller.id
      );
      return { status: 201, body: { model } };
    }
    return undefined;
  } catch (err) {
    if (err instanceof TenantError) return { status: err.status, body: { error: err.message } };
    throw err;
  }
}
