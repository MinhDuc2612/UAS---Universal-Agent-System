/**
 * UAS — Tool executor (RT-002).
 *
 * Six built-in tools (read, write, edit, bash, search, grep). Every invocation
 * passes through the permissions engine (SG-001) and, for file operations, the
 * sandbox's file scoping (SG-002). `bash` runs inside the isolation boundary
 * (default-deny when no backend is configured).
 *
 * The executor is provider-agnostic: it exposes `definitions()` (tool schemas
 * for the model) and `execute(name, input)` (a `ToolResult` to feed back as a
 * `toolResult` content block).
 */
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import type { ToolDefinition, ToolParameterSchema } from '../intelligence/providers/interface.js';
import { matchGlob, type PermissionChecker, type Operation } from '../security/permissions.js';
import type { Sandbox } from '../security/sandbox.js';

/** Result of a single tool invocation. */
export interface ToolResult {
  ok: boolean;
  /** Human/model-readable output (the tool result content). */
  output: string;
  /** Present when the tool was denied by policy or failed. */
  error?: string;
}

/**
 * The structural contract the agent loop needs from a tool executor (RT-001).
 * `ToolExecutor` satisfies it directly; decorators (e.g. the IF-002
 * `TracingExecutor`) satisfy it without exposing their internals.
 */
export interface Executor {
  definitions(): ToolDefinition[];
  /** `signal`: the run's abort signal; a long tool stops when it fires (SG-016). */
  execute(name: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult>;
}

/** The shared context a tool executes against. */
export interface ToolContext {
  /** The project root. All file paths are resolved relative to this. */
  root: string;
  /** File-scoping + command isolation (SG-002). */
  sandbox: Sandbox;
  /**
   * Per-file read check for tools that touch many files (grep, search). The
   * executor checks only the tool's own target, so without this a deny rule
   * on one file (e.g. `.env`) would not stop `grep` from reading it.
   */
  canRead?: (relPath: string) => boolean;
  /** Per-request network check for tools that fetch more than their own target (browser). */
  canReach?: (url: string) => boolean;
  /** The run's abort signal (kill switch, cancel): long tools stop when it fires. */
  signal?: AbortSignal;
}

/** A single tool: schema + implementation. */
export interface Tool {
  readonly name: string;
  readonly description: string;
  readonly parameters: ToolParameterSchema;
  /** Compute the permission operation this tool+input performs (SG-001). */
  operation(input: Record<string, unknown>): Operation;
  execute(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

function str(input: Record<string, unknown>, key: string): string | undefined {
  const v = input[key];
  return typeof v === 'string' ? v : undefined;
}

function num(input: Record<string, unknown>, key: string): number | undefined {
  const v = input[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function bool(input: Record<string, unknown>, key: string): boolean | undefined {
  const v = input[key];
  return typeof v === 'boolean' ? v : undefined;
}

/** Recursively list file paths under `dir`, skipping symlinks and noisy dirs. */
async function walkFiles(dir: string, out: string[] = []): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    if (entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

const MAX_GREP_MATCHES = 200;
const MAX_SEARCH_RESULTS = 500;

/** read — read a file's contents (relative to root). */
const readTool: Tool = {
  name: 'read',
  description: 'Read the contents of a file. `path` is relative to the project root.',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string', description: 'File path relative to the project root.' } },
    required: ['path'],
  },
  operation: (input) => ({ kind: 'file', target: str(input, 'path') ?? '', action: 'read' }),
  async execute(input, ctx) {
    const path = str(input, 'path');
    if (path === undefined) return { ok: false, output: '', error: 'read: `path` is required' };
    try {
      const abs = ctx.sandbox.resolveExistingWithinRoot(path);
      const content = await readFile(abs, 'utf8');
      return { ok: true, output: content };
    } catch (err) {
      return { ok: false, output: '', error: `read failed: ${String(err)}` };
    }
  },
};

/** write — create or overwrite a file (relative to root). */
const writeTool: Tool = {
  name: 'write',
  description: 'Create or overwrite a file with the given content. `path` is relative to the project root.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path relative to the project root.' },
      content: { type: 'string', description: 'Full file content to write.' },
    },
    required: ['path', 'content'],
  },
  operation: (input) => ({ kind: 'file', target: str(input, 'path') ?? '', action: 'write' }),
  async execute(input, ctx) {
    const path = str(input, 'path');
    const content = str(input, 'content');
    if (path === undefined || content === undefined)
      return { ok: false, output: '', error: 'write: `path` and `content` are required' };
    try {
      const abs = ctx.sandbox.resolveWithinRoot(path);
      await mkdir(resolve(abs, '..'), { recursive: true });
      await writeFile(abs, content, 'utf8');
      return { ok: true, output: `Wrote ${content.length} chars to ${path}` };
    } catch (err) {
      return { ok: false, output: '', error: `write failed: ${String(err)}` };
    }
  },
};

/** edit — replace text in an existing file (relative to root). */
const editTool: Tool = {
  name: 'edit',
  description:
    'Replace `oldText` with `newText` in a file. `path` is relative to the project root. `replaceAll` replaces every occurrence.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path relative to the project root.' },
      oldText: { type: 'string', description: 'Exact text to find.' },
      newText: { type: 'string', description: 'Text to replace it with.' },
      replaceAll: { type: 'boolean', description: 'Replace all occurrences (default false).' },
    },
    required: ['path', 'oldText', 'newText'],
  },
  operation: (input) => ({ kind: 'file', target: str(input, 'path') ?? '', action: 'write' }),
  async execute(input, ctx) {
    const path = str(input, 'path');
    const oldText = str(input, 'oldText');
    const newText = str(input, 'newText');
    const replaceAll = bool(input, 'replaceAll') ?? false;
    if (path === undefined || oldText === undefined || newText === undefined)
      return { ok: false, output: '', error: 'edit: `path`, `oldText`, and `newText` are required' };
    if (oldText === '') return { ok: false, output: '', error: 'edit: `oldText` must not be empty' };
    try {
      const abs = ctx.sandbox.resolveExistingWithinRoot(path);
      const original = await readFile(abs, 'utf8');
      if (!original.includes(oldText)) {
        return { ok: false, output: '', error: 'edit: `oldText` not found in file' };
      }
      // A function replacer keeps `newText` literal: a string replacer would
      // expand `$$`, `$&`, `$'` (common in shell code) and corrupt the file.
      const updated = replaceAll ? original.split(oldText).join(newText) : original.replace(oldText, () => newText);
      await writeFile(abs, updated, 'utf8');
      return { ok: true, output: `Edited ${path}` };
    } catch (err) {
      return { ok: false, output: '', error: `edit failed: ${String(err)}` };
    }
  },
};

