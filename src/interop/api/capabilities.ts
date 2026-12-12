/**
 * UAS — Marketplace API (CC-011): browse, import and publish capabilities
 * from the local registry. The dashboard's Marketplace view uses it.
 *
 *   GET    /api/v1/capabilities?query=&kind=        what this server loaded + every installed source
 *   POST   /api/v1/capabilities/sources             { id, from }: import a folder
 *   POST   /api/v1/capabilities/sources/:id/update  read its folder again
 *   POST   /api/v1/capabilities/sources/:id/approve trust the files in quarantine
 *   POST   /api/v1/capabilities/sources/:id/rollback
 *   DELETE /api/v1/capabilities/sources/:id
 *   POST   /api/v1/capabilities/publish             { folder, version, key, minUasVersion? }: sign a folder
 *
 * Writes need `admin` (SG-018): an import changes what every user of this
 * server runs, and approve is a trust decision. Publish gets the path of the
 * secret key, never the key: it stays on this computer.
 *
 * ponytail: the server loads capabilities once, at start. A change is used by
 * new `uas run` processes at once, and by this server after a restart.
 */
import { resolve } from 'node:path';
import { signFolder } from '../../ecosystem/signing.js';
import type { InstalledSource } from '../../ecosystem/lifecycle.js';
import type { UasRuntime } from '../../runtime/factory.js';
import { CAPABILITY_KINDS, type CapabilityKind } from '../../types/index.js';
import type { Reply } from './admin.js';

const SOURCE_PATH = /^\/api\/v1\/capabilities\/sources\/([^/]+)(?:\/(update|approve|rollback))?$/;

const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);
const isKind = (v: string): v is CapabilityKind => (CAPABILITY_KINDS as readonly string[]).includes(v);

function sourceInfo(id: string, s: InstalledSource, blocked: string | undefined) {
  const version = (e: InstalledSource['current']) =>
    e !== undefined ? { version: e.version, signed: e.signed, installedAt: e.installedAt } : undefined;
  return {
    id,
    from: s.from,
    ...(s.current !== undefined ? { current: version(s.current) } : {}),
    ...(s.previous !== undefined ? { previous: version(s.previous) } : {}),
    ...(s.quarantined !== undefined
      ? { quarantined: { ...version(s.quarantined), reason: s.quarantined.reason } }
      : {}),
    ...(blocked !== undefined ? { blocked } : {}),
  };
}

export async function capabilityRoute(
  method: string,
  path: string,
  url: URL,
  runtime: UasRuntime,
  body: () => Promise<Record<string, unknown>>
): Promise<Reply | undefined> {
  const store = runtime.capabilities;

  if (path === '/api/v1/capabilities' && method === 'GET') {
    const kind = url.searchParams.get('kind') ?? '';
    const query = url.searchParams.get('query') ?? '';
    const content = await runtime.inherited();
    const capabilities = (
      content?.registry.search({ ...(isKind(kind) ? { kind } : {}), ...(query !== '' ? { query } : {}) }) ?? []
    ).map((c) => {
      const blocked = content?.usable(c);
      return {
        id: c.id,
        name: c.name,
        kind: c.kind,
        source: c.source,
        description: c.description,
        version: c.provenance.sourceVersion,
        license: c.provenance.license,
        ...(blocked !== undefined ? { blocked } : {}),
      };
    });
    const sources = [...store.list()].map(([id, s]) => sourceInfo(id, s, store.blocked(id)));
    return { status: 200, body: { capabilities, sources } };
  }

  // Wrong input (bad name, not a folder, no older version, …) is the caller's: 400 with the reason.
  const attempt = async (work: () => Promise<unknown>): Promise<Reply> => {
    try {
      return { status: 200, body: { result: await work(), restart: true } };
    } catch (err) {
      return { status: 400, body: { error: err instanceof Error ? err.message : String(err) } };
    }
  };
  const at = (p: string): string => resolve(runtime.cwd, p);

  if (path === '/api/v1/capabilities/sources' && method === 'POST') {
    const b = await body();
    const id = text(b['id']);
    const from = text(b['from']);
    if (id === undefined || from === undefined) return { status: 400, body: { error: '`id` and `from` are required' } };
    return attempt(() => store.install(id, at(from)));
  }

  if (path === '/api/v1/capabilities/publish' && method === 'POST') {
    const b = await body();
    const folder = text(b['folder']);
    const version = text(b['version']);
    const key = text(b['key']);
    const minUasVersion = text(b['minUasVersion']);
    if (folder === undefined || version === undefined || key === undefined) {
      return { status: 400, body: { error: '`folder`, `version` and `key` are required' } };
    }
    return attempt(async () => {
      const signed = signFolder(at(folder), at(key), {
        version,
        ...(minUasVersion !== undefined ? { minUasVersion } : {}),
      });
      return { version: signed.version, files: Object.keys(signed.files).length };
    });
  }

  const match = path.match(SOURCE_PATH);
  if (match === null) return undefined;
  const id = decodeURIComponent(match[1]!);
  // Only installed sources: `approve` also takes a folder, which this route must not reach.
  if (!store.list().has(id)) return { status: 404, body: { error: `"${id}" is not installed` } };
  const action = match[2];
  if (method === 'DELETE' && action === undefined) return attempt(async () => store.remove(id));
  if (method !== 'POST') return undefined;
  if (action === 'update') return attempt(() => store.install(id));
  if (action === 'approve') return attempt(() => store.approve(id));
  if (action === 'rollback') return attempt(async () => store.rollback(id));
  return undefined;
}
