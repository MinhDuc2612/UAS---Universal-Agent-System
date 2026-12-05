/**
 * UAS dashboard — API client (CC-002).
 *
 * A thin `fetch` client for the UAS native API (IP-004). The base URL is
 * relative by default so the dashboard works when served from the same origin
 * as the API (`uas serve`) and in dev (Vite proxy). An explicit base can be
 * supplied via `VITE_UAS_API_BASE`.
 */
import type {
  ApprovalDecision,
  CostInfo,
  DoctorCheck,
  HardwareInfo,
  HealthInfo,
  MemoryHit,
  ModelInfo,
  PendingApproval,
  ProviderDetail,
  SessionDetail,
  SessionSummary,
  StatusInfo,
  UasId,
} from './types';

const BASE: string = (import.meta.env.VITE_UAS_API_BASE as string | undefined) ?? '';

/**
 * `uas serve` prints a link with `#token=<key>`. Keep the key for this tab
 * (sessionStorage), take it out of the address bar, and send it as a Bearer
 * header on every call.
 */
function readApiKey(): string | null {
  const fromLink = new URLSearchParams(window.location.hash.slice(1)).get('token');
  if (fromLink !== null && fromLink !== '') {
    sessionStorage.setItem('uas.apiKey', fromLink);
    history.replaceState(null, '', window.location.pathname + window.location.search);
  }
  return sessionStorage.getItem('uas.apiKey');
}
const API_KEY = readApiKey();

function headers(): Record<string, string> {
  return { 'content-type': 'application/json', ...(API_KEY !== null ? { authorization: `Bearer ${API_KEY}` } : {}) };
}

function check(res: Response, path: string): void {
  if (res.status === 401)
    throw new Error('UAS API 401: open the dashboard link that `uas serve` printed (it holds the key).');
  if (!res.ok) throw new Error(`UAS API ${res.status} on ${path}`);
}

async function get<T>(path: string): Promise<T> {
  const res = await fetch(`${BASE}${path}`, { headers: headers() });
  check(res, path);
  return (await res.json()) as T;
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${BASE}${path}`, { method: 'POST', headers: headers(), body: JSON.stringify(body) });
  check(res, path);
  return (await res.json()) as T;
}

export const api = {
  health(): Promise<HealthInfo> {
    return get('/health');
  },
  status(): Promise<StatusInfo> {
    return get('/api/v1/status');
  },
  providers(): Promise<{ providers: readonly UasId[]; remote: readonly UasId[]; details: readonly ProviderDetail[] }> {
    return get('/api/v1/providers');
  },
  doctor(): Promise<{ checks: readonly DoctorCheck[] }> {
    return get('/api/v1/doctor');
  },
  cost(): Promise<CostInfo> {
    return get('/api/v1/cost');
  },
  approvals(): Promise<{ approvals: readonly PendingApproval[] }> {
    return get('/api/v1/approvals');
  },
  decide(id: string, decision: ApprovalDecision): Promise<{ ok: boolean }> {
    return post(`/api/v1/approvals/${encodeURIComponent(id)}`, { decision });
  },
  hardware(): Promise<HardwareInfo> {
    return get('/api/v1/hardware');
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
