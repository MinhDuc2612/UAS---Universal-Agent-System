/**
 * UAS — ECC capability adapter (EC-003, EC-005, EC-006, EC-007).
 *
 * Discovers and imports ECC's seven capability kinds (agents, commands,
 * skills, rules, hooks, workflows, contexts) from a local ECC checkout into
 * the `CapabilityRegistry`, each with full provenance (source, version,
 * license, copyright, content hash) and an EC-006 security scan recorded in
 * the provenance.
 *
 * Behavior-preserving (EC-007): the adapter reads the source files and wraps
 * them in a UAS `Capability` payload — it never rewrites the original content.
 *
 * License (EC-005): the source license is detected from `LICENSE` and
 * preserved verbatim in provenance; it is never relicensed.
 *
 * Offline: `discover` and `importCapability` only read from `rootDir`.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename, join, relative, sep } from 'node:path';
import type { CapabilityKind, UasId } from '../../types/index.js';
import type { Capability, CapabilityAdapter } from '../adapters/interface.js';
import type { CapabilityProvenance, LicenseId } from '../provenance.js';
import { declaredDependencies } from '../dependencies.js';
import { parseFrontmatter } from '../frontmatter.js';
import { validateCapability } from '../validation.js';
import { detectLicense, extractCopyright, extractLicenseText } from '../license.js';

/** The seven ECC capability kinds this adapter imports. */
export const ECC_KINDS = ['agent', 'command', 'skill', 'rule', 'hook', 'workflow', 'context'] as const;
export type EccKind = (typeof ECC_KINDS)[number];

export interface EccAdapterOptions {
  /** Override the source version (commit). Defaults to the git HEAD of `rootDir`. */
  readonly sourceVersion?: string;
  /** Override the importer identifier recorded in provenance. Defaults to `uas`. */
  readonly importedBy?: string;
  /** Override the source repo id. Defaults to the canonical ECC repo. */
  readonly sourceRepo?: UasId;
  /**
   * Source id: the adapter id and the capability id prefix. Defaults to `ecc`.
   * A plugin with ECC-layout content uses its own id (IP-011), so its
   * capabilities are `<plugin>/<kind>/<name>` and never clash with ECC's.
   */
  readonly sourceId?: UasId;
}

/** Map a source path to its ECC kind. Returns undefined for non-capability paths. */
export function kindForSourcePath(sourcePath: string): EccKind | undefined {
  const p = sourcePath.split(sep).join('/');
  if (p.startsWith('agents/') && p.endsWith('.md')) return 'agent';
  if (p.startsWith('commands/') && p.endsWith('.md')) return 'command';
  if (p.startsWith('skills/') && p.endsWith('SKILL.md')) return 'skill';
  // A rule is a *pack*: one top-level entry under rules/ (a language dir or
  // the README index). `rules/<name>` is the pack path; `rules/<name>/…` are
  // the files inside it (read as a unit, not imported individually).
  if (p.startsWith('rules/')) {
    const rest = p.slice('rules/'.length);
    if (rest.includes('/')) return undefined; // inside a pack — not a unit
    return 'rule';
  }
  if (p === 'hooks/hooks.json' || p.startsWith('hooks/hooks.json#')) return 'hook';
  if (p.startsWith('workflows/') && p.endsWith('.workflow.js')) return 'workflow';
  if (p.startsWith('contexts/') && p.endsWith('.md')) return 'context';
  return undefined;
}

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/** Resolve the git HEAD of a directory, or undefined when not a git repo. */
/** ECC hook profiles (`ECC_HOOK_PROFILE`): which hooks `run-with-flags.js` runs. */
export const ECC_HOOK_PROFILES = ['minimal', 'standard', 'strict'] as const;
export type EccHookProfile = (typeof ECC_HOOK_PROFILES)[number];

/** What ECC's own plugin manifest says about itself. */
export interface EccManifest {
  readonly name: string;
  readonly version: string;
  /** `userConfig.hooks_enabled` default. UAS keeps its own `ecc.hooks` (off by default). */
  readonly hooksEnabled: boolean;
  /** `userConfig.hook_profile` default; an unknown value is `standard`, as in ECC. */
  readonly hookProfile: EccHookProfile;
}

