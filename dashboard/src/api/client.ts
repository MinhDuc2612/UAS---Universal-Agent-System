/**
 * UAS dashboard — API client (CC-002).
 *
 * A thin `fetch` client for the UAS native API (IP-004). The base URL is
 * relative by default so the dashboard works when served from the same origin
 * as the API (`uas serve`) and in dev (Vite proxy). An explicit base can be
 * supplied via `VITE_UAS_API_BASE`.
 */
import type { HealthInfo, MemoryHit, ModelInfo, SessionDetail, SessionSummary, StatusInfo, UasId } from './types';

const BASE: string = (import.meta.env.VITE_UAS_API_BASE as string | undefined) ?? '';

async function get<T>(path: string): Promise<T> {
  const res = await fetch(`${BASE}${path}`, { headers: { 'content-type': 'application/json' } });
  if (!res.ok) throw new Error(`UAS API ${res.status} on ${path}`);
  return (await res.json()) as T;
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`UAS API ${res.status} on ${path}`);
  return (await res.json()) as T;
}

export const api = {
  health(): Promise<HealthInfo> {
    return get('/health');
  },
  status(): Promise<StatusInfo> {
    return get('/api/v1/status');
  },
  providers(): Promise<{ providers: readonly UasId[] }> {
    return get('/api/v1/providers');
  },
  models(): Promise<{ models: readonly ModelInfo[] }> {
    return get('/api/v1/models');
  },
  sessions(): Promise<{ sessions: readonly SessionSummary[] }> {
    return get('/api/v1/sessions');
  },
  session(id: UasId): Promise<{ session: SessionDetail }> {
    return get(`/api/v1/sessions/${encodeURIComponent(id)}`);
  },
  memory(query: string): Promise<{ results: readonly MemoryHit[] }> {
    return get(`/api/v1/memory?query=${encodeURIComponent(query)}`);
  },
  runTask(body: { task: string; model?: UasId; sessionId?: UasId }): Promise<{ taskId: UasId; stream: string }> {
    return post('/api/v1/tasks', body);
  },
};
