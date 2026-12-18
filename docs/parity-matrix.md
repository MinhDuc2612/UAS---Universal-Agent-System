# UAS — ECC Feature Parity Matrix

> **Provenance**: ECC audit snapshot @ commit `4adeee6732a12d1540f49a4d50a38ce8c97f9a53` (2026-11-19), MIT license.
> **Policy**: Parity is **progressive** — architecture P0, full parity incremental. Every inherited feature has a documented implementation status + corresponding test where practical.
> **Status legend**: ⬜ not started · 🔄 in progress · ✅ done (with passing test) · ⚠️ partial · ❌ not supported (documented).
>
> **Rule**: Never claim parity without evidence (tests, working code). Counts below are the audit snapshot; they may drift as ECC evolves. UAS status is tracked independently.
>
> **M7 note (2026-12-04)**: the ✅ on the 7 asset kinds above means the **import architecture** is proven — all kinds import, validate (EC-006), preserve license (EC-005), and register with full provenance, with snapshot counts pinned in `tests/parity/ecc-adapter.test.ts`. Full executability/dispatchability/triggerability of the inherited content is **P1** (SE-001–SE-007, Phase 4) and is tracked separately, not claimed here.
>
> **Phase 4 note (2026-12-09)**: SE-001–SE-007 done — inherited content now **runs** in the runtime (agents, commands, skills, rules, hooks, workflows, contexts), proven against the snapshot in `tests/parity/inherited.test.ts`. The EC-006 scan still gates use: 11 capabilities (1 agent, 10 skills) fail it and stay blocked until the user lists them in `ecc.reviewed`. ECC hooks run only with `ecc.hooks: true`.

> **Phase 5 note (2026-12-10)**: server mode + infrastructure done (SG-005–SG-007, SG-013, SG-015–SG-021, SG-023, SE-008–SE-011, RT-008, RT-010, RT-011, RT-014, IF-005–IF-007, IF-011–IF-014, IN-018, CC-012). Rows above move to ✅ with their integration tests. VRAM/memory tenant caps use the real size read from the engine; for hard isolation UAS runs one engine per org, pinned to its own GPU (`server.engines`). The server checks that pin while it runs, stops an engine that cannot unload when its memory is needed, and leaves no engine behind after `kill -9`. Where no size can be read (an engine on another machine that is not Ollama, an AMD card), only the server operator can set it. SSO works with OIDC and native SAML 2.0, with sign-in and sign-out in the dashboard. Not run yet: the GPU check on a real NVIDIA card (none here). The worker queue and the team cache are kept in storage and survive restarts. Setup: `docs/guides/self-hosted-server.md`. With several orgs, only the server operator changes the kill switch, org policy, and retention.

> **ID sync (2026-12-09)**: §3–§9 Req IDs re-synced to the current UASplan registry (they still used first-draft numbers). `— (no UAS req)` marks an ECC feature no UAS requirement covers yet.

---

## 1. Capability Asset Inventory (audit snapshot)