/** Read ECC's plugin manifest: `.claude-plugin/plugin.json`, else `plugins/ecc/plugin.json`. */
export function eccManifest(rootDir: string): EccManifest | undefined {
  for (const rel of ['.claude-plugin/plugin.json', 'plugins/ecc/plugin.json']) {
    const path = join(rootDir, rel);
    if (!existsSync(path)) continue;
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as {
        name?: unknown;
        version?: unknown;
        userConfig?: { hooks_enabled?: { default?: unknown }; hook_profile?: { default?: unknown } };
      };
      const profile = raw.userConfig?.hook_profile?.default;
      return {
        name: typeof raw.name === 'string' ? raw.name : 'ecc',
        version: typeof raw.version === 'string' ? raw.version : 'unknown',
        hooksEnabled: raw.userConfig?.hooks_enabled?.default !== false,
        hookProfile: (ECC_HOOK_PROFILES as readonly unknown[]).includes(profile)
          ? (profile as EccHookProfile)
          : 'standard',
      };
    } catch {
      return undefined; // a broken manifest: no version info, nothing else changes
    }
  }
  return undefined;
}

export function gitHead(rootDir: string): string | undefined {
  try {
    return execFileSync('git', ['--no-pager', 'rev-parse', 'HEAD'], {
      cwd: rootDir,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim();
  } catch {
    return undefined;
  }
}

function listFiles(rootDir: string, dir: string, predicate: (name: string) => boolean): string[] {
  const base = join(rootDir, dir);
  if (!existsSync(base)) return [];
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const entry of readdirSync(d)) {
      const full = join(d, entry);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (predicate(entry)) out.push(relative(rootDir, full).split(sep).join('/'));
    }
  };
  walk(base);
  return out.sort();
}

export class EccAdapter implements CapabilityAdapter {
  readonly id: UasId;
  readonly name = 'ECC';

  private readonly opts: { sourceVersion: string | undefined; importedBy: string; sourceRepo: UasId };
  private versionCache: string | undefined;
  private licenseCache: { license: LicenseId; copyright: string } | undefined;

  constructor(options: EccAdapterOptions = {}) {
    this.id = options.sourceId ?? 'ecc';
    this.opts = {
      sourceVersion: options.sourceVersion,
      importedBy: options.importedBy ?? 'uas',
      sourceRepo: options.sourceRepo ?? 'github.com/affaan-m/ECC',
    };
  }

  /** All capability source paths in the source, one entry per importable unit. */
  discoverPaths(rootDir: string): string[] {
    const paths: string[] = [
      ...listFiles(rootDir, 'agents', (n) => n.endsWith('.md')),
      ...listFiles(rootDir, 'commands', (n) => n.endsWith('.md')),
      ...listFiles(rootDir, 'skills', (n) => n === 'SKILL.md'),
      ...this.rulePackPaths(rootDir),
      ...(existsSync(join(rootDir, 'hooks', 'hooks.json')) ? ['hooks/hooks.json'] : []),
      ...listFiles(rootDir, 'workflows', (n) => n.endsWith('.workflow.js')),
      ...listFiles(rootDir, 'contexts', (n) => n.endsWith('.md')),
    ];
    // hooks/hooks.json expands to one capability per event; the rest are 1:1.
    const expanded = paths.flatMap((p) => (p === 'hooks/hooks.json' ? this.hookEventPaths(rootDir) : [p]));
    return expanded.sort();
  }

  /** Read a rule pack's files (name → text). A pack is a directory or a single file. */
  private rulePackFiles(rootDir: string, sourcePath: string): Record<string, string> {
    const abs = join(rootDir, sourcePath);
    if (statSync(abs).isDirectory()) {
      const files: Record<string, string> = {};
      for (const rel of listFiles(rootDir, sourcePath, (n) => n.endsWith('.md'))) {
        files[rel.slice(sourcePath.length + 1)] = readFileSync(join(rootDir, rel), 'utf8');
      }
      return files;
    }
    return { [basename(sourcePath)]: readFileSync(abs, 'utf8') };
  }

