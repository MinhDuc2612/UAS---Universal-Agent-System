/**
 * UAS — Capability registry (EC-001).
 *
 * Searchable, categorized registry of all capabilities (agents, skills,
 * hooks, commands, workflows, tools, memory, orchestration). In-memory
 * index with optional persistence through the storage abstraction
 * (SQLite default, pluggable).
 */
import type { UasId } from '../types/index.js';
import type { StorageBackend } from '../runtime/storage/index.js';
import type { Capability, CapabilityFilter } from './adapters/interface.js';
import { parseCapability } from './schema.js';

const STORAGE_PREFIX = 'ecosystem/capabilities/';

export class CapabilityRegistry {
  private readonly byId = new Map<UasId, Capability>();
  private readonly storage: StorageBackend | null;

  constructor(storage?: StorageBackend) {
    this.storage = storage ?? null;
    if (storage !== undefined) {
      for (const key of storage.keys(STORAGE_PREFIX)) {
        const cap = storage.get<Capability>(key);
        if (cap !== undefined) this.byId.set(cap.id, cap);
      }
    }
  }

  /**
   * Register a capability. Replaces any existing capability with the same id.
   * Validates the record first (adapters are third-party code); throws on bad input.
   */
  register(capability: Capability): void {
    const valid = parseCapability(capability);
    this.byId.set(valid.id, valid);
    this.storage?.set(STORAGE_PREFIX + valid.id, valid);
  }

  /** Remove a capability. Returns true when it existed. */
  unregister(id: UasId): boolean {
    const existed = this.byId.delete(id);
    if (existed) this.storage?.delete(STORAGE_PREFIX + id);
    return existed;
  }

  /** Get a capability by id. */
  get(id: UasId): Capability | undefined {
    return this.byId.get(id);
  }

  /** Search + filter capabilities (EC-001). */
  search(filter: CapabilityFilter = {}): Capability[] {
    const query = filter.query?.toLowerCase();
    const out: Capability[] = [];
    for (const cap of this.byId.values()) {
      if (filter.kind !== undefined && cap.kind !== filter.kind) continue;
      if (filter.source !== undefined && cap.source !== filter.source) continue;
      if (filter.language !== undefined && !cap.languages.includes(filter.language)) continue;
      if (filter.license !== undefined && cap.provenance.license !== filter.license) continue;
      if (
        query !== undefined &&
        !cap.name.toLowerCase().includes(query) &&
        !cap.description.toLowerCase().includes(query)
      ) {
        continue;
      }
      out.push(cap);
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** All registered capabilities, sorted by name. */
  list(): Capability[] {
    return this.search();
  }

  /** Count of registered capabilities. */
  get size(): number {
    return this.byId.size;
  }

  /** Clear all capabilities (in-memory and persisted). */
  clear(): void {
    this.byId.clear();
    for (const key of this.storage?.keys(STORAGE_PREFIX) ?? []) this.storage?.delete(key);
  }
}