| Asset Kind | ECC Count | UAS Target | UAS Req IDs | Status | Test |
| ------------ | --------- | ----------------------------- | -------------- | ------ | ----------------------------------- |
| Agents | 72 | All importable + executable | EC-003, EC-005 | ✅ | `tests/parity/ecc-adapter.test.ts` (import) · run as agents: prompt + tool subset (SE-001) · `tests/parity/inherited.test.ts` |
| Commands | 99 | All importable + dispatchable | EC-003, EC-005 | ✅ | `tests/parity/ecc-adapter.test.ts` (import) · dispatched: `uas ecc command` (SE-002) · `tests/parity/inherited.test.ts` |
| Skills | 328 | All importable + invocable | EC-003, EC-005 | ✅ | `tests/parity/ecc-adapter.test.ts` (import) · invoked: `--skill` (SE-003) · `tests/parity/inherited.test.ts` |
| Rules | 23 | All importable + enforceable | EC-003, EC-005 | ✅ | `tests/parity/ecc-adapter.test.ts` (import, 23 packs) · loaded: `--rule` (SE-004) · `tests/parity/inherited.test.ts` |
| Hooks | 8 | All importable + triggerable | EC-003, EC-005 | ✅ | `tests/parity/ecc-adapter.test.ts` (import, 8 events) · fired on runtime events (SE-005) · `tests/parity/inherited.test.ts` |
| Workflows | 2 | All importable + executable | EC-003, EC-005 | ✅ | `tests/parity/ecc-adapter.test.ts` (import) · run: `uas ecc workflow` (SE-006; 1 workflow script in snapshot) · `tests/parity/inherited.test.ts` |
| Contexts | 3 | All importable + loadable | EC-003, EC-005 | ✅ | `tests/parity/ecc-adapter.test.ts` (import) · loaded as profile prompt (SE-007) · `tests/parity/inherited.test.ts` |
| Schemas | 17 | All validated | EC-004, EC-006 | ✅ | `uas ecc check`: all 17 load in a draft-07 checker (`src/ecosystem/json-schema.ts`, same results as ajv on every file); the 8 ECC data files with a schema match (hooks.json with its metadata sidecar, as ECC) · `tests/parity/schemas.test.ts` + `tests/unit/ecosystem/json-schema.test.ts` |
| Integrations | 1 | MCP connector | EC-003 | ✅ | AURA trust check (`integrations/aura`): `uas ecc trust <did>` — opt-in, read-only, one GET only when run; same verdicts and fail-open rule as ECC (`src/ecosystem/aura.ts`) · `tests/parity/integrations.test.ts` |
| MCP configs | 1 | MCP server config | EC-003 | ✅ | ECC catalog (37 servers): `uas mcp catalog/add <name> --ecc`, keys to the secret store; servers (stdio + Streamable HTTP, DLP + endpoint guard) give tools to `uas run` (`src/interop/mcp/servers.ts`) · `tests/integration/interop/mcp-servers.test.ts` + `tests/parity/integrations.test.ts` |
| Plugins | 2 | Plugin loader | EC-003, IP-011 | ✅ | UAS plugin loader (`tests/unit/interop/plugins.test.ts`); ECC's 2 plugin manifests read: version (`uas ecc list`), `hook_profile` → `ECC_HOOK_PROFILE` for hooks (`ecc.hookProfile` overrides). `hooks_enabled` (true) is not followed on purpose: UAS runs ECC hooks only with `ecc.hooks: true` (they are shell commands) · `tests/parity/integrations.test.ts` + `tests/unit/ecosystem/ecc-adapter.test.ts` |
| Manifests | 7 | Manifest parser | EC-004 | ✅ | Install manifests checked against their schemas (`uas ecc check`); context profiles + skill registry: `uas ecc profile show/preview/explain` (lean selects 3 of 328 within budget; full is report-only), ECC's include/exclude rules and dependency closure · `tests/parity/manifests.test.ts` |

**Total asset files**: 564 (72+99+328+23+8+2+3+17+1+1+2+7)

---

## 2. Runtime & Provider Features

