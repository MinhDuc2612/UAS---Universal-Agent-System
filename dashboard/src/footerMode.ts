import type { UasId } from './api/types';

export type FooterMode = 'local-only' | 'hybrid' | 'disconnected';

/**
 * Runtime mode for the footer (v3 rule 8): disconnected when unreachable;
 * hybrid when any provider's endpoint is off this machine (the server decides
 * from each endpoint: a LAN Ollama is remote, a localhost OpenAI-compatible
 * server is local); otherwise local-only.
 */
export function footerMode(state: string, remoteProviders: readonly UasId[]): FooterMode {
  if (state !== 'connected') return 'disconnected';
  return remoteProviders.length > 0 ? 'hybrid' : 'local-only';
}
