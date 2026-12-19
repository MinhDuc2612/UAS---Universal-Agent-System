/**
 * UAS dashboard — API types (CC-002).
 *
 * These mirror the UAS native API (IP-004) wire format exactly, so the
 * dashboard is guaranteed to match the server contract.
 */

/** A provider id, e.g. `anthropic`, `ollama`. */
export type UasId = string;

export interface ModelCapabilities {
  toolCalling: boolean;
  streaming: boolean;
  multimodal: boolean;
  structuredOutput: boolean;
}

export interface ModelInfo {
  id: UasId;
  name: string;
  capabilities: ModelCapabilities;
  maxContextTokens?: number;
  maxOutputTokens?: number;
  /** The provider that serves it (absent when the runtime has a single provider, not a router). */
  provider?: UasId;
}

/** USD per 1M tokens, from the config's `prices` (Phase 7b, CC-023). */
export interface ModelPrice {
  inputPerMTokens: number;
  outputPerMTokens: number;
}

export interface StatusInfo {
  cwd: string;
  providers: readonly UasId[];
  sessions: number;
  tasks: number;
  activeTasks: number;
}

/** `GET /api/v1/hardware` — what the machine has; an absent field means "not detected". */
export interface GpuInfo {
  vendor: 'nvidia' | 'amd' | 'apple' | 'moore-threads';
  index: number;
  name: string;
  totalBytes?: number;
  usedBytes?: number;
  utilizationPct?: number;
  temperatureC?: number;
}

export interface HardwareInfo {
  memory: { kind: 'unified' | 'discrete'; totalBytes: number; freeBytes: number; gpuLimitBytes?: number };
  cpu: { model: string; cores: number; load1: number; temperatureC?: number };
  gpus: readonly GpuInfo[];
  /** Models Ollama holds in memory; absent when Ollama does not run on this machine. */
  loadedModels?: readonly { name: string; sizeBytes: number; vramBytes: number }[];
}

/** `GET /api/v1/resources`: a live snapshot of this machine's CPU and memory. */
export interface ResourceSnapshot {
  at: number;
  memory: { total: number; free: number; used: number };
  cpu: { cores: number; loadAvg: readonly [number, number, number] };
  storage?: { total: number; free: number; used: number };
}

/** `GET /api/v1/providers` details: where a provider sends data and whether it answers. */
export interface ProviderDetail {
  id: UasId;
  name?: string;
  /** A fixed model list that the Add model panel can extend. */
  curated?: boolean;
  remote: boolean;
  auth: string;
  endpoint?: string;
  /** Absent = no known endpoint to check. */
  reachable?: boolean;
}

export interface ProviderTestInput {
  providerId: UasId;
  baseUrl?: string;
  apiKey?: string;
}

export interface ProviderSaveInput extends ProviderTestInput {
  newProvider?: boolean;
  name?: string;
  models: string[];
  makeDefault?: boolean;
}

export interface ProviderSaveResult {
  ok: boolean;
  providerId: UasId;
  models: readonly string[];
  restartRequired: boolean;
}

export type ProviderCredential = 'shell' | 'envFile' | 'keychain' | 'login' | 'none' | 'not-needed';
export interface ProviderRow {
  id: UasId;
  name: string;
  /** The company: rows come sorted by it. */
  group: string;
  way: 'key' | 'plan' | 'key-sign-in' | 'local' | 'custom';
  kind: 'api' | 'local' | 'custom' | 'plan';
  enabled: boolean;
  locked: boolean;
  credential: ProviderCredential;
  keyEnv?: string;
  baseUrl?: string;
  note?: string;
}

export interface SettingsInfo {
  providers: readonly ProviderRow[];
  defaultModel: string | null;
  spendingLimit: { perTaskUsd?: number };
}

export interface SubscriptionStatus {
  state: 'pending' | 'signed-in' | 'signed-out' | 'error';
  userCode?: string;
  verificationUrl?: string;
  expiresAt?: number;
  error?: string;
  note?: string;
}

export interface OllamaPullStatus {
  state: 'downloading' | 'done' | 'error';
  received: number;
  total?: number;
  error?: string;
}

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

