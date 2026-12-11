/**
 * UAS — Versioned artifacts (SE-008): files, reports, patches, diagrams.
 *
 * `<cwd>/.uas/artifacts/<name>/v<n>/<file>` + `meta.json` (kind, sha256,
 * bytes, session). Saving under an existing name adds a version; old
 * versions stay until retention (SG-007, `retention.artifactDays`) removes them.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { AuditLog } from '../security/audit-log.js';
import { sha256 } from '../security/signature.js';

export type ArtifactKind = 'file' | 'report' | 'patch' | 'diagram';

export interface ArtifactMeta {
  readonly name: string;
  readonly version: number;
  readonly kind: ArtifactKind;
  readonly file: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly createdAt: string;
  readonly session?: string;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export class ArtifactStore {
  readonly dir: string;

  constructor(
    cwd: string,
    private readonly audit?: AuditLog
  ) {
    this.dir = join(cwd, '.uas', 'artifacts');
  }

  private versionsOf(name: string): number[] {
    const d = join(this.dir, name);
    if (!existsSync(d)) return [];
    return readdirSync(d)
      .map((v) => /^v(\d+)$/.exec(v)?.[1])
      .filter((v): v is string => v !== undefined)
      .map(Number)
      .sort((a, b) => a - b);
  }

  save(
    name: string,
    data: string | Buffer,
    opts: { kind: ArtifactKind; file?: string; session?: string; actor?: string }
  ): ArtifactMeta {
    if (!NAME.test(name)) throw new Error(`bad artifact name "${name}"`);
    const buf = typeof data === 'string' ? Buffer.from(data) : data;
    const version = (this.versionsOf(name).at(-1) ?? 0) + 1;
    const file = basename(opts.file ?? `${name}.${opts.kind === 'patch' ? 'diff' : 'txt'}`);
    const dir = join(this.dir, name, `v${version}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, file), buf);
    const meta: ArtifactMeta = {
      name,
      version,
      kind: opts.kind,
      file,
      bytes: buf.length,
      sha256: sha256(buf),
      createdAt: new Date().toISOString(),
      ...(opts.session !== undefined ? { session: opts.session } : {}),
    };
    writeFileSync(join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
    this.audit?.record({
      ...(opts.actor !== undefined ? { actor: opts.actor } : {}),
      action: 'artifact.save',
      target: `${name}@v${version}`,
      outcome: 'ok',
      context: { kind: meta.kind, sha256: meta.sha256, bytes: meta.bytes },
    });
    return meta;
  }

  /** Every version of `name` (oldest first), or the latest of every artifact. */
  list(name?: string): ArtifactMeta[] {
    if (name !== undefined) {
      if (!NAME.test(name)) return [];
      return this.versionsOf(name)
        .map((v) => this.meta(name, v))
        .filter((m): m is ArtifactMeta => m !== undefined);
    }
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .map((n) => this.meta(n, this.versionsOf(n).at(-1) ?? 0))
      .filter((m): m is ArtifactMeta => m !== undefined);
  }

  private meta(name: string, version: number): ArtifactMeta | undefined {
    const p = join(this.dir, name, `v${version}`, 'meta.json');
    return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as ArtifactMeta) : undefined;
  }

  /** Latest version unless `version` is given. */
  read(name: string, version?: number): { meta: ArtifactMeta; data: Buffer } | undefined {
    if (!NAME.test(name)) return undefined;
    const meta = this.meta(name, version ?? this.versionsOf(name).at(-1) ?? 0);
    return meta ? { meta, data: readFileSync(join(this.dir, name, `v${meta.version}`, meta.file)) } : undefined;
  }
}
