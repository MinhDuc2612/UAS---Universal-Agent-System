/**
 * UAS — MCP client/server integration (IP-003).
 *
 * Wires a real `McpServer` and `McpClient` over an in-memory transport pair to
 * prove the JSON-RPC 2.0 MCP surface end to end:
 *
 * - `initialize` handshake returns the pinned protocol version + server info
 * - `tools/list` exposes the executor's built-in tools
 * - `tools/call` runs a tool through the executor's permission+sandbox boundary
 *   (write then read) and returns its text
 * - a tool failure surfaces as `isError` (client maps it to `ok: false`)
 *
 * NO network — the transport is in-memory. The executor is the real RT-002
 * tool executor over a temp dir.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRuntime, type UasRuntime } from '../../../src/runtime/factory.js';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { InMemoryTransportPair, MCP_PROTOCOL_VERSION } from '../../../src/interop/mcp/protocol.js';
import { createMcpServer } from '../../../src/interop/mcp/server.js';
import { createMcpClient } from '../../../src/interop/mcp/client.js';
import { mockProvider, textResponse } from '../../unit/runtime/mock-provider.js';

describe('IP-003 integration: MCP client ↔ server over in-memory transport', () => {
  let runtime: UasRuntime;
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'uas-mcp-int-'));
    runtime = createRuntime({
      provider: mockProvider({ responses: [textResponse('mcp-done')] }),
      cwd: root,
      storage: createStorage({ backend: 'memory' }),
      memoryRoot: join(root, 'memory'),
    });
  });
  afterEach(async () => {
    runtime.close();
    await rm(root, { recursive: true, force: true });
  });

  function wire() {
    const pair = new InMemoryTransportPair();
    const server = createMcpServer(pair.b, { executor: runtime.executor, name: 'uas-test' });
    const client = createMcpClient(pair.a, { name: 'uas-test-client' });
    return { pair, server, client };
  }

  it('completes the initialize handshake with the pinned protocol version', async () => {
    const { client, server } = wire();
    const info = await client.initialize();
    expect(info.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
    expect(info.serverInfo.name).toBe('uas-test');
    expect(info.capabilities.tools.listChanged).toBe(false);
    client.close();
    server.close();
  });

  it('lists the executor built-in tools via tools/list', async () => {
    const { client, server } = wire();
    const tools = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const expected of ['read', 'write', 'edit', 'bash', 'search', 'grep']) {
      expect(names).toContain(expected);
    }
    // Each tool carries a description + an object input schema.
    for (const tool of tools) {
      expect(typeof tool.description).toBe('string');
      expect(tool.inputSchema).toBeTruthy();
    }
    client.close();
    server.close();
  });

  it('runs a tool through the executor boundary (write then read)', async () => {
    const { client, server } = wire();
    await client.initialize();

    const write = await client.callTool('write', {
      path: 'hello.txt',
      content: 'hello from mcp',
    });
    expect(write.ok).toBe(true);
    expect(write.output).toContain('hello.txt');

    const read = await client.callTool('read', { path: 'hello.txt' });
    expect(read.ok).toBe(true);
    expect(read.output).toBe('hello from mcp');
    client.close();
    server.close();
  });

  it('surfaces a tool failure as an error result', async () => {
    const { client, server } = wire();
    await client.initialize();

    // Reading a file that does not exist → executor returns ok:false.
    const read = await client.callTool('read', { path: 'does-not-exist.txt' });
    expect(read.ok).toBe(false);
    expect(read.error).toBeTruthy();
    client.close();
    server.close();
  });
});
