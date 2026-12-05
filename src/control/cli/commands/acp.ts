/**
 * UAS — `uas acp` command (IP-001).
 *
 * Serve the Agent Client Protocol (v1) on stdin/stdout so Zed — or any ACP
 * editor — can spawn UAS as its agent. stdout carries protocol messages only;
 * diagnostics go to stderr. Returns 0 when the editor closes stdin.
 *
 * Zed settings.json:
 *   "agent_servers": { "UAS": { "command": "uas", "args": ["acp"] } }
 */
import { createStdioTransport } from '../../../interop/mcp/protocol.js';
import { createZedAcpAgent } from '../../../interop/adapters/zed.js';
import { flagString, runtimeFor } from '../index.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';

export const acpCommand: Command = {
  name: 'acp',
  description: 'serve ACP v1 on stdio (Zed agent server)',
  usage: 'uas acp [--model <id>] [--max-iterations <n>]   (spawned by the editor)',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const { runtime, close } = runtimeFor(ctx);
    const transport = createStdioTransport(ctx.stdio?.input ?? process.stdin, ctx.stdio?.output ?? process.stdout);
    const maxIterations = flagString(args, 'max-iterations');
    const agent = createZedAcpAgent(transport, {
      runtime,
      model: flagString(args, 'model'),
      maxIterations: maxIterations !== undefined ? Number(maxIterations) : undefined,
    });
    try {
      await transport.closed;
      return 0;
    } finally {
      agent.close();
      if (close) runtime.close();
    }
  },
};
