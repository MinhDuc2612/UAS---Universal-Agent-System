/**
 * UAS — `uas mcp` command (IP-005..IP-009).
 *
 * Serve the UAS agent as an MCP tool on stdin/stdout, for Cursor, VS Code,
 * Claude Code, OpenCode and Codex. The tool starts this command; `uas connect`
 * writes its settings. stdout carries protocol messages only.
 * Returns 0 when the tool closes stdin.
 */
import { createStdioTransport } from '../../../interop/mcp/protocol.js';
import { createMcpServer } from '../../../interop/mcp/server.js';
import { McpAgent } from '../../../interop/adapters/mcp-agent.js';
import { flagBool, flagString, runtimeFor } from '../index.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';

export const mcpCommand: Command = {
  name: 'mcp',
  description: 'serve the agent as an MCP tool on stdio (Cursor, VS Code, Claude Code, OpenCode, Codex)',
  usage:
    'uas mcp [--model <id>] [--max-iterations <n>] [--allow-edits]   (spawned by the tool; see `uas connect`)\n' +
    '  --allow-edits  change project files without a question (commands and protected files still ask)',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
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