/** bash — run a shell command inside the sandbox (SG-002). */
const bashTool: Tool = {
  name: 'bash',
  description:
    'Run a shell command inside the sandbox. The command is confined to the project root and refuses to run without an isolation backend.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'Shell command to run.' },
      cwd: { type: 'string', description: 'Working directory relative to the project root (optional).' },
      timeoutMs: { type: 'number', description: 'Timeout in milliseconds (optional).' },
    },
    required: ['command'],
  },
  operation: (input) => ({ kind: 'command', target: str(input, 'command') ?? '', action: 'execute' }),
  async execute(input, ctx) {
    const command = str(input, 'command');
    if (command === undefined) return { ok: false, output: '', error: 'bash: `command` is required' };
    const cwd = str(input, 'cwd');
    const timeoutMs = num(input, 'timeoutMs');
    try {
      const result = await ctx.sandbox.run(command, {
        ...(cwd !== undefined ? { cwd } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      });
      const parts = [
        `exit ${result.exitCode}`,
        result.stdout ? `stdout:\n${result.stdout}` : '',
        result.stderr ? `stderr:\n${result.stderr}` : '',
      ].filter(Boolean);
      return { ok: result.exitCode === 0, output: parts.join('\n') };
    } catch (err) {
      return { ok: false, output: '', error: `bash failed: ${String(err)}` };
    }
  },
};

