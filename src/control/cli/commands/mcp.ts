/**
 * UAS — `uas mcp` command (IP-005..IP-009, IP-003, ECC `mcp-configs` parity).
 *
 * Without a subcommand: serve the UAS agent as an MCP tool on stdin/stdout, for
 * Cursor, VS Code, Claude Code, OpenCode and Codex. The tool starts this
 * command; `uas connect` writes its settings. stdout carries protocol messages
 * only. Returns 0 when the tool closes stdin.
 *
 * With a subcommand: manage the MCP servers whose tools every UAS run gets
 * (`mcp.servers` in ~/.uas/config.json). `catalog` and `add <name>` use ECC's
 * catalog (`mcp-configs/mcp-servers.json`). Token values come from stdin and go
 * to `uas secrets`, never into the config file or onto the command line.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { updateGlobalConfig } from '../../../infrastructure/config/index.js';
import { createStdioTransport } from '../../../interop/mcp/protocol.js';
import { createMcpServer } from '../../../interop/mcp/server.js';
import { closeMcp } from '../../../interop/mcp/servers.js';
import { McpAgent } from '../../../interop/adapters/mcp-agent.js';
import { eccRoot, mcpCatalog } from '../../../ecosystem/ecc-data.js';
import { UAS_VERSION, resolveHomeDir, startMcpServers } from '../../../runtime/factory.js';
import { AuditLog, defaultAuditDir } from '../../../security/audit-log.js';
import { flagBool, flagString, runtimeFor } from '../index.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';
import { openSecretStore } from './admin.js';

type ServerEntry = CliContext['config']['mcp']['servers'][string];

const MANAGE = new Set(['list', 'catalog', 'add', 'remove', 'test']);

function describe(entry: ServerEntry): string {
  const target = 'url' in entry ? entry.url : [entry.command, ...entry.args].join(' ');
  const values = 'url' in entry ? entry.headers : entry.env;
  const secrets = Object.values(values).flatMap((v) => (typeof v === 'string' ? [] : [v.secret]));
  return `${target}${secrets.length > 0 ? `  (secrets: ${secrets.join(', ')})` : ''}${entry.enabled ? '' : '  (off)'}`;
}

function save(servers: Record<string, ServerEntry>): void {
  updateGlobalConfig(join(homedir(), '.uas'), { mcp: { servers } });
}

/** Ask for each value on stdin, one line each (a prompt on stderr when it is a terminal). */
async function askLines(input: Readable, names: readonly string[], err: (line: string) => void): Promise<string[]> {
  if (names.length === 0) return [];
  const tty = (input as { isTTY?: boolean }).isTTY === true;
  const lines = createInterface({ input, crlfDelay: Infinity });
  const iterator = lines[Symbol.asyncIterator]();
  const values: string[] = [];
  try {
    for (const name of names) {
      if (tty) err(`Value for ${name}:`);
      const next = await iterator.next();
      const value = next.done === true ? '' : next.value.trim();
      if (value === '') throw new Error(`No value for ${name}. Give one line per value on stdin.`);
      values.push(value);
    }
  } finally {
    lines.close();
  }
  return values;
}

