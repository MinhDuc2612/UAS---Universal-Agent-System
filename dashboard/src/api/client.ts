/**
 * UAS dashboard — API client (CC-002).
 *
 * A thin `fetch` client for the UAS native API (IP-004). The base URL is
 * relative by default so the dashboard works when served from the same origin
 * as the API (`uas serve`) and in dev (Vite proxy). An explicit base can be
 * supplied via `VITE_UAS_API_BASE`.
 */
import type {
  AgentDefinition,
  AgentInput,
  ApiRouteInfo,
  ApprovalDecision,
  CostInfo,
  DoctorCheck,
  HardwareInfo,
  HealthInfo,
  InstallResult,
  MarketCapability,
  MarketSource,
  MemoryEntry,
  MemoryHit,
  MemoryInput,
  MemoryRead,
  ModelInfo,
  ModelPrice,
  OllamaPullStatus,
  PendingApproval,
  PermissionsInfo,
  ResourceSnapshot,
  AuditEntry,
  CostReport,
  KillState,
  OrgPolicyBundle,
  OrgTeam,
  OrgUser,
  Role,
  ProjectInfo,
  ProviderDetail,
  ProviderSaveInput,
  ProviderSaveResult,
  ProviderTestInput,
  RoutingInfo,
  Route,
  SettingsInfo,
  SubscriptionStatus,
  RunSummary,
  SessionDetail,
  SessionSummary,
  TaskInfo,
  StatusInfo,
  TraceEvent,
  UasId,
  WorkItem,
  Workflow,
  WorkflowSpec,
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
// A new `uas serve` link pasted into an open tab changes only the `#`, so the
// browser does not load the page again: load it, so the new key is read.
window.addEventListener('hashchange', () => {
  if (new URLSearchParams(window.location.hash.slice(1)).has('token')) window.location.reload();
});

/** Sent on `window` when the server does not accept the key (or there is none). */
export const UNAUTHORIZED = 'uas:unauthorized';

/** True when this tab holds a login from SSO, which can be ended here. An API key cannot. */
export const signedInWithSso = API_KEY?.startsWith('uasl_') === true;

export type SignInMethod = 'saml' | 'oidc';
export const signInUrl = (method: SignInMethod): string =>
  `${BASE}${method === 'saml' ? '/auth/saml/login' : '/auth/login'}`;

/** Why the last SSO sign-in failed: the server sends the browser back with `#sign-in=<reason>`. */
export function takeSignInError(): string | null {
  const reason = new URLSearchParams(window.location.hash.slice(1)).get('sign-in');
  if (reason !== null) history.replaceState(null, '', window.location.pathname + window.location.search);
  return reason;
}

function headers(): Record<string, string> {
  return { 'content-type': 'application/json', ...(API_KEY !== null ? { authorization: `Bearer ${API_KEY}` } : {}) };
}

/** Throw on a failed call, with the server's `error` text when it sent one (e.g. a 400 says what is wrong). */
async function check(res: Response, path: string): Promise<void> {
  if (res.status === 401) {
    window.dispatchEvent(new Event(UNAUTHORIZED));
    throw new Error('UAS API 401: open the dashboard link that `uas serve` printed (it holds the key).');
  }
  if (res.ok) return;
  let detail = '';
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body.error === 'string') detail = `: ${body.error}`;
  } catch {
    // No JSON body: the status is all we have.
  }
  throw new Error(`UAS API ${res.status} on ${path}${detail}`);
}

async function send<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: headers(),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  await check(res, path);
  return (await res.json()) as T;
}

function get<T>(path: string): Promise<T> {
  return send('GET', path);
}

function post<T>(path: string, body: unknown): Promise<T> {
  return send('POST', path, body);
}

const enc = encodeURIComponent;

