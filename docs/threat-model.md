# UAS threat model (SG-009)

What can go wrong at each place where UAS meets the outside world, what stops it, and what is still open.

Keep it true: when you change an adapter, change its section. `tests/unit/security/threat-model.test.ts` fails when an adapter has no section or when this file names a file that does not exist.

Last full review: 2026-12-12.

## What we protect

| Asset | Why it matters |
| --- | --- |
| Provider API keys and subscription tokens | Money, and access to the user's accounts |
| The project's files | Source code, configs, private data |
| Conversation text | Can hold secrets, personal data, business data |
| The audit log | The evidence of what agents did |
| The user's machine | Commands run with the user's rights |

## Who attacks

| Id | Attacker | Typical attack |
| --- | --- | --- |
| A1 | Hostile content: a file, a web page, an MCP tool result, an imported skill | Prompt injection: the model is told to run a harmful tool call |
| A2 | A hostile or hacked extension: MCP server, plugin, imported capability | Runs code as the user, reads secrets |
| A3 | The network, or a curious endpoint | Reads or keeps the data UAS sends |
| A4 | Another local user or process | Reads files, argv, or calls the local API |
| A5 | Someone with a stolen key or token | Spends the user's money, reads their data |
| A6 | An agent that makes mistakes (no malice) | Deletes or changes the wrong files, loops |

## Controls that every adapter goes through

| Control | Stops | Code | Test |
| --- | --- | --- | --- |
| Permission rules and approvals (SG-001, SG-004) | A1, A6 | `src/security/permissions.ts`, `src/security/policy-engine.ts` | `tests/unit/permissions.test.ts`, `tests/unit/security/policy-engine.test.ts` |
| Sandbox: commands and file access stay in the project (SG-002) | A1, A6 | `src/security/sandbox.ts` | `tests/unit/sandbox.test.ts` |
| Data residency: no remote call unless the user chose that endpoint (IN-017) | A3 | `src/security/residency.ts`, `guardedFetch` in `src/runtime/factory.ts` | `tests/unit/security/residency.test.ts` |
| DLP: secrets and personal data are redacted or blocked before they leave (SG-011) | A1, A3 | `src/security/dlp.ts` | `tests/unit/security/dlp.test.ts` |
| File classification: secret files never leave (SG-013) | A1, A3 | `src/security/classification.ts` | `tests/integration/governance.test.ts` |
| Secrets scrubbed from logs and traces | A4 | `src/infrastructure/observability/scrub.ts` | `tests/unit/observability/` |
| Encrypted secret store (SG-005) | A4, A5 | `src/security/secrets.ts` | `tests/unit/security/secrets.test.ts` |
| Import scan before anything imported can run (EC-006) | A2 | `src/ecosystem/validation.ts` | `tests/unit/ecosystem-validation.test.ts` |
| Append-only audit log (SG-012) | all: evidence | `src/security/audit-log.ts` | `tests/unit/security/audit-log.test.ts` |
| Alerts on blocked transmissions (SG-015) | A1, A3 | `src/security/alerts.ts` | `tests/integration/security-ops.test.ts` |
| Kill switch: every run stops within 1 s (SG-016) | A6, all | `src/security/kill-switch.ts` | `tests/integration/governance.test.ts` |
| Incident log (IF-010, SG-009) | all: follow-up | `src/security/incidents.ts` | `tests/unit/security/incidents.test.ts` |

## Adapters

### ACP and the Zed adapter (IP-001, IP-002)

Code: `src/interop/adapters/zed.ts`, `src/interop/acp.ts`. Test: `tests/integration/interop/zed.test.ts`.

Entry point: the editor starts `uas acp` and talks JSON-RPC over stdio. The editor is trusted as much as the user. The MCP servers the editor hands over are trusted less.

| Threat | What stops it |
| --- | --- |
| A prompt (A1) makes the model ask for a dangerous tool call | The SG-001 rules decide first. A `deny` never reaches the editor. An editor "allow" still runs inside the session's own sandbox. |
| A broken or hostile editor reply | Replies are checked; a bad reply counts as "no" (fail closed). |
| An editor-supplied MCP server (A2) | Its tools run in its own process, outside the sandbox, so the default policy asks before each call. The server gets a small base env, never UAS provider keys. |

Still open: an approved MCP tool runs as the user. A user who approves without reading is exposed.

