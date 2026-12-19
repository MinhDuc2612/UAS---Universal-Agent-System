/**
 * UAS — CLI core (CC-001).
 *
 * The `uas` command-line entry point. A dependency-free argument parser and a
 * command dispatcher. Commands: `run`, `chat`, `memory`, `status`, `doctor`,
 * `acp` (ACP v1 agent server for Zed), `serve` (API + dashboard server).
 *
 * The CLI is headless: it builds a runtime from layered config, runs the agent
 * loop, and prints results. It respects the same permission + sandbox boundary
 * as the API (the runtime factory composes the tool executor).
 */
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { Readable, Writable } from 'node:stream';
import { loadConfig, type UasConfig } from '../../infrastructure/config/index.js';
import { buildProviderRouter, createRuntime, type UasRuntime } from '../../runtime/factory.js';
import type { Approver } from '../../runtime/tool-executor.js';
import { AuditLog, defaultAuditDir } from '../../security/audit-log.js';
import type { Operation } from '../../security/permissions.js';
import { runCommand } from './commands/run.js';
import { chatCommand } from './commands/chat.js';
import { memoryCommand } from './commands/memory.js';
import { statusCommand } from './commands/status.js';
import { modelsCommand } from './commands/models.js';
import { knowledgeCommand } from './commands/knowledge.js';
import { promptsCommand } from './commands/prompts.js';
import { compatCommand } from './commands/compat.js';
import { eccCommand } from './commands/ecc.js';
import { pluginsCommand } from './commands/plugins.js';
import { capabilityCommand } from './commands/capability.js';
import { newCommand, schemaCommand } from './commands/devtools.js';
import { authCommand } from './commands/auth.js';
import { providerCommand } from './commands/provider.js';
import type { TokenStore } from '../../security/token-store.js';
import { doctorCommand } from './commands/doctor.js';
import { acpCommand } from './commands/acp.js';
import { mcpCommand } from './commands/mcp.js';
import { workCommand } from './commands/work.js';
import { notifyCommand } from './commands/notify.js';
import { sessionCommand } from './commands/session.js';
import { feedbackCommand } from './commands/feedback.js';
import { welcomeCommand } from './commands/welcome.js';
import { statuslineCommand } from './commands/statusline.js';
import { connectCommand } from './commands/connect.js';
import { serveCommand } from './commands/serve.js';
import { backupCommand, restoreCommand, syncCommand } from './commands/offline.js';
import { adminCommand, secretsCommand } from './commands/admin.js';
import {
  classifyCommand,
  killCommand,
  incidentCommand,
  licenseScanCommand,
  policyCommand,
  reportCommand,
  retentionCommand,
} from './commands/governance.js';
import {
  artifactsCommand,
  codeReviewCommand,
  replayCommand,
  tddCommand,
  provenanceCommand,
  reviewCommand,
  rollbackCommand,
  worktreeCommand,
} from './commands/engineering.js';
import { envCommand, opsCommand, updateCommand, workerCommand } from './commands/ops.js';

/** Parsed CLI arguments: positional words + named flags. */
export interface ParsedArgs {
  readonly positionals: string[];
  readonly flags: Map<string, string | boolean>;
}

/**
 * Parse argv (after `uas <command>`). Supports `--flag value`, `--flag=value`,
 * and bare `--flag` (boolean). Everything else is a positional.
 */