| ECC Feature | ECC Location | UAS Req ID | UAS Location | Status | Test |
| ------------------------- | ----------------------------------- | -------------- | -------------------------------------------- | ------ | ----------------------------------------------- |
| LLM provider abstraction | `src/llm/` | IN-001 | `src/intelligence/providers/interface.ts` | ✅ | `tests/unit/provider-interface.test.ts` |
| Anthropic provider | `src/llm/` | IN-002 | `src/intelligence/providers/anthropic.ts` | ✅ | `tests/unit/provider-anthropic.test.ts` |
| OpenAI + compatible | `src/llm/` | IN-003 | `src/intelligence/providers/openai.ts` | ✅ | `tests/unit/provider-openai.test.ts` |
| Ollama (local) | `src/llm/` | IN-005 | `src/intelligence/providers/ollama.ts` | ✅ | `tests/unit/provider-ollama.test.ts` |
| Provider router | `src/llm/` | IN-007 | `src/intelligence/providers/router.ts` | ✅ | `tests/unit/provider-router.test.ts` |
| Capability detection | `src/llm/` | IN-008 | `src/intelligence/providers/capabilities.ts` | ✅ | `tests/unit/provider-capabilities.test.ts` |
| Agent loop | `src/llm/` | RT-001 | `src/runtime/agent-loop.ts` | ✅ | `tests/e2e/agent-loop.test.ts` |
| Tool execution | `src/llm/` | RT-002 | `src/runtime/tool-executor.ts` | ✅ | `tests/unit/runtime/tool-executor.test.ts` |
| Context management | `src/llm/` | RT-003 | `src/runtime/context-manager.ts` | ✅ | `tests/unit/runtime/context-manager.test.ts` |
| Memory (vault) | `scripts/memory.js` | RT-004 | `src/runtime/memory/vault.ts` | ✅ | `tests/unit/memory.test.ts` |
| State management | `scripts/` | RT-005 | `src/runtime/state.ts` | ✅ | `tests/unit/runtime/state.test.ts` |
| Task lifecycle | `scripts/` | RT-012 | `src/runtime/task-lifecycle.ts` | ✅ | `tests/unit/runtime/state.test.ts` |
| Orchestration (worktrees) | `scripts/orchestrate-worktrees.js` | RT-006, RT-007 | `src/runtime/orchestration/` | ✅ | `tests/integration/orchestration.test.ts` |
| Coordination | `scripts/coordination-inventory.js` | RT-009 | `src/runtime/orchestration/` | ✅ | `tests/unit/runtime/orchestrator.test.ts` |
| Subscription sign-in | — | IN-015 | `src/intelligence/providers/subscription.ts` | ✅ | `tests/unit/provider-subscription.test.ts` |
| Low-end hardware mode | — | IN-019 | `src/intelligence/model-hub/low-end.ts` | ✅ | `tests/unit/model-hub/low-end.test.ts` |
| Replay | — | RT-014 | `src/runtime/orchestration/replay.ts` + `uas replay` | ✅ | `tests/integration/orchestration-p5.test.ts` |

---

## 3. Ecosystem & Import Features

| ECC Feature | ECC Location | UAS Req ID | UAS Location | Status | Test |
| ---------------------- | -------------------------- | -------------- | --------------------------------------- | ------ | ----------------------------------------- |
| Capability registry | `manifests/` | EC-001 | `src/ecosystem/registry.ts` | ✅ | `tests/unit/registry.test.ts` |
| Discovery | `scripts/catalog.js` | EC-001 | `src/ecosystem/registry.ts` (`search` by kind, source, language, license, query) + `uas ecc list` | ✅ | `tests/unit/registry.test.ts` + `tests/parity/inherited.test.ts` |
| Importer (all 7 kinds) | `scripts/agent-convert.js` | EC-003, EC-005 | `src/ecosystem/importer.ts` | ✅ | `tests/parity/ecc-adapter.test.ts` |
| Schema validation | `schemas/` | EC-001, EC-006 | `src/ecosystem/schema.ts` (zod record check on `register`) | ✅ | `tests/unit/ecosystem-validation.test.ts` |
| Provenance tracking | — | EC-004 | `src/ecosystem/provenance.ts` | ✅ | `tests/unit/registry.test.ts` |
| Lifecycle (updates) | `scripts/auto-update.js` | EC-008, EC-013 | `src/ecosystem/lifecycle.ts` + `dependencies.ts` (`uas capability`) | ✅ | `tests/unit/ecosystem/lifecycle.test.ts` |
| Security validation | `tests/security/` | EC-006 | `src/ecosystem/validation.ts` (`scanFiles` + activation gate) | ✅ | `tests/unit/ecosystem-validation.test.ts` + `tests/parity/inherited.test.ts` |
| Signing | — | EC-012 | `src/ecosystem/signing.ts` + `lifecycle.ts` (Ed25519 signature, quarantine, rollback) | ✅ | `tests/unit/ecosystem/lifecycle.test.ts` + `tests/unit/ecosystem/signing.test.ts` |
| ECC adapter | (all of ECC) | EC-003 | `src/ecosystem/adapters/ecc.ts` | ✅ | `tests/parity/ecc-adapter.test.ts` |
| gstack adapter | (P2) | EC-009 | `src/ecosystem/adapters/gstack.ts` | ✅ | `tests/unit/ecosystem/gstack-adapter.test.ts` |
| Superpowers adapter | (P2) | EC-010 | `src/ecosystem/adapters/superpowers.ts` | ✅ | `tests/unit/ecosystem/superpowers-adapter.test.ts` |
| Ponytail adapter | (P2) | EC-011 | `src/ecosystem/adapters/ponytail.ts` | ✅ | `tests/unit/ecosystem/ponytail-adapter.test.ts` |

---