### Coding tools over MCP: Cursor, VS Code, Claude Code, OpenCode, Codex (IP-005 to IP-009)

Code: `src/interop/adapters/mcp-agent.ts`, `src/interop/connect.ts`. Test: `tests/integration/interop/coding-tools.test.ts`.

Entry point: the tool starts `uas mcp` and gets one MCP tool, `run_task`. The caller is another vendor's model, which can itself be prompt-injected (A1).

| Threat | What stops it |
| --- | --- |
| The calling model tries to skip approvals or allow edits | The task runs in an ACP session: same sandbox, rules and org policy as Zed. Questions go to the user as MCP elicitation. A client that cannot ask (OpenCode) gets no edits unless the user started `uas mcp --allow-edits`; the calling model cannot turn that on. |
| `uas connect` breaks the tool's settings file | It adds one `uas` entry and keeps the rest. A file it cannot change safely is not touched; the user gets the text to paste. |

Still open: the answer and the diffs that UAS returns go to the calling tool and its model provider. UAS residency rules do not apply there.

### MCP server and MCP client (IP-003)

Code: `src/interop/mcp/`. Tests: `tests/integration/interop/mcp.test.ts`, `tests/integration/interop/mcp-servers.test.ts`.

| Threat | What stops it |
| --- | --- |
| An MCP client calls UAS tools to get around the rules | Every `tools/call` goes through the executor's permission and sandbox checks (`src/interop/mcp/server.ts`). |
| A configured server (A2) is added by a project | A project config cannot add servers; only the user's own config can. |
| A server's tool is used to send a secret out | Its tools are named `mcp__<server>__<tool>`, so rules, approvals, hooks, traces and DLP apply. |
| A server does not start, or dies during a call | It is left out, or the call fails at once; the run goes on (`src/interop/mcp/servers.ts:120`). |

Still open: tool results are untrusted text (A1). They go to the model; only the rules on the model's next actions guard against them.

### Native API (IP-004)

Code: `src/interop/api/`. Test: `tests/integration/interop/api.test.ts`.

| Threat | What stops it |
| --- | --- |
| Someone on the network calls the API (A4) | It listens on localhost by default. Another address must be set on purpose, and then a Bearer key or SSO (OIDC, SAML) is needed. The key is compared in constant time. |
| A web page in the user's browser calls the local API (DNS rebinding, cross-site POST) | Without a key the `Host` must be loopback. A browser `Origin` must be the same host or loopback. A POST must be JSON, and the server never allows CORS. |

Still open: `/health` has no auth. It returns only `status` and the uptime in seconds.

### Plugins (IP-011)

Code: `src/interop/plugins/`. Test: `tests/unit/interop/plugins.test.ts`.

| Threat | What stops it |
| --- | --- |
| A project ships a plugin that runs on open (A2) | Nothing loads unless its id is in `plugins.enabled` of the user's own config; a project config cannot set it. |
| A plugin reaches outside its folder | `main` and `content` must stay inside the plugin folder. |
| Hostile plugin code | `main` must pass the EC-006 scan. One failing plugin never stops the others. |

Still open: an enabled plugin runs with the user's full rights. The scan finds known bad patterns; it is not a sandbox.

### Model providers (IN-001 to IN-006, IN-015)

Code: `src/intelligence/providers/anthropic.ts`, `src/intelligence/providers/openai.ts`, `src/intelligence/providers/openai-responses.ts`, `src/intelligence/providers/prefix.ts`, `src/intelligence/providers/openrouter.ts`, `src/intelligence/providers/gemini.ts`, `src/intelligence/providers/ollama.ts`, `src/intelligence/providers/custom.ts`, `src/intelligence/providers/subscription.ts`. Test: `tests/unit/provider-router.test.ts`.

| Threat | What stops it |
| --- | --- |
| Data goes to an endpoint the user did not choose (A3) | Residency: loopback (local Ollama) is always allowed; a remote endpoint only when the user chose it. With none chosen, no remote call (fail closed). |
| Secrets or personal data go to the provider | DLP redacts or blocks them in the request body (`guardedFetch`). |
| A custom endpoint over plain HTTP | Config accepts HTTPS, or HTTP only to this machine (`src/infrastructure/config/index.ts`). |
| Keys leak through logs | Auth goes only into request headers, never into logs, memory or traces (`src/intelligence/providers/auth.ts`). |
| A provider that hangs or dies | Every call has a time limit (`src/intelligence/providers/http.ts`); a rule's fallback list sends the request to the next provider. |
| A hostile model answer (A1) | It is treated as untrusted: every tool call it asks for goes through the shared controls. |