/** `GET /api/v1/cost`: used since `uas serve` started; an absent limit = no limit. */
export interface CostInfo {
  used: { costUsd: number; inputTokens: number; outputTokens: number; totalTokens: number; calls: number };
  limits: { maxCostUsd?: number; maxCalls?: number; maxTotalTokens?: number };
}

export type ApprovalDecision = 'approve' | 'deny' | 'stop';

/** A tool call waiting for the user (`GET /api/v1/approvals`). */
export interface PendingApproval {
  id: string;
  taskId?: string;
  kind: string;
  action?: string;
  target: string;
  reason: string;
  impact: string;
  createdAt: number;
}

/** `GET /api/v1/tasks`: a server task (running, waiting for approval, or finished in the last 10 minutes). */
/** `stopped` = the user stopped it (POST /api/v1/tasks/:id/stop or the approval's Stop). */
export type TaskState = 'running' | 'blocked' | 'done' | 'failed' | 'stopped';

export interface TaskInfo {
  id: string;
  task: string;
  agent?: string;
  /** The session it runs in; a new session is known when the task ends. */
  sessionId?: UasId;
  state: TaskState;
  iteration: number;
  startedAt: number;
}

export interface SessionSummary {
  id: UasId;
  createdAt: number;
  updatedAt: number;
  model?: UasId;
  messageCount: number;
  /** The first user message, cut to 120 characters. */
  title?: string;
}

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; url: string; mimeType: string }
  | { type: 'toolCall'; id: UasId; name: string; input: Record<string, unknown> }
  | { type: 'toolResult'; toolCallId: UasId; content: string; isError?: boolean };

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: readonly ContentBlock[];
}