## 4. Security & Governance Features

| ECC Feature | ECC Location | UAS Req ID | UAS Location | Status | Test |
| ------------------ | ---------------------------------- | ---------- | ------------------------------- | ------ | ----------------------------------------- |
| Permissions model | `tests/security/` | SG-001 | `src/security/permissions.ts` | ✅ | `tests/unit/permissions.test.ts` |
| Sandbox | `docker/` | SG-002 | `src/security/sandbox.ts` | ✅ | `tests/unit/sandbox.test.ts` |
| Secret rejection (vault) | — | SG-003 | `src/runtime/memory/secret-scanner.ts` | ✅ | `tests/unit/memory.test.ts` |
| Central policy engine (permissions, delegation, resource limits, approvals) | — | SG-004 | `src/security/policy-engine.ts` | ✅ | `tests/unit/security/policy-engine.test.ts` + `tests/integration/security-wiring.test.ts` (runtime) |
| Identity | — | SG-006 | `src/security/identity.ts` + `src/interop/api/admin.ts` | ✅ | `tests/integration/control/server-mode.test.ts` + `tests/integration/tenancy.test.ts` (org scoping) |
| Compliance | — | SG-007 | `src/security/compliance.ts` | ✅ | `tests/integration/compliance.test.ts` |
| Gates | `scripts/release-approval-gate.js` | SG-008 | `src/security/gates.ts` | ✅ | `tests/unit/gates.test.ts` |
| Complete audit log (every agent action) | — | SG-012 | `src/security/audit-log.ts` | ✅ | `tests/unit/security/audit-log.test.ts` + `tests/integration/security-wiring.test.ts` (runtime) |
| Local privacy filter + DLP (before any cloud call) | — | SG-011 | `src/security/dlp.ts` | ✅ | `tests/unit/security/dlp.test.ts` + `tests/integration/security-wiring.test.ts` (runtime) |
| Enforced spending limits (task/user/team; money + quota) | — | SG-010 | `src/infrastructure/resource-cost/cost-engine.ts` | ✅ | `tests/unit/cost-engine.test.ts` |
| Hooks engine | `hooks/` | IF-003 | `src/infrastructure/hooks/` | ✅ | `tests/unit/hooks.test.ts` |

---

## 5. Infrastructure Features

| ECC Feature | ECC Location | UAS Req ID | UAS Location | Status | Test |
| ----------------- | ------------------------------------ | ---------- | ----------------------------------- | ------ | ------------------------------------------------- |
| Config system | `config/` | IF-001 | `src/infrastructure/config/` | ✅ | `tests/unit/config.test.ts` |
| Observability | `scripts/observability-readiness.js` | IF-002 | `src/infrastructure/observability/` | ✅ | `tests/unit/observability/*.test.ts` + `tests/integration/observability.test.ts` + `tests/integration/security-wiring.test.ts` (runtime) |
| Notifications | — | IF-004 | `src/infrastructure/notifications/` | ✅ | `tests/unit/infrastructure/notifications.test.ts` |
| Distributed infra | — | IF-005 | `src/infrastructure/distributed/index.ts` + `uas worker` | ✅ | `tests/integration/infra.test.ts` |
| Environment | — | IF-006 | `src/infrastructure/environment/index.ts` + `uas env` | ✅ | `tests/integration/infra.test.ts` |
| Resource cost | — | IF-008 | `src/infrastructure/resource-cost/` | ✅ | `tests/unit/resource-cost.test.ts` + `tests/integration/resource-cost.test.ts` + `tests/integration/security-wiring.test.ts` (runtime) |
| Offline sync | — | IF-009 | `src/infrastructure/offline-sync/` | ✅ | `tests/integration/offline.test.ts` + `tests/offline/offline-guarantee.test.ts` |

---

## 6. Interoperability Features

