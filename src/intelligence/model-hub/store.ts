/**
 * UAS — Model store: local storage + versioning (LMH-003, LMH-004).
 *
 * Tracks installed models on disk and their metadata (version, path, size,
 * format, quantization, verified hash). The registry is persisted through the
 * pluggable `StorageBackend` (SQLite by default) under the `modelhub/`
 * namespace, so it survives restarts.
 *
 * Versioning: a model is keyed by (source, id, version), so multiple versions
 * of the same model coexist (LMH-003). Quantization + format are first-class
 * fields (LMH-004).
 */
import { type UasId } from '../providers/interface.js';
import type { StorageBackend } from '../../runtime/storage/index.js';
import type { CatalogModel, HubModel } from './types.js';

const KEY_PREFIX = 'modelhub/';
/** Key for one installed model: source, id, and version must all match. */
function modelKey(source: UasId, id: UasId, version: string): string {
  return `${KEY_PREFIX}${source}/${id}/${version}`;
}

export interface RegisterOptions {
  /** The version/tag of this install. Defaults to the source id's tag or `latest`. */
  readonly version?: string;
  /** When true, replace an existing install of the same (source, id, version). */
  readonly replace?: boolean;
}

/**
 * The local model store (LMH-003, LMH-004).
 */
export class ModelStore {
  constructor(private readonly storage: StorageBackend) {}

  /**
   * Record a model as installed (LMH-003). Returns the stored `HubModel`.
   *
   * Throws when the same (source, id, version) is already registered and
   * `replace` is not set — a version is immutable once recorded.
   */
  register(model: CatalogModel, path: string, options: RegisterOptions = {}): HubModel {
    const version = options.version ?? deriveVersion(model);
    const key = modelKey(model.source, model.id, version);
    const existing = this.storage.get<HubModel>(key);
    if (existing !== undefined && !options.replace) {
      throw new Error(`Model already registered: ${model.source}/${model.id}@${version} (use replace to overwrite)`);
    }
    const installed: HubModel = {
      id: model.id,
      name: model.name,
      source: model.source,
      version,
      path,
      ...(model.sizeBytes !== undefined ? { sizeBytes: model.sizeBytes } : {}),
      ...(model.parameterCount !== undefined ? { parameterCount: model.parameterCount } : {}),
      ...(model.format !== undefined ? { format: model.format } : {}),
      ...(model.quantization !== undefined ? { quantization: model.quantization } : {}),
      installedAt: new Date().toISOString(),
      loaded: false,
    };
    this.storage.set(key, installed);
    return installed;
  }

  /** All installed models, sorted by (source, id, version). */
  list(): readonly HubModel[] {
    const out: HubModel[] = [];
    for (const key of this.storage.keys(KEY_PREFIX)) {
      const value = this.storage.get<HubModel>(key);
      if (value !== undefined) out.push(value);
    }
    out.sort((a, b) =>
      a.source === b.source
        ? a.id === b.id
          ? a.version.localeCompare(b.version)
          : a.id.localeCompare(b.id)
        : a.source.localeCompare(b.source)
    );
    return out;
  }

  /** The distinct versions installed for a (source, id). */
  versions(source: UasId, id: UasId): readonly string[] {
    return this.list()
      .filter((m) => m.source === source && m.id === id)
      .map((m) => m.version)
      .sort();
  }

  /** Find one installed model by (source, id, version). */
  get(source: UasId, id: UasId, version: string): HubModel | undefined {
    return this.storage.get<HubModel>(modelKey(source, id, version));
  }

  /**
   * Remove an installed model's record (LMH-003). Returns true when it existed.
   * This only removes the registry entry, not the file on disk.
   */
  remove(source: UasId, id: UasId, version: string): boolean {
    return this.storage.delete(modelKey(source, id, version));
  }

  /** Update the loaded / inference state of an installed model. */
  setLoaded(source: UasId, id: UasId, version: string, loaded: boolean): void {
    const key = modelKey(source, id, version);
    const existing = this.storage.get<HubModel>(key);
    if (existing === undefined) return;
    this.storage.set(key, { ...existing, loaded });
  }
}

/** Derive a version string from a model id (the `:tag` suffix) or `latest`. */
function deriveVersion(model: CatalogModel): string {
  const colon = model.id.lastIndexOf(':');
  if (colon > 0) return model.id.slice(colon + 1);
  return 'latest';
}