/** search — find files matching a glob (relative to root). */
const searchTool: Tool = {
  name: 'search',
  description: 'Find files whose path matches a glob pattern. `pattern` is relative to the project root.',
  parameters: {
    type: 'object',
    properties: { pattern: { type: 'string', description: 'Glob pattern (e.g. `**/*.ts`).' } },
    required: ['pattern'],
  },
  operation: (input) => ({ kind: 'file', target: str(input, 'pattern') ?? '', action: 'read' }),
  async execute(input, ctx) {
    const pattern = str(input, 'pattern');
    if (pattern === undefined) return { ok: false, output: '', error: 'search: `pattern` is required' };
    try {
      const files = await walkFiles(ctx.root);
      const matches = files
        .map((f) => relative(ctx.root, f).split(sep).join('/'))
        .filter((rel) => matchGlob(pattern, rel) && (ctx.canRead?.(rel) ?? true))
        .slice(0, MAX_SEARCH_RESULTS);
      return { ok: true, output: matches.length > 0 ? matches.join('\n') : 'No files matched.' };
    } catch (err) {
      return { ok: false, output: '', error: `search failed: ${String(err)}` };
    }
  },
};

/** grep — search file contents for a regex (relative to root). */
const grepTool: Tool = {
  name: 'grep',
  description:
    'Search file contents for a regular expression. `pattern` is a regex; `path` optionally limits the search to a subdirectory.',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Regular expression to search for.' },
      path: { type: 'string', description: 'Optional subdirectory (relative to root) to search within.' },
    },
    required: ['pattern'],
  },
  operation: (input) => ({ kind: 'file', target: str(input, 'path') ?? '**', action: 'read' }),
  async execute(input, ctx) {
    const pattern = str(input, 'pattern');
    if (pattern === undefined) return { ok: false, output: '', error: 'grep: `pattern` is required' };
    let regex: RegExp;
    try {
      regex = new RegExp(pattern);
    } catch (err) {
      return { ok: false, output: '', error: `grep: invalid regex: ${String(err)}` };
    }
    const sub = str(input, 'path');
    let searchRoot: string;
    try {
      searchRoot = sub === undefined ? ctx.root : ctx.sandbox.resolveExistingWithinRoot(sub);
    } catch (err) {
      return { ok: false, output: '', error: `grep failed: ${String(err)}` };
    }
    try {
      const files = await walkFiles(searchRoot);
      const lines: string[] = [];
      for (const file of files) {
        const rel = relative(ctx.root, file).split(sep).join('/');
        if (!(ctx.canRead?.(rel) ?? true)) continue; // denied files are never opened
        let content: string;
        try {
          content = await readFile(file, 'utf8');
        } catch {
          continue; // binary or unreadable
        }
        const rows = content.split('\n');
        for (let i = 0; i < rows.length; i++) {
          if (regex.test(rows[i]!)) {
            lines.push(`${rel}:${i + 1}:${rows[i]!.trim()}`);
            if (lines.length >= MAX_GREP_MATCHES) break;
          }
        }
        if (lines.length >= MAX_GREP_MATCHES) break;
      }
      return { ok: true, output: lines.length > 0 ? lines.join('\n') : 'No matches.' };
    } catch (err) {
      return { ok: false, output: '', error: `grep failed: ${String(err)}` };
    }
  },
};

/** The six built-in tools (RT-002). */
export const BUILTIN_TOOLS: readonly Tool[] = [readTool, writeTool, editTool, bashTool, searchTool, grepTool];

/**
 * Optional approval callback for `approval-required` operations. May be async
 * (e.g. an editor permission round-trip over ACP).
 */
/** `true` = approved and remembered for this runtime; `'once'` = approved for this one call only. */
export type ApprovalAnswer = boolean | 'once';
export type Approver = (op: Operation, reason?: string) => ApprovalAnswer | Promise<ApprovalAnswer>;