| ECC Feature | ECC Location | UAS Req ID | UAS Location | Status | Test |
| -------------------- | --------------------------- | ---------- | ------------------------------------- | ------ | ------------------------------------------ |
| ACP (editor↔agent) | `.zed/` | IP-002 | `src/interop/acp.ts` (v1 wire types, protocolVersion 1 pinned) | ✅ | `tests/unit/acp.test.ts` + `tests/integration/interop/zed.test.ts` |
| MCP (tools/context) | `.mcp.json`, `mcp-configs/` | IP-003 | `src/interop/mcp/` | ✅ | `tests/integration/interop/mcp.test.ts` |
| Native API | — | IP-004 | `src/interop/api/` | ✅ | `tests/integration/interop/api.test.ts` |
| Zed adapter | `.zed/` | IP-001 | `src/interop/adapters/zed.ts` + `uas acp` (`src/control/cli/commands/acp.ts`) | ✅ | `tests/integration/interop/zed.test.ts` |
| Cursor adapter | `.cursor/` | IP-005 | `src/interop/adapters/mcp-agent.ts` + `src/interop/connect.ts` (`uas mcp`, `uas connect cursor`) | ✅ | `tests/integration/interop/coding-tools.test.ts` + real run 2026-12-12: Cursor (Grok Build) CLI read `.cursor/mcp.json`, `mcp doctor` handshake OK, agent called `run_task` and got the UAS reply |
| VS Code adapter | `.vscode/` | IP-006 | `src/interop/adapters/mcp-agent.ts` + `src/interop/connect.ts` (`uas mcp`, `uas connect vscode`) | ✅ | `tests/integration/interop/coding-tools.test.ts` + real run 2026-12-12: VS Code 1.150 Copilot agent chat read workspace `.mcp.json`, called `run_task` and got the UAS reply |
| Claude Code adapter | `.claude/` | IP-007 | `src/interop/adapters/mcp-agent.ts` + `src/interop/connect.ts` (`uas mcp`, `uas connect claude-code`) | ✅ | `tests/integration/interop/coding-tools.test.ts` + real run `tests/e2e/coding-tools.mjs` |
| OpenCode adapter | `.opencode/` | IP-008 | `src/interop/adapters/mcp-agent.ts` + `src/interop/connect.ts` (`uas mcp`, `uas connect opencode`) | ✅ | `tests/integration/interop/coding-tools.test.ts` + real run `tests/e2e/coding-tools.mjs` |
| Codex adapter | `.codex/` | IP-009 | `src/interop/adapters/mcp-agent.ts` + `src/interop/connect.ts` (`uas mcp`, `uas connect codex`) | ✅ | `tests/integration/interop/coding-tools.test.ts` + real run `tests/e2e/coding-tools.mjs` |
| Compatibility matrix | — | IP-010 | `src/interop/compatibility.ts` (CompatibilityEngine: models × editors × runtime × protocols/versions) | ✅ | `tests/unit/interop/compatibility.test.ts` + `tests/integration/interop/api.test.ts` |
| Plugin system | `plugins/` | IP-011 | `src/interop/plugins/` | ✅ | `tests/unit/interop/plugins.test.ts` |

---

## 7. Control Center Features

