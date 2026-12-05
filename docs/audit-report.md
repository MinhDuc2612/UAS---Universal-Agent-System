# UAS — Architecture Audit Report

> **Date**: 2026-11-26
> **Scope**: Final verification of the UAS specification, requirement registry, `memory.md`, and `UASplan.md` prior to architecture freeze.
> **Method**: Automated registry parsing (`scripts/audit-registry.cjs`, `scripts/p0-build-order.cjs`) + manual cross-document consistency review + ECC provenance verification against `reference/ECC/`.

---

## 1. Verification Results

| # | Check | Result | Evidence |
| --- | ------------------------------------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 1 | All 107 requirements have unique IDs | ✅ PASS | `audit-registry.cjs` [1]: no duplicates |
| 2 | All requirements have valid priorities (P0/P1/P2/Optional) | ✅ PASS | `audit-registry.cjs` [2] |
| 3 | All dependencies resolve to existing requirement IDs | ✅ PASS | `audit-registry.cjs` [3]: no broken deps |
| 4 | All requirements have measurable acceptance criteria | ✅ PASS | `audit-registry.cjs` [4]: all non-empty |
| 5 | Requirement counts match actual registry | ✅ PASS | 41 P0 + 45 P1 + 20 P2 + 1 Optional = **107** = stated total |
| 6 | No requirement falsely marked complete | ✅ PASS | `audit-registry.cjs` [9]: zero ✅ (nothing implemented yet) |
| 7 | P0 dependency graph is acyclic | ✅ PASS | `p0-build-order.cjs`: valid topological order, 41 nodes |
| 8 | ECC 646 upstream tests not misrepresented as UAS parity tests | ✅ PASS | "646" appears **0** times in `UASplan.md`; parity matrix maps each ECC feature to its own UAS requirement ID + status + test column |
| 9 | 10 corrections consistent across all documents | ✅ PASS | See §3 cross-reference matrix |
| 10 | ECC audit provenance recorded | ✅ PASS | Commit `4adeee6732a12d1540f49a4d50a38ce8c97f9a53`, 2026-11-19, MIT verified |

**Overall: ALL CHECKS PASS.** The registry is internally consistent, the counts are accurate, and no unimplemented feature is marked complete.

---

## 2. Requirement Registry Summary

| Domain | Prefix | Count | P0 |
| ------------------------- | ------ | ------- | ------ |
| Runtime & Orchestration | RT | 14 | 9 |
| Intelligence | IN | 13 | 6 |
| Local Model Hub | LMH | 11 | 0 |
| Capability Ecosystem | EC | 13 | 7 |
| Software Engineering | SE | 10 | 7 |
| Infrastructure | IF | 10 | 3 |
| Security & Governance | SG | 9 | 5 |
| Interoperability | IP | 11 | 3 |
| Control Center | CC | 11 | 2 |
| Evaluation & Optimization | EV | 5 | 0 |
| **Total** |  | **107** | **41** |

Priority distribution: **41 P0 · 45 P1 · 20 P2 · 1 Optional**.

---

## 3. Cross-Document Consistency Matrix (10 corrections)

| # | Correction | UASplan.md | memory.md | Registry | Consistent? |
| --- | ----------------------------------------------------------------------------------- | ------------- | -------------- | --------------------------- | ----------- |
| 1 | Count = 107 (41/45/20/1) | ✅ §4 header | ✅ Resume Card | ✅ verified | ✅ |
| 2 | P0 spine = runtime + Zed ACP + basic dashboard | ✅ §2, §5 | ✅ | ✅ IP-001, CC-002 = P0 | ✅ |
| 3 | ECC parity progressive (architecture P0, full parity incremental) | ✅ §6 | ✅ | ✅ SE-001–007 P0, status ⬜ | ✅ |
| 4 | Security: local=local secrets, server=encryption+authz, distributed=authorized-only | ✅ §8 | ✅ | ✅ SG-005, SG-006 | ✅ |
| 5 | Ownership boundaries (D3/D7, D4/D5, D1/D9, D2/D1, D6/D1) | ✅ §3 table | — | ✅ reflected in dep edges | ✅ |
| 6 | Storage abstraction (SQLite default, pluggable) | ✅ §2, §3 | ✅ | ✅ (Phase 0) | ✅ |
| 7 | Offline guarantee tests | ✅ §5 Phase 0 | ✅ | ✅ (Phase 0) | ✅ |
| 8 | ECC audit provenance (commit, date, license) | ✅ §6 table | ✅ | ✅ | ✅ |
| 9 | Success criteria updated (13 items) | ✅ §10 | — | — | ✅ |
| 10 | memory.md counts corrected | — | ✅ 107 | ✅ | ✅ |

