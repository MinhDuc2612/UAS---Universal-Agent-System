/**
 * UAS — Inherited ECC hooks (SE-005).
 *
 * Binds imported ECC hook capabilities (one per `hooks.json` event) onto the
 * UAS hooks engine (IF-003) so they fire on the matching runtime events, with
 * Claude Code hook semantics:
 *
 * - Event mapping: ECC and UAS share `SessionStart`, `SessionEnd`,
 *   `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PreCompact` and `Stop`.
 *   `PostToolUseFailure` fires on the UAS `PostToolUse` event when the tool
 *   failed; ECC `PostToolUse` fires only when it succeeded.
 * - `matcher` selects tools by their Claude Code name (`Bash`, `Edit|Write`,
 *   `^mcp__`, `.*`). UAS tool names are mapped (`bash` → `Bash`, …).
 * - Each `command` hook gets the event as JSON on stdin. Exit code 2 on
 *   `PreToolUse` / `UserPromptSubmit` blocks the action (stderr is the
 *   reason); any other non-zero exit is recorded as a hook failure.
 * - `async: true` hooks run in the background and never block.
 *
 * Trust: hook commands are shell commands from the imported source. They run
 * only when the user turns them on (`ecc.hooks: true` in config) and only for
 * capabilities that passed the EC-006 scan + license gate. Like hooks in
 * Claude Code they run as the user, not in the tool sandbox (ECC hooks read
 * their own scripts and `~/.claude` state, which the sandbox would hide). The
 * environment is minimal: no API keys or tokens are passed through.
 */
import { spawn } from 'node:child_process';
import type { Capability } from './adapters/interface.js';
import { HookBlockedError, type HookEvent, type HooksEngine } from '../infrastructure/hooks/index.js';
import type { ToolHookData } from '../infrastructure/hooks/hooked-executor.js';
import { minimalEnv } from '../security/sandbox.js';

/** UAS built-in tool → its Claude Code name (what ECC matchers are written against). */
export const CLAUDE_TOOL_NAME: Readonly<Record<string, string>> = {
  read: 'Read',
  write: 'Write',
  edit: 'Edit',
  bash: 'Bash',
  search: 'Glob',
  grep: 'Grep',
};

/** ECC event → the UAS event it fires on, and which tool outcomes it wants. */
const EVENT_MAP: Readonly<Record<string, { event: HookEvent; outcome?: 'ok' | 'failed' }>> = {
  SessionStart: { event: 'SessionStart' },
  SessionEnd: { event: 'SessionEnd' },
  UserPromptSubmit: { event: 'UserPromptSubmit' },
  PreToolUse: { event: 'PreToolUse' },
  PostToolUse: { event: 'PostToolUse', outcome: 'ok' },
  PostToolUseFailure: { event: 'PostToolUse', outcome: 'failed' },
  PreCompact: { event: 'PreCompact' },
  Stop: { event: 'Stop' },
  Notification: { event: 'Notification' },
};

/** Events whose action an exit code 2 blocks. */
const BLOCKING: ReadonlySet<string> = new Set(['PreToolUse', 'UserPromptSubmit']);

export interface HookCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs one hook command with the event JSON on stdin. */
export type HookCommandRunner = (
  command: string,
  options: {
    readonly stdin: string;
    readonly timeoutMs: number;
    readonly env: Record<string, string>;
    readonly cwd: string;
  }
) => Promise<HookCommandResult>;