| ECC Feature | ECC Location | UAS Req ID | UAS Location | Status | Test |
| --------------- | ---------------------------------------------- | ---------- | ---------------------------------------- | ------ | --------------------------------------------- |
| CLI | `scripts/ecc.js`, `scripts/status.js` | CC-001 | `src/control/cli/` | ✅ | `tests/integration/control/cli.test.ts` |
| Dashboard (web) | `scripts/dashboard-web.js`, `ecc_dashboard.py` | CC-002 | `dashboard/` | ✅ views + keyed `uas serve` + hardware detect (NVIDIA / AMD / Apple / Moore Threads), Resources/Doctor/Cost cards, approval-once gate, provider state, stale banner; advanced views (UASplan CC-004–CC-009: saved agents, routing edit, project/worktrees, workflows with gates, memory vault, run monitor, permissions); Phase 7e lighter interface (grouped sidebar, Models/Org tabs, Advanced toggle, short rule list) | `tests/integration/control/dashboard.test.ts` + `tests/integration/control/dashboard-advanced.test.ts` + `tests/integration/interop/approvals.test.ts` + `dashboard/src/**/*.test.ts(x)` + `dashboard/e2e/` (Playwright) |
| Status line | `docs/STATUSLINE.md` | CC-017 | `src/control/cli/commands/statusline.ts` (`uas statusline`) | ✅ | `tests/integration/control/cli.test.ts` |
| Control pane | `scripts/control-pane.js` | CC-002, CC-013 | dashboard (`uas serve`): Work items card + `GET /api/v1/work-items` (admins only: one shared list) | ✅ | `tests/integration/control/dashboard-advanced.test.ts` + `dashboard/src/views/Views.test.tsx` |
| Work items | `scripts/work-items.js` | CC-013 | `src/runtime/work-items.ts`, `uas work list/show/add/close/claim/sync-github` (open PRs + issues via `gh`; gone ones close), count in `uas status`. ECC `verify` (harness doc check) not carried over | ✅ | `tests/unit/runtime/work-items.test.ts` |
| Session inspect | `scripts/session-inspect.js` | CC-014 | `uas session list` / `uas session inspect <id or latest> [--json]`: messages per role, tool calls, failures, task, last text. ECC's dmux-plan, Claude-history and `skills:*` targets are ECC-only sources | ✅ | `tests/unit/runtime/session-inspect.test.ts` |
| Doctor | `scripts/doctor.js` | CC-001 | `src/control/cli/commands/doctor.ts` (`uas doctor`) | ✅ | `tests/integration/control/cli.test.ts` |
| Profile | `scripts/profile.js` | CC-016 | `uas ecc profile show/preview/explain` (read-only) | ✅ | `tests/parity/manifests.test.ts` |
| Feedback | `scripts/feedback.js` | CC-018 | `src/control/cli/commands/feedback.ts` (`uas feedback [--json]`) | ✅ | `tests/unit/control/feedback.test.ts` |
| Welcome | `scripts/welcome.js` | CC-019 | `src/control/cli/commands/welcome.ts` (`uas welcome [--action installed\|updated\|configured] [--json]`) | ✅ | `tests/unit/control/welcome.test.ts` |
| Install | `scripts/install-guided.js`, `install.sh` | CC-015 | `uas connect` with no tool = the guided list (tools + the settings files the project has); `uas connect cursor,codex` sets up several; `--dry-run` shows the change. Hook profile: `ecc.hookProfile` | ✅ | `tests/integration/interop/coding-tools.test.ts` |

---

## 8. Evaluation & Optimization Features

| ECC Feature | ECC Location | UAS Req ID | UAS Location | Status | Test |
| ----------------------- | --------------------------------------------------- | ---------- | ------------------------------------------- | ------ | --------------------------------------------------- |
| Eval harness | `scripts/eval-harness.js`, `examples/eval-harness/` | EV-001 | `src/evaluation/eval-harness.ts` | ⬜ | `tests/integration/evaluation/eval-harness.test.ts` |
| Benchmarks | — | EV-002 | `src/evaluation/benchmarks.ts` | ⬜ | — |
| Observability analytics | — | EV-004 | `src/evaluation/observability-analytics.ts` | ⬜ | — |
| Harness² (meta) | `scripts/gan-harness.sh`, `examples/gan-harness/` | EV-003 | `src/evaluation/harness2/` | ⬜ | — |
| Agent self-evaluation | `tests/test_agent_self_evaluation.py` | EV-001 | `src/evaluation/self-eval.ts` | ⬜ | — |

---

## 9. Software Engineering Features (inherited ECC assets)

| ECC Feature | ECC Location | UAS Req ID | UAS Location | Status | Test |
| ------------------ | --------------------------------- | ---------- | ------------------------------ | ------ | ------------------------------------------ |
| Artifacts | `examples/` | SE-008 | `src/engineering/artifacts.ts` + `uas artifacts` | ✅ | `tests/integration/engineering.test.ts` |
| Git integration | `scripts/codex-git-hooks/` | SE-008 | `src/engineering/git.ts` (+ RT-008 worktrees) | ✅ | `tests/integration/engineering.test.ts` |
| TDD | `tests/` (646 upstream tests) | SE-009 | native `src/runtime/orchestration/tdd.ts` + `uas tdd`; inherited `tdd-workflow` skill still scan-blocked until listed in `ecc.reviewed` | ✅ | `tests/integration/orchestration-p5.test.ts` + `tests/parity/inherited.test.ts` |
| Code review | `scripts/astra-review.js` | SE-010 | native `src/runtime/orchestration/code-review.ts` + `uas code-review`; inherited `code-review` command + `orch-review` workflow | ✅ | `tests/integration/orchestration-p5.test.ts` + `tests/parity/inherited.test.ts` |
| Plan-PRD pattern | `docs/PLAN-PRD-PATTERN.md` | SE-002 | inherited `plan-prd` command (`uas ecc command plan-prd`) | ✅ | `tests/parity/inherited.test.ts` |
| Skill development | `docs/SKILL-DEVELOPMENT-GUIDE.md` | SE-002 | inherited `skill-create` command (`uas ecc command skill-create`) | ✅ | `tests/parity/inherited.test.ts` |
| Token optimization | `docs/token-optimization.md` | SE-003 | inherited `token-budget-advisor` skill | ✅ | `tests/parity/inherited.test.ts` |

