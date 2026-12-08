# UAS — Universal Agent System

> Everything ECC can do, UAS can do independently across compatible models, agents and editors — and more.

**License**: Apache-2.0 (with per-source attribution in `NOTICE`)

## Status

🟡 **Phase 4 (P1) in progress.** Phases 0–3 are done: foundation, core runtime, Zed ACP adapter, and the web
dashboard — basic views (P0) plus advanced views (P1: saved agents, model routing, project + worktrees,
workflows with approval gates, memory vault, live run monitor, permissions). See [`UASplan.md`](./UASplan.md) §5.

## Architecture

Nine-domain architecture. See [`UASplan.md`](./UASplan.md) for the full specification,
[`docs/parity-matrix.md`](./docs/parity-matrix.md) for ECC feature parity tracking,
and [`docs/p0-implementation-plan.md`](./docs/p0-implementation-plan.md) for the P0 build plan.

## Quick Start

```bash
npm install
npm run build      # typecheck
npm test           # vitest
npm run test:offline   # offline suite with the network cut at OS level (macOS; Linux needs sudo)
npm run e2e -w dashboard   # dashboard browser tests (Playwright) against the real API server
npm run lint       # eslint
npm run format:check   # prettier
```

Run `uas serve` to start the API and open the dashboard link it prints.

## Workspaces

- **Root** — core runtime (TypeScript, Node.js)
- **`dashboard/`** — React web dashboard (separate workspace)

## Directory Structure

```
src/
├── runtime/         # D1 — Agent loop, tools, memory, orchestration, storage
├── intelligence/    # D2 — Providers, model hub, knowledge, prompts, browser
├── ecosystem/       # D3 — Capability registry, import, provenance, security
├── engineering/     # D4 — Artifacts, git, TDD, review
├── infrastructure/  # D5 — Config, observability, hooks, notifications, distributed
├── security/        # D6 — Permissions, sandbox, policy, secrets, gates
├── interop/         # D7 — ACP, MCP, API, adapters, plugins
├── control/         # D8 — CLI
├── evaluation/      # D9 — Eval harness, benchmarks, Harness²
└── types/           # Shared types
```

## Requirements

107 requirements across 9 domains: **41 P0 · 45 P1 · 20 P2 · 1 Optional**.
See [`UASplan.md` §4](./UASplan.md) for the full registry.

## Parity

ECC feature parity is tracked in [`docs/parity-matrix.md`](./docs/parity-matrix.md).
Parity is **progressive**: architecture P0, full parity incremental.
Every inherited feature has a documented implementation status + corresponding tests.

## Security

- Local-first: core works without network, model, or external service
- gitleaks + npm audit in CI
- No secrets in repo

## Contributing

See `CONTRIBUTING.md` (to be added).
