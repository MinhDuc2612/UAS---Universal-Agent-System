/**
 * UAS — Superpowers capability adapter (EC-010).
 *
 * Superpowers distributes capabilities as `SKILL.md` files — the same
 * frontmatter + Markdown format the ECC skill adapter already reads. This
 * adapter is therefore SKILL.md-compatible: it discovers and imports any
 * `SKILL.md` under a source root, preserving provenance and running the
 * EC-006 security scan. Other sources made of `SKILL.md` files can reuse it
 * with `sourceId`, `name`, `sourceRepo` and `include`.
 *
 * Behavior-preserving (EC-007): reads the source and wraps it in a UAS
 * `Capability`; it never rewrites the original. Offline: reads only `rootDir`.
 *
 * The source repo/version are not hard-coded — Superpowers has no single
 * canonical commit pinned in UAS — so callers pass them via options (or the
 * adapter derives the version from git HEAD when the root is a git repo).
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename, join, relative, sep } from 'node:path';
import type { UasId } from '../../types/index.js';
import type { Capability, CapabilityAdapter } from '../adapters/interface.js';
import type { CapabilityProvenance, LicenseId } from '../provenance.js';
import { declaredDependencies } from '../dependencies.js';
import { parseFrontmatter } from '../frontmatter.js';
import { validateCapability } from '../validation.js';
import { detectLicense, extractLicenseText, extractCopyright } from '../license.js';

export interface SuperpowersAdapterOptions {
  /** Source id: the adapter id and the start of each capability id. Default `superpowers`. */
  readonly sourceId?: UasId;
  /** Source name for people. Default `Superpowers`. */
  readonly name?: string;
  /** Which `SKILL.md` paths to import (relative, with `/`). Default: all. */
  readonly include?: (path: string) => boolean;
  /** Source repo id recorded in provenance. Defaults to the Superpowers repo. */
  readonly sourceRepo?: UasId;
  /** Source version (commit). Defaults to git HEAD of `rootDir`, else `unknown`. */
  readonly sourceVersion?: string;
  /** Importer identifier. Defaults to `uas`. */
  readonly importedBy?: string;
}

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function gitHead(rootDir: string): string | undefined {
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

export class SuperpowersAdapter implements CapabilityAdapter {
  readonly id: UasId;
  readonly name: string;

  private readonly opts: { sourceRepo: UasId; sourceVersion: string | undefined; importedBy: string };
  private readonly include: (path: string) => boolean;
  private versionCache: string | undefined;
  private licenseCache: { license: LicenseId; copyright: string } | undefined;

  constructor(options: SuperpowersAdapterOptions = {}) {
    this.id = options.sourceId ?? 'superpowers';
    this.name = options.name ?? 'Superpowers';
    this.include = options.include ?? (() => true);
    this.opts = {
      sourceRepo: options.sourceRepo ?? 'github.com/obra/superpowers',
      sourceVersion: options.sourceVersion,
      importedBy: options.importedBy ?? 'uas',
    };
  }

  /** All `SKILL.md` paths under the source root. Hidden folders and `node_modules` hold copies, not sources. */
  discoverPaths(rootDir: string): string[] {
    const out: string[] = [];
    const walk = (dir: string): void => {
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.startsWith('.') || entry === 'node_modules') continue;
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) walk(full);
        else if (entry === 'SKILL.md') out.push(relative(rootDir, full).split(sep).join('/'));
      }
    };
    walk(rootDir);
    return out.filter(this.include).sort();
  }

  async discover(rootDir: string): Promise<readonly Capability[]> {
    const out: Capability[] = [];
    for (const path of this.discoverPaths(rootDir)) {
      try {
        out.push(this.buildCapability(rootDir, path));
      } catch {
        // A single bad file must not abort discovery.
      }
    }
    return out;
  }

  async importCapability(rootDir: string, sourcePath: string): Promise<Capability> {
    return this.buildCapability(rootDir, sourcePath);
  }

  private buildCapability(rootDir: string, sourcePath: string): Capability {
    const content = readFileSync(join(rootDir, sourcePath), 'utf8');
    if (content.includes('\u0000')) throw new Error(`Binary file not importable: ${sourcePath}`);
    const { data: frontmatter, body } = parseFrontmatter(content);

    const name =
      typeof frontmatter['name'] === 'string' && (frontmatter['name'] as string).length > 0
        ? (frontmatter['name'] as string)
        : basename(basename(sourcePath, '.md') === 'SKILL.md' ? sourcePath : sourcePath).replace(/\.md$/, '');
    const description =
      typeof frontmatter['description'] === 'string' && (frontmatter['description'] as string).length > 0
        ? (frontmatter['description'] as string)
        : `${this.name} skill`;

    const { license, copyright } = this.licenseInfo(rootDir);
    const provenance: CapabilityProvenance = {
      sourceRepo: this.opts.sourceRepo,
      sourceVersion: this.version(rootDir),
      sourcePath,
      license,
      copyright,
      importedAt: new Date().toISOString(),
      importedBy: this.opts.importedBy,
      dependencies: declaredDependencies(`${this.id}/skill/${name}`, this.id, frontmatter, body),
      contentHash: sha256(content),
    };

    const capability: Capability = {
      id: `${this.id}/skill/${name}`,
      name,
      kind: 'skill',
      source: this.id,
      description,
      languages: ['markdown'],
      provenance,
      payload: { frontmatter, body },
      registeredAt: new Date().toISOString(),
    };
    return validateCapability(capability, { 'SKILL.md': content });
  }

  /** Resolved source version: the option, else git HEAD of `rootDir`, else `unknown`. */
  version(rootDir: string): string {
    if (this.opts.sourceVersion) return this.opts.sourceVersion;
    if (this.versionCache === undefined) this.versionCache = gitHead(rootDir) ?? 'unknown';
    return this.versionCache;
  }

  private licenseInfo(rootDir: string): { license: LicenseId; copyright: string } {
    if (this.licenseCache) return this.licenseCache;
    const text = extractLicenseText(rootDir);
    if (text) {
      this.licenseCache = { license: detectLicense(text), copyright: extractCopyright(text, `${this.name} authors`) };
    } else {
      this.licenseCache = { license: 'Unknown', copyright: `${this.name} authors` };
    }
    return this.licenseCache;
  }
}

/** Build a Superpowers adapter. */
export function createSuperpowersAdapter(options: SuperpowersAdapterOptions = {}): SuperpowersAdapter {
  return new SuperpowersAdapter(options);
}
