/**
 * UAS — connect a coding tool to UAS (IP-005..IP-009).
 *
 * Each of these tools is an MCP client with its own project settings file. This
 * adds one entry, `uas`, that starts `uas mcp` (see `./adapters/mcp-agent.ts`).
 * Everything else in the file stays. A file that cannot be changed safely (JSON
 * with comments, an unusual TOML form) is not touched: the caller gets the text to paste.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** One hour: a task with a local model can take long. */
const TASK_TIMEOUT_S = 3_600;

export interface CodingTool {
  readonly name: string;
  /** Project settings files, relative to the project. The first that exists is used, else the first. */
  readonly files: readonly string[];
  /** Whether it can show the questions UAS asks before an action (MCP elicitation). */
  readonly asks: boolean;
  /** What the user does after the file is written. */
  readonly next: string;
  /** The settings text with the `uas` entry in it; undefined = cannot change this text safely. */
  readonly add: (text: string, command: readonly string[]) => string | undefined;
}

/** Set `<section>.uas` in a JSON settings text. */
function inJson(section: string, entry: (command: readonly string[]) => Record<string, unknown>): CodingTool['add'] {
  return (text, command) => {
    let settings: unknown;
    try {
      settings = text.trim() === '' ? {} : JSON.parse(text);
    } catch {
      return undefined; // comments, or broken: rewriting it would lose the user's text
    }
    if (!isObject(settings)) return undefined;
    const servers = settings[section] ?? {};
    if (!isObject(servers)) return undefined;
    const merged = { ...settings, [section]: { ...servers, uas: entry(command) } };
    return JSON.stringify(merged, null, 2) + '\n';
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The `mcpServers` form of Cursor, VS Code and Claude Code (the last two share one file). */
const mcpServers = inJson('mcpServers', ([command, ...args]) => ({ type: 'stdio', command, args, tools: ['*'] }));

/** Set the `[mcp_servers.uas]` table in Codex's TOML settings. A table can always go at the end of the file. */
const codexToml: CodingTool['add'] = (text, [command, ...args]) => {
  if (/^\s*(mcp_servers\.uas\b|uas\s*[=.]|mcp_servers\s*=)/m.test(text)) return undefined; // same entry, other TOML form
  // JSON strings are valid TOML strings.
  const table = [
    '[mcp_servers.uas]',
    `command = ${JSON.stringify(command)}`,
    `args = ${JSON.stringify(args)}`,
    `tool_timeout_sec = ${TASK_TIMEOUT_S}`,
    '',
  ].join('\n');
  const old = /^\[mcp_servers\.uas\][^\n]*\n?(?:(?!\s*\[)[^\n]*\n|(?!\s*\[)[^\n]+$)*/m;
  if (old.test(text)) return text.replace(old, () => table);
  return text === '' ? table : `${text.replace(/\n*$/, '\n\n')}${table}`;
};

export const CODING_TOOLS: Readonly<Record<string, CodingTool>> = {
  cursor: {
    name: 'Cursor',
    files: ['.cursor/mcp.json'],
    asks: true,
    next: 'Open this folder in Cursor. Turn on "uas" in Settings > MCP.',
    add: mcpServers,
  },
  vscode: {
    name: 'VS Code',
    files: ['.mcp.json'],
    asks: true,
    next: 'Open this folder in VS Code. Run "MCP: List Servers" and start "uas".',
    add: mcpServers,
  },
  'claude-code': {
    name: 'Claude Code',
    files: ['.mcp.json'],
    asks: true,
    next: 'Run `claude` in this folder and approve the "uas" server.',
    add: mcpServers,
  },
  opencode: {
    name: 'OpenCode',
    files: ['opencode.json', 'opencode.jsonc'],
    asks: false,
    next: 'Run `opencode` in this folder.',
    // The form that every OpenCode version reads.
    add: inJson('mcp', (command) => ({ type: 'local', command, enabled: true, timeout: TASK_TIMEOUT_S * 1000 })),
  },
  codex: {
    name: 'Codex',
    files: ['.codex/config.toml'],
    asks: true,
    next: 'Run `codex` in this folder and trust the folder (Codex reads the file only then).',
    add: codexToml,
  },
};

export interface ConnectResult {
  /** The settings file, absolute. */
  readonly file: string;
  /** False = not changed; the user must add `text` to the file. */
  readonly written: boolean;
  readonly text: string;
  /** True = a dry run: `text` is what would be written; nothing changed. */
  readonly preview?: boolean;
}

/** Add UAS to the project settings of one tool. `command` starts the MCP server. */
export function connectTool(tool: CodingTool, cwd: string, command: readonly string[], dryRun = false): ConnectResult {
  const paths = tool.files.map((f) => join(cwd, f));
  const file = paths.find((p) => existsSync(p)) ?? paths[0]!;
  const text = tool.add(existsSync(file) ? readFileSync(file, 'utf8') : '', command);
  if (text === undefined) return { file, written: false, text: tool.add('', command)! };
  if (dryRun) return { file, written: false, text, preview: true };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return { file, written: true, text };
}
