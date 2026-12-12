/**
 * UAS — Plugin ecosystem (IP-011): manifest, loader, extension points.
 *
 * A plugin is a folder with a `uas-plugin.json` manifest:
 *
 *   { "id": "hello", "name": "Hello", "version": "1.0.0",
 *     "minUasVersion": "0.1.0",          // optional
 *     "main": "index.js",                // optional: code exporting activate(api)
 *     "content": "content" }             // optional: ECC-layout folder (agents/, skills/, …)
 *
 * Extension points (the `PluginApi` given to `activate`): lifecycle hooks
 * (IF-003), model providers (IN-001 adapters, added to the router), and
 * capabilities in the shared registry (EC-001). `content` is imported with
 * the ECC adapter under the plugin's own id (`hello/skill/x`), scanned
 * (EC-006) like any import, and used through the same lookups as ECC content
 * (`hello:x`).
 *
 * Trust: a plugin is code that runs inside UAS as the user. Nothing loads
 * unless its id is in `plugins.enabled` of the user's own config (a project
 * config cannot set it). `main` and `content` must stay inside the plugin
 * folder, `main` must pass the EC-006 scan, and one failing plugin never
 * stops the others. Plugin folders: `<homeDir>/plugins` + `plugins.dirs`.
 */
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import type { Capability } from '../../ecosystem/adapters/interface.js';
import type { CapabilityRegistry } from '../../ecosystem/registry.js';
import { createEccAdapter } from '../../ecosystem/adapters/ecc.js';
import { importCapabilities } from '../../ecosystem/importer.js';
import { scanFiles } from '../../ecosystem/validation.js';
import { bindEccHooks } from '../../ecosystem/ecc-hooks.js';
import {
  HookBlockedError,
  type HookEvent,
  type HookHandler,
  type HooksEngine,
} from '../../infrastructure/hooks/index.js';
import type { ProviderAdapter } from '../../intelligence/providers/interface.js';
import { compareVersions } from '../../intelligence/prompts/registry.js';

/** The manifest file name in a plugin folder. */
export const PLUGIN_MANIFEST = 'uas-plugin.json';

/** Source ids a plugin may not take (they would shadow built-in content). */
const RESERVED_IDS: ReadonlySet<string> = new Set(['ecc', 'uas', 'superpowers', 'gstack', 'ponytail']);

export const PluginManifestSchema = z
  .object({
    /** Also the capability id prefix, so no `/` or `:`. */
    id: z
      .string()
      .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'id: lowercase letters, digits, - or _ (max 64)')
      .refine((id) => !RESERVED_IDS.has(id), 'id is reserved'),
    name: z.string().min(1),
    version: z.string().min(1),
    description: z.string().default(''),
    /** Oldest UAS version the plugin works with. */
    minUasVersion: z.string().optional(),
    /** JS module (in the plugin folder) exporting `activate(api)`. */
    main: z.string().optional(),
    /** ECC-layout content folder (in the plugin folder). */
    content: z.string().optional(),
  })
  .refine((m) => m.main !== undefined || m.content !== undefined, {
    message: 'a plugin needs "main" (code) or "content" (an ECC-layout folder)',
  });

export type PluginManifest = z.infer<typeof PluginManifestSchema>;

/** The extension points a plugin's `activate(api)` gets. */
export interface PluginApi {
  readonly id: string;
  readonly uasVersion: string;
  /** Run `handler` on a lifecycle event (IF-003). Call `block(reason)` in a `PreToolUse` handler to veto the call. */
  registerHook(event: HookEvent, handler: HookHandler): void;
  /** Veto the action the current event announces (throws; use inside a hook handler). */
  block(reason: string): never;
  /** Add a model provider (IN-001 adapter). Route models to it with config `routes`. */
  registerProvider(adapter: ProviderAdapter): void;
  /** Add a capability to the shared registry. Its id must start with `<plugin id>/`, its source be the plugin id. */
  registerCapability(capability: Capability): void;
  log(message: string): void;
}

/** What a plugin's `main` module exports. */
export interface PluginModule {
  activate(api: PluginApi): void | Promise<void>;
  deactivate?(): void | Promise<void>;
}

export type PluginState = 'disabled' | 'loaded' | 'failed';

