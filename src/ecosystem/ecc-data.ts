/**
 * UAS — ECC data files that are not capabilities (parity with ECC's
 * `mcp-configs/`, and later `.claude-plugin/`, `schemas/`, `manifests/`).
 *
 * Read-only: these functions read the ECC folder and never change it.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { UasConfig } from '../infrastructure/config/index.js';
import { parseFrontmatter } from './frontmatter.js';
import { unknownKeywords, validateJson, type JsonSchema } from './json-schema.js';
import { CapabilityStore } from './lifecycle.js';

/**
 * ECC data files and the ECC schema each must match: exactly the files ECC's
 * own `scripts/ci/validate-*.js` check. A path ending in `/` means every
 * `.json` in that folder. The other schemas describe documents made at run
 * time (memory files, install state, agent IR). ECC checks no repo file with
 * `plugin.schema.json`: its `.claude-plugin/plugin.json` has `userConfig`,
 * which that schema does not allow.
 */
export const ECC_SCHEMA_FILES: Readonly<Record<string, readonly string[]>> = {
  'install-modules': ['manifests/install-modules.json'],
  'install-profiles': ['manifests/install-profiles.json'],
  'install-components': ['manifests/install-components.json'],
  'context-profile': ['manifests/context-profiles/'],
  'context-pack-registry': ['manifests/context-packs/skill-registry@1.json'],
  hooks: ['hooks/hooks.json'],
  'hooks-metadata': ['hooks/hooks.metadata.json'],
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * hooks.json with the ids and descriptions of its sidecar `hooks.metadata.json`
 * (matched by event and position), the view ECC's `applyHooksMetadata` checks.
 */
function withHookMetadata(root: string, config: unknown): unknown {
  const sidecar = join(root, 'hooks', 'hooks.metadata.json');
  if (!existsSync(sidecar) || !isObj(config) || !isObj(config['hooks'])) return config;
  const meta = (JSON.parse(readFileSync(sidecar, 'utf8')) as { entries?: Record<string, unknown[]> }).entries ?? {};
  const events = Object.entries(config['hooks']).map(([event, list]) => [
    event,
    !Array.isArray(list)
      ? list
      : list.map((entry: unknown, i) => {
          const m = meta[event]?.[i];
          if (!isObj(entry) || !isObj(m)) return entry;
          const extra: Record<string, unknown> = {};
          if (typeof m['id'] === 'string' && !('id' in entry)) extra['id'] = m['id'];
          if (typeof m['description'] === 'string' && !('description' in entry))
            extra['description'] = m['description'];
          return { ...entry, ...extra };
        }),
  ]);
  return { ...config, hooks: Object.fromEntries(events) };
}

/** One ECC schema and its result. `files` is empty for a schema of run-time documents. */
export interface SchemaCheck {
  readonly schema: string;
  /** Keywords UAS's checker does not know: the files were not checked. */
  readonly unsupported: readonly string[];
  readonly files: ReadonlyArray<{ readonly path: string; readonly errors: readonly string[] }>;
}

/** Check every ECC schema loads, and every ECC data file against its schema (EC-004). */
export function checkEccData(root: string): SchemaCheck[] {
  const dir = join(root, 'schemas');
  if (!existsSync(dir)) return [];
  const json = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
  return readdirSync(dir)
    .filter((f) => f.endsWith('.schema.json'))
    .sort()
    .map((file) => {
      const name = file.slice(0, -'.schema.json'.length);
      const schema = json(join(dir, file)) as JsonSchema;
      const unsupported = unknownKeywords(schema);
      const paths = (ECC_SCHEMA_FILES[name] ?? []).flatMap((p) =>
        !p.endsWith('/')
          ? [p]
          : existsSync(join(root, p))
            ? readdirSync(join(root, p))
                .filter((f) => f.endsWith('.json'))
                .sort()
                .map((f) => p + f)
            : []
      );
      const files = unsupported.length > 0 ? [] : paths.filter((p) => existsSync(join(root, p)));
      return {
        schema: name,
        unsupported,
        files: files.map((path) => {
          try {
            const data = json(join(root, path));
            return { path, errors: validateJson(schema, name === 'hooks' ? withHookMetadata(root, data) : data) };
          } catch (err) {
            return { path, errors: [(err as Error).message] };
          }
        }),
      };
    });
}

/** The ECC folder in use: `ecc.root` in config, else the installed `ecc` source. */
export function eccRoot(config: UasConfig, homeDir: string, uasVersion: string, cwd: string): string | undefined {
  const root = config.ecc.root;
  if (root !== undefined) return root.startsWith('~') ? join(homedir(), root.slice(1)) : resolve(cwd, root);
  return new CapabilityStore({ homeDir, uasVersion, trustedKeys: config.capabilities.trustedKeys }).dir('ecc');
}

/** One server of ECC's MCP catalog (`mcp-configs/mcp-servers.json`), as UAS config. */
export interface CatalogServer {
  readonly name: string;
  readonly description: string;
  readonly server:
    | { readonly command: string; readonly args: readonly string[]; readonly env: Readonly<Record<string, string>> }
    | { readonly url: string; readonly headers: Readonly<Record<string, string>> };
  /** Env vars or headers whose value is a placeholder: the user must give them. */
  readonly needs: readonly string[];
  /** Arguments that are placeholder paths: the user must change them. */
  readonly placeholderArgs: readonly string[];
}

/** `YOUR_X_HERE`, `<x>`, `/path/to/...`, or empty. */
export function isPlaceholder(value: string): boolean {
  return value === '' || /YOUR_[A-Z0-9_]*HERE|<[^>]+>|\/path\/to\/|\/absolute\/path\//i.test(value);
}

const asStrings = (value: unknown): Record<string, string> =>
  Object.fromEntries(
    Object.entries((value as Record<string, unknown> | undefined) ?? {}).map(([k, v]) => [k, String(v)])
  );

/** ECC's MCP catalog. Empty when the folder has none. */
export function mcpCatalog(root: string): CatalogServer[] {
  const path = join(root, 'mcp-configs', 'mcp-servers.json');
  if (!existsSync(path)) return [];
  const raw = JSON.parse(readFileSync(path, 'utf8')) as { mcpServers?: Record<string, Record<string, unknown>> };
  return Object.entries(raw.mcpServers ?? {}).map(([name, entry]) => {
    const description = typeof entry['description'] === 'string' ? entry['description'] : '';
    if (typeof entry['url'] === 'string') {
      const headers = asStrings(entry['headers']);
      return {
        name,
        description,
        server: { url: entry['url'], headers },
        needs: Object.keys(headers).filter((k) => isPlaceholder(headers[k]!)),
        placeholderArgs: [],
      };
    }
    const args = Array.isArray(entry['args']) ? entry['args'].map(String) : [];
    const env = asStrings(entry['env']);
    return {
      name,
      description,
      server: { command: String(entry['command'] ?? ''), args, env },
      needs: Object.keys(env).filter((k) => isPlaceholder(env[k]!)),
      placeholderArgs: args.filter(isPlaceholder),
    };
  });
}

/** An ECC context profile (`manifests/context-profiles/<id>.json`): which skills load at once. */
export interface ContextProfile {
  readonly id: string;
  readonly description: string;
  readonly selection: { readonly eager: readonly string[] | 'all'; readonly required: readonly string[] };
  readonly budget: { readonly tokens: number; readonly mode: 'blocking' | 'report-only' };
}

/** One skill of ECC's skill registry (`skill-registry@1`): every `skills/<name>/SKILL.md`. */
export interface RegistrySkill {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly dependencies: readonly string[];
}

/** A read-only preview: what a profile would load. It turns nothing on. */
export interface ProfilePlan {
  readonly profile: ContextProfile;
  readonly entries: ReadonlyArray<{
    readonly id: string;
    readonly selection: 'selected' | 'routed' | 'excluded';
    readonly reason: string;
  }>;
  /** Skill metadata only (ECC's `utf8-bytes-div-4@1`); skill bodies are not counted. */
  readonly estimatedTokens: number;
  readonly withinBudget: boolean;
}

const PROFILE_ALIASES: Readonly<Record<string, string>> = { lean: 'lean@1', full: 'full@1' };

/** Read a context profile, checked against ECC's `context-profile.schema.json`. */
export function contextProfile(root: string, id = 'lean@1'): ContextProfile {
  const name = PROFILE_ALIASES[id] ?? id;
  if (!/^[a-z0-9-]+@\d+$/.test(name)) throw new Error(`Unknown context profile: ${id}`);
  const path = join(root, 'manifests', 'context-profiles', `${name}.json`);
  if (!existsSync(path)) throw new Error(`Unknown context profile: ${id}`);
  const profile = JSON.parse(readFileSync(path, 'utf8')) as ContextProfile;
  const schema = join(root, 'schemas', 'context-profile.schema.json');
  const errors = existsSync(schema)
    ? validateJson(JSON.parse(readFileSync(schema, 'utf8')) as JsonSchema, profile)
    : [];
  if (errors.length > 0) throw new Error(`Context profile ${name} does not match its schema: ${errors[0]}`);
  return profile;
}

/** ECC's skill registry: each skill folder, and dependencies from the registry's `overrides`. */
export function skillRegistry(root: string): RegistrySkill[] {
  const registry = join(root, 'manifests', 'context-packs', 'skill-registry@1.json');
  const raw = existsSync(registry)
    ? (JSON.parse(readFileSync(registry, 'utf8')) as {
        inventory?: { skillsRoot?: string };
        overrides?: { id: string; dependencies?: string[] }[];
      })
    : {};
  const deps = new Map((raw.overrides ?? []).map((o) => [o.id, o.dependencies ?? []]));
  const skills = join(root, raw.inventory?.skillsRoot ?? 'skills');
  if (!existsSync(skills)) return [];
  return readdirSync(skills, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(skills, d.name, 'SKILL.md')))
    .map((d) => d.name)
    .sort()
    .map((name) => {
      const data = parseFrontmatter(readFileSync(join(skills, name, 'SKILL.md'), 'utf8')).data;
      const id = `skill:${name}`;
      const description = typeof data['description'] === 'string' ? data['description'] : '';
      return { id, name, description, dependencies: [...(deps.get(id) ?? [])].sort() };
    });
}

