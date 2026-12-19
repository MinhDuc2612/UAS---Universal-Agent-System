// Minimal MCP stdio server for tests (newline-delimited JSON-RPC 2.0).
// Mode (argv[2]): "ok" (default) | "hang" (never answers) | "exit" (exits at once)
// | "crash-on-call" (starts, lists tools, dies on the first tools/call).
// Tools: echo (text back), env (which test env vars it can see), pid (its process id).
import { createInterface } from 'node:readline';

const mode = process.argv[2] ?? 'ok';
if (mode === 'exit') process.exit(3);

const tools = [
  {
    name: 'echo',
    description: 'Echo text back',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  { name: 'env', description: 'Report test env vars', inputSchema: { type: 'object', properties: {} } },
  { name: 'pid', inputSchema: { type: 'object', properties: {} } },
];

const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');

function call(name, args) {
  if (name === 'echo') return `echo: ${args.text}`;
  if (name === 'env')
    return JSON.stringify({ secret: process.env.UAS_TEST_SECRET ?? null, fromEditor: process.env.FROM_EDITOR ?? null });
  return String(process.pid);
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (mode === 'hang') return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return; // notification
  switch (msg.method) {
    case 'initialize':
      return send({
        id: msg.id,
        result: {
          protocolVersion: '2024-11-05',
          serverInfo: { name: 'fixture', version: '1.0.0' },
          capabilities: { tools: { listChanged: false } },
        },
      });
    case 'tools/list':
      return send({ id: msg.id, result: { tools } });
    case 'tools/call':
      if (mode === 'crash-on-call') process.exit(4);
      return send({
        id: msg.id,
        result: { content: [{ type: 'text', text: call(msg.params.name, msg.params.arguments ?? {}) }] },
      });
    default:
      return send({ id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
  }
});