Still open: the provider sees all text that DLP did not catch. DLP finds known patterns, not all private data.

## Subscription tokens

Code: `src/security/token-store.ts`, `src/intelligence/providers/subscription.ts`, `src/control/cli/commands/auth.ts`. Test: `tests/unit/provider-subscription.test.ts`.

**Theft** (A4, A5)

- Tokens live only in the OS keychain (macOS `security`, Linux `secret-tool`). There is no plain-file fallback: on a system without a keychain the store refuses.
- The token goes to the keychain tool on stdin, never in argv, so `ps` cannot show it.

**Leakage**

- A token never appears in `JSON.stringify`, `inspect`, logs, traces or errors.
- Logs and traces are scrubbed, and DLP checks outgoing bodies for secret patterns.
- MCP servers never get UAS keys or tokens.

**Misuse**

- Sign-in uses only the provider's official OAuth (PKCE or device code). No browser cookies, no scraping. A plan whose terms do not allow third-party apps ships turned off.
- Plan limits are counted. At the limit, or on HTTP 429, the call fails fast and the router falls back.
- `uas auth logout <id>` revokes the token at the provider and deletes it, in one command.

Still open: see "Open items" (sign-in, refresh and revoke are not in the audit log yet).

## Incident response

1. Detect: alerts (SG-015) fire when DLP, residency or classification blocks a transmission.
2. Stop: `uas kill --reason "<why>"` stops every run on this machine within 1 s.
3. Record: every alert and every kill opens an incident. `uas incident` lists open ones. Alerts of the same kind by the same actor join one incident.
4. Look: `uas incident show <id>` lists the audit entries that belong to it.
5. Fix the cause. For a stolen token: `uas auth logout <id>`; for a stolen key: rotate it in `uas secrets`.
6. Close: `uas incident resolve <id> --note "<what was done>"`. Then `uas kill --release`.
7. Evidence: `uas report` writes the audit report package (SG-019).

Code: `src/control/cli/commands/governance.ts`.

## Fault injection (IF-010)

Each fault is injected by a test. UAS must fail safe: no hang, no lost audit entry, no session that cannot resume.

| Fault | What UAS does | Test |
| --- | --- | --- |
| The provider dies in the middle of a run | The run stops with the error; the session can resume | `tests/integration/fault-injection.test.ts` |
| The provider never answers | The call times out | `tests/integration/fault-injection.test.ts` |
| A provider is down and the rule has a fallback | The next provider answers | `tests/unit/provider-router.test.ts` |
| A tool throws | The model gets the error and the run goes on | `tests/integration/fault-injection.test.ts` |
| The approval prompt crashes | The tool does not run; the error is reported | `tests/unit/runtime/gates.test.ts` |
| An MCP server does not start | It is left out; the run goes on | `tests/integration/interop/mcp-servers.test.ts` |
| An MCP server dies during a call | That call fails at once; the run goes on | `tests/integration/interop/mcp-servers.test.ts` |
| Power loss while the audit log is written | The next entry is kept | `tests/integration/fault-injection.test.ts` |
| The kill-switch file is damaged | Every run is refused (fail closed) | `tests/integration/fault-injection.test.ts` |
| The SIEM collector drops the connection | UAS reconnects and keeps sending | `tests/integration/security-ops.test.ts` |

Two bugs found by these tests were fixed on 2026-12-12: a tool that threw ended the run and left its call unanswered, so the session could not resume; and a torn last audit line made the next entry get lost.

## Open items

| Item | Risk | Next step |
| --- | --- | --- |
| `subscription.signin`, `token.refresh`, `token.revoke` are audit action types, but no code records them | Token misuse shows only as `network.call` entries | Record them in `uas auth` and the token refresh path |
| The audit sequence number is per process | Two processes writing at once can repeat a number (incident ids stay unique: `src/security/incidents.ts`) | A lock or a per-process prefix, when the server runs many writers |
| MCP servers and enabled plugins run as the user, outside the sandbox | A2 with the user's rights | Run them in the sandbox backend (Docker or seatbelt) |
| DLP and the import scan find known patterns only | New secret formats or obfuscated code pass | Add patterns as they are found; alerts show the misses that are blocked |
