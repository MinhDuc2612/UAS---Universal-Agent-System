/**
 * UAS — developer tools (CC-010).
 *
 *   uas schema <config|plugin|agent|workflow>   JSON Schema (draft-07) of that file, for editors and CI
 *   uas new plugin <id> [--dir <folder>]        a plugin that loads as it is: one hook + one skill
 *   uas new source <id> [--dir <folder>]        a capability source for `uas capability install`
 *
 * The schemas come from the zod schemas UAS itself checks with, so they
 * cannot drift. `new` never overwrites: the folder must not exist.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { SOURCE_ID } from '../../../ecosystem/lifecycle.js';
import { UasConfigSchema } from '../../../infrastructure/config/index.js';
import { WorkflowSpecSchema } from '../../../interop/api/workflows.js';
import { PLUGIN_MANIFEST, PluginManifestSchema } from '../../../interop/plugins/index.js';
import { AgentInputSchema } from '../../../runtime/agents.js';
import { UAS_VERSION } from '../../../runtime/factory.js';
import { flagString } from '../index.js';
import type { CliContext, Command, ParsedArgs } from '../index.js';

const SCHEMAS = {
  config: UasConfigSchema,
  plugin: PluginManifestSchema,
  agent: AgentInputSchema,
  workflow: WorkflowSpecSchema,
} as const;
type SchemaName = keyof typeof SCHEMAS;
const isSchema = (name: string | undefined): name is SchemaName => name !== undefined && name in SCHEMAS;

/** JSON Schema of a UAS file, as written by a person (defaults make fields optional). */
export function jsonSchemaOf(name: SchemaName): Record<string, unknown> {
  return z.toJSONSchema(SCHEMAS[name], { io: 'input', target: 'draft-7' }) as Record<string, unknown>;
}

const SCHEMA_USAGE = `uas schema <${Object.keys(SCHEMAS).join('|')}>`;

export const schemaCommand: Command = {
  name: 'schema',
  description: 'print the JSON Schema of a UAS file (config, plugin, agent, workflow)',
  usage: SCHEMA_USAGE,
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const name = args.positionals[0];
    if (!isSchema(name)) {
      ctx.err(`Usage: ${SCHEMA_USAGE}`);
      return 2;
    }
    ctx.out(JSON.stringify(jsonSchemaOf(name), null, 2));
    return 0;
  },
};

const MIT = (year: number): string => `MIT License

Copyright (c) ${year} the author

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

const SKILL = `---
name: hello
description: Example skill. Say what it is for in one line; the model reads this to pick it.
---

Write the instructions here, as you would tell a colleague.
`;

const PLUGIN_MAIN = `// Runs inside UAS as you. Keep it small, and read any plugin before you enable it.
export function activate(api) {
  api.log(\`\${api.id} loaded\`);
  // Runs before every tool call: ctx.data is { tool, input }. api.block(reason) stops the call.
  api.registerHook('PreToolUse', (ctx) => {
    const { tool, input } = ctx.data;
    if ((tool === 'write' || tool === 'edit') && String(input?.path ?? '').endsWith('.env')) {
      api.block('this plugin keeps .env files read-only');
    }
  });
}
`;

/** Write `files` (path → text) into a new folder. */
function create(dir: string, files: Readonly<Record<string, string>>): void {
  if (existsSync(dir)) throw new Error(`${dir} exists already. Pick another name or --dir.`);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

const NEW_USAGE = 'uas new <plugin|source> <id> [--dir <folder>]';

export const newCommand: Command = {
  name: 'new',
  description: 'start a plugin or a capability source from a working example',
  usage: NEW_USAGE,
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const [what, id] = args.positionals;
    if ((what !== 'plugin' && what !== 'source') || id === undefined) {
      ctx.err(`Usage: ${NEW_USAGE}`);
      return 2;
    }
    const dir = resolve(ctx.cwd, flagString(args, 'dir') ?? '.', id);
    const license = MIT(new Date().getFullYear());
    try {
      if (what === 'plugin') {
        const manifest = PluginManifestSchema.safeParse({
          id,
          name: id,
          version: '0.1.0',
          description: 'What this plugin does.',
          minUasVersion: UAS_VERSION,
          main: 'index.mjs',
          content: 'content',
        });
        if (!manifest.success) throw new Error(manifest.error.issues.map((i) => i.message).join('; '));
        create(dir, {
          [PLUGIN_MANIFEST]: `${JSON.stringify(manifest.data, null, 2)}\n`,
          'index.mjs': PLUGIN_MAIN,
          'content/LICENSE': license,
          'content/skills/hello/SKILL.md': SKILL,
        });
        ctx.out(`Created plugin ${dir}`);
        ctx.out(
          `Use it: put the folder in ~/.uas/plugins (or its parent in "plugins.dirs"), add "${id}" to ` +
            '"plugins.enabled" in ~/.uas/config.json, then run: uas plugins'
        );
      } else {
        if (!SOURCE_ID.test(id)) throw new Error(`Bad name "${id}": use lowercase letters, digits, - or _`);
        create(dir, { LICENSE: license, 'skills/hello/SKILL.md': SKILL });
        ctx.out(`Created source ${dir}`);
        ctx.out(`Use it: uas capability install ${id} ${dir}`);
        ctx.out(`Share it signed: uas capability sign ${dir} --version 0.1.0 --key <private.pem>`);
      }
      ctx.out('The LICENSE is MIT: change it if you want another license.');
      return 0;
    } catch (err) {
      ctx.err(err instanceof Error ? err.message : String(err));
      return 1;
    }
  },
};
