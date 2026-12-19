/**
 * UAS — File classification (SG-013).
 *
 * Four levels: public < internal < confidential < secret. Stored per project
 * in `<cwd>/.uas/classification.json`:
 *
 *   { "default": "internal",
 *     "rules": [ { "match": "secrets/**", "level": "secret" } ],
 *     "files": { "docs/plan.md": "confidential" } }
 *
 * A file's level: its own entry, else the highest matching rule, else the
 * default. The level drives:
 *   - permission rules (`"classification": ["secret"]` on a rule, SG-001/SG-004)
 *   - cloud-call eligibility: text from a `secret` file never goes to a
 *     non-local model; `confidential` only when config allows it (IN-017/SG-011)
 * Every change is audited (`classification.change`, from → to).
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { z } from 'zod';
import type { AuditLog } from './audit-log.js';
import { matchGlob } from './permissions.js';
import { writePrivate } from './secrets.js';

export const CLASSIFICATION_LEVELS = ['public', 'internal', 'confidential', 'secret'] as const;
export type ClassificationLevel = (typeof CLASSIFICATION_LEVELS)[number];

const LevelSchema = z.enum(CLASSIFICATION_LEVELS);
export const ClassificationFileSchema = z.object({
  default: LevelSchema.default('internal'),
  rules: z.array(z.object({ match: z.string().min(1), level: LevelSchema })).default([]),
  files: z.record(z.string(), LevelSchema).default({}),
});
export type ClassificationFile = z.infer<typeof ClassificationFileSchema>;

const rank = (level: ClassificationLevel): number => CLASSIFICATION_LEVELS.indexOf(level);

/** Directories never scanned for classified files. */
const SKIP_DIRS = new Set(['node_modules', '.git', '.uas', 'dist', 'build', 'coverage']);
/** Lines shorter than this are too common (`}`, `import x`) to mean a leak. */
const MIN_LINE = 12;
/** Read at most this much of a classified file for leak checks. */
const MAX_BYTES = 256 * 1024;
/** An image goes to a model as base64. Its first bytes (a multiple of 3) are a prefix of that text. */
const IMAGE_FILE = /\.(png|jpe?g|gif|webp)$/i;
const IMAGE_PREFIX = 3 * 1024;

export interface ClassifierOptions {
  readonly root: string;
  readonly audit?: AuditLog;
  /** May `confidential` text go to a cloud model? (`secret` never may.) */
  readonly confidentialToCloud?: boolean;
}

export interface ClassifiedLeak {
  readonly path: string;
  readonly level: ClassificationLevel;
}

export class FileClassifier {
  readonly root: string;
  private readonly path: string;
  private readonly audit: AuditLog | undefined;
  private readonly confidentialToCloud: boolean;
  /** Directory listings by path, reused while the directory's mtime is unchanged. */
  private readonly dirs = new Map<string, { mtimeMs: number; files: string[]; dirs: string[] }>();
  private readonly lineCache = new Map<string, { mtimeMs: number; lines: string[] }>();

  constructor(options: ClassifierOptions) {
    this.root = options.root;
    this.path = join(options.root, '.uas', 'classification.json');
    this.audit = options.audit;
    this.confidentialToCloud = options.confidentialToCloud ?? false;
  }

  /** The stored classification (defaults when the file is absent). */
  read(): ClassificationFile {
    if (!existsSync(this.path)) return ClassificationFileSchema.parse({});
    return ClassificationFileSchema.parse(JSON.parse(readFileSync(this.path, 'utf8')));
  }

