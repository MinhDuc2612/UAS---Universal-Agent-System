import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client';

export type ConnectionState = 'connecting' | 'connected' | 'disconnected';

/**
 * Tracks the connection to the UAS API by polling `/health` (v3 design rule 2:
 * when disconnected, live actions are locked and the side panel is dimmed).
 * Polling is the "WS" stand-in for M10 — the API's SSE stream is the live
 * channel, but a lightweight health poll is enough to know reachability.
 */
export function useConnection(intervalMs = 4000): {
  state: ConnectionState;
  refresh: () => void;
  /** When the API last answered (null = never). */
  lastOk: Date | null;
} {
  const [state, setState] = useState<ConnectionState>('connecting');
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const lastOk = useRef<Date | null>(null);

  const refresh = useCallback(async () => {
    try {
      await api.health();
      lastOk.current = new Date();
      setState('connected');
    } catch {
      setState('disconnected');
    }
  }, []);

  useEffect(() => {
    void refresh();
    timer.current = setInterval(() => void refresh(), intervalMs);
    return () => {
      if (timer.current !== null) clearInterval(timer.current);
    };
  }, [refresh, intervalMs]);

  return { state, refresh, lastOk: lastOk.current };
}
