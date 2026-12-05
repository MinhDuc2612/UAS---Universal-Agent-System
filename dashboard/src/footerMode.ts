import type { UasId } from './api/types';

export type FooterMode = 'local-only' | 'hybrid' | 'disconnected';

/**
 * Runtime mode for the footer (v3 rule 8): disconnected when unreachable;
 * local-only when every provider is local (Ollama); hybrid when any remote
 * provider is present.
 */
export function footerMode(state: string, providers: readonly UasId[]): FooterMode {
  if (state !== 'connected') return 'disconnected';
  if (providers.length === 0) return 'local-only';
  const hasRemote = providers.some((p) => p !== 'ollama');
  return hasRemote ? 'hybrid' : 'local-only';
}
