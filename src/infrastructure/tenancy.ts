/**
 * UAS — Shared GPU/model servers with tenant isolation (IF-014).
 *
 * A tenant is an org. Tenants share one model server, but:
 * - models: each tenant sees and runs only its own models plus models an
 *   admin marked `shared`; another tenant's model id is "not found";
 * - data: each tenant has its own folder; paths cannot leave it;
 * - limits: VRAM + memory of the tenant's loaded models, its storage, and
 *   its concurrent requests are capped per tenant. Over the cap = refused;
 *   the tenant's own idle models make room first.
 * Every refusal and change is audited (tenant.*).
 *
 * VRAM/memory: the declared size admits a model; after each call the engine's
 * real reading (`engineMeter`) replaces a smaller declared size. An org admin's
 * number is trusted only until that reading: where no reading is possible, the
 * server operator must register the model. A model leaves the count only when its
 * engine confirms that it is unloaded; an engine the server started that cannot
 * unload is stopped instead, and the next call starts it again. On a shared engine
 * all this is accounting. For hard isolation give the tenant its own engine on its
 * own GPU (`TenantEngines`), or its own partition (MIG).
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { StorageBackend } from '../runtime/storage/index.js';
import type { AuditLog } from '../security/audit-log.js';
import { containerMemory, listeningPid, processMemory, type ProcessMemory } from './resource-cost/hardware.js';
import type { TenantEngines } from './tenant-engines.js';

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
  /** The size was read from the engine, or the server operator declared it. Else it is only an org admin's word. */
  readonly sizeKnown?: boolean;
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
const LOADED = 'tenant/loaded/';

export class TenantRegistry {
  /** tenant → loaded model ids, least recently used first. */
  private readonly loaded = new Map<string, Set<string>>();
  private readonly running = new Map<string, number>();
  /** Calls in progress per `tenant/model`: such a model is not idle. */
  private readonly busy = new Map<string, number>();
  /** The last loading or unloading step per tenant (see `inTurn`). */
  private readonly turns = new Map<string, Promise<void>>();