  private rel(path: string): string {
    const r = isAbsolute(path) ? relative(this.root, path) : path;
    return r.replace(/\\/g, '/').replace(/^\.\//, '');
  }

  /** The level of one file (project-relative or absolute path). */
  levelOf(path: string, file: ClassificationFile = this.read()): ClassificationLevel {
    const rel = this.rel(path);
    const own = file.files[rel];
    if (own !== undefined) return own;
    let best: ClassificationLevel | undefined;
    for (const rule of file.rules) {
      if (matchGlob(rule.match, rel) && (best === undefined || rank(rule.level) > rank(best))) best = rule.level;
    }
    return best ?? file.default;
  }

  /** Set one file's level (`undefined` = back to rules/default). Audited. */
  set(path: string, level: ClassificationLevel | undefined, actor?: string): void {
    const file = this.read();
    const rel = this.rel(path);
    const from = this.levelOf(rel, file);
    const files = { ...file.files };
    if (level === undefined) delete files[rel];
    else files[rel] = level;
    const next = { ...file, files };
    mkdirSync(join(this.root, '.uas'), { recursive: true });
    writePrivate(this.path, `${JSON.stringify(next, null, 2)}\n`);
    this.audit?.record({
      ...(actor !== undefined ? { actor } : {}),
      action: 'classification.change',
      target: rel,
      outcome: 'ok',
      context: { from, to: this.levelOf(rel, next) },
    });
  }

  /** Project files at `level` or above that may not leave the machine. */
  restricted(): ClassifiedLeak[] {
    const file = this.read();
    const floor: ClassificationLevel = this.confidentialToCloud ? 'secret' : 'confidential';
    const candidates = new Set(Object.keys(file.files));
    if (file.rules.some((r) => rank(r.level) >= rank(floor)) || rank(file.default) >= rank(floor)) {
      for (const f of this.walk()) candidates.add(f);
    }
    const out: ClassifiedLeak[] = [];
    for (const path of candidates) {
      const level = this.levelOf(path, file);
      if (rank(level) >= rank(floor)) out.push({ path, level });
    }
    return out;
  }

  /**
   * Which restricted files does `text` quote? A file counts when one of its
   * lines (≥ 12 chars) appears in the text. Used before any non-local model call.
   */
  leaks(text: string): ClassifiedLeak[] {
    const found: ClassifiedLeak[] = [];
    for (const entry of this.restricted()) {
      if (this.linesOf(entry.path).some((line) => text.includes(line))) found.push(entry);
    }
    return found;
  }

  private linesOf(rel: string): string[] {
    const abs = join(this.root, rel);
    let mtimeMs: number;
    try {
      mtimeMs = statSync(abs).mtimeMs;
    } catch {
      return [];
    }
    const cached = this.lineCache.get(rel);
    if (cached?.mtimeMs === mtimeMs) return cached.lines;
    const raw = IMAGE_FILE.test(rel)
      ? [readFileSync(abs).subarray(0, IMAGE_PREFIX).toString('base64')]
      : readFileSync(abs, 'utf8')
          .slice(0, MAX_BYTES)
          .split(/\r?\n/)
          .map((l) => l.trim());
    const lines = raw.filter((l) => l.length >= MIN_LINE);
    this.lineCache.set(rel, { mtimeMs, lines });
    return lines;
  }

  /**
   * Every project file, fresh on each call. A directory is read again only when
   * its mtime changed (a file was added, removed, or renamed in it); unchanged
   * directories reuse their listing, so a new secret file is seen at once.
   */
  private walk(): string[] {
    const files: string[] = [];
    const seen = new Set<string>();
    const visit = (dir: string): void => {
      let mtimeMs: number;
      try {
        mtimeMs = statSync(dir).mtimeMs;
      } catch {
        this.dirs.delete(dir);
        return;
      }
      seen.add(dir);
      let listing = this.dirs.get(dir);
      if (listing?.mtimeMs !== mtimeMs) {
        listing = { mtimeMs, files: [], dirs: [] };
        try {
          for (const e of readdirSync(dir, { withFileTypes: true })) {
            if (e.isDirectory()) {
              if (!SKIP_DIRS.has(e.name)) listing.dirs.push(join(dir, e.name));
            } else if (e.isFile()) {
              listing.files.push(relative(this.root, join(dir, e.name)).replace(/\\/g, '/'));
            }
          }
        } catch {
          return;
        }
        this.dirs.set(dir, listing);
      }
      files.push(...listing.files);
      for (const sub of listing.dirs) visit(sub);
    };
    visit(this.root);
    for (const dir of this.dirs.keys()) if (!seen.has(dir)) this.dirs.delete(dir);
    return files;
  }

  /** Record a blocked outbound call (feeds alerts, SG-015). */
  recordBlock(destination: string, leaks: readonly ClassifiedLeak[], actor?: string): void {
    this.audit?.record({
      ...(actor !== undefined ? { actor } : {}),
      action: 'classification.block',
      target: destination,
      outcome: 'denied',
      context: { files: leaks.map((l) => `${l.path} (${l.level})`) },
    });
  }
}

/**
 * Classifiers of the runtimes in this process. The model fetch is built before
 * a runtime knows its project, so the outbound check asks every active one.
 * That is also the safe choice: a secret of project B quoted from project A is still a leak.
 */
const active = new Set<FileClassifier>();

export function registerClassifier(classifier: FileClassifier): () => void {
  active.add(classifier);
  return () => void active.delete(classifier);
}

/** Restricted files quoted in an outbound model request body (all active projects). */
export function classifiedLeaks(body: unknown, destination: string, actor?: string): ClassifiedLeak[] {
  if (active.size === 0) return [];
  const text = collectStrings(body).join('\n');
  const leaks: ClassifiedLeak[] = [];
  for (const c of active) {
    const found = c.leaks(text);
    if (found.length > 0) {
      c.recordBlock(destination, found, actor);
      leaks.push(...found);
    }
  }
  return leaks;
}

function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) collectStrings(v, out);
  else if (typeof value === 'object' && value !== null) for (const v of Object.values(value)) collectStrings(v, out);
  return out;
}