export const api = {
  /** The company sign-in methods this server offers; empty in local mode. */
  signInMethods(): Promise<{ methods: readonly SignInMethod[] }> {
    return get('/auth/methods');
  },
  /** End this tab's SSO login on the server, and forget it here. */
  async signOut(): Promise<void> {
    try {
      await post('/api/v1/logout', {});
    } finally {
      sessionStorage.removeItem('uas.apiKey');
    }
  },
  health(): Promise<HealthInfo> {
    return get('/health');
  },
  status(): Promise<StatusInfo> {
    return get('/api/v1/status');
  },
  providers(): Promise<{ providers: readonly UasId[]; remote: readonly UasId[]; details: readonly ProviderDetail[] }> {
    return get('/api/v1/providers');
  },
  testProvider(body: ProviderTestInput): Promise<{ models: readonly string[] }> {
    return post('/api/v1/providers/test', body);
  },
  saveProvider(body: ProviderSaveInput): Promise<ProviderSaveResult> {
    return post('/api/v1/providers', body);
  },
  settings(): Promise<SettingsInfo> {
    return get('/api/v1/settings');
  },
  saveSettings(body: { defaultModel?: string | null; spendingLimit?: number | null }): Promise<{ ok: boolean }> {
    return post('/api/v1/settings', body);
  },
  setProviderEnabled(id: UasId, enabled: boolean): Promise<{ ok: boolean }> {
    return post(`/api/v1/settings/providers/${enc(id)}`, { enabled });
  },
  setProviderKey(id: UasId, key: string): Promise<{ works: boolean; error?: string }> {
    return send('PUT', `/api/v1/settings/providers/${enc(id)}/key`, { key });
  },
  deleteProviderKey(id: UasId): Promise<{ ok: boolean }> {
    return send('DELETE', `/api/v1/settings/providers/${enc(id)}/key`);
  },
  startPlanSignIn(id: UasId): Promise<SubscriptionStatus> {
    return post(`/api/v1/settings/providers/${enc(id)}/sign-in`, {});
  },
  planSignInStatus(id: UasId): Promise<SubscriptionStatus> {
    return get(`/api/v1/settings/providers/${enc(id)}/sign-in`);
  },
  signOutPlan(id: UasId): Promise<SubscriptionStatus> {
    return send('DELETE', `/api/v1/settings/providers/${enc(id)}/sign-in`);
  },
  startOllamaPull(model: string): Promise<OllamaPullStatus> {
    return post('/api/v1/models/ollama/pull', { model });
  },
  ollamaPullStatus(model: string): Promise<OllamaPullStatus> {
    return get(`/api/v1/models/ollama/pull?model=${enc(model)}`);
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
  resources(): Promise<ResourceSnapshot> {
    return get('/api/v1/resources');
  },
  models(): Promise<{ models: readonly ModelInfo[]; prices?: Readonly<Record<string, ModelPrice>> }> {
    return get('/api/v1/models');
  },
  workItems(): Promise<{ workItems: readonly WorkItem[] }> {
    return get('/api/v1/work-items');
  },
  tasks(): Promise<{ tasks: readonly TaskInfo[] }> {
    return get('/api/v1/tasks');
  },
  /** Stop a task; one that waits for approval is stopped through its approval. Its trace: `run(taskId)`. */
  stopTask(id: string): Promise<{ id: string; stopping: boolean }> {
    return post(`/api/v1/tasks/${enc(id)}/stop`, {});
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
  runTask(body: {
    task: string;
    model?: UasId;
    sessionId?: UasId;
    agent?: string;
  }): Promise<{ taskId: UasId; stream: string }> {
    return post('/api/v1/tasks', body);
  },

  // ── Advanced views (CC-004 … CC-009) ──
  agents(): Promise<{ agents: readonly AgentDefinition[] }> {
    return get('/api/v1/agents');
  },
  saveAgent(agent: AgentInput): Promise<{ agent: AgentDefinition }> {
    return post('/api/v1/agents', agent);
  },
  deleteAgent(id: string): Promise<{ ok: boolean }> {
    return send('DELETE', `/api/v1/agents/${enc(id)}`);
  },
  routing(): Promise<RoutingInfo> {
    return get('/api/v1/routing');
  },
  saveRouting(body: { defaultModel?: string | null; routes?: Route[] }): Promise<{ ok: boolean }> {
    return post('/api/v1/routing', body);
  },
  project(): Promise<ProjectInfo> {
    return get('/api/v1/project');
  },
  deleteSession(id: UasId): Promise<{ ok: boolean }> {
    return send('DELETE', `/api/v1/sessions/${enc(id)}`);
  },
  workflows(): Promise<{ workflows: readonly Workflow[] }> {
    return get('/api/v1/workflows');
  },
  startWorkflow(spec: WorkflowSpec): Promise<{ workflow: Workflow }> {
    return post('/api/v1/workflows', spec);
  },
  decideGate(id: string, decision: 'approve' | 'reject'): Promise<{ ok: boolean }> {
    return post(`/api/v1/workflows/${enc(id)}/gate`, { decision });
  },
  stopWorkflow(id: string): Promise<{ ok: boolean }> {
    return post(`/api/v1/workflows/${enc(id)}/stop`, {});
  },
  memoryEntries(): Promise<{ entries: readonly MemoryEntry[] }> {
    return get('/api/v1/memory');
  },
  memoryRead(id: string): Promise<MemoryRead> {
    return get(`/api/v1/memory/${enc(id)}`);
  },
  saveMemory(input: MemoryInput): Promise<{ id: string }> {
    return post('/api/v1/memory', input);
  },
  supersedeMemory(id: string, input: MemoryInput): Promise<{ id: string }> {
    return post(`/api/v1/memory/${enc(id)}/supersede`, input);
  },
  runs(): Promise<{ runs: readonly RunSummary[] }> {
    return get('/api/v1/runs');
  },
  run(id: string): Promise<{ run: RunSummary; events: readonly TraceEvent[] }> {
    return get(`/api/v1/runs/${enc(id)}`);
  },
  permissions(): Promise<PermissionsInfo> {
    return get('/api/v1/permissions');
  },

  // CC-012: org + team management (admin; an org admin sees their own org only).
  users(): Promise<{ users: OrgUser[] }> {
    return get('/api/v1/admin/users');
  },
  addUser(name: string, role: Role): Promise<{ user: OrgUser }> {
    return post('/api/v1/admin/users', { name, role });
  },
  updateUser(id: string, change: { role?: Role; disabled?: boolean }): Promise<{ user: OrgUser }> {
    return post(`/api/v1/admin/users/${enc(id)}`, change);
  },
  teams(): Promise<{ teams: OrgTeam[] }> {
    return get('/api/v1/admin/teams');
  },
  addTeam(name: string): Promise<{ team: OrgTeam }> {
    return post('/api/v1/admin/teams', { name });
  },
  setTeamMember(teamId: string, userId: string, member: boolean): Promise<{ team: OrgTeam }> {
    return post(`/api/v1/admin/teams/${enc(teamId)}/members`, { userId, member });
  },
  orgPolicy(): Promise<OrgPolicyBundle> {
    return get('/api/v1/org/policy');
  },
  installOrgPolicy(bundle: unknown): Promise<{ installed: boolean; version: number }> {
    return post('/api/v1/admin/org-policy', bundle);
  },
  audit(filter: {
    actor?: string;
    action?: string;
    limit?: number;
  }): Promise<{ total: number; entries: AuditEntry[] }> {
    const q = new URLSearchParams();
    if (filter.actor) q.set('actor', filter.actor);
    if (filter.action) q.set('action', filter.action);
    q.set('limit', String(filter.limit ?? 100));
    return get(`/api/v1/admin/audit?${q.toString()}`);
  },
  killSwitch(): Promise<KillState> {
    return get('/api/v1/admin/killswitch');
  },
  setKillSwitch(engaged: boolean, reason?: string): Promise<KillState> {
    return post('/api/v1/admin/killswitch', engaged ? { ...(reason ? { reason } : {}) } : { engaged: false });
  },
  costs(): Promise<CostReport> {
    return get('/api/v1/admin/costs');
  },

  // ── Marketplace (CC-011) ──
  capabilities(filter: {
    query?: string;
    kind?: string;
  }): Promise<{ capabilities: readonly MarketCapability[]; sources: readonly MarketSource[] }> {
    const q = new URLSearchParams();
    if (filter.query) q.set('query', filter.query);
    if (filter.kind) q.set('kind', filter.kind);
    return get(`/api/v1/capabilities?${q.toString()}`);
  },
  importSource(id: string, from: string): Promise<{ result: InstallResult }> {
    return post('/api/v1/capabilities/sources', { id, from });
  },
  sourceAction(id: string, action: 'update' | 'approve' | 'rollback'): Promise<{ result: unknown }> {
    return post(`/api/v1/capabilities/sources/${enc(id)}/${action}`, {});
  },
  removeSource(id: string): Promise<{ result: boolean }> {
    return send('DELETE', `/api/v1/capabilities/sources/${enc(id)}`);
  },
  publish(body: { folder: string; version: string; key: string }): Promise<{ result: { files: number } }> {
    return post('/api/v1/capabilities/publish', body);
  },

  // ── API explorer (CC-010) ──
  routes(): Promise<{ routes: readonly ApiRouteInfo[] }> {
    return get('/api/v1/routes');
  },
  /** Any call, as it is: the status and the text of the answer, also for an error. */
  async call(method: string, path: string, body?: unknown): Promise<{ status: number; text: string }> {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: headers(),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, text: await res.text() };
  },
};
