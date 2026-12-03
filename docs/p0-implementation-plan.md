# UAS — P0 Implementation Plan

> **Scope**: The 41 P0 requirements — the headless, offline core spine.
> **Principle**: Local-first. Works with no editor, no network, no accounts.
> **P0 Spine**: Independent core runtime → Zed ACP adapter → basic React dashboard.
> **Rules**: Incremental. Dependencies first. Tests after each milestone. No ✅ without working implementation + passing verification.
>
> Build order derived from `scripts/p0-build-order.cjs` (topological sort of the P0 dependency graph — verified acyclic).

---

## Milestone Structure

| Milestone | Name | Requirements | Gate |
| --------- | ---------------------- | ---------------------------------------------- | ------------------------------------------------------------- |
| M0 | Foundation & Repo | (infra) | Repo builds, lints, tests run, CI green |
| M1 | Core Primitives | IF-001, IN-001, EC-001, EC-002, EC-004, IP-002 | Interfaces + storage + config + registry compile & unit-test |
| M2 | Memory & Security Core | RT-004, SG-003, SG-001, SG-002, SG-008, IF-003 | Memory vault + permissions + sandbox + hooks unit-test |
| M3 | Providers | IN-002, IN-003, IN-005, IN-007, IN-008 | 3 providers + router + capabilities integration-test (mocked) |
| M4 | Agent Runtime | RT-001, RT-002, RT-003, RT-005, RT-012 | Agent loop E2E: completes a task headless |
| M5 | Orchestration | RT-006, RT-007, RT-009 | Multi-agent fan-out + gates + resumability integration-test |
| M6 | Observability | IF-002 | Traces + status + risk ledger verified |
| M7 | ECC Ecosystem Import | EC-003, EC-005, EC-006, EC-007, SE-001–SE-007 | All 7 ECC capability kinds import + validate + register |
| M8 | Native API + CLI | IP-004, CC-001 | API serves; CLI `uas run` works headless |
| M9 | Zed ACP Adapter | IP-001 | Zed connects via ACP; agent loop visible |
| M10 | Basic Dashboard | CC-002 | Dashboard serves; core views render |
| M11 | Offline Verification | (cross-cutting) | Offline guarantee tests pass (network disabled) |

---

## M0 — Foundation & Repository Structure

**Requirements**: (infrastructure, no specific req ID)
**Dependencies**: none
**Deliverables**:

- `package.json` (workspaces: core + dashboard), `tsconfig.json` (strict), ESLint, Prettier
- Directory structure per `UASplan.md` §3
- `LICENSE` (Apache-2.0), `NOTICE` (ECC MIT + per-source)
- Vitest config, GitHub Actions CI
- `scripts/audit-registry.cjs`, `scripts/p0-build-order.cjs` (already present)
- `docs/parity-matrix.md` (detailed per-feature)

**Implementation steps**:

1. `npm init` workspace root; add `src/` workspaces
2. `tsconfig.json`: `strict: true`, `module: NodeNext`, `target: ES2022`
3. ESLint (typescript-eslint) + Prettier
4. Vitest + coverage
5. CI: lint → typecheck → test → (parity)
6. Write `LICENSE` + `NOTICE`
7. Create directory skeleton
8. Author `docs/parity-matrix.md` from ECC audit

**Security considerations**: gitleaks + npm audit in CI; lockfile committed; no secrets in repo.
**Automated tests**: CI pipeline runs; `tsc --noEmit` clean; lint clean.
**Completion criteria**: `npm run build` + `npm test` + `npm run lint` all pass locally and in CI. Repo structure matches §3.

---

## M1 — Core Primitives

**Requirements**: IF-001 (config), IN-001 (provider interface), EC-001 (registry), EC-002 (adapter SDK), EC-004 (provenance), IP-002 (ACP protocol)
**Dependencies**: M0
**Deliverables**:

- `src/runtime/storage/` — storage abstraction (SQLite default via `better-sqlite3`, pluggable backend interface)
- `src/infrastructure/config/` — layered config (global → project → session), env-var overrides
- `src/intelligence/providers/interface.ts` — `ProviderAdapter` public interface
- `src/ecosystem/registry.ts` — `CapabilityRegistry`
- `src/ecosystem/adapters/interface.ts` — `CapabilityAdapter` public SDK
- `src/ecosystem/provenance.ts` — provenance + license model
- `src/interop/acp.ts` — ACP protocol types + base (version to be pinned — see U-6)
- `src/types/` — shared types