  /** One path per rule pack: each top-level entry under `rules/` (dir or file). */
  private rulePackPaths(rootDir: string): string[] {
    const base = join(rootDir, 'rules');
    if (!existsSync(base)) return [];
    return readdirSync(base)
      .sort()
      .map((entry) => `rules/${entry}`);
  }

  /** One path per hook event in the canonical hooks.json (e.g. `hooks/hooks.json#PreToolUse`). */
  private hookEventPaths(rootDir: string): string[] {
    const raw = readFileSync(join(rootDir, 'hooks', 'hooks.json'), 'utf8');
    const parsed = JSON.parse(raw) as { hooks?: Record<string, unknown> };
    return Object.keys(parsed.hooks ?? {})
      .sort()
      .map((event) => `hooks/hooks.json#${event}`);
  }

  /** Discover all capabilities (read-only). */
  async discover(rootDir: string): Promise<readonly Capability[]> {
    const out: Capability[] = [];
    for (const path of this.discoverPaths(rootDir)) {
      try {
        out.push(this.buildCapability(rootDir, path));
      } catch {
        // A single unreadable/bad file must not abort discovery.
      }
    }
    return out;
  }

  /** Import a single capability by its source path, ready for registration. */
  async importCapability(rootDir: string, sourcePath: string): Promise<Capability> {
    return this.buildCapability(rootDir, sourcePath);
  }

  private buildCapability(rootDir: string, sourcePath: string): Capability {
    const kind = kindForSourcePath(sourcePath);
    if (kind === undefined) {
      throw new Error(`Not an ECC capability path: ${sourcePath}`);
    }

    const { content, files } = this.readSource(rootDir, sourcePath, kind);
    const { data: frontmatter, body } = parseFrontmatter(content);
    const name = this.nameFor(sourcePath, kind, frontmatter);
    const description = this.descriptionFor(kind, frontmatter, body, sourcePath);
    const payload = this.payloadFor(rootDir, kind, frontmatter, body, content, sourcePath);

    const { license, copyright } = this.licenseInfo(rootDir);
    const provenance: CapabilityProvenance = {
      sourceRepo: this.opts.sourceRepo,
      sourceVersion: this.version(rootDir),
      sourcePath,
      license,
      copyright,
      importedAt: new Date().toISOString(),
      importedBy: this.opts.importedBy,
      dependencies: declaredDependencies(this.idFor(kind, name), this.id, frontmatter, body),
      contentHash: sha256(content),
    };

    const capability: Capability = {
      id: this.idFor(kind, name),
      name,
      kind,
      source: this.id,
      description,
      languages: this.languagesFor(kind),
      provenance,
      payload,
      registeredAt: new Date().toISOString(),
    };

    // EC-006: record the security scan in provenance before registration.
    return validateCapability(capability, files);
  }

  /** Read the source file(s) for a capability. `files` is the scan surface. */
  private readSource(
    rootDir: string,
    sourcePath: string,
    kind: EccKind
  ): { content: string; files: Record<string, string> } {
    if (kind === 'hook') {
      // sourcePath is `hooks/hooks.json#<event>`; scan the whole JSON, payload is the event slice.
      const raw = readFileSync(join(rootDir, 'hooks', 'hooks.json'), 'utf8');
      return { content: raw, files: { 'hooks.json': raw } };
    }
    if (kind === 'rule') {
      // A rule pack is a directory (language) or a file (the README index).
      const abs = join(rootDir, sourcePath);
      if (statSync(abs).isDirectory()) {
        const files: Record<string, string> = {};
        for (const rel of listFiles(rootDir, sourcePath, (n) => n.endsWith('.md'))) {
          const raw = readFileSync(join(rootDir, rel), 'utf8');
          if (raw.includes('\u0000')) throw new Error(`Binary file not importable: ${rel}`);
          files[rel.slice(sourcePath.length + 1)] = raw;
        }
        const content = Object.entries(files)
          .map(([name, text]) => `<!-- ${name} -->\n${text}`)
          .join('\n\n');
        return { content, files };
      }
      const raw = readFileSync(abs, 'utf8');
      if (raw.includes('\u0000')) throw new Error(`Binary file not importable: ${sourcePath}`);
      return { content: raw, files: { [basename(sourcePath)]: raw } };
    }
    const raw = readFileSync(join(rootDir, sourcePath), 'utf8');
    if (raw.includes('\u0000')) throw new Error(`Binary file not importable: ${sourcePath}`);
    return { content: raw, files: { [basename(sourcePath)]: raw } };
  }

