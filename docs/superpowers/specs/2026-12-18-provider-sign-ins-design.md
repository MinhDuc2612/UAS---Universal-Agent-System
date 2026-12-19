# Provider sign-ins — design

Date: 2026-12-18. Branch: `feat/provider-sign-ins` (made from `feat/phase7-merge`).

## Decisions the user made

| # | Question | Choice |
|---|---|---|
| D1 | Rule before any build | Every provider shows **every way to add it** that the provider allows. A way that is not allowed still shows, locked, with a note. |
| D2 | Where a key from sign-in goes | **Both** places work. Sign-in saves to the keychain by default; `--save-to env` saves to `.env`. UAS reads `.env`/shell first, then the keychain. Never two copies. |
| D3 | A plan hits its limit | **Stop** and tell the user (link to the provider's usage page). Never switch to another provider by itself. |
| D4 | OpenRouter: plan or paid provider? | **Paid provider** whose key can come from sign-in, so cost counting and spend limits apply. ChatGPT stays a plan. |

Older rules that still hold (Phase 7d): nothing is on by default; keys come from the environment (`.env` or shell), never `config.json`; a locked plan says why.

## Rule 1: every way to add a provider

A "way" is one method to connect a provider:

| Way | What the user does | Billing |
|---|---|---|
| `key` | Pastes an API key (Settings writes `.env`, mode 0600) or sets it in the shell | Per token (counted) |
| `plan` | Signs in with a paid plan (OAuth). Tokens go to the keychain | Flat (plan quota) |
| `key-sign-in` | Signs in; the provider gives back an API key (D2) | Per token (counted) |
| `cloud` | Signs in to a cloud account (Azure, Google Cloud, AWS) | Per token (cloud bill) |
| `local` | Nothing; runs on this machine | Free |
| `custom` | Gives a URL (OpenAI or Anthropic format) and a key | Per token |

Rules:
1. Each provider lists all ways the provider officially allows.
2. A way the provider forbids, or that UAS cannot use yet, still shows. It is locked and has a note: why, and what to use instead.
3. Each way has its own on/off switch. Signing in does not switch a way on.
4. Settings and `uas provider list` group the ways by provider (company), not by kind.

## Provider list (all parts)

Status from the 2026-12-18 check. "Part" is when UAS builds it.

| Provider | Way | Status | Part |
|---|---|---|---|
| Anthropic | `key` | works today | — |
| Anthropic | `plan` (Claude Pro/Max) | locked: Anthropic's terms forbid other apps (Feb 2026) | — |
| Anthropic | `cloud` (Bedrock, Vertex) | allowed | 3 |
| OpenAI | `key` | works today | — |
| OpenAI | `plan` (ChatGPT Plus/Pro, "Sign in with ChatGPT") | allowed for open-source apps; self-registration | **1** |
| OpenAI | `cloud` (Azure OpenAI: key or Entra ID sign-in) | allowed | 3 |
| Google | `key` (Gemini API) | works today | — |
| Google | `plan` (Gemini plan) | locked: Google's terms forbid other apps; bans reported | — |
| Google | `cloud` (Vertex AI) | allowed | 3 |
| OpenRouter | `key` | new | **1** |
| OpenRouter | `key-sign-in` | allowed; no app registration | **1** |
| Hugging Face | `key` (access token) | new | 2 |
| Hugging Face | sign-in (`inference-api` scope; bills the user's HF credits, so counted like `key`) | allowed; needs a UAS app at Hugging Face | 2 |
| GitHub Models | `key` (fine-grained token, `models:read`) | new; needs the `/v1` path fix | 2 |
| GitHub Models | sign-in (device code) | allowed; needs a UAS GitHub OAuth app | 2 |
| GitHub Copilot | `plan` (Copilot SDK) | allowed, but the SDK is a full agent with its own tools; decide in Part 4 | 4 |
| xAI Grok | `key` | custom URL today; preset in Part 2 | 2 |
| xAI Grok | `plan` (SuperGrok) | locked: no official xAI page; some plans get HTTP 403 | — |
| Kimi (Moonshot) | `key` (Kimi Code key) | Kimi allows keys in other agents; preset in Part 2 | 2 |
| Mistral, DeepSeek, MiniMax, Z.ai GLM, Qwen (Alibaba Cloud) | `key` | custom URL today; presets in Part 2 | 2 |
| Mistral, Z.ai, Qwen | `plan` | locked: Mistral sign-in is for its own CLI only; Z.ai plan keys only in its listed tools; Qwen free sign-in closed 2026-04-15 | — |
| Ollama | `local` | works today | — |
| Any OpenAI/Anthropic-format server | `custom` | works today | — |

## Parts

1. **ChatGPT plan + OpenRouter** (this spec). Needs nothing from the user before building.
2. **Hugging Face, GitHub Models, key presets** (xAI, Kimi, Mistral, DeepSeek, MiniMax, Z.ai, Qwen). Before building, the user makes two free OAuth apps (Hugging Face, GitHub) as UAS owner; their client IDs go into UAS.
3. **Cloud sign-ins**: Azure OpenAI (Entra ID), Google Vertex AI, AWS Bedrock. Needs a cloud account to test each.
4. **GitHub Copilot**: the user decides first whether a second agent runtime may run inside UAS.

Each part gets its own spec, plan, and build. Part 1 below.

---

## Part 1 design

### 1. Grouped ways in Settings and the CLI

- `ProviderRow` (`src/runtime/provider-settings.ts`) gets two fields: `group` (provider id: `anthropic`, `openai`, `google`, `github`, `openrouter`, `ollama`, `custom`) and `way` (from Rule 1).
- Rows in Part 1:
  - Anthropic: `key`; `plan` Claude (locked, note).
  - OpenAI: `key`; `plan` ChatGPT (sign-in).
  - Google: `key` Gemini; `plan` Gemini (locked, note).
  - GitHub: `plan` Copilot (locked, note).
  - OpenRouter: one row, way `key-sign-in`, with both "Add key" and "Sign in".
  - Ollama: `local`. Custom endpoints: `custom`.
- Dashboard `ProvidersView` shows one group header per provider, then its ways. `uas provider list` prints the same groups.
- A new credential value `keychain` shows "key from sign-in (keychain)". Existing values stay.
- `docs/guides/provider-sign-in.md` (the user guide) is updated: ChatGPT unlocked, OpenRouter added, the provider list above.

### 2. Model names with a prefix

- Plans and key-sign-in providers name their models `<id>/<model>`: `chatgpt/gpt-5.5`, `openrouter/anthropic/claude-sonnet-4.5`.
- The router gets one rule per such provider that is on: model starts with `<id>/` → that provider. These rules come after the user's own `routes` and before the built-in `claude-`/`gpt-`/`gemini-` rules.
- One small wrapper adds the prefix in `listModels()` and removes it before each request. Plans and OpenRouter both use it.
- `gpt-5.5` with no prefix still goes to the OpenAI `key` way, as today.

### 3. ChatGPT plan

**Sign-in (self-registration, PKCE).** Facts from developers.openai.com/siwc (read 2026-12-18).

- First sign-in opens `https://auth.openai.com/api/accounts/authorize` with:
  `client_id=dynamic_agent_client`, `agent_name_hint=UAS`, `ext_agent_host_id=<host id>`, `response_type=code`,
  `redirect_uri=http://127.0.0.1:<port>/auth/callback`,
  `scope=openid profile email offline_access resource.invoke chatgpt.tokens.use.direct`,
  `resource=https://api.openai.com/v1`, `state`, `nonce`, `code_challenge`, `code_challenge_method=S256`.
- The callback returns `code` and `client_id` (the issued ID, `oaiapp_…`). UAS saves the issued ID.
- Later sign-ins use the issued `client_id` and the same `ext_agent_host_id`, and leave out `agent_name_hint`.
- Host id: `urn:uuid:<random>`, made once per machine, saved in the keychain, reused forever.
- Token: form POST to `https://auth.openai.com/api/accounts/oauth/token` with `grant_type=authorization_code`, issued `client_id`, `code`, `code_verifier`, `redirect_uri`, `resource`. No client secret.
- Refresh: same URL, `grant_type=refresh_token`, issued `client_id`, `refresh_token`, `resource`. Access tokens last 1 hour; refresh tokens 30 days and rotate on each refresh.
- Sign-out: read `revocation_endpoint` from `https://auth.openai.com/.well-known/openid-configuration`, POST `token=<refresh>`, `token_type_hint=refresh_token`, issued `client_id`. Delete the tokens. Keep the issued `client_id` and host id for the next sign-in.
- UAS does not read the `id_token`, so it does not check its signature.

**Code changes to the sign-in core** (`src/intelligence/providers/subscription.ts`):
- `OAuthClient` gets: `callbackPath` (default `/callback`), `callbackHost` (default `127.0.0.1`), `extraParams` (added to the authorize URL and the token form, e.g. `resource`), `registration: 'dynamic'` (ChatGPT).
- The PKCE callback also returns any `client_id` it receives.
- Keychain records: `chatgpt` holds the token set; `chatgpt-client` holds `{ clientId, hostId }` (keychain ids allow only `a-z0-9_-`, so no colon). The token set also keeps the issued `clientId`, so refresh and revoke need no second read.

**Requests: new Responses adapter** (`src/intelligence/providers/openai-responses.ts`):
- `POST https://api.openai.com/v1/responses`, `Authorization: Bearer <token>`, body always has `store: false`, `stream: true`.
- Never send `temperature`, `top_p`, `max_output_tokens`, `user`, `previous_response_id`.
- Mapping:
  - system prompt → `instructions` (system message items are rejected);
  - user text/image → `{type:'message', role:'user', content:[input_text | input_image]}`;
  - assistant text → `{type:'message', role:'assistant', content:[output_text]}`;
  - assistant tool call → `{type:'function_call', call_id, name, arguments}`;
  - tool result → `{type:'function_call_output', call_id, output}`;
  - UAS tools → function tools (see risk R2).
- Stream events read: `response.output_text.delta` (text), `response.output_item.added`/`.done` and `response.function_call_arguments.delta`/`.done` (tool calls), `response.completed` (usage + done; the only success), `response.failed`, `response.incomplete`, `error`.
- `chat()` (no stream) collects the stream.
- Models: `GET /v1/models` with the token; keep `visibility == "list"`, keep the server order, show `display_name`.
- The plan is `billing: 'flat'` with `PlanQuota`, as plans are today.

**Errors** (codes from OpenAI's errors page):

| Code | UAS does |
|---|---|
| 429 `subscription_sharing_usage_limit_exceeded` | Marks the plan exhausted. Message: "ChatGPT plan limit reached. See https://chatgpt.com/settings/usage". No fallback (D3). |
| 503 `subscription_sharing_usage_unavailable` | Retryable error: "ChatGPT usage check failed. Try again later." Keeps the tokens. |
| 403 `subscription_sharing_user_not_eligible` | "This ChatGPT account cannot use its plan in other apps." No sign-in loop. |
| `invalid_grant`, `refresh_token_reused` (refresh) | Deletes the tokens. "Sign in again: uas auth login chatgpt". Keeps the issued client ID. |
| `invalid_client` | Deletes the issued client ID too, so the next sign-in registers again. |

Error messages keep the HTTP status, the error code, and the `x-request-id`. They never contain tokens.

### 4. OpenRouter

- Built-in provider `openrouter`, name "OpenRouter", OpenAI format, base URL `https://openrouter.ai/api` (the adapter adds `/v1/...`). Way `key-sign-in`. Off by default.
- Key env name: `OPENROUTER_API_KEY` (added to `KEY_ENV`).
- Key lookup when a request starts: shell/`.env` first, then the keychain record `openrouter` (D2).
- Sign-in (`uas auth login openrouter [--save-to keychain|env]`, and the dashboard button):
  - open `https://openrouter.ai/auth?callback_url=http://localhost:<port>/callback&code_challenge=…&code_challenge_method=S256&key_label=UAS`;
  - the callback server answers on port `<port>` (OpenRouter allows any localhost port);
  - POST JSON `{code, code_verifier, code_challenge_method:'S256'}` to `https://openrouter.ai/api/v1/auth/keys`, read `key`;
  - save to the keychain (default) or to `.env` with the existing atomic 0600 writer.
- Sign-out (`uas auth logout openrouter`): deletes the keychain copy. If a key is in `.env`, says so and leaves it (the user may have pasted it). Always prints `https://openrouter.ai/keys`, where the user can cancel the key. OpenRouter has no app call to cancel a key.
- Prices: `listModels()` reads `pricing.prompt` and `pricing.completion` (USD per token) and gives the router prices per million tokens for each prefixed model. Cost counting and spend limits then work as for other keys.
- The DLP and residency guard allow `https://openrouter.ai/api` only when OpenRouter is on.

### 5. Security

- Tokens and keys never go to `config.json`, logs, API responses, or the audit log. Auth objects hide secrets in `toJSON` and `inspect`, as `SubscriptionAuth` does now.
- OAuth calls (authorize, token, refresh, revoke, key exchange) go to the provider's auth host directly, not through DLP; they carry secrets by design. This matches the current refresh path.
- The callback server listens on loopback only, checks `state`, and closes after one request or 5 minutes. Exception: the OpenRouter key exchange sends no `state` (OpenRouter's docs do not echo it); PKCE binds the code to the sign-in.

### 6. Tests

Unit tests with a fake fetch and a fake keychain:
- ChatGPT first sign-in URL (all parameters), later sign-in URL, issued `client_id` capture, token and refresh forms (with `resource`), refresh rotation, revoke through discovery.
- Each error code in the table above.
- Responses mapping (every message kind, tools) and stream parsing (text, one and two tool calls, usage, failed, incomplete).
- OpenRouter exchange body, save to keychain, save to `.env`, `.env`-first lookup, sign-out messages, price mapping.
- Prefix routing (plan, OpenRouter, no prefix → OpenAI key), and grouped provider rows with locked notes.
- Dashboard: grouped rows and the OpenRouter "Sign in" button.

Manual test by the user: sign in to ChatGPT and OpenRouter with real accounts and run one task each.

### 7. Not in Part 1

- Parts 2, 3, 4.
- A spend cap on the OpenRouter key at sign-in (`limit` parameter). Add if users ask.
- Checking the ChatGPT `id_token` signature. Add if UAS starts to use identity claims.

### 8. Risks

- **R1** OpenAI's docs do not say if self-registration (`dynamic_agent_client`) needs approval. If sign-in fails with `invalid_client`, the user fills OpenAI's form and UAS uses the client ID it gets (`registration` becomes `'static'`, no other change).
- **R2** OpenAI's preview page says to "group function/custom tools in namespaces or supply them through `additional_tools`". The build checks the exact format with a live request before the adapter is final.
- **R3** OpenRouter's docs name `localhost`, not `127.0.0.1`. The callback server listens on `127.0.0.1`; browsers fall back to it for `localhost`. If a browser does not, listen on `::1` too.