async function manage(action: string, args: ParsedArgs, ctx: CliContext): Promise<number> {
  const servers: Record<string, ServerEntry> = { ...ctx.config.mcp.servers };
  const name = args.positionals[1];
  switch (action) {
    case 'list': {
      if (Object.keys(servers).length === 0) {
        ctx.out("No MCP servers. See ECC's list: uas mcp catalog. Add one: uas mcp add <name>");
        return 0;
      }
      for (const [n, entry] of Object.entries(servers)) ctx.out(`${n.padEnd(24)} ${describe(entry)}`);
      return 0;
    }
    case 'catalog': {
      const root = flagString(args, 'ecc') ?? eccRoot(ctx.config, resolveHomeDir(ctx.config), UAS_VERSION, ctx.cwd);
      const catalog = root === undefined ? [] : mcpCatalog(root);
      if (catalog.length === 0) {
        ctx.err('No ECC MCP catalog. Set "ecc.root", run uas capability install ecc <folder>, or give --ecc <folder>.');
        return 1;
      }
      for (const c of catalog) {
        const kind = 'url' in c.server ? 'web' : 'local';
        const needs = c.needs.length > 0 ? `  needs ${c.needs.join(', ')}` : '';
        ctx.out(`${c.name.padEnd(28)} ${kind.padEnd(6)}${c.description.slice(0, 70)}${needs}`);
      }
      ctx.out('Add one: uas mcp add <name>   (values it needs are read from stdin)');
      return 0;
    }
    case 'add': {
      if (name === undefined || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/.test(name)) {
        ctx.err('Usage: uas mcp add <name> [--url <url> [--header <Name>] | <command> [args...]]');
        return 1;
      }
      if (servers[name] !== undefined && !flagBool(args, 'force')) {
        ctx.err(`"${name}" is already set up. Add --force to replace it.`);
        return 1;
      }
      const url = flagString(args, 'url');
      const command = args.positionals.slice(2);
      let entry: ServerEntry;
      let asks: { key: string; template: string }[] = [];
      let placeholderArgs: readonly string[] = [];
      if (url !== undefined) {
        const header = flagString(args, 'header');
        entry = { url, headers: {}, enabled: true };
        if (header !== undefined) asks = [{ key: header, template: '' }];
      } else if (command.length > 0) {
        entry = { command: command[0]!, args: command.slice(1), env: {}, enabled: true };
      } else {
        const root = flagString(args, 'ecc') ?? eccRoot(ctx.config, resolveHomeDir(ctx.config), UAS_VERSION, ctx.cwd);
        const found = root === undefined ? undefined : mcpCatalog(root).find((c) => c.name === name);
        if (found === undefined) {
          ctx.err(
            `"${name}" is not in ECC's MCP catalog (uas mcp catalog). For your own server give its command or --url.`
          );
          return 1;
        }
        const values = 'url' in found.server ? found.server.headers : found.server.env;
        asks = found.needs.map((key) => ({ key, template: values[key]! }));
        const plain = Object.fromEntries(Object.entries(values).filter(([k]) => !found.needs.includes(k)));
        entry =
          'url' in found.server
            ? { url: found.server.url, headers: plain, enabled: true }
            : { command: found.server.command, args: [...found.server.args], env: plain, enabled: true };
        placeholderArgs = found.placeholderArgs;
      }
      const given = await askLines(
        ctx.stdio?.input ?? process.stdin,
        asks.map((a) => a.key),
        ctx.err
      );
      if (given.length > 0) {
        const store = await openSecretStore(ctx);
        const refs: Record<string, { secret: string }> = {};
        asks.forEach(({ key, template }, i) => {
          // Keep the text around the placeholder ("Bearer YOUR_KEY_HERE" → "Bearer <value>").
          const marker = /YOUR_[A-Z0-9_]*HERE|<[^>]+>/i;
          const value = marker.test(template) ? template.replace(marker, given[i]!) : given[i]!;
          const secret = `mcp.${name}.${key.replace(/[^A-Za-z0-9_.:-]/g, '_')}`;
          store.set(secret, value);
          refs[key] = { secret };
        });
        entry =
          'url' in entry
            ? { ...entry, headers: { ...entry.headers, ...refs } }
            : { ...entry, env: { ...entry.env, ...refs } };
      }
      if (placeholderArgs.length > 0) entry = { ...entry, enabled: false };
      servers[name] = entry;
      save(servers);
      ctx.out(`Added ${name}: ${describe(entry)}`);
      ctx.out(
        placeholderArgs.length > 0
          ? `It is off: change ${placeholderArgs.join(', ')} in ~/.uas/config.json (mcp.servers.${name}.args), then set "enabled": true.`
          : `Check it: uas mcp test ${name}`
      );
      return 0;
    }
    case 'remove': {
      if (name === undefined || servers[name] === undefined) {
        ctx.err(`No MCP server "${name ?? ''}". See: uas mcp list`);
        return 1;
      }
      delete servers[name];
      save(servers);
      ctx.out(`Removed ${name}. Its secrets stay in uas secrets (uas secrets delete mcp.${name}.<NAME>).`);
      return 0;
    }
    default: {
      // test: start each server (also one that is off, when named) and list its tools.
      const picked = Object.entries(servers).filter(([n, s]) => (name === undefined ? s.enabled : n === name));
      if (picked.length === 0) {
        ctx.err(name === undefined ? 'No MCP servers turned on.' : `No MCP server "${name}".`);
        return 1;
      }
      const audit = new AuditLog({ dir: defaultAuditDir(ctx.cwd) });
      const store = picked.some(([, s]) => JSON.stringify(s).includes('"secret"')) ? openSecretStore(ctx) : undefined;
      const started = await startMcpServers(picked, ctx.cwd, ctx.config, audit, async (n) =>
        (await store)?.get(n, { scopes: ['user'] })
      );
      try {
        for (const c of started) {
          const tools = c.tools.map((t) => t.name.slice(`mcp__${c.name}__`.length));
          ctx.out(`${c.name}: ${tools.length} tools${tools.length > 0 ? ` (${tools.join(', ')})` : ''}`);
        }
      } finally {
        closeMcp(started);
      }
      return started.length === picked.length ? 0 : 1;
    }
  }
}

export const mcpCommand: Command = {
  name: 'mcp',
  description: 'serve the agent as an MCP tool on stdio; manage the MCP servers UAS runs use',
  usage:
    'uas mcp [--model <id>] [--max-iterations <n>] [--allow-edits]   (spawned by the tool; see `uas connect`)\n' +
    '  --allow-edits  change project files without a question (commands and protected files still ask)\n' +
    'uas mcp list | catalog [--ecc <folder>] | test [<name>] | remove <name>\n' +
    "uas mcp add <name> [--force]                      from ECC's catalog; needed values one per line on stdin\n" +
    'uas mcp add <name> <command> [args...]            your own local server (more options: ~/.uas/config.json)\n' +
    'uas mcp add <name> --url <https-url> [--header <Name>]   a web server; the header value from stdin',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const action = args.positionals[0];
    if (action !== undefined && MANAGE.has(action)) {
      try {
        return await manage(action, args, ctx);
      } catch (err) {
        ctx.err((err as Error).message);
        return 1;
      }
    }
    const { runtime, close } = runtimeFor(ctx);
    const transport = createStdioTransport(ctx.stdio?.input ?? process.stdin, ctx.stdio?.output ?? process.stdout);
    const maxIterations = flagString(args, 'max-iterations');
    const agent = new McpAgent({
      runtime,
      cwd: ctx.cwd,
      model: flagString(args, 'model'),
      maxIterations: maxIterations !== undefined ? Number(maxIterations) : undefined,
      allowEdits: flagBool(args, 'allow-edits'),
    });
    const server = createMcpServer(transport, { executor: agent });
    try {
      await transport.closed;
      return 0;
    } finally {
      server.close();
      agent.close();
      if (close) runtime.close();
    }
  },
};