export function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags.set(arg.slice(2, eq), arg.slice(eq + 1));
      } else {
        const name = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags.set(name, next);
          i++;
        } else {
          flags.set(name, true);
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

/** A flag value as a string, or undefined when absent/boolean. */
export function flagString(args: ParsedArgs, name: string): string | undefined {
  const v = args.flags.get(name);
  return typeof v === 'string' ? v : undefined;
}

/** A flag's boolean presence. */
export function flagBool(args: ParsedArgs, name: string): boolean {
  return args.flags.get(name) === true;
}

/** The shared context a command runs against. */
export interface CliContext {
  readonly cwd: string;
  readonly config: UasConfig;
  /** Global config directory for provider switches. Defaults to ~/.uas. */
  readonly globalDir?: string;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /**
   * A pre-built runtime (e.g. with a mock provider in tests). When omitted,
   * commands that need one build a runtime from config.
   */
  readonly runtime?: UasRuntime;
  /** Byte streams for protocol commands (`uas acp`). Defaults to process stdio. */
  readonly stdio?: { readonly input: Readable; readonly output: Writable };
  /** Where `uas auth` keeps sign-in tokens. Defaults to the OS keychain. */
  readonly tokenStore?: TokenStore;
  /** Opens a sign-in page. Defaults to the system browser. */
  readonly openUrl?: (url: string) => void | Promise<void>;
}

/** Build a runtime from layered config (provider router + executor + stores). */
export function buildRuntime(cwd: string, config: UasConfig, approver?: Approver): UasRuntime {
  const audit = new AuditLog({ dir: defaultAuditDir(cwd) });
  return createRuntime({
    provider: buildProviderRouter(config, audit),
    cwd,
    config,
    audit,
    ...(approver !== undefined ? { approver } : {}),
  });
}

/**
 * Ask on the terminal before an approval-required tool call (e.g. a write to
 * package.json or .env). No terminal (pipe, editor, server) → denied.
 */
export async function askOnTerminal(op: Operation): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(`\nAllow ${op.kind} ${op.action ?? ''} ${op.target}? [y/N] `);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

/**
 * The runtime a command should use: the injected one, or a fresh one. Returns
 * a `close` flag so the command only closes a runtime it created (an injected
 * runtime is owned by the caller, e.g. a test).
 */
export function runtimeFor(ctx: CliContext, approver?: Approver): { runtime: UasRuntime; close: boolean } {
  if (ctx.runtime !== undefined) return { runtime: ctx.runtime, close: false };
  return { runtime: buildRuntime(ctx.cwd, ctx.config, approver), close: true };
}

export interface Command {
  readonly name: string;
  readonly description: string;
  readonly usage: string;
  run(args: ParsedArgs, ctx: CliContext): Promise<number>;
}

/**
 * The `uas` CLI. Dispatches a parsed command to its handler.
 */
export class UasCli {
  private readonly commands = new Map<string, Command>();

  register(command: Command): this {
    this.commands.set(command.name, command);
    return this;
  }

  /** Run a command by name. Returns the process exit code. */
  async execute(name: string, argv: readonly string[], ctx: CliContext): Promise<number> {
    const command = this.commands.get(name);
    if (command === undefined) {
      ctx.err(`Unknown command: ${name}`);
      ctx.err(this.helpText());
      return 2;
    }
    if (flagBool(parseArgs(argv), 'help') || name === 'help') {
      ctx.out(command.usage);
      return 0;
    }
    return command.run(parseArgs(argv), ctx);
  }

  private helpText(): string {
    const lines = ['uas — Universal Agent System CLI', '', 'Commands:'];
    for (const command of this.commands.values()) {
      lines.push(`  ${command.name.padEnd(10)} ${command.description}`);
    }
    return lines.join('\n');
  }
}

/** Build the default CLI with all core commands registered. */
export function createCli(): UasCli {
  return new UasCli()
    .register(runCommand)
    .register(chatCommand)
    .register(memoryCommand)
    .register(statusCommand)
    .register(workCommand)
    .register(notifyCommand)
    .register(sessionCommand)
    .register(feedbackCommand)
    .register(welcomeCommand)
    .register(statuslineCommand)
    .register(modelsCommand)
    .register(knowledgeCommand)
    .register(promptsCommand)
    .register(compatCommand)
    .register(eccCommand)
    .register(pluginsCommand)
    .register(capabilityCommand)
    .register(schemaCommand)
    .register(newCommand)
    .register(authCommand)
    .register(providerCommand)
    .register(doctorCommand)
    .register(acpCommand)
    .register(mcpCommand)
    .register(connectCommand)
    .register(serveCommand)
    .register(backupCommand)
    .register(restoreCommand)
    .register(syncCommand)
    .register(adminCommand)
    .register(secretsCommand)
    .register(killCommand)
    .register(incidentCommand)
    .register(classifyCommand)
    .register(policyCommand)
    .register(reportCommand)
    .register(retentionCommand)
    .register(licenseScanCommand)
    .register(worktreeCommand)
    .register(provenanceCommand)
    .register(artifactsCommand)
    .register(reviewCommand)
    .register(rollbackCommand)
    .register(codeReviewCommand)
    .register(tddCommand)
    .register(replayCommand)
    .register(workerCommand)
    .register(envCommand)
    .register(opsCommand)
    .register(updateCommand);
}

/** The default working directory for a CLI invocation. */
export function defaultCwd(): string {
  return resolve(process.cwd());
}

/** Load config for the CLI (project + global + env). */
export function loadCliConfig(cwd: string): UasConfig {
  return loadConfig({ cwd });
}
