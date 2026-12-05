/**
 * UAS — Native API domain (IP-004) barrel.
 *
 * The REST + SSE server and the typed SDK client.
 */
export { UasApiServer, startApiServer, type ApiServerOptions } from './server.js';
export {
  UasClient,
  createUasClient,
  type UasSdkOptions,
  type TaskHandle,
  type SessionSummary,
  type StatusInfo,
  type MemoryHit,
  type TaskStreamEvent,
} from './client.js';