/**
 * What a profile would load (ECC `profile preview`): its eager skills and their
 * declared dependencies; the rest are found on demand ("routed"). Throws, as
 * ECC does, for an unknown id, an overlap of include and exclude, or an
 * excluded required skill.
 */
export function planProfile(
  profile: ContextProfile,
  skills: readonly RegistrySkill[],
  include: readonly string[] = [],
  exclude: readonly string[] = []
): ProfilePlan {
  const byId = new Map(skills.map((s) => [s.id, s]));
  for (const id of [...include, ...exclude]) if (!byId.has(id)) throw new Error(`Unknown skill: ${id}`);
  if (include.some((id) => exclude.includes(id))) throw new Error('Include and exclude overlap');
  const eager = profile.selection.eager === 'all' ? [...byId.keys()] : [...profile.selection.eager];
  for (const id of profile.selection.required) {
    if (!byId.has(id)) throw new Error(`Unknown skill: ${id}`);
    if (exclude.includes(id)) throw new Error(`Cannot exclude required profile entry: ${id}`);
  }
  const selected = new Map<string, string>();
  const select = (id: string, reason: string): void => {
    if (exclude.includes(id)) throw new Error(`A required dependency is excluded: ${id}`);
    if (selected.has(id) || !byId.has(id)) return;
    selected.set(id, reason);
    for (const dep of byId.get(id)!.dependencies) select(dep, `Required dependency of ${id}`);
  };
  eager
    .filter((id) => !exclude.includes(id))
    .sort()
    .forEach((id) => select(id, 'Selected by context profile'));
  include.forEach((id) => select(id, 'Explicitly included'));
  // Metadata as ECC renders it: sorted keys, one line, bytes / 4.
  const tokens = (s: RegistrySkill): number =>
    Math.ceil(
      Buffer.byteLength(
        `${JSON.stringify({ description: s.description, harness: 'uas', name: s.name, type: 'skill' })}\n`
      ) / 4
    );
  const estimatedTokens = [...selected.keys()].reduce((sum, id) => sum + tokens(byId.get(id)!), 0);
  return {
    profile,
    entries: skills.map((s) => ({
      id: s.id,
      selection: selected.has(s.id) ? 'selected' : exclude.includes(s.id) ? 'excluded' : 'routed',
      reason: selected.get(s.id) ?? (exclude.includes(s.id) ? 'Explicitly excluded' : 'Found on demand (routed)'),
    })),
    estimatedTokens,
    withinBudget: estimatedTokens <= profile.budget.tokens,
  };
}
