/**
 * UAS — work items (ECC `scripts/work-items.js` parity): a small local list of
 * things to do, from you, a handoff, or GitHub (open PRs and issues via `gh`).
 * Kept in the UAS storage backend under `work/<id>`.
 */
import { execFileSync } from 'node:child_process';
import type { StorageBackend } from './storage/index.js';

export interface WorkItem {
  readonly id: string;
  readonly title: string;
  /** open, in-progress, blocked, done … (free text, as in ECC). */
  readonly status: string;
  /** manual, github-pr, github-issue, handoff, linear … */
  readonly source: string;
  readonly sourceId?: string;
  readonly url?: string;
  readonly priority?: string;
  readonly owner?: string;
  readonly ownerKind?: 'agent' | 'human';
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Fields to set; an `undefined` value leaves the field as it is. */
export type WorkFields = {
  readonly [K in keyof Omit<WorkItem, 'id' | 'createdAt' | 'updatedAt'>]?: WorkItem[K] | undefined;
};

/** Runs `gh` with these arguments and returns stdout (JSON). */
export type GhRunner = (args: readonly string[]) => string;

const PREFIX = 'work/';
const DONE = new Set(['done', 'closed', 'cancelled']);

export const isOpen = (item: WorkItem): boolean => !DONE.has(item.status);

const defaultGh: GhRunner = (args) =>
  execFileSync('gh', [...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });

export class WorkItems {
  constructor(
    private readonly storage: StorageBackend,
    private readonly now: () => Date = () => new Date()
  ) {}

  /** Newest change first. */
  list(): WorkItem[] {
    return this.storage
      .keys(PREFIX)
      .map((k) => this.storage.get<WorkItem>(k)!)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  get(id: string): WorkItem | undefined {
    return this.storage.get<WorkItem>(PREFIX + id);
  }

  /** Add an item, or change the given fields of the item with this id. */
  upsert(fields: WorkFields, id?: string): WorkItem {
    const existing = id === undefined ? undefined : this.get(id);
    if (existing === undefined && (fields.title === undefined || fields.title.trim() === '')) {
      throw new Error('A new work item needs a title.');
    }
    const at = this.now().toISOString();
    const defined = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as Partial<
      Omit<WorkItem, 'id' | 'createdAt' | 'updatedAt'>
    >;
    const item: WorkItem = {
      status: 'open',
      source: 'manual',
      ...existing,
      ...defined,
      title: (defined.title ?? existing?.title ?? '').trim(),
      id: id ?? existing?.id ?? this.nextId(),
      createdAt: existing?.createdAt ?? at,
      updatedAt: at,
    };
    this.storage.set(PREFIX + item.id, item);
    return item;
  }

  close(id: string, status = 'done'): WorkItem {
    if (this.get(id) === undefined) throw new Error(`No work item "${id}".`);
    return this.upsert({ status }, id);
  }

  claim(id: string, owner: string, ownerKind: 'agent' | 'human' = 'human'): WorkItem {
    const item = this.get(id);
    if (item === undefined) throw new Error(`No work item "${id}".`);
    if (item.owner !== undefined && item.owner !== owner && isOpen(item)) {
      throw new Error(`"${id}" is claimed by ${item.owner}.`);
    }
    return this.upsert({ owner, ownerKind, status: item.status === 'open' ? 'in-progress' : item.status }, id);
  }

  /**
   * Bring in the open PRs and issues of a GitHub repo; a synced item that is no
   * longer open on GitHub becomes `closed`. Your own fields (owner) are kept.
   */
  syncGithub(repo: string, limit = 50, gh: GhRunner = defaultGh): { added: number; updated: number; closed: number } {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`Not a GitHub repo: "${repo}" (owner/name).`);
    const list = (kind: 'pr' | 'issue', fields: string): Array<Record<string, unknown>> =>
      JSON.parse(
        gh([kind, 'list', '--repo', repo, '--state', 'open', '--limit', String(limit), '--json', fields])
      ) as Array<Record<string, unknown>>;
    const open: Array<Record<string, unknown>> = [
      ...list('pr', 'number,title,url,isDraft').map((p) => ({ ...p, kind: 'pr' })),
      ...list('issue', 'number,title,url').map((i) => ({ ...i, kind: 'issue' })),
    ];
    const seen = new Set<string>();
    let added = 0;
    let updated = 0;
    for (const o of open) {
      const id = `${repo}#${String(o['number'])}`;
      seen.add(id);
      const before = this.get(id);
      if (before === undefined) added++;
      else updated++;
      this.upsert(
        {
          title: String(o['title']),
          source: o['kind'] === 'pr' ? 'github-pr' : 'github-issue',
          sourceId: String(o['number']),
          url: String(o['url']),
          status: before !== undefined && isOpen(before) ? before.status : 'open',
          ...(o['isDraft'] === true ? { priority: 'low' } : {}),
        },
        id
      );
    }
    let closed = 0;
    for (const item of this.list()) {
      if (item.id.startsWith(`${repo}#`) && !seen.has(item.id) && isOpen(item)) {
        this.upsert({ status: 'closed' }, item.id);
        closed++;
      }
    }
    return { added, updated, closed };
  }

  private nextId(): string {
    const used = this.storage.keys(PREFIX).map((k) => /^work\/w(\d+)$/.exec(k)?.[1]);
    return `w${Math.max(0, ...used.map(Number).filter(Number.isFinite)) + 1}`;
  }
}