---

## 10. Intelligence Features (beyond ECC)

| Feature | UAS Req ID | UAS Location | Status | Test |
| ----------------------------------------- | --------------- | ----------------------------- | ------ | ---- |
| Model Hub (discovery, download, storage) | LMH-001–LMH-006, LMH-009, LMH-010 | `src/intelligence/model-hub/` | ✅ | `tests/unit/model-hub/{catalog,downloader,store,hardware,ollama-engine,model-hub}.test.ts` (44) |
| Knowledge (ingestion, vector, RAG) | IN-011 | `src/intelligence/knowledge/` | ✅ | `tests/unit/knowledge/{embedder,chunker,lexical,vector-store,hybrid,rag,knowledge-base}.test.ts` (46) |
| Prompts (registry, templates, versioning, testing, injection detection) | IN-012 | `src/intelligence/prompts/` | ✅ | `tests/unit/prompts/{template,registry,injection,testing,prompt-manager}.test.ts` (53) |
| Browser automation | IN-013 | `src/intelligence/browser/` | ⬜ | — |
| Google Gemini provider | IN-004 | `src/intelligence/providers/gemini.ts` | ✅ | `tests/unit/provider-gemini.test.ts` |
| Custom endpoint provider (OpenAI-compatible) | IN-006 | `src/intelligence/providers/custom.ts` | ✅ | `tests/unit/provider-custom.test.ts` |
| Model auto-discovery (live + offline cache) | IN-009 | `src/intelligence/providers/{openai,anthropic,gemini,ollama,custom}.ts` | ✅ | `tests/unit/provider-{openai,anthropic,gemini,ollama,custom}.test.ts` |
| Universal provider auth interface (API-key P0) | IN-014 | `src/intelligence/providers/auth.ts` | ✅ | `tests/unit/provider-auth.test.ts` |
| Data residency enforcement (no data leaves machine without a user-chosen endpoint) | IN-017 | `src/security/residency.ts` | ✅ | `tests/unit/security/residency.test.ts` + `tests/integration/residency.test.ts` + `tests/integration/security-wiring.test.ts` (runtime) |
| Cost optimization engine (spending limits, cost attribution, savings reports) | IN-016 | `src/infrastructure/resource-cost/cost-engine.ts` | ✅ | `tests/unit/cost-engine.test.ts` |

---

## Parity Summary

| Category | Total Features | ✅ Done | ⚠️ Partial | 🔄 In Progress | ⬜ Not Started | ❌ Not Supported |
| ------------------------- | -------------- | ------- | ---------- | -------------- | -------------- | ---------------- |
| Capability Assets | 12 | 12 | 0 | 0 | 0 | 0 |
| Runtime & Providers | 17 | 17 | 0 | 0 | 0 | 0 |
| Ecosystem & Import | 12 | 12 | 0 | 0 | 0 | 0 |
| Security & Governance | 11 | 11 | 0 | 0 | 0 | 0 |
| Infrastructure | 7 | 7 | 0 | 0 | 0 | 0 |
| Interoperability | 11 | 11 | 0 | 0 | 0 | 0 |
| Control Center | 11 | 11 | 0 | 0 | 0 | 0 |
| Evaluation | 5 | 0 | 0 | 0 | 5 | 0 |
| Software Engineering | 7 | 7 | 0 | 0 | 0 | 0 |
| Intelligence (beyond ECC) | 10 | 9 | 0 | 0 | 1 | 0 |
| **Total** | **103** | **97** | **0** | **0** | **6** | **0** |

> **Note**: This matrix is the living parity tracker. As each UAS requirement is implemented and tested, the corresponding row is updated. The CI pipeline enforces that no row is marked ✅ without a passing test in the `Test` column.