**Implementation steps**:

1. Define `StorageBackend` interface; implement `SqliteBackend`
2. Config loader with layering + validation (zod)
3. `ProviderAdapter` interface + `ModelInfo` + `ModelCapabilities` types
4. `CapabilityRegistry` (in-memory + SQLite persistence)
5. `CapabilityAdapter` interface + `Capability` + `Provenance` types
6. ACP message types + session base

**Security considerations**: Config never logs secrets; storage path scoped to project/home; ACP messages validated.
**Automated tests**: Unit tests for config layering, storage CRUD, registry search/filter, provenance integrity.
**Completion criteria**: All interfaces compile; unit tests pass; storage abstraction swappable (test with in-memory backend).

---

## M2 — Memory & Security Core

**Requirements**: RT-004 (memory vault), SG-003 (secret rejection), SG-001 (permissions), SG-002 (sandboxing), SG-008 (security gates), IF-003 (hooks engine)
**Dependencies**: M1
**Deliverables**:

- `src/runtime/memory/` — vault (create-only, supersession, search), store, secret scanner
- `src/security/permissions.ts` — tool allow/deny, file/command scope, approval flow
- `src/security/sandbox.ts` — bash sandbox (Docker/seatbelt), file scoping
- `src/security/gates.ts` — gateguard, config protection, governance capture
- `src/infrastructure/hooks/` — event bus, registry, strictness profiles

**Implementation steps**:

1. Memory vault: `ecc.memory.v1` format, Markdown source of truth + SQLite index
2. Secret scanner (known credential shapes) — reject before write
3. Permissions: policy evaluation, approval flow
4. Sandbox: bash in Docker/seatbelt; file ops scoped
5. Gates: destructive-op gating, config-file protection
6. Hooks engine: 8 events, registry, standard/strict

**Security considerations**: This IS the security core. Secret scanner must reject before any write. Sandbox must escape-proof. Permissions default-deny for sensitive ops.
**Automated tests**: Memory create-only + supersession + secret rejection; permission allow/deny; sandbox isolation; hook firing on all 8 events.
**Completion criteria**: Memory vault round-trips; secrets rejected; permissions enforced; hooks fire; all unit tests pass.

---

## M3 — Model Provider Adapters

**Requirements**: IN-002 (Anthropic), IN-003 (OpenAI + compat), IN-005 (Ollama), IN-007 (router), IN-008 (capability detection)
**Dependencies**: M1 (IN-001)
**Deliverables**:

- `src/intelligence/providers/anthropic.ts`, `openai.ts`, `ollama.ts`
- `src/intelligence/providers/router.ts` — routing, fallback, cost
- `src/intelligence/providers/capabilities.ts` — detection

**Implementation steps**:

1. Anthropic adapter (chat, streaming, tool calling)
2. OpenAI + OpenAI-compatible adapter
3. Ollama adapter (local, offline)
4. Router (rules, fallback, cost tracking)
5. Capability detection (per-model)

**Security considerations**: API keys from config/secrets (never logged); request bodies scrubbed in traces.
**Automated tests**: Integration tests with **mocked** HTTP (no live keys in CI). Ollama test runs offline against local server if available, else mocked. Capability detection asserts per-model limits.
**Completion criteria**: 3 adapters pass mocked integration tests; router falls back correctly; capabilities detected; no network required for test suite (mocked).

---

## M4 — Agent Runtime

**Requirements**: RT-001 (agent loop), RT-002 (tool executor), RT-003 (context manager), RT-005 (state), RT-012 (task lifecycle)
**Dependencies**: M2, M3
**Deliverables**:

- `src/runtime/agent-loop.ts` — inference → tool → context → repeat
- `src/runtime/tool-executor.ts` — built-in tools (read, write, edit, bash, search, grep)
- `src/runtime/context-manager.ts` — token budgeting, compaction, profiles
- `src/runtime/state.ts` — session store, provenance
- `src/runtime/task-lifecycle.ts` — create → assign → execute → verify → complete

**Implementation steps**:

1. Tool executor: 6 built-in tools, sandboxed (via M2)
2. Context manager: token counting, budget, compaction
3. Agent loop: call provider → parse tool calls → execute → append → repeat until done
4. State: session persistence (SQLite)
5. Task lifecycle: state machine

**Security considerations**: Every tool call passes through permissions (SG-001) + sandbox (SG-002). Loop respects token budget. No unbounded loops (max iterations).
**Automated tests**: **E2E**: `uas run "create a file and read it back"` completes headless with mocked provider. Context compaction triggers. Task state transitions correct.
**Completion criteria**: Agent loop completes a multi-step task headless (mocked provider); tools execute; context stays in budget; session persists; task lifecycle correct.

> **Note (U-1)**: Tool executor (RT-002) is built in this milestone, before agent-loop E2E, resolving the missing-edge concern in practice.

---

## M5 — Orchestration

**Requirements**: RT-006 (fan-out/barriers), RT-007 (gated loops), RT-009 (concurrency + resumability)
**Dependencies**: M4
**Deliverables**:

- `src/runtime/orchestration/` — orchestrator, fan-out, barriers, gates, concurrency, checkpoint/restore

**Implementation steps**:

1. Fan-out: parallel subagents
2. Barriers: synchronization points
3. Gated loops: interactive approval gates (Plan → Review → Commit)
4. Concurrency capping
5. Checkpoint/restore (resumability)

**Security considerations**: Subagents inherit permission scope; no privilege escalation. Gates fail closed on invalid input.
**Automated tests**: Fan-out runs N parallel agents; barrier syncs; gate pauses for approval; concurrency capped; checkpoint restores interrupted run.
**Completion criteria**: Multi-agent task with fan-out + gate + resume completes correctly.

---

## M6 — Observability

**Requirements**: IF-002 (traces, status, risk ledger)
**Dependencies**: M4
**Deliverables**:

- `src/infrastructure/observability/` — tracer (JSONL), status snapshots, risk ledger

**Implementation steps**:

1. JSONL trace writer (every decision, tool call, handoff)
2. Status snapshot emitter
3. Risk ledger (governance events)

**Security considerations**: Traces scrub secrets (per M3); trace files scoped to project.
**Automated tests**: A run produces a complete JSONL trace; status snapshots emitted; risk events logged.
**Completion criteria**: Every agent action is traceable; trace is queryable; no secrets in traces.

---

## M7 — ECC Ecosystem Import

**Requirements**: EC-003 (ECC adapter), EC-005 (license), EC-006 (security validation), EC-007 (adaptation), SE-001–SE-007 (agents, commands, skills, rules, hooks, workflows, contexts)
**Dependencies**: M1 (registry), M2 (security), M4 (runtime targets)
**Deliverables**:

- `src/ecosystem/adapters/ecc.ts` — ECC `CapabilityAdapter`
- `src/ecosystem/validation.ts` — import security validation
- `src/ecosystem/signing.ts` — (stub for P0; full in P1)
- Imported assets into `agents/`, `commands/`, `skills/`, `rules/`, `hooks/`, `workflows/`, `contexts/`

**Implementation steps**:

1. ECC adapter: discover from `reference/ECC/` (and any configured path)
2. Import each kind: agents (72), commands (99), skills (328), rules (23), hooks (8 events), workflows, contexts (3)
3. Adapt to UAS interfaces (thin, behavior-preserving)
4. License compliance: preserve MIT, update NOTICE, block incompatible
5. Security validation: secret scan + capability review before registration
6. Register all in `CapabilityRegistry` with provenance

**Security considerations**: **Security validation before execution** (EC-006). Secret scan on all imported files. License check blocks incompatible. No imported capability is executable until validated.
**Automated tests**:

- All 7 kinds import successfully
- Counts match audit snapshot (72/99/328/23/8/1/3) — as a **snapshot assertion**, not a parity claim
- License preserved (MIT retained, NOTICE updated)
- Secret scan catches a planted credential
- Each imported capability is registered with full provenance
- **Parity tests** (`tests/parity/`): each imported capability type loads + is invocable in the UAS runtime (this is UAS verification, distinct from ECC's 646 upstream tests)

**Completion criteria**: All 7 ECC capability kinds imported, validated, license-preserved, and registered. Parity tests confirm each kind is loadable/invocable in UAS. **No feature marked ✅ until its parity test passes.**

---

## M8 — Native API + CLI

**Requirements**: IP-004 (native API), CC-001 (CLI)
**Dependencies**: M4, M6
**Deliverables**:

- `src/interop/api/` — REST + WS server, typed SDK
- `src/control/cli/` — `uas` CLI (run, chat, memory, status, doctor)

**Implementation steps**:

1. REST/WS API exposing core operations
2. Typed SDK generation
3. CLI: `uas run`, `uas chat`, `uas memory`, `uas status`, `uas doctor`

**Security considerations**: API binds localhost by default; auth for non-local; CLI respects permissions.
**Automated tests**: API endpoints respond; SDK type-checks; `uas doctor` reports health; `uas run` works headless.
**Completion criteria**: `uas run "task"` completes headless; API serves; `uas doctor` green.

---

## M9 — Zed ACP Adapter

**Requirements**: IP-001 (Zed ACP adapter)
**Dependencies**: M1 (IP-002), M4 (RT-001), M8 (IP-004)
**Deliverables**:

- `src/interop/adapters/zed.ts` — Zed ACP adapter

**Implementation steps**:

1. Pin ACP spec version (resolve U-6)
2. Zed adapter: connect, events, diffs, permissions
3. Session sync (editor ↔ UAS)

**Security considerations**: Permission requests flow through SG-001; editor cannot bypass sandbox.
**Automated tests**: ACP integration test (mocked Zed client); session sync; diff delivery; permission round-trip.
**Completion criteria**: Zed connects via ACP; full agent loop visible in editor; diffs + permissions work. **Zed is NOT required for runtime operation** (verified: `uas run` works without Zed).

---

## M10 — Basic React Dashboard

**Requirements**: CC-002 (basic dashboard)
**Dependencies**: M8 (IP-004)
**Deliverables**:

- `dashboard/` — Vite + React + TS
- Core views: agents, models, sessions, status

**Implementation steps**:

1. Vite + React + TS scaffold
2. Connect to UAS API
3. Core views (agents, models, sessions, status)

**Security considerations**: Dashboard reads from API; no direct DB access; auth for non-local.
**Automated tests**: Component tests; E2E (Playwright) — dashboard loads, views render, connects to API.
**Completion criteria**: Dashboard serves; core views render; connects to UAS API. **Dashboard is NOT required for runtime operation** (verified: `uas run` works without dashboard).

---

## M11 — Offline Verification (Cross-Cutting)

**Requirements**: (cross-cutting; supports success criterion #11)
**Dependencies**: M4–M10
**Deliverables**:

- `tests/offline/` — offline guarantee suite

**Implementation steps**:

1. Test harness that **genuinely disables network** (no DNS, no outbound sockets) — e.g., run in a network-isolated environment / block all outbound
2. Verify: core runtime, local models (Ollama), tools, memory, project workflows all function

**Security considerations**: Network isolation is the test mechanism.
**Automated tests**:

- Agent loop completes a task with local model, no network
- Tools execute offline
- Memory vault reads/writes offline
- Project workflow runs offline
- No outbound network calls detected

**Completion criteria**: All offline guarantee tests pass with network genuinely disabled. Core is provably offline-capable.

---

## Acceptance Gates (per milestone)

| Gate | Check |
| ----------- | --------------------------------------------------- |
| Build | `tsc --noEmit` clean, `npm run build` succeeds |
| Lint | ESLint + Prettier clean |
| Unit | All unit tests pass |
| Integration | All integration tests pass (mocked where network) |
| Parity | ECC parity tests pass for imported kinds (M7+) |
| Offline | Offline guarantee tests pass (M11) |
| No false ✅ | Requirement status updated only when its tests pass |

---

## Execution Rules

1. **Incremental**: One milestone at a time. No parallel milestone work.
2. **Dependencies first**: A milestone starts only when its dependencies are complete + tested.
3. **Tests after each milestone**: Run full suite before starting the next.
4. **Accurate status**: Update `UASplan.md` requirement status + `memory.md` action log after each milestone.
5. **No false completion**: ✅ only with working implementation + passing verification.
6. **No scope expansion**: P0 only. P1/P2 work does not begin until P0 is complete + verified.