  constructor(
    private readonly o: {
      storage: StorageBackend;
      root: string;
      audit?: AuditLog | undefined;
      defaults?: TenantLimits;
      /** Reads real model sizes from the engine and unloads (see `engineMeter`). */
      meter?: ModelMeter;
      /** Engines the server runs for single tenants: all models of such a tenant run on its own one. */
      engines?: Pick<TenantEngines, 'endpoint' | 'ready' | 'stop'> | undefined;
    }
  ) {
    // An outside engine still holds its models after a server restart; an engine the server starts is empty.
    for (const key of o.storage.keys(LOADED)) {
      const tenant = key.slice(LOADED.length);
      const ids = (o.storage.get<string[]>(key) ?? []).filter((id) => {
        const m = this.stored(id);
        return m !== undefined && !this.onOwnEngine(tenant, this.placed(tenant, m));
      });
      this.loaded.set(tenant, new Set(ids));
    }
  }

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
    m: { name: string; vramMb: number; memoryMb: number; shared?: boolean; endpoint?: string; sizeKnown?: boolean },
    actor: string
  ): TenantModel {
    const model: TenantModel = {
      id: randomUUID(),
      tenant,
      name: m.name,
      vramMb: Math.max(0, m.vramMb),
      memoryMb: Math.max(0, m.memoryMb),
      shared: m.shared === true,
      ...(m.sizeKnown === true ? { sizeKnown: true } : {}),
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
    const m = this.stored(id);
    if (!m || (m.tenant !== tenant && !m.shared)) {
      this.log(tenant, 'tenant.model.access', id, 'denied', { tenant });
      throw new TenantError('No such model', 404);
    }
    return m;
  }

  usage(tenant: string): { vramMb: number; memoryMb: number; storageMb: number; running: number; loaded: string[] } {
    return {
      ...this.loadedSize(tenant),
      storageMb: dirBytes(this.dir(tenant)) / 1_048_576,
      running: this.running.get(tenant) ?? 0,
      loaded: [...(this.loaded.get(tenant) ?? [])],
    };
  }

  private stored(id: string): TenantModel | undefined {
    return this.o.storage.get<TenantModel>(`tenant/model/${id}`);
  }

  private loadedSize(tenant: string): { vramMb: number; memoryMb: number } {
    const sum = { vramMb: 0, memoryMb: 0 };
    for (const id of this.loaded.get(tenant) ?? []) {
      const m = this.stored(id);
      sum.vramMb += m?.vramMb ?? 0;
      sum.memoryMb += m?.memoryMb ?? 0;
    }
    return sum;
  }

  /** Is the tenant inside its cap, with `next` loaded too? */
  private fits(tenant: string, next?: TenantModel): boolean {
    const extra = next === undefined || this.loaded.get(tenant)?.has(next.id) === true ? undefined : next;
    const u = this.loadedSize(tenant);
    const lim = this.limits(tenant);
    return u.vramMb + (extra?.vramMb ?? 0) <= lim.vramMb && u.memoryMb + (extra?.memoryMb ?? 0) <= lim.memoryMb;
  }

  /** Admit a model into the tenant's VRAM + memory budget. */
  load(tenant: string, id: string): void {
    const m = this.model(tenant, id);
    const set = this.loaded.get(tenant) ?? new Set<string>();
    const isNew = !set.has(id);
    const u = this.loadedSize(tenant);
    const lim = this.limits(tenant);
    const vramMb = u.vramMb + (isNew ? m.vramMb : 0);
    const memoryMb = u.memoryMb + (isNew ? m.memoryMb : 0);
    if (vramMb > lim.vramMb) this.deny(tenant, id, `VRAM limit: ${vramMb} > ${lim.vramMb} MB`);
    if (memoryMb > lim.memoryMb) this.deny(tenant, id, `memory limit: ${memoryMb} > ${lim.memoryMb} MB`);
    if (!isNew) return;
    set.add(id);
    this.loaded.set(tenant, set);
    this.o.storage.set(LOADED + tenant, [...set]);
    this.log(tenant, 'tenant.model.load', id, 'ok', { tenant });
  }

  /** The model no longer counts for the tenant. */
  private drop(tenant: string, id: string): void {
    const set = this.loaded.get(tenant);
    if (set?.delete(id) === true) this.o.storage.set(LOADED + tenant, [...set]);
  }

  /**
   * Run one loading or unloading step at a time per tenant, so a model is never
   * used while it is unloaded.
   * ponytail: a slow unload (seconds) makes the tenant's other new calls wait; lock per model if that hurts.
   */
  private inTurn<T>(tenant: string, step: () => Promise<T>): Promise<T> {
    const result = (this.turns.get(tenant) ?? Promise.resolve()).then(step);
    this.turns.set(
      tenant,
      result.then(
        () => undefined,
        () => undefined
      )
    );
    return result;
  }

  private isBusy(tenant: string, id: string): boolean {
    return (this.busy.get(`${tenant}/${id}`) ?? 0) > 0;
  }

  /** Unload the tenant's own idle models, least recently used first, until it is inside its cap (with `next`). */
  private async makeRoom(tenant: string, reason: string, next?: TenantModel): Promise<void> {
    for (const id of [...(this.loaded.get(tenant) ?? [])]) {
      if (this.fits(tenant, next)) return;
      if (id !== next?.id && !this.isBusy(tenant, id)) await this.release(tenant, id, reason);
    }
  }

  /** The model with the engine it runs on for this tenant: its own endpoint, else the tenant's engine, else the shared one. */
  private placed(tenant: string, m: TenantModel): TenantModel {
    const own = m.endpoint === undefined ? this.o.engines?.endpoint(tenant) : undefined;
    return own === undefined ? m : { ...m, endpoint: own };
  }

  /** Does this (placed) model run on the engine the server started for the tenant? */
  private onOwnEngine(tenant: string, m: TenantModel): boolean {
    return m.endpoint !== undefined && m.endpoint === this.o.engines?.endpoint(tenant);
  }

  /** Every loaded model on an engine, with the tenant it is loaded for. */
  private onEngine(endpoint: string | undefined): { tenant: string; m: TenantModel }[] {
    return [...this.loaded].flatMap(([tenant, ids]) =>
      [...ids].flatMap((id) => {
        const m = this.stored(id);
        return m !== undefined && this.placed(tenant, m).endpoint === endpoint ? [{ tenant, m }] : [];
      })
    );
  }

  /**
   * Free an idle model's memory. It leaves the tenant's count only when the engine
   * confirmed the unload, when its engine was stopped, or when the engine keeps it
   * for someone else, who is charged for it.
   */
  private async release(tenant: string, id: string, reason: string): Promise<void> {
    const stored = this.stored(id);
    if (stored === undefined) return this.drop(tenant, id);
    const m = this.placed(tenant, stored);
    const wanted = this.onEngine(m.endpoint).some((x) => x.m.name === m.name && (x.tenant !== tenant || x.m.id !== id));
    const gone =
      wanted ||
      this.o.meter === undefined ||
      (await this.o.meter.unload(m).catch(() => false)) ||
      (await this.stopOwnEngine(tenant, m));
    if (gone) this.drop(tenant, id);
    this.log(tenant, 'tenant.model.unload', id, gone ? 'ok' : 'failed', { tenant, reason });
  }

  /** For an engine that cannot unload one model: stop all of it, unless a call is running there. */
  private async stopOwnEngine(tenant: string, m: TenantModel): Promise<boolean> {
    if (!this.onOwnEngine(tenant, m)) return false;
    const held = this.onEngine(m.endpoint);
    if (held.some((x) => this.isBusy(x.tenant, x.m.id))) return false;
    await this.o.engines!.stop(tenant);
    for (const x of held) this.drop(x.tenant, x.m.id);
    return true;
  }

  /** Run one inference for a tenant: model visible, loaded (admitted), and a free slot. */
  async run<T>(tenant: string, id: string, fn: (model: TenantModel) => Promise<T>): Promise<T> {
    const m = this.placed(tenant, this.model(tenant, id));
    const n = this.running.get(tenant) ?? 0;
    if (n >= this.limits(tenant).maxConcurrent) this.deny(tenant, id, `concurrency limit: ${n} running`);
    const key = `${tenant}/${id}`;
    this.running.set(tenant, n + 1);
    try {
      await this.inTurn(tenant, async () => {
        const lim = this.limits(tenant);
        // A model that can never fit frees nothing: `load` refuses it.
        if (m.vramMb <= lim.vramMb && m.memoryMb <= lim.memoryMb) await this.makeRoom(tenant, `room for ${id}`, m);
        this.load(tenant, id);
        const set = this.loaded.get(tenant)!;
        set.delete(id); // keep the set in order of last use
        set.add(id);
        this.busy.set(key, (this.busy.get(key) ?? 0) + 1);
      });
      let whole = false;
      try {
        whole = (await this.checkEngine(tenant, m)) === 'whole';
        try {
          return await fn(m);
        } finally {
          await this.checkRealSize(tenant, m);
        }
      } finally {
        this.busy.set(key, this.busy.get(key)! - 1);
        await this.settle(tenant, id, whole);
      }
    } finally {
      this.running.set(tenant, this.running.get(tenant)! - 1);
    }
  }

  /** Before a call: the engine answers, and the model's size is known or can be read after the call. */
  private async checkEngine(tenant: string, m: TenantModel): Promise<'each' | 'whole' | undefined> {
    const neverLoaded = (): void => {
      if (this.busy.get(`${tenant}/${m.id}`) === 1) this.drop(tenant, m.id);
    };
    if (this.onOwnEngine(tenant, m)) {
      await this.o.engines!.ready(tenant).catch((err: Error) => {
        neverLoaded();
        throw new TenantError(err.message, 503);
      });
    }
    if (this.o.meter === undefined) return undefined;
    const misnamed = await this.o.meter.misnamed(m);
    if (misnamed !== undefined) {
      neverLoaded();
      throw new TenantError(misnamed, 400);
    }
    if (m.sizeKnown === true) return undefined;
    const how = await this.o.meter.readable(m);
    if (how === 'no') {
      neverLoaded();
      this.deny(
        tenant,
        m.id,
        "The server cannot read this model's real size on its engine. Ask the server operator to register the model with its size.",
        403
      );
    }
    // One unknown size at a time, or nobody can say whose memory it is.
    if (how === 'whole' && this.othersOnEngine(tenant, m) === undefined) {
      neverLoaded();
      throw new TenantError("The shared engine is measuring another org's model; try again soon", 503);
    }
    return how;
  }

  /** After a call: unload what the cap has no room for, and a model whose size is still not known. */
  private async settle(tenant: string, id: string, whole: boolean): Promise<void> {
    const unknown = (): boolean => whole && !this.isBusy(tenant, id) && this.stored(id)?.sizeKnown !== true;
    if (this.fits(tenant) && !unknown()) return;
    await this.inTurn(tenant, async () => {
      if (unknown()) await this.release(tenant, id, 'size not readable');
      await this.makeRoom(tenant, 'over the limit');
    });
  }

  /**
   * After a call the model is loaded, so its engine can say how big it really is.
   * A real size above the declared one replaces it; a tenant that is then over its
   * cap loses its idle models, and this one is refused when it cannot fit.
   */
  private async checkRealSize(tenant: string, m: TenantModel): Promise<void> {
    const read = await this.o.meter?.measure(m).catch(() => undefined);
    const others =
      read?.includes === undefined ? { vramMb: 0, memoryMb: 0 } : this.othersOnEngine(tenant, m, read.includes);
    if (read === undefined || others === undefined) return;
    const real = { vramMb: read.vramMb - others.vramMb, memoryMb: read.memoryMb - others.memoryMb };
    if (real.vramMb <= 0 && real.memoryMb <= 0) return;
    const now = this.stored(m.id) ?? m; // not `m`: its endpoint may be the tenant's engine
    const grew = real.vramMb > now.vramMb || real.memoryMb > now.memoryMb;
    if (!grew && now.sizeKnown === true) return;
    this.o.storage.set(`tenant/model/${m.id}`, {
      ...now,
      vramMb: Math.max(now.vramMb, real.vramMb),
      memoryMb: Math.max(now.memoryMb, real.memoryMb),
      sizeKnown: true,
    } satisfies TenantModel);
    if (!grew) return;
    this.log(tenant, 'tenant.model.measure', m.id, 'ok', {
      declared: { vramMb: now.vramMb, memoryMb: now.memoryMb },
      measured: real,
    });
    if (this.fits(tenant)) return;
    const u = this.loadedSize(tenant);
    const lim = this.limits(tenant);
    this.log(tenant, 'tenant.limit', m.id, 'denied', {
      tenant,
      reason: `measured size over limit: ${u.vramMb}/${lim.vramMb} MB VRAM, ${u.memoryMb}/${lim.memoryMb} MB memory`,
    });
  }

  /**
   * The size of the other models loaded on `m`'s engine. Undefined when another
   * tenant has one there whose real size is not known: one tenant must not pay for
   * another's under-declared model. The same model name is the same memory.
   */
  private othersOnEngine(
    tenant: string,
    m: TenantModel,
    includes: (name: string) => boolean = () => true
  ): { vramMb: number; memoryMb: number } | undefined {
    const byName = new Map<string, TenantModel>();
    for (const x of this.onEngine(m.endpoint)) {
      if (x.m.name === m.name) continue;
      if (x.tenant !== tenant && x.m.sizeKnown !== true) return undefined;
      if (includes(x.m.name)) byName.set(x.m.name, x.m);
    }
    const sum = { vramMb: 0, memoryMb: 0 };
    for (const x of byName.values()) {
      sum.vramMb += x.vramMb;
      sum.memoryMb += x.memoryMb;
    }
    return sum;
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
  /** What the engine's size readings cover: each model, only the engine as a whole, or nothing. */
  readable(model: TenantModel): Promise<'each' | 'whole' | 'no'>;
  /** With `includes`, the reading is for everything the engine holds: it tells whether a model is part of that. */
  measure(
    model: TenantModel
  ): Promise<{ vramMb: number; memoryMb: number; includes?: (name: string) => boolean } | undefined>;
  /** Why calls must not use the model's name: its engine lists it under another one, or not at all. */
  misnamed(model: TenantModel): Promise<string | undefined>;
  /** True only when the engine no longer holds the model. */
  unload(model: TenantModel): Promise<boolean>;
}

/** At most one process reading per model in this time: `nvidia-smi` can take half a second. */
const PROCESS_READ_EVERY_MS = 60_000;
/** How long an engine may take to unload a model. */
const UNLOAD_MS = 5_000;

/** The parts of the engines' model lists that are used here. */
interface ModelList {
  /** Ollama `/api/ps`; LM Studio `/api/v1/models`. */
  readonly models?: {
    name?: string;
    model?: string;
    size?: number;
    size_vram?: number;
    key?: string;
    loaded_instances?: { id: string }[];
  }[];
  /** OpenAI style; a llama.cpp router adds `status`. */
  readonly data?: { id?: string; owned_by?: string; status?: { value?: string } }[];
}

/** One request to an engine: its JSON (`{}` for an error or another format), 'refused' when nothing listens, undefined without an answer. */
async function ask(url: string, post?: unknown, again = true): Promise<ModelList | 'refused' | undefined> {
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(5000),
      ...(post === undefined
        ? {}
        : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(post) }),
    });
    const body: unknown = await res.json().catch(() => undefined);
    return res.ok && typeof body === 'object' && body !== null ? body : {};
  } catch (err) {
    const code = (err as { cause?: { code?: string } }).cause?.code ?? '';
    if (code === 'ECONNREFUSED') return 'refused';
    // A kept-open connection to an engine that has ended since: only a new one tells whether it still runs.
    if (again && ['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET'].includes(code)) return ask(url, post, false);
    return undefined;
  }
}