export interface SessionDetail {
  id: UasId;
  createdAt: number;
  updatedAt: number;
  model?: UasId;
  messages: ChatMessage[];
  provenance?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

export interface MemoryHit {
  memory: { id: UasId; title: string; kind: string; scope: string };
  score: number;
  excerpt: string;
}

export interface HealthInfo {
  status: string;
  uptime: number;
}

// ── Advanced views (CC-004 … CC-009) ─────────────────────────────────────

/** A saved agent (`/api/v1/agents`, CC-004). */
export interface AgentDefinition {
  id: string;
  name: string;
  description?: string;
  model?: string;
  profile: 'dev' | 'research' | 'review';
  systemPrompt?: string;
  maxIterations?: number;
  createdAt: number;
  updatedAt: number;
}

export type AgentInput = Omit<AgentDefinition, 'createdAt' | 'updatedAt'>;

/** A config route (`/api/v1/routing`, CC-005). */
export interface Route {
  match: string;
  provider: string;
  fallback?: { provider: string; model: string }[];
}

export interface RoutingConfig {
  defaultModel?: string;
  routes: Route[];
}

/** `active` = what this server runs with; `saved` = `~/.uas/config.json` (applies after restart). */
export interface RoutingInfo {
  active: RoutingConfig;
  saved: RoutingConfig;
}

/** `/api/v1/project` (CC-006). `git` is null outside a git repo. */
export interface ProjectInfo {
  cwd: string;
  name: string;
  git: {
    branch: string;
    worktrees: { path: string; head?: string; branch?: string; detached?: boolean }[];
  } | null;
  sessions: number;
  tasks: number;
}

/** Workflows (CC-007). */
export type WorkflowStageInput =
  { kind: 'fanOut'; tasks: string[]; maxConcurrency?: number } | { kind: 'gate'; name: string; proposal?: string };

export interface WorkflowSpec {
  name: string;
  stages: WorkflowStageInput[];
  agent?: string;
  model?: string;
}

export type WorkflowStatus = 'running' | 'waiting' | 'completed' | 'failed' | 'rejected' | 'stopped';

export interface WorkflowStage {
  id: string;
  kind: 'fanOut' | 'gate';
  label: string;
  state: 'pending' | 'running' | 'waiting' | 'done' | 'failed' | 'approved' | 'rejected';
  results?: { task: string; ok: boolean; output: string; error?: string }[];
}

export interface Workflow {
  id: string;
  name: string;
  status: WorkflowStatus;
  createdAt: number;
  updatedAt: number;
  stages: WorkflowStage[];
  gate?: { stageId: string; name: string; proposal: string };
  error?: string;
}

/** A memory in the vault list (no body; CC-008). */
export interface MemoryEntry {
  id: string;
  title: string;
  kind: string;
  scope: string;
  status: 'active' | 'superseded' | 'rejected';
  supersededBy?: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface MemoryRead {
  memory: MemoryEntry & { body: string };
  status: MemoryEntry['status'];
  supersededBy?: string;
}

export interface MemoryInput {
  title: string;
  body: string;
  kind?: string;
  scope?: string;
  tags?: string[];
}

/** A traced run (`/api/v1/runs`, CC-009). */
export interface RunSummary {
  id: string;
  note: string;
  state: string;
  startedAt?: string;
  updatedAt?: string;
  events: number;
  toolCalls: number;
  risks: number;
}

export interface TraceEvent {
  seq: number;
  ts: string;
  runId: string;
  kind: string;
  actor?: string;
  data: Record<string, unknown>;
}

export interface PermissionRule {
  name: string;
  effect: 'allow' | 'deny';
  kind: string;
  match?: string;
  actions?: string[];
  requiresApproval?: boolean;
}

/** `/api/v1/permissions`: the policy every tool call goes through. */
export interface PermissionsInfo {
  layers: { name: string; rules: PermissionRule[] }[];
  resourceLimits: { maxCostUsd?: number; maxCalls?: number; maxTotalTokens?: number };
  protectedConfigs: string[];
  gatedOps: string[];
  delegation: Record<string, unknown>;
}

// ── CC-012: organization + team management ────────────────────────────────
export type Role = 'viewer' | 'service-account' | 'developer' | 'admin';

export interface OrgUser {
  id: string;
  name: string;
  email?: string;
  kind: 'human' | 'service';
  role: Role;
  orgId: string;
  disabled: boolean;
}

export interface OrgTeam {
  id: string;
  orgId: string;
  name: string;
  members: string[];
}

export interface AuditEntry {
  seq: number;
  ts: string;
  actor?: string;
  action: string;
  target?: string;
  outcome?: string;
}

export interface KillState {
  engaged: boolean;
  by?: string;
  at?: string;
  reason?: string;
}

export interface OrgPolicyBundle {
  version: number;
  issuedAt: string;
  policy: Record<string, unknown>;
}

export interface SpendRow {
  calls: number;
  costUsd: number;
}

export interface CostReport {
  limits: { maxCostUsd?: number; maxCalls?: number; maxTotalTokens?: number };
  used: { costUsd: number; calls: number; totalTokens: number };
  users: (SpendRow & { actor: string; name: string; inputTokens: number; outputTokens: number })[];
  teams: (SpendRow & { id: string; name: string; tokens: number })[];
}

/** A work item from `uas work` (ECC control pane parity). */
export interface WorkItem {
  id: string;
  title: string;
  status: string;
  source: string;
  url?: string;
  priority?: string;
  owner?: string;
  updatedAt: string;
}

// ── Marketplace (CC-011) ──

/** A capability this server loaded. `blocked` says why a run may not use it. */
export interface MarketCapability {
  id: string;
  name: string;
  kind: string;
  source: string;
  description: string;
  version: string;
  license: string;
  blocked?: string;
}

export interface SourceVersion {
  version: string;
  signed: boolean;
  installedAt: string;
}

/** An imported source folder (`uas capability install`). */
export interface MarketSource {
  id: string;
  from: string;
  current?: SourceVersion;
  previous?: SourceVersion;
  quarantined?: SourceVersion & { reason?: string };
  blocked?: string;
}

export interface InstallResult {
  state: 'installed' | 'unchanged' | 'quarantined' | 'refused';
  id: string;
  version: string;
  signed: boolean;
  reason?: string;
  check?: { problems: readonly string[]; warnings: readonly string[] };
}

// ── API explorer (CC-010) ──

/** One API route; `allowed` says if this tab's role may call it. */
export interface ApiRouteInfo {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  summary: string;
  body?: Record<string, unknown>;
  permission: string;
  allowed: boolean;
}
