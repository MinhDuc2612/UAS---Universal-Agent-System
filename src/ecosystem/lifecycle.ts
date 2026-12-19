/**
 * UAS — Capability lifecycle (EC-008, EC-012): install, update, quarantine, rollback.
 *
 * A source is a folder of capabilities (ECC layout, or `SKILL.md` files for
 * Superpowers). `install` copies it to `<home>/capabilities/<id>/<hash>` and:
 *
 * 1. checks the signature. A source that is not trusted goes to quarantine:
 *    it is kept, it is never used, and the version in use does not change.
 *    `approve` releases exactly these files (by hash).
 * 2. checks the new version against the one in use: every capability is
 *    loaded, and one that worked before must still work; nothing that another
 *    capability needs may disappear; the UAS version must be new enough. If
 *    not, the new version is dropped and the old one stays.
 * 3. only then makes it current. The old version stays on disk for `rollback`.
 *
 * Each start checks the files again. If they changed after the install, UAS
 * goes back to the previous version, or uses nothing from that source.
 *
 * ponytail: no lock on `state.json`; one user installs one source at a time.
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import type { AuditLog } from '../security/audit-log.js';
import { compareVersions } from '../intelligence/prompts/registry.js';
import { createEccAdapter, gitHead } from './adapters/ecc.js';
import type { Capability, CapabilityAdapter } from './adapters/interface.js';
import { createSuperpowersAdapter } from './adapters/superpowers.js';
import { createGstackAdapter } from './adapters/gstack.js';
import { createPonytailAdapter } from './adapters/ponytail.js';
import { resolveDependencies, type MissingDependency } from './dependencies.js';
import { importCapabilities } from './importer.js';
import { InheritedContent, type InheritedContentOptions } from './inherited.js';
import { CapabilityRegistry } from './registry.js';
import { SIGNATURE_FILE, verifySource, type SourceTrust } from './signing.js';
import { compileWorkflow } from './workflow-runner.js';

/** Sources with their own format. Every other id uses the ECC layout (agents/, skills/, …). */
const ADAPTERS: ReadonlyMap<string, (sourceVersion: string) => CapabilityAdapter> = new Map<
  string,
  (sourceVersion: string) => CapabilityAdapter
>([
  ['superpowers', (sourceVersion: string) => createSuperpowersAdapter({ sourceVersion })],
  ['gstack', (sourceVersion: string) => createGstackAdapter({ sourceVersion })],
  ['ponytail', (sourceVersion: string) => createPonytailAdapter({ sourceVersion })],
]);

function adapterFor(id: string, sourceVersion: string): CapabilityAdapter {
  return (
    ADAPTERS.get(id)?.(sourceVersion) ??
    createEccAdapter({ sourceVersion, ...(id !== 'ecc' ? { sourceId: id, sourceRepo: `local:${id}` } : {}) })
  );
}

export const SOURCE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const EntrySchema = z.object({
  /** Folder name in `<home>/capabilities/<id>/`. */
  dir: z.string().regex(/^[0-9a-f]{16}$/),
  version: z.string(),
  hash: z.string(),
  signed: z.boolean(),
  installedAt: z.string(),
  /** Why it is in quarantine. */
  reason: z.string().exactOptional(),
});
type Entry = z.infer<typeof EntrySchema>;

const SourceSchema = z.object({
  /** The folder it came from; an update without a folder reads it again. */
  from: z.string(),
  current: EntrySchema.exactOptional(),
  previous: EntrySchema.exactOptional(),
  quarantined: EntrySchema.exactOptional(),
});
export type InstalledSource = z.infer<typeof SourceSchema>;

const StateSchema = z.object({
  format: z.literal(1),
  /** Folder hashes that the user approved. */
  approved: z.array(z.string()),
  sources: z.record(z.string().regex(SOURCE_ID), SourceSchema),
});

interface State {
  readonly approved: readonly string[];
  readonly sources: Map<string, InstalledSource>;
}

export interface UpdateCheck {
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly string[];
  /** Each one stops the install (unless forced). */
  readonly problems: readonly string[];
  /** New capabilities that cannot be used, and needed things that are not there. */
  readonly warnings: readonly string[];
}

export interface InstallResult {
  readonly state: 'installed' | 'unchanged' | 'quarantined' | 'refused';
  readonly id: string;
  readonly version: string;
  readonly signed: boolean;
  /** The version in use before. */
  readonly from?: string;
  /** Why it is in quarantine. */
  readonly reason?: string;
  readonly check?: UpdateCheck;
}

export interface CapabilityStoreOptions extends InheritedContentOptions {
  readonly homeDir: string;
  readonly uasVersion: string;
  /** Public keys (PEM) of publishers the user trusts. With one or more, an unsigned source is quarantined. */
  readonly trustedKeys?: readonly string[];
  readonly audit?: AuditLog;
}

