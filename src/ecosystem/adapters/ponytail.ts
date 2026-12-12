/**
 * UAS — Ponytail capability adapter (EC-011).
 *
 * Ponytail (`github.com/DietrichGebert/ponytail`, MIT) ships two kinds of
 * capability:
 *
 * - skills at `skills/<name>/SKILL.md` — the same frontmatter + Markdown
 *   format Superpowers uses, so they are imported by a private
 *   `SuperpowersAdapter` restricted to `skills/**`;
 * - commands at `commands/<name>.toml` — a two-line file with
 *   `description = "…"` and `prompt = "…"`. The quoted text uses JSON
 *   escapes, so it is read with `JSON.parse`. A `{{args}}` placeholder means
 *   the user's arguments and becomes `$ARGUMENTS` (which UAS fills in).
 *
 * Behavior-preserving (EC-007): reads the source and wraps it in a UAS
 * `Capability`; it never rewrites the original. Offline: reads only `rootDir`.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { UasId } from '../../types/index.js';
import type { Capability, CapabilityAdapter } from '../adapters/interface.js';
import type { CapabilityProvenance, LicenseId } from '../provenance.js';
import { validateCapability } from '../validation.js';
import { detectLicense, extractLicenseText, extractCopyright } from '../license.js';
import { SuperpowersAdapter, type SuperpowersAdapterOptions } from './superpowers.js';

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * Read a `key = "value"` line from a Ponytail command file. The quoted text
 * uses JSON escapes, so the value is recovered with `JSON.parse`.
 */
function tomlString(content: string, key: string): string | undefined {
  const match = new RegExp(`^${key}\\s*=\\s*(".*")\\s*$`, 'm').exec(content);
  const raw = match?.[1];
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw) as string;
  } catch {
    return undefined;
  }
}

export class PonytailAdapter implements CapabilityAdapter {
  readonly id: UasId = 'ponytail';
  readonly name = 'Ponytail';

  private readonly skills: SuperpowersAdapter;
  private readonly importedBy: string;
  private licenseCache: { license: LicenseId; copyright: string } | undefined;

  constructor(options: SuperpowersAdapterOptions = {}) {
    this.skills = new SuperpowersAdapter({
      sourceId: 'ponytail',
      name: 'Ponytail',
      sourceRepo: 'github.com/DietrichGebert/ponytail',
      include: (p) => p.startsWith('skills/'),
      ...options,
    });
    this.importedBy = options.importedBy ?? 'uas';
  }

  async discover(rootDir: string): Promise<readonly Capability[]> {
    const out: Capability[] = [...(await this.skills.discover(rootDir))];
    let files: string[] = [];
    try {
      files = readdirSync(join(rootDir, 'commands'))
        .filter((f) => f.endsWith('.toml'))
        .sort();
    } catch {
      files = [];
    }
    for (const file of files) {
      try {
        out.push(this.buildCommand(rootDir, `commands/${file}`));
      } catch {
        // A single bad file must not abort discovery.
      }
    }
    return out;
  }

  async importCapability(rootDir: string, sourcePath: string): Promise<Capability> {
    return sourcePath.endsWith('.toml')
      ? this.buildCommand(rootDir, sourcePath)
      : this.skills.importCapability(rootDir, sourcePath);
  }

  private buildCommand(rootDir: string, sourcePath: string): Capability {
    const content = readFileSync(join(rootDir, sourcePath), 'utf8');
    const description = tomlString(content, 'description');
    const prompt = tomlString(content, 'prompt');
    if (prompt === undefined) throw new Error(`Ponytail command has no prompt: ${sourcePath}`);

    const fileName = basename(sourcePath);
    const name = fileName.slice(0, -'.toml'.length);
    const body = prompt.replaceAll('{{args}}', '$ARGUMENTS');
    const { license, copyright } = this.licenseInfo(rootDir);
    const provenance: CapabilityProvenance = {
      sourceRepo: 'github.com/DietrichGebert/ponytail',
      sourceVersion: this.skills.version(rootDir),
      sourcePath,
      license,
      copyright,
      importedAt: new Date().toISOString(),
      importedBy: this.importedBy,
      dependencies: [],
      contentHash: sha256(content),
    };

    const capability: Capability = {
      id: `ponytail/command/${name}`,
      name,
      kind: 'command',
      source: this.id,
      description: description ?? 'Ponytail command',
      languages: ['markdown'],
      provenance,
      payload: { frontmatter: { description }, body },
      registeredAt: new Date().toISOString(),
    };
    return validateCapability(capability, { [fileName]: content });
  }

  private licenseInfo(rootDir: string): { license: LicenseId; copyright: string } {
    if (this.licenseCache) return this.licenseCache;
    const text = extractLicenseText(rootDir);
    if (text) {
      this.licenseCache = { license: detectLicense(text), copyright: extractCopyright(text, 'Ponytail authors') };
    } else {
      this.licenseCache = { license: 'Unknown', copyright: 'Ponytail authors' };
    }
    return this.licenseCache;
  }
}

/** Build a Ponytail adapter. */
export function createPonytailAdapter(options: SuperpowersAdapterOptions = {}): PonytailAdapter {
  return new PonytailAdapter(options);
}