export interface ToolExecutorOptions {
  /** The project root. All file paths are resolved relative to this. */
  readonly root: string;
  /** File-scoping + command isolation (SG-002). */
  readonly sandbox: Sandbox;
  /** Permission policy (SG-001), or the central policy engine (SG-004). */
  readonly permissions: PermissionChecker;
  /** Tools to register. Defaults to the six built-ins. */
  readonly tools?: readonly Tool[];
  /**
   * Callback for `approval-required` operations. When it returns true the
   * operation is approved and proceeds; otherwise it is denied. When omitted,
   * approval-required operations are denied (default-deny).
   */
  readonly approver?: Approver;
}

/**
 * Executes tools behind the permission + sandbox boundary (RT-002, SG-001,
 * SG-002).
 */
export class ToolExecutor {
  private readonly tools: Map<string, Tool>;
  private readonly ctx: ToolContext;
  private readonly permissions: PermissionChecker;
  private readonly approver: Approver | undefined;

  constructor(options: ToolExecutorOptions) {
    this.permissions = options.permissions;
    this.ctx = {
      root: resolve(options.root),
      sandbox: options.sandbox,
      canRead: (rel) => this.permissions.isAllowed({ kind: 'file', target: rel, action: 'read' }),
      canReach: (url) => this.permissions.isAllowed({ kind: 'network', target: url, action: 'browse' }),
    };
    this.approver = options.approver;
    this.tools = new Map();
    for (const tool of options.tools ?? BUILTIN_TOOLS) {
      this.tools.set(tool.name, tool);
    }
  }

  /** Tool names, in registration order. */
  get toolNames(): readonly string[] {
    return [...this.tools.keys()];
  }

  /** Tool schemas for the model (IN-001 `ToolDefinition`). */
  definitions(): ToolDefinition[] {
    return [...this.tools.values()].map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
  }

  /**
   * Execute a tool by name. Enforces permissions (SG-001) before running.
   * Never throws for policy denials — returns a `ToolResult` with `ok: false`.
   */
  async execute(name: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (tool === undefined) {
      return { ok: false, output: '', error: `Unknown tool: ${name}` };
    }
    const op = tool.operation(input);
    const decision = this.permissions.evaluate(op);
    if (decision.decision === 'deny') {
      return { ok: false, output: '', error: `Denied by policy: ${decision.reason}` };
    }
    if (decision.decision === 'approval-required') {
      const answer = (await this.approver?.(op, decision.reason)) ?? false;
      if (answer === false) {
        return { ok: false, output: '', error: `Approval required (not granted): ${decision.reason}` };
      }
      // approve() records the grant (audit); 'once' then forgets it before the
      // tool runs, so the next call asks again. execute() does not re-check.
      this.permissions.approve(op.kind, op.target, op.action);
      if (answer === 'once') this.permissions.revoke(op.kind, op.target, op.action);
    }
    return tool.execute(input, signal !== undefined ? { ...this.ctx, signal } : this.ctx);
  }

  /**
   * RT-013 dry run: a call that only reads files runs as normal. Any other
   * call is checked against the policy and described, not run.
   */
  async dryRun(name: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    const op = this.tools.get(name)?.operation(input);
    if (op === undefined || (op.kind === 'file' && op.action === 'read')) return this.execute(name, input, signal);
    const decision = this.permissions.evaluate(op);
    if (decision.decision === 'deny') {
      return { ok: false, output: '', error: `Denied by policy: ${decision.reason}` };
    }
    const ask = decision.decision === 'approval-required' ? ', after approval' : '';
    return { ok: true, output: `dry run: not run. It would ${op.action ?? 'use'} ${op.kind} ${op.target}${ask}.` };
  }
}

/**
 * Expose only some tools (an inherited agent's `tools`, SE-001). The model
 * never sees the others, and a call to one is refused without running.
 */
export class ToolSubsetExecutor implements Executor {
  constructor(
    private readonly inner: Executor,
    private readonly allowed: readonly string[]
  ) {}

  definitions(): ToolDefinition[] {
    return this.inner.definitions().filter((d) => this.allowed.includes(d.name));
  }

  async execute(name: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    if (!this.allowed.includes(name))
      return { ok: false, output: '', error: `Tool "${name}" is not available to this agent` };
    return this.inner.execute(name, input, signal);
  }
}