export interface PluginStatus {
  /** Manifest id (the folder name when the manifest is unreadable). */
  readonly id: string;
  readonly dir: string;
  readonly manifest?: PluginManifest;
  readonly state: PluginState;
  readonly error?: string;
  /** What the plugin added. */
  readonly hooks: number;
  readonly capabilities: readonly string[];
  readonly providers: readonly string[];
}

export interface PluginHostOptions {
  /** Folders whose sub-folders are plugins. Missing folders are skipped. */
  readonly dirs: readonly string[];
  /** Plugin ids to load. Everything else is listed as disabled. */
  readonly enabled: readonly string[];
  readonly uasVersion: string;
  readonly hooks: HooksEngine;
  readonly registry: CapabilityRegistry;
  /** Project root (cwd of content hooks). */
  readonly cwd: string;
  /** Adds a provider to the model router. None = plugins cannot add providers. */
  readonly registerProvider?: (adapter: ProviderAdapter) => void;
  /** Why a plugin folder may not be used (EC-012: signature check), or undefined when it may. */
  readonly quarantineReason?: (dir: string) => string | undefined;
  readonly log?: (line: string) => void;
}

interface Added {
  readonly hooks: string[];
  readonly capabilities: string[];
  readonly providers: string[];
}

/** Resolve `rel` inside `dir`, following symlinks. Throws when it escapes or does not exist. */
export function insidePlugin(dir: string, rel: string): string {
  const target = resolve(dir, rel);
  if (!existsSync(target)) throw new Error(`"${rel}" does not exist in the plugin folder`);
  const realDir = realpathSync(dir);
  const real = realpathSync(target);
  if (real !== realDir && !real.startsWith(realDir + sep)) throw new Error(`"${rel}" is outside the plugin folder`);
  return real;
}

export class PluginHost {
  private readonly statuses = new Map<string, PluginStatus>();
  private readonly modules = new Map<string, PluginModule>();
  private readonly added = new Map<string, Added>();
  private loading: Promise<readonly PluginStatus[]> | undefined;

  constructor(private readonly options: PluginHostOptions) {}