const listOf = <K extends keyof ModelList>(
  reply: ModelList | 'refused' | undefined,
  key: K
): ModelList[K] | undefined => (typeof reply === 'object' && Array.isArray(reply[key]) ? reply[key] : undefined);

/** Ollama accepts several spellings of one model name; `/api/ps` gives the short one. */
const ollamaName = (n: string): string => {
  const short = n
    .toLowerCase()
    .replace(/^(https?:\/\/)?(registry\.)?ollama\.(ai|com)\//, '')
    .replace(/^library\//, '');
  return /:[^/]*$/.test(short) ? short : `${short}:latest`;
};

async function until(done: () => Promise<boolean>): Promise<boolean> {
  for (const end = Date.now() + UNLOAD_MS; ; await sleep(200)) {
    if (await done()) return true;
    if (Date.now() > end) return false;
  }
}

function isThisMachine(host: string): boolean {
  const name = host.replace(/^\[|\]$/g, '');
  if (['127.0.0.1', 'localhost', '::1'].includes(name)) return true;
  return Object.values(networkInterfaces()).some((list) => list?.some((i) => i.address === name));
}

/**
 * Real sizes and unloading, for any engine:
 * - Ollama: `/api/ps` gives each loaded model's `size` and `size_vram` (bytes);
 *   `keep_alive: 0` unloads.
 * - Others (vLLM, llama.cpp, LM Studio, ...) on this machine: the RAM and NVIDIA
 *   VRAM of the engine's processes, for the whole engine: the process UAS started
 *   (`pidOf`), the Docker container that publishes the port, or the process that
 *   listens on it. A llama.cpp router and LM Studio can unload, and list what they
 *   hold, so the program's own memory can be told from the models; the rest cannot.
 * An engine on another machine that is not Ollama gives no reading.
 */
export function engineMeter(
  endpoint: () => string | undefined,
  pidOf: (port: number) => number | undefined = () => undefined,
  read: {
    processMemory: (pid: number) => Promise<ProcessMemory | undefined>;
    listeningPid: (port: number) => Promise<number | undefined>;
    containerMemory: (port: number) => Promise<ProcessMemory | undefined>;
  } = { processMemory, listeningPid, containerMemory }
): ModelMeter {
  const base = (m: TenantModel): string | undefined => (m.endpoint ?? endpoint())?.replace(/\/v1$/, '');
  const MB = 1_048_576;
  const lastRead = new Map<string, number>();
  /** What an engine's program needs with no model loaded (LM Studio: about 1 GB). No model is charged for it. */
  const idle = new Map<string, ProcessMemory>();

  const inOllama = (list: ModelList['models'], m: TenantModel) =>
    list?.find((x) => [x.name, x.model].some((n) => n !== undefined && ollamaName(n) === ollamaName(m.name)));

  const engineMemory = async (b: string): Promise<ProcessMemory | undefined> => {
    const url = new URL(b);
    if (!isThisMachine(url.hostname)) return undefined;
    const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
    const started = pidOf(port);
    if (started !== undefined) return read.processMemory(started);
    const container = await read.containerMemory(port);
    if (container !== undefined) return container;
    const pid = await read.listeningPid(port);
    return pid === undefined ? undefined : read.processMemory(pid);
  };

  /**
   * LM Studio and a llama.cpp router list every model they have: what they hold of
   * each one (nothing = not loaded), and how to free it.
   */
  const inventory = async (
    b: string
  ): Promise<{ models: Map<string, string[]>; free: (id: string) => Promise<unknown> } | undefined> => {
    const reply = await ask(`${b}/api/v1/models`);
    if (typeof reply !== 'object') return undefined;
    const studio = listOf(reply, 'models');
    if (studio !== undefined) {
      // One model can be loaded several times, also under a name of its own.
      const models = new Map(studio.map((x) => [x.key ?? '', (x.loaded_instances ?? []).map((i) => i.id)]));
      return { models, free: (id) => ask(`${b}/api/v1/models/unload`, { instance_id: id }) };
    }
    const routed = listOf(await ask(`${b}/models`), 'data');
    if (routed?.some((x) => x.status !== undefined) !== true) return undefined;
    const models = new Map(routed.map((x) => [x.id ?? '', x.status?.value === 'unloaded' ? [] : [x.id ?? '']]));
    return { models, free: (id) => ask(`${b}/models/unload`, { model: id }) };
  };

  return {
    // LM Studio answers to many spellings of a name (other case, `publisher/name`, the file path)
    // but lists one. With any other, nobody could tell later whether the model is still loaded.
    async misnamed(m) {
      const b = base(m);
      const list = b === undefined ? undefined : await inventory(b);
      if (list === undefined || list.models.has(m.name)) return undefined;
      const stem = (key: string): string => key.toLowerCase().replace(/^.*\//, '').replace(/@.*$/, '');
      const same = [...list.models].filter(
        ([k, held]) => held.includes(m.name) || (stem(k) !== '' && m.name.toLowerCase().includes(stem(k)))
      );
      const names = same.map(([k]) => `"${k}"`).join(' or ');
      return names === ''
        ? `The model's engine does not list a model "${m.name}"`
        : `The model's engine lists "${m.name}" as ${names}. Register it with that exact name.`;
    },

    async readable(m) {
      const b = base(m);
      const ps = b === undefined ? undefined : await ask(`${b}/api/ps`);
      // Without an answer there is nothing to measure: the call itself reports that the engine is down.
      if (b === undefined || typeof ps !== 'object' || listOf(ps, 'models') !== undefined) return 'each';
      const used = await engineMemory(b);
      if (used === undefined) return 'no';
      const list = await inventory(b);
      if (list !== undefined && [...list.models.values()].every((h) => h.length === 0)) idle.set(b, used);
      return 'whole';
    },

    async measure(m) {
      const b = base(m);
      const ps = b === undefined ? undefined : await ask(`${b}/api/ps`);
      if (b === undefined || typeof ps !== 'object') return undefined;
      const loaded = listOf(ps, 'models');
      if (loaded !== undefined) {
        const p = inOllama(loaded, m);
        if (p?.size === undefined) return undefined;
        const vram = p.size_vram ?? 0;
        return { vramMb: Math.ceil(vram / MB), memoryMb: Math.ceil((p.size - vram) / MB) };
      }
      if (m.sizeKnown === true && Date.now() - (lastRead.get(m.id) ?? 0) < PROCESS_READ_EVERY_MS) return undefined;
      // These engines also let go of a model by themselves: to load the next one, or after an idle time.
      const list = await inventory(b);
      if (list?.models.get(m.name)?.length === 0) return undefined;
      lastRead.set(m.id, Date.now());
      const used = await engineMemory(b);
      if (used === undefined) return undefined;
      const own = idle.get(b);
      return {
        vramMb: Math.ceil((used.vramBytes - (own?.vramBytes ?? 0)) / MB),
        memoryMb: Math.ceil((used.ramBytes - (own?.ramBytes ?? 0)) / MB),
        includes: (name) => list?.models.get(name)?.length !== 0,
      };
    },

    async unload(m) {
      const b = base(m);
      if (b === undefined) return true;
      const ps = await ask(`${b}/api/ps`);
      if (ps === 'refused') return true; // no engine, no model
      if (ps === undefined) return false;
      const loaded = listOf(ps, 'models');
      if (loaded !== undefined) {
        if (inOllama(loaded, m) === undefined) return true;
        await ask(`${b}/api/generate`, { model: m.name, keep_alive: 0 });
        return until(async () => {
          const list = listOf(await ask(`${b}/api/ps`), 'models');
          return list !== undefined && inOllama(list, m) === undefined;
        });
      }

      const list = await inventory(b);
      if (list !== undefined) {
        const held = list.models.get(m.name);
        // The engine's name for it has changed, so any loaded model could be this one.
        if (held === undefined) return [...list.models.values()].every((h) => h.length === 0);
        for (const id of held) await list.free(id);
        return until(async () => (await inventory(b))?.models.get(m.name)?.length === 0);
      }

      // vLLM lists exactly the models it holds. Others accept any name, so their list proves nothing.
      const served = listOf(await ask(`${b}/v1/models`), 'data') ?? [];
      return served.length > 0 && served.every((x) => x.owned_by === 'vllm') && !served.some((x) => x.id === m.name);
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
    }).catch((err: unknown) => {
      throw new TenantError(`The model server does not answer: ${String(err)}`, 503);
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
          sizeKnown: operator,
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
