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
 * ponytail: VRAM/memory caps are admission control (the model's declared
 * size is counted when it loads), not hardware partitioning. For hard
 * isolation run one engine process per tenant, or use GPU partitioning (MIG).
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
      return await fn(m);
    } finally {
      this.running.set(tenant, (this.running.get(tenant) ?? 1) - 1);
    }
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