**No contradictions found.**

---

## 4. ECC Provenance Verification

Verified against `reference/ECC/` (local clone):

| Field | Value | Verified |
| ------------- | ------------------------------------------ | -------------------------------------------- |
| Upstream repo | `github.com/affaan-m/ECC` | ✅ canonical |
| Commit | `4adeee6732a12d1540f49a4d50a38ce8c97f9a53` | ✅ `git log -1` |
| Commit date | 2026-11-19 20:13:45 -0500 | ✅ |
| License | MIT | ✅ `LICENSE` file present, standard MIT text |
| File count | 4,951 (excl. `.git/`) | ✅ `find | wc -l` |
| Local clone | `reference/ECC/` | ✅ |

**Note**: All ECC statistics (72 agents, 99 commands, 328 skills, etc.) are an **audit snapshot** as of commit `4adeee6`. They are not live counts and may drift as ECC evolves. The parity matrix tracks UAS implementation status independently of these upstream counts.

---

## 5. Unresolved Issues

> Per the freeze rule, these are **recorded explicitly**, not silently resolved. None block Phase 0.

| # | Issue | Severity | Recommendation | Status |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| U-1 | **Missing dependency edge**: `RT-001` (agent loop) conceptually requires `RT-002` (tool executor) to complete tasks, but no formal edge is declared. Topological order places RT-002 (pos 35) after RT-001 (pos 19). | Low | Add `RT-002` to RT-001's dependencies, OR sequence tool executor before agent-loop integration in the P0 plan. The P0 plan already builds the tool executor early (Milestone 3) before agent-loop E2E (Milestone 4). | Noted; P0 plan sequences correctly. Confirm edge addition with user. |
| U-2 | **gstack / Superpowers / Ponytail formats unknown**: EC-009/010/011 adapters are P2; the actual repo locations and capability formats for these three sources have not been discovered. | Low | Discover during Phase 6. Do not assume structure. | Deferred to Phase 6. |
| U-3 | **Storage backend choice for server mode**: SQLite is the P0 default; the specific alternative (PostgreSQL vs other) for server mode is unspecified. | Low | Decide during Phase 5 (server mode). The abstraction layer (Phase 0) makes this a non-breaking choice. | Deferred to Phase 5. |
| U-4 | **Vector store choice**: SQLite-vec vs LanceDB not yet selected. | Low | Evaluate during Phase 4 (RAG). Isolated behind interface. | Deferred to Phase 4. |
| U-5 | **Message broker choice**: NATS vs Redis not yet selected. | Low | Evaluate during Phase 5 (distributed infra). Isolated behind interface. | Deferred to Phase 5. |
| U-6 | **ACP specification version**: The exact ACP protocol version/spec to implement for the Zed adapter is not pinned. | Medium | Pin the ACP spec version during Phase 2 (Zed adapter). Verify against current Zed ACP implementation. | ✅ **Resolved 2026-12-05 (M9):** pinned ACP **protocolVersion 1** (stable v1 wire schema, agentclientprotocol.com/protocol/v1). v2 is Preview only (since 2026-11-20), not implemented. Pin lives in `src/interop/acp.ts` (`ACP_PROTOCOL_VERSION`). |

---

## 6. Architecture Freeze

**The architecture is now FROZEN as of 2026-11-26.**

Frozen elements (no change without demonstrated technical necessity):

- Nine domains and their ownership boundaries
- All 107 requirements, their IDs, priorities, dependencies, and acceptance criteria
- Technology decisions (TypeScript, Node.js, SQLite, React, ACP, MCP)
- Deployment principle (local-first → server → distributed → hosted)
- P0 spine (runtime → Zed ACP → basic dashboard)
- 8-phase roadmap structure
- Security model and licensing policy

Change control: Any change to a frozen element requires (a) demonstrated technical necessity, (b) a recorded decision in `memory.md`, and (c) update to the affected requirement(s) and this audit trail.