  private nameFor(sourcePath: string, kind: EccKind, frontmatter: Record<string, unknown>): string {
    if (kind === 'hook') return sourcePath.split('#')[1] ?? 'hook';
    const fmName = frontmatter['name'];
    if (typeof fmName === 'string' && fmName.length > 0) return fmName;
    // commands/rules/contexts have no `name` field — derive from the path.
    // A rule pack is `rules/<name>` (name is the pack, not a file extension).
    const base = kind === 'rule' ? sourcePath.slice('rules/'.length) : basename(sourcePath);
    // `orch-review.workflow.js` → `orch-review` (the name its `meta` uses).
    return base.replace(/(\.workflow)?\.js$|\.md$/, '');
  }

  private descriptionFor(
    kind: EccKind,
    frontmatter: Record<string, unknown>,
    body: string,
    sourcePath: string
  ): string {
    const fmDesc = frontmatter['description'];
    if (typeof fmDesc === 'string' && fmDesc.length > 0) return fmDesc;
    if (kind === 'rule') return `ECC rule pack: ${sourcePath.slice('rules/'.length)}`;
    // First non-empty, non-heading line of the body as a fallback.
    const line = body
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith('#') && !l.startsWith('---'));
    return line ?? `ECC ${kind}`;
  }

  private payloadFor(
    rootDir: string,
    kind: EccKind,
    frontmatter: Record<string, unknown>,
    body: string,
    content: string,
    sourcePath: string
  ): unknown {
    switch (kind) {
      case 'agent':
      case 'command':
      case 'skill':
        return { frontmatter, body };
      case 'rule':
        // A rule pack: the set of rule files (name → text) that make up the pack.
        return { files: this.rulePackFiles(rootDir, sourcePath), body };
      case 'context':
        return { body };
      case 'workflow':
        return { source: content };
      case 'hook': {
        const event = sourcePath.split('#')[1] ?? '';
        const parsed = JSON.parse(content) as { hooks?: Record<string, unknown> };
        return { event, hooks: parsed.hooks?.[event] ?? [] };
      }
    }
  }

  private languagesFor(kind: EccKind): readonly string[] {
    if (kind === 'hook') return ['json'];
    if (kind === 'workflow') return ['javascript'];
    return ['markdown'];
  }

  private idFor(kind: CapabilityKind, name: string): UasId {
    return `${this.id}/${kind}/${name}`;
  }

  private version(rootDir: string): string {
    if (this.opts.sourceVersion) return this.opts.sourceVersion;
    if (this.versionCache === undefined)
      this.versionCache = gitHead(rootDir) ?? eccManifest(rootDir)?.version ?? 'unknown';
    return this.versionCache;
  }

  private licenseInfo(rootDir: string): { license: LicenseId; copyright: string } {
    if (this.licenseCache) return this.licenseCache;
    const text = extractLicenseText(rootDir);
    if (text) {
      this.licenseCache = { license: detectLicense(text), copyright: extractCopyright(text, 'ECC authors') };
    } else {
      this.licenseCache = { license: 'Unknown', copyright: 'ECC authors' };
    }
    return this.licenseCache;
  }
}

/** Build an ECC adapter rooted at the given directory. */
export function createEccAdapter(options: EccAdapterOptions = {}): EccAdapter {
  return new EccAdapter(options);
}
