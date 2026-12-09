/**
 * UAS — AI-generated code provenance (SG-020).
 *
 * Two records, both queryable by file / commit / model / agent / session:
 *   - per file: `<repo>/.uas/provenance.jsonl`, one line per file an agent
 *     wrote (model, agent, session, prompt hash), audited as
 *     `provenance.record`;
 *   - per commit: git trailers (`UAS-Model:` ...) in the commit message.
 *     Trailers live in the message, so rebase, cherry-pick, and merge keep
 *     them; a file query follows renames (`git log --follow`).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AuditLog } from '../security/audit-log.js';
import { sha256 } from '../security/signature.js';
import { git } from './git.js';

export interface Provenance {
  readonly model: string;
  readonly agent: string;
  readonly session: string;
  /** SHA-256 of the prompt: links the code to the prompt without storing it. */
  readonly promptSha256: string;
}

export interface FileProvenance extends Provenance {
  readonly ts: string;
  readonly file: string;
}

export interface CommitProvenance extends Provenance {
  readonly commit: string;
  readonly subject: string;
}

export interface ProvenanceFilter {
  readonly file?: string;
  readonly commit?: string;
  readonly model?: string;
  readonly agent?: string;
  readonly session?: string;
}

const TRAILERS: Record<keyof Provenance, string> = {
  model: 'UAS-Model',
  agent: 'UAS-Agent',
  session: 'UAS-Session',
  promptSha256: 'UAS-Prompt-SHA256',
};

export const provenanceFor = (model: string, agent: string, session: string, prompt: string): Provenance => ({
  model,
  agent,
  session,
  promptSha256: sha256(prompt),
});

/** The trailer paragraph for a commit message. */
export function trailerBlock(p: Provenance): string {
  return (Object.keys(TRAILERS) as (keyof Provenance)[]).map((k) => `${TRAILERS[k]}: ${p[k]}`).join('\n');
}

/** Provenance from a commit message's trailers, if it has them. */
export function parseTrailers(message: string): Provenance | undefined {
  const get = (k: keyof Provenance): string | undefined =>
    new RegExp(`^${TRAILERS[k]}: (.+)$`, 'm').exec(message)?.[1]?.trim();
  const model = get('model');
  if (model === undefined) return undefined;
  return { model, agent: get('agent') ?? '', session: get('session') ?? '', promptSha256: get('promptSha256') ?? '' };
}

const ledger = (root: string): string => join(root, '.uas', 'provenance.jsonl');

export function recordProvenance(
  root: string,
  files: readonly string[],
  p: Provenance,
  audit?: AuditLog,
  actor?: string
): void {
  if (files.length === 0) return;
  mkdirSync(join(root, '.uas'), { recursive: true });
  const ts = new Date().toISOString();
  appendFileSync(ledger(root), files.map((file) => `${JSON.stringify({ ts, file, ...p })}\n`).join(''));
  audit?.record({
    ...(actor !== undefined ? { actor } : {}),
    action: 'provenance.record',
    target: files.length === 1 ? files[0]! : `${files.length} files`,
    outcome: 'ok',
    context: { files, ...p },
  });
}

const matches = (p: Provenance, f: ProvenanceFilter): boolean =>
  (f.model === undefined || p.model === f.model) &&
  (f.agent === undefined || p.agent === f.agent) &&
  (f.session === undefined || p.session === f.session);

/** File-level records from the ledger. */
export function fileProvenance(root: string, filter: ProvenanceFilter = {}): FileProvenance[] {
  if (!existsSync(ledger(root))) return [];
  return readFileSync(ledger(root), 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as FileProvenance)
    .filter((r) => (filter.file === undefined || r.file === filter.file) && matches(r, filter));
}

/** Commits on the current history that carry provenance trailers. */
export async function commitProvenance(cwd: string, filter: ProvenanceFilter = {}): Promise<CommitProvenance[]> {
  const args = ['log', '--format=%H%x1f%s%x1f%B%x1e'];
  if (filter.commit !== undefined) args.push('-1', filter.commit);
  if (filter.file !== undefined) args.push('--follow', '--', filter.file);
  const raw = await git(cwd, args).catch(() => '');
  const out: CommitProvenance[] = [];
  for (const rec of raw.split('\x1e')) {
    const [commit, subject, body] = rec.replace(/^\n/, '').split('\x1f');
    if (!commit || body === undefined) continue;
    const p = parseTrailers(body);
    if (p && matches(p, filter)) out.push({ commit, subject: subject ?? '', ...p });
  }
  return out;
}

export async function queryProvenance(
  root: string,
  filter: ProvenanceFilter = {}
): Promise<{ files: FileProvenance[]; commits: CommitProvenance[] }> {
  return {
    files: filter.commit === undefined ? fileProvenance(root, filter) : [],
    commits: await commitProvenance(root, filter),
  };
}