  /** Every plugin folder found, with its manifest or the reason it is unreadable. */
  discover(): Array<{ dir: string; manifest?: PluginManifest; error?: string }> {
    const found: Array<{ dir: string; manifest?: PluginManifest; error?: string }> = [];
    for (const root of this.options.dirs) {
      if (!existsSync(root)) continue;
      for (const entry of readdirSync(root).sort()) {
        const dir = join(root, entry);
        const manifestPath = join(dir, PLUGIN_MANIFEST);
        if (!statSync(dir).isDirectory() || !existsSync(manifestPath)) continue;
        try {
          found.push({ dir, manifest: PluginManifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8'))) });
        } catch (err) {
          found.push({ dir, error: `bad ${PLUGIN_MANIFEST}: ${err instanceof Error ? err.message : String(err)}` });
        }
      }
    }
    return found;
  }

  /** Load every enabled plugin once. Later calls return the first result. */
  load(): Promise<readonly PluginStatus[]> {
    this.loading ??= this.loadAll();
    return this.loading;
  }

  /** Status of every discovered plugin (after `load`). */
  list(): PluginStatus[] {
    return [...this.statuses.values()];
  }

  /** Deactivate a loaded plugin and remove its hooks + capabilities. Providers stay until restart. */
  async unload(id: string): Promise<boolean> {
    const status = this.statuses.get(id);
    if (status?.state !== 'loaded') return false;
    await this.modules.get(id)?.deactivate?.();
    this.modules.delete(id);
    const added = this.added.get(id);
    if (added !== undefined) this.remove(added);
    this.added.delete(id);
    this.statuses.set(id, { ...status, state: 'disabled', hooks: 0, capabilities: [] });
    return true;
  }

  private async loadAll(): Promise<readonly PluginStatus[]> {
    for (const { dir, manifest, error } of this.discover()) {
      const id = manifest?.id ?? basename(dir);
      const base = {
        id,
        dir,
        ...(manifest !== undefined ? { manifest } : {}),
        hooks: 0,
        capabilities: [],
        providers: [],
      };
      const taken = this.statuses.get(id);
      if (taken !== undefined) {
        this.options.log?.(`plugin "${id}" in ${dir} skipped: ${taken.dir} already uses that id`);
        continue;
      }
      if (manifest === undefined) {
        this.statuses.set(id, { ...base, state: 'failed', error: error ?? 'unreadable manifest' });
        continue;
      }
      if (!this.options.enabled.includes(manifest.id)) {
        this.statuses.set(id, { ...base, state: 'disabled' });
        continue;
      }
      const added: Added = { hooks: [], capabilities: [], providers: [] };
      try {
        await this.loadOne(dir, manifest, added);
        this.added.set(id, added);
        this.statuses.set(id, {
          ...base,
          state: 'loaded',
          hooks: added.hooks.length,
          capabilities: added.capabilities,
          providers: added.providers,
        });
      } catch (err) {
        this.remove(added); // a failed plugin leaves no hooks or capabilities behind
        this.statuses.set(id, { ...base, state: 'failed', error: err instanceof Error ? err.message : String(err) });
      }
    }
    return this.list();
  }

  private async loadOne(dir: string, manifest: PluginManifest, added: Added): Promise<void> {
    const { uasVersion } = this.options;
    const quarantine = this.options.quarantineReason?.(dir);
    if (quarantine !== undefined) {
      throw new Error(`in quarantine: ${quarantine}. If you trust these files, run: uas capability approve ${dir}`);
    }
    if (manifest.minUasVersion !== undefined && compareVersions(uasVersion, manifest.minUasVersion) < 0) {
      throw new Error(`needs UAS ${manifest.minUasVersion} or newer (this is ${uasVersion})`);
    }
    if (manifest.content !== undefined) {
      const contentDir = insidePlugin(dir, manifest.content);
      const adapter = createEccAdapter({
        sourceId: manifest.id,
        sourceRepo: `plugin:${manifest.id}`,
        sourceVersion: manifest.version,
        importedBy: 'uas-plugins',
      });
      const result = await importCapabilities(adapter, this.options.registry, contentDir);
      added.capabilities.push(...result.imported.map((c) => c.id));
      // Enabling the plugin is the trust decision for its content hooks too (scan-passed ones only).
      const hooks = result.imported.filter((c) => c.kind === 'hook' && result.activatable.includes(c.id));
      added.hooks.push(...bindEccHooks(this.options.hooks, hooks, { pluginRoot: contentDir, cwd: this.options.cwd }));
    }
    if (manifest.main !== undefined) {
      const mainPath = insidePlugin(dir, manifest.main);
      const scan = scanFiles({ [manifest.main]: readFileSync(mainPath, 'utf8') });
      if (scan.status === 'failed') {
        const rules = [...new Set(scan.findings.filter((f) => f.severity === 'block').map((f) => f.rule))];
        throw new Error(`${manifest.main} failed the security scan (${rules.join(', ')})`);
      }
      const mod = (await import(pathToFileURL(mainPath).href)) as Partial<PluginModule>;
      if (typeof mod.activate !== 'function') throw new Error(`${manifest.main} does not export activate(api)`);
      await mod.activate(this.apiFor(manifest.id, added));
      this.modules.set(manifest.id, mod as PluginModule);
    }
  }

  private apiFor(id: string, added: Added): PluginApi {
    return {
      id,
      uasVersion: this.options.uasVersion,
      registerHook: (event, handler) => {
        added.hooks.push(this.options.hooks.register(event, handler, `plugin:${id}`));
      },
      block: (reason) => {
        throw new HookBlockedError(`${id}: ${reason}`);
      },
      registerProvider: (adapter) => {
        if (this.options.registerProvider === undefined) {
          throw new Error('this runtime has no model router: plugins cannot add providers');
        }
        this.options.registerProvider(adapter);
        added.providers.push(adapter.id);
      },
      registerCapability: (capability) => {
        if (capability.source !== id || !capability.id.startsWith(`${id}/`)) {
          throw new Error(`capability "${capability.id}" must have source "${id}" and an id starting with "${id}/"`);
        }
        this.options.registry.register(capability);
        added.capabilities.push(capability.id);
      },
      log: (message) => this.options.log?.(`[${id}] ${message}`),
    };
  }

  private remove(added: Added): void {
    for (const hookId of added.hooks) this.options.hooks.unregister(hookId);
    for (const capId of added.capabilities) this.options.registry.unregister(capId);
  }
}