/** Default runner: `sh -c <command>` with a hard timeout. */
export const shellHookRunner: HookCommandRunner = (command, { stdin, timeoutMs, env, cwd }) =>
  new Promise((resolve) => {
    const child = spawn('sh', ['-c', command], { cwd, env, timeout: timeoutMs, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('error', (err) => resolve({ exitCode: 1, stdout, stderr: stderr + String(err) }));
    child.on('close', (code) => resolve({ exitCode: code ?? 1, stdout, stderr }));
    child.stdin.on('error', () => undefined); // a hook that exits without reading stdin
    child.stdin.end(stdin);
  });

/**
 * Claude Code matcher semantics: a plain `A|B` list matches tool names
 * exactly; anything else is a regex. Empty / `*` / missing matches all.
 */
export function matchesTool(matcher: string | undefined, tool: string): boolean {
  if (matcher === undefined || matcher === '' || matcher === '*') return true;
  if (/^[\w|]+$/.test(matcher)) return matcher.split('|').includes(tool);
  try {
    return new RegExp(matcher).test(tool);
  } catch {
    return false;
  }
}

interface EccHookEntry {
  readonly matcher?: string;
  readonly hooks?: ReadonlyArray<{ type?: string; command?: string; timeout?: number; async?: boolean }>;
}

export interface BindEccHooksOptions {
  /** ECC checkout root (`CLAUDE_PLUGIN_ROOT` for the hook scripts). */
  readonly pluginRoot: string;
  /** Project root: the hook's cwd and `CLAUDE_PROJECT_DIR`. */
  readonly cwd: string;
  readonly runner?: HookCommandRunner;
  /** Session id put in the stdin payload. */
  readonly sessionId?: () => string | undefined;
  /** `ECC_HOOK_PROFILE` for `run-with-flags.js` (minimal | standard | strict). */
  readonly hookProfile?: string;
}

/** The Claude Code hook stdin payload for a UAS event. */
function stdinFor(eccEvent: string, data: unknown, cwd: string, sessionId: string | undefined): string {
  const payload: Record<string, unknown> = { session_id: sessionId ?? '', cwd, hook_event_name: eccEvent };
  const d = (data ?? {}) as Record<string, unknown>;
  if (typeof d['tool'] === 'string') {
    const input = (d['input'] ?? {}) as Record<string, unknown>;
    payload['tool_name'] = CLAUDE_TOOL_NAME[d['tool']] ?? d['tool'];
    // Claude Code calls the file argument `file_path`.
    payload['tool_input'] = typeof input['path'] === 'string' ? { ...input, file_path: input['path'] } : input;
    if (d['result'] !== undefined) payload['tool_response'] = d['result'];
  }
  if (typeof d['prompt'] === 'string') payload['prompt'] = d['prompt'];
  return JSON.stringify(payload);
}

/**
 * Register every command hook of the given ECC hook capabilities on the
 * engine. Returns the registration ids (for `engine.unregister`).
 */
export function bindEccHooks(
  engine: HooksEngine,
  capabilities: readonly Capability[],
  options: BindEccHooksOptions
): string[] {
  const runner = options.runner ?? shellHookRunner;
  const env = minimalEnv({
    HOME: process.env.HOME ?? '',
    CLAUDE_PLUGIN_ROOT: options.pluginRoot,
    CLAUDE_PROJECT_DIR: options.cwd,
    ...(options.hookProfile !== undefined ? { ECC_HOOK_PROFILE: options.hookProfile } : {}),
  });
  const ids: string[] = [];

  for (const cap of capabilities) {
    if (cap.kind !== 'hook') continue;
    const { event: eccEvent, hooks: entries } = cap.payload as { event: string; hooks: readonly EccHookEntry[] };
    const target = EVENT_MAP[eccEvent];
    if (target === undefined) continue; // an event UAS does not have: never fire it on the wrong one

    for (const entry of entries) {
      for (const hook of entry.hooks ?? []) {
        if (hook.type !== 'command' || typeof hook.command !== 'string') continue;
        const command = hook.command;
        const timeoutMs = (hook.timeout ?? 60) * 1000;

        const handler = async ({ data }: { data: unknown }): Promise<void> => {
          const d = (data ?? {}) as Partial<ToolHookData>;
          if (typeof d.tool === 'string') {
            if (!matchesTool(entry.matcher, CLAUDE_TOOL_NAME[d.tool] ?? d.tool)) return;
            if (target.outcome === 'ok' && d.result?.ok === false) return;
            if (target.outcome === 'failed' && d.result?.ok !== false) return;
          }
          const run = runner(command, {
            stdin: stdinFor(eccEvent, data, options.cwd, options.sessionId?.()),
            timeoutMs,
            env,
            cwd: options.cwd,
          });
          if (hook.async === true) {
            void run.catch(() => undefined);
            return;
          }
          const { exitCode, stderr } = await run;
          if (exitCode === 0) return;
          const reason = stderr.trim() || `exit code ${exitCode}`;
          if (exitCode === 2 && BLOCKING.has(eccEvent)) throw new HookBlockedError(reason);
          throw new Error(`${cap.id} (${eccEvent}) failed: ${reason}`);
        };
        ids.push(engine.register(target.event, handler, `${cap.id}#${ids.length}`));
      }
    }
  }
  return ids;
}