const missingText = (m: MissingDependency): string => `${m.neededBy} needs ${m.id}, which is not installed`;

const missingIn = (registry: CapabilityRegistry): readonly MissingDependency[] =>
  resolveDependencies(
    registry,
    registry.list().map((c) => c.id)
  ).missing;

/** Load one capability the way a run does. Returns why it does not work, or undefined. */
export function testCapability(content: InheritedContent, cap: Capability): string | undefined {
  const refused = content.usable(cap);
  if (refused !== undefined) return refused.replace(`Capability ${cap.id} cannot be activated: `, '');
  try {
    const payload = cap.payload as { body?: string; source?: string; hooks?: unknown };
    if (cap.kind === 'workflow') compileWorkflow(payload.source ?? '');
    else if (cap.kind === 'hook') {
      if (!Array.isArray(payload.hooks)) throw new Error('its hooks are not a list');
    } else if ((payload.body ?? '').trim() === '') throw new Error('it has no text');
    return undefined;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** Test everything in a registry: what does not load, and what is missing (EC-013). */
export function checkContent(content: InheritedContent): { tested: number; failed: string[]; missing: string[] } {
  const caps = content.registry.list();
  return {
    tested: caps.length,
    failed: caps.flatMap((cap) => {
      const why = testCapability(content, cap);
      return why === undefined ? [] : [`${cap.id}: ${why}`];
    }),
    missing: missingIn(content.registry).map(missingText),
  };
}

export class CapabilityStore {
  private readonly root: string;
  private readonly keys: readonly string[];

  constructor(private readonly options: CapabilityStoreOptions) {
    this.root = join(options.homeDir, 'capabilities');
    this.keys = options.trustedKeys ?? [];
  }

  /** True when something was installed at some time. Cheap: it does not read the state. */
  get hasSources(): boolean {
    return existsSync(join(this.root, 'state.json'));
  }

  /** Every installed source by id. */
  list(): ReadonlyMap<string, InstalledSource> {
    return this.read().sources;
  }

  /** The folder in use for a source. */
  dir(id: string): string | undefined {
    const current = this.read().sources.get(id)?.current;
    return current === undefined ? undefined : this.pathOf(id, current);
  }

  /** Why the installed version of a source is not used now, or undefined. */
  blocked(id: string): string | undefined {
    const { sources, approved } = this.read();
    const current = sources.get(id)?.current;
    return current === undefined ? undefined : this.damage(id, current, approved);
  }

  /** Why a folder (ECC root, plugin) may not be used, or undefined when it may (EC-012). */
  quarantineReason(dir: string): string | undefined {
    if (this.keys.length === 0 && !existsSync(join(dir, SIGNATURE_FILE))) return undefined; // nothing to check
    try {
      return this.refusal(verifySource(dir, this.keys), this.read().approved);
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  /** Install a source, or update it. Without `from`, reads the folder it came from. */
  async install(id: string, from?: string, options: { readonly force?: boolean } = {}): Promise<InstallResult> {
    if (!SOURCE_ID.test(id)) throw new Error(`Bad name "${id}": use lowercase letters, digits, - or _`);
    const source = this.read().sources.get(id);
    const origin = from !== undefined ? resolve(from) : source?.from;
    if (origin === undefined) throw new Error(`"${id}" is not installed. Give its folder.`);
    if (!existsSync(origin) || !statSync(origin).isDirectory()) throw new Error(`Not a folder: ${origin}`);

    // Copy first, then check the copy: the files that are checked are the files that are used.
    const base = join(this.root, id);
    mkdirSync(base, { recursive: true, mode: 0o700 });
    const staging = mkdtempSync(join(base, '.new-'));
    try {
      const real = realpathSync(origin);
      const repo = join(real, '.git');
      cpSync(real, staging, { recursive: true, verbatimSymlinks: true, filter: (path) => path !== repo });
      const trust = verifySource(staging, this.keys);
      const signed = trust.status === 'trusted';
      const commit = existsSync(repo) ? gitHead(real)?.slice(0, 12) : undefined;
      const entry: Entry = {
        dir: trust.hash.slice(0, 16),
        version: (signed ? trust.version : undefined) ?? commit ?? trust.hash.slice(0, 12),
        hash: trust.hash,
        signed,
        installedAt: new Date().toISOString(),
      };
      if (source?.current?.hash === entry.hash && source.current.signed === signed) {
        return { state: 'unchanged', id, version: source.current.version, signed };
      }
      rmSync(this.pathOf(id, entry), { recursive: true, force: true });
      renameSync(staging, this.pathOf(id, entry));

      const reason = this.refusal(trust, this.read().approved);
      if (reason === undefined) return await this.activate(id, entry, origin, options.force ?? false);
      this.change(id, (s) => ({ ...s, from: origin, quarantined: { ...entry, reason } }));
      this.audit('capability.quarantine', id, 'denied', { version: entry.version, hash: entry.hash, reason });
      return { state: 'quarantined', id, version: entry.version, signed, reason };
    } finally {
      rmSync(staging, { recursive: true, force: true });
      this.prune(id);
    }
  }

  /**
   * The user looked at the files and trusts them. `target` is an installed
   * source or a folder. Only these exact files are approved. Resolves to the
   * install result when a version was waiting in quarantine.
   */
  async approve(target: string, options: { readonly force?: boolean } = {}): Promise<InstallResult | undefined> {
    const source = this.read().sources.get(target);
    const waiting = source?.quarantined;
    const folder = waiting !== undefined ? this.pathOf(target, waiting) : (this.dir(target) ?? resolve(target));
    if (!existsSync(folder)) throw new Error(`"${target}" is not an installed source and not a folder`);
    const { hash } = verifySource(folder, this.keys);
    if (waiting !== undefined && hash !== waiting.hash) {
      throw new Error('The files in quarantine changed. Install the source again.');
    }
    const state = this.read();
    this.write({ ...state, approved: [...new Set([...state.approved, hash])] });
    this.audit('capability.approve', target, 'ok', { hash });
    if (source === undefined || waiting === undefined) return undefined;
    const entry: Entry = { ...waiting };
    delete entry.reason;
    try {
      return await this.activate(target, entry, source.from, options.force ?? false);
    } finally {
      this.prune(target);
    }
  }

  /** Go back to the version before. A second call goes forward again. */
  rollback(id: string): { readonly from?: string; readonly to: string } {
    const state = this.read();
    const source = state.sources.get(id);
    if (source?.previous === undefined) throw new Error(`"${id}" has no older version`);
    const why = this.damage(id, source.previous, state.approved);
    if (why !== undefined) throw new Error(`The older version of "${id}" cannot be used: ${why}`);
    const { current, previous, ...rest } = source;
    this.change(id, () => ({ ...rest, current: previous, ...(current !== undefined ? { previous: current } : {}) }));
    const moved = { ...(current !== undefined ? { from: current.version } : {}), to: previous.version };
    this.audit('capability.rollback', id, 'ok', moved);
    return moved;
  }

  /** Delete a source and all its versions. False when it is not installed. */
  remove(id: string): boolean {
    const state = this.read();
    if (!state.sources.delete(id)) return false;
    this.write(state);
    rmSync(join(this.root, id), { recursive: true, force: true });
    this.audit('capability.remove', id, 'ok', {});
    return true;
  }

  /** Put every installed source in `registry`, except `skip`. Files that changed are never used. */
  async load(registry: CapabilityRegistry, skip: readonly string[] = []): Promise<void> {
    const { sources, approved } = this.read();
    for (const [id, source] of sources) {
      if (source.current === undefined || skip.includes(id)) continue;
      let entry = source.current;
      let why = this.damage(id, entry, approved);
      const { previous, ...rest } = source;
      if (why !== undefined && previous !== undefined && this.damage(id, previous, approved) === undefined) {
        const quarantined = { ...entry, reason: why };
        this.change(id, () => ({ ...rest, current: previous, quarantined }));
        this.audit('capability.rollback', id, 'ok', { from: entry.version, to: previous.version, reason: why });
        entry = previous;
        why = undefined;
      }
      const dir = this.pathOf(id, entry);
      if (!existsSync(dir)) continue;
      const quarantine = why !== undefined ? { quarantine: why } : {};
      await importCapabilities(adapterFor(id, entry.version), registry, dir, quarantine);
    }
  }

  /** Check the new version next to everything else that is installed (EC-008). */
  private async checkUpdate(id: string, entry: Entry): Promise<UpdateCheck> {
    const dir = this.pathOf(id, entry);
    const before = new CapabilityRegistry();
    await this.load(before);
    const after = new CapabilityRegistry();
    await this.load(after, [id]);
    const { imported } = await importCapabilities(adapterFor(id, entry.version), after, dir);
    const oldContent = new InheritedContent(before, this.options);
    const newContent = new InheritedContent(after, this.options);

    const problems: string[] = [];
    const warnings: string[] = [];
    const { minUasVersion } = verifySource(dir, this.keys);
    if (minUasVersion !== undefined && compareVersions(this.options.uasVersion, minUasVersion) < 0) {
      problems.push(`it needs UAS ${minUasVersion} or newer (this is ${this.options.uasVersion})`);
    }
    const added: string[] = [];
    const changed: string[] = [];
    let working = 0;
    for (const cap of imported) {
      const old = before.get(cap.id);
      if (old === undefined) added.push(cap.id);
      else if (old.provenance.contentHash !== cap.provenance.contentHash) changed.push(cap.id);
      const why = testCapability(newContent, cap);
      if (why === undefined) working++;
      else if (old !== undefined && testCapability(oldContent, old) === undefined) {
        problems.push(`${cap.id} worked before and does not work now: ${why}`);
      } else warnings.push(`${cap.id} cannot be used: ${why}`);
      if (changed.includes(cap.id) && this.options.reviewed?.includes(cap.id) === true) {
        warnings.push(`${cap.id} is in your "reviewed" list and its text changed: read it again`);
      }
    }
    if (imported.length === 0) problems.push('the folder has no capabilities that UAS knows');
    else if (working === 0) problems.push('nothing in it can be used');
    const removed = before
      .search({ source: id })
      .map((c) => c.id)
      .filter((old) => after.get(old) === undefined);
    for (const m of missingIn(after)) {
      if (removed.includes(m.id)) problems.push(`${m.neededBy} needs ${m.id}, which the new version does not have`);
      else if (m.neededBy.startsWith(`${id}/`)) warnings.push(missingText(m));
    }
    return { added, removed, changed, problems, warnings };
  }

  private async activate(id: string, entry: Entry, from: string, force: boolean): Promise<InstallResult> {
    const check = await this.checkUpdate(id, entry);
    const old = this.read().sources.get(id)?.current;
    const about = {
      id,
      version: entry.version,
      signed: entry.signed,
      ...(old !== undefined ? { from: old.version } : {}),
      check,
    };
    if (check.problems.length > 0 && !force) {
      const problems = check.problems.slice(0, 20);
      this.audit('capability.refuse', id, 'denied', { version: entry.version, hash: entry.hash, problems });
      return { state: 'refused', ...about };
    }
    this.change(id, ({ current, previous }) => {
      const older = current?.hash === entry.hash ? previous : current;
      return { from, current: entry, ...(older !== undefined ? { previous: older } : {}) };
    });
    const { version, hash, signed } = entry;
    this.audit('capability.install', id, 'ok', { version, hash, signed, forced: check.problems.length > 0 });
    return { state: 'installed', ...about };
  }

  /** Why a checked folder may not be used, or undefined. */
  private refusal(trust: SourceTrust, approved: readonly string[]): string | undefined {
    if (trust.status === 'trusted' || approved.includes(trust.hash)) return undefined;
    if (trust.status === 'unsigned' && this.keys.length === 0) return undefined; // the user chose the folder and set no keys
    return trust.reason ?? 'it is not trusted';
  }

  /** Why an installed version may not be used now, or undefined. */
  private damage(id: string, entry: Entry, approved: readonly string[]): string | undefined {
    try {
      const trust = verifySource(this.pathOf(id, entry), this.keys);
      return trust.hash !== entry.hash ? 'its files changed after the install' : this.refusal(trust, approved);
    } catch (err) {
      return `its files cannot be read (${err instanceof Error ? err.message : String(err)})`;
    }
  }

  private pathOf(id: string, entry: Entry): string {
    return join(this.root, id, entry.dir);
  }

  private read(): State {
    const file = join(this.root, 'state.json');
    if (!existsSync(file)) return { approved: [], sources: new Map() };
    try {
      const state = StateSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
      return { approved: state.approved, sources: new Map(Object.entries(state.sources)) };
    } catch (err) {
      throw new Error(`${file} is damaged. Delete it and install the sources again.`, { cause: err });
    }
  }

  private write(state: State): void {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const file = join(this.root, 'state.json');
    const body = { format: 1, approved: state.approved, sources: Object.fromEntries(state.sources) };
    writeFileSync(`${file}.tmp`, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  }

  private change(id: string, update: (source: InstalledSource) => InstalledSource): void {
    const state = this.read();
    state.sources.set(id, update(state.sources.get(id) ?? { from: '' }));
    this.write(state);
  }

  /** Delete versions that nothing points to. */
  private prune(id: string): void {
    const source = this.read().sources.get(id);
    const base = join(this.root, id);
    if (source === undefined) {
      rmSync(base, { recursive: true, force: true });
      return;
    }
    const keep = new Set([source.current?.dir, source.previous?.dir, source.quarantined?.dir]);
    for (const name of readdirSync(base)) {
      if (!keep.has(name)) rmSync(join(base, name), { recursive: true, force: true });
    }
  }

  private audit(action: string, target: string, outcome: 'ok' | 'denied', context: Record<string, unknown>): void {
    this.options.audit?.record({ action, target, outcome, context });
  }
}
