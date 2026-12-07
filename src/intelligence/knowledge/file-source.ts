/**
 * UAS — File knowledge source (IN-011).
 *
 * A local-first `KnowledgeSource` that reads a directory of text files
 * (`.md`, `.txt`, `.ts`, `.js`, …) and offers them as documents. No network:
 * it only reads from disk. This is the default way to index a project's docs,
 * notes, or code for offline retrieval.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import type { KnowledgeDocument, KnowledgeSource } from './types.js';

/** File extensions the file source ingests (case-insensitive). */
const DEFAULT_EXTENSIONS = new Set([
  '.md',
  '.txt',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.json',
  '.yaml',
  '.yml',
  '.rst',
  '.html',
]);

export interface FileSourceOptions {
  /** The directory to index (absolute or relative to cwd). */
  readonly dir: string;
  /** The source id (used in chunk ids + citations). Defaults to the dir name. */
  readonly id?: string;
  /** The source name (shown in citations). Defaults to the id. */
  readonly name?: string;
  /** File extensions to include. Defaults to a text/code set. */
  readonly extensions?: readonly string[];
  /** Recurse into subdirectories. Defaults to true. */
  readonly recursive?: boolean;
  /** Skip these directory names (e.g. `node_modules`). Defaults to a sane set. */
  readonly ignore?: readonly string[];
  /** Max file size in bytes to ingest. Defaults to 1 MB. */
  readonly maxBytes?: number;
}

const DEFAULT_IGNORE = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'coverage']);

/**
 * A `KnowledgeSource` backed by a directory of files on disk.
 */
export class FileSource implements KnowledgeSource {
  readonly id: string;
  readonly name: string;
  private readonly dir: string;
  private readonly extensions: Set<string>;
  private readonly recursive: boolean;
  private readonly ignore: Set<string>;
  private readonly maxBytes: number;

  constructor(options: FileSourceOptions) {
    this.dir = resolve(options.dir);
    this.id = options.id ?? this.dir.split('/').pop() ?? 'files';
    this.name = options.name ?? this.id;
    this.extensions = new Set((options.extensions ?? [...DEFAULT_EXTENSIONS]).map((e) => e.toLowerCase()));
    this.recursive = options.recursive ?? true;
    this.ignore = new Set(options.ignore ?? [...DEFAULT_IGNORE]);
    this.maxBytes = options.maxBytes ?? 1_000_000;
  }

  /** Read all matching files under the directory as documents. */
  async documents(): Promise<readonly KnowledgeDocument[]> {
    const paths = this.walk(this.dir);
    const docs: KnowledgeDocument[] = [];
    for (const path of paths) {
      try {
        const stat = statSync(path);
        if (!stat.isFile() || stat.size > this.maxBytes) continue;
        const text = readFileSync(path, 'utf8');
        if (text.trim().length === 0) continue;
        docs.push({
          id: path,
          title: path.split('/').pop() ?? path,
          text,
          tags: ['file'],
        });
      } catch {
        // Unreadable file (permissions, race) → skip it, do not fail the source.
      }
    }
    return docs;
  }

  /** Recursively collect file paths matching the extension filter. */
  private walk(dir: string): string[] {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return [];
    }
    const out: string[] = [];
    for (const entry of entries) {
      if (this.ignore.has(entry)) continue;
      const full = join(dir, entry);
      let stat;
      try {
        stat = statSync(full);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        if (this.recursive) out.push(...this.walk(full));
      } else if (stat.isFile() && this.extensions.has(extname(full).toLowerCase())) {
        out.push(full);
      }
    }
    return out;
  }
}
