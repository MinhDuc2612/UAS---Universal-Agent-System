/**
 * UAS — MCP domain (IP-003) barrel.
 *
 * The JSON-RPC 2.0 protocol core, the MCP server (expose UAS tools), and the
 * MCP client (consume tools from MCP servers).
 */
export {
  MCP_PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSIONS,
  JSON_RPC,
  InMemoryTransportPair,
  RpcError,
  createStdioTransport,
  type JsonRpcMessage,
  type JsonRpcRequest,
  type JsonRpcNotification,
  type JsonRpcResponse,
  type JsonRpcError,
  type McpTransport,
  type McpTool,
  type McpToolResult,
  type McpInitializeResult,
} from './protocol.js';
export {
  McpServer,
  createMcpServer,
  JsonRpcClient,
  type JsonRpcHandlers,
  type McpCall,
  type McpServerOptions,
  type McpTools,
} from './server.js';
export { McpClient, createMcpClient, type McpClientOptions } from './client.js';
