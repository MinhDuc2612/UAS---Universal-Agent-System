# Phase 7d: Provider settings — design

- Date: 2026-12-14
- Status: approved by the user in chat on 2026-12-14
- Plan item: Phase 7d in `UASplan.md`

## Goal

A beginner can open one Settings page and choose which model providers UAS uses. Nothing is on until the user turns it on. API keys come from environment variables. Users can sign in with a plan (subscription) wherever the provider allows it. If a provider does not allow it, the page shows a note.

## The user's rules (verbatim, 2026-12-13 and 2026-12-14)

- "I want Key in an environment variable"
- "there should be a login with subscription for those like claude, codex what so ever"
- "no nothing is on by defult even for ollama or whatever except when the user set it that way"
- "I would like a setting page so uas is more user-friendly even for beginners"
- On plan sign-in, option B (UAS holds the login itself): "b but as uas is universal whatever model isnt allowed have to have a note"
- On the Settings page scope, option B (providers plus the everyday settings): "b"

## Facts this design depends on (checked 2026-12-13)

- **Anthropic:** OAuth logins from Claude Free, Pro or Max plans may not be used in any other product. Only Claude Code and Anthropic's own apps can use them (Consumer Terms update, February 2026). UAS therefore cannot offer Claude plan sign-in. Sources: The Register, 2026-02-20; GIGAZINE, 2026-02-20.
- **OpenAI:** "Sign in with ChatGPT" became a way for third-party developer tools to use a ChatGPT plan (DevDay, September 2026). A tool needs its own app registration (client ID) with OpenAI. Sources: daily.dev; dbggr.dev.
- **Google (Gemini plan) and GitHub (Copilot plan):** not checked yet.

## What is true in the code now

- Ollama is always on: `src/runtime/factory.ts` registers it with no check, and the built-in route `{ match: /^/, provider: 'ollama' }` sends every unmatched model to it.
- Anthropic, OpenAI and Gemini turn on as soon as a key exists, from the environment or from `providers.<id>.apiKey` in `~/.uas/config.json`.
- Custom endpoints (for example LM Studio at `providers.lmstudio.baseUrl`) turn on as soon as they appear in the config.
- Plan sign-in (IN-015) is in the CLI only: `uas auth list|login|logout`. The built-in Claude, ChatGPT, Gemini and Copilot adapters ship locked by the terms gate.
- The header has a theme button. The language comes from the browser, and no part of the UI calls `setLocale`. The default model is set on the Models page (Routing card, `POST /api/v1/routing`). There is no spending limit for a single user, only org limits in server mode.

## Decisions

1. Every provider has an on/off switch, `providers.<id>.enabled`. When it is not set, the provider is off. This covers Ollama, LM Studio, the hosted APIs and custom endpoints.
2. A key alone does not turn a provider on. Other apps (for example Claude Code with `ANTHROPIC_API_KEY`) also read these variables.
3. Keys come only from environment variables. UAS no longer reads `apiKey` from `~/.uas/config.json`.
4. UAS holds plan logins itself (option B). It does not drive the Claude Code or Codex apps.
5. Every plan is listed. A plan whose provider does not allow third-party sign-in is locked and shows a note: why, and what to use instead. There is no "turn on anyway" bypass.
6. One Settings page holds Providers, Default model, Spending limit, Language and Theme (option B).

## Design

### 1. Provider on/off

- Config: `providers.<id>.enabled: boolean`, off when missing. The Settings page and `uas provider on|off` write it to `~/.uas/config.json` with the same atomic write (mode 0600) that `POST /api/v1/routing` already uses.
- `src/runtime/factory.ts` registers a provider only when it is enabled **and** it has what it needs:
  - Hosted API (Anthropic, OpenAI, Gemini): a key in the environment.
  - Plan: a stored login.
  - Local (Ollama, LM Studio, other custom endpoints): a `baseUrl`. Ollama falls back to its default URL.
- The `ResidencyGuard` allowlist lists only the endpoints of enabled providers.
- The catch-all route to Ollama applies only when Ollama is on. A model with no enabled provider fails with: `No provider is on for model "<id>". Open Settings or run: uas provider list`.

### 2. API keys

- Built-in names: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`.
- Custom endpoints name their variable with `providers.<id>.apiKeyEnv`. Default: `UAS_<ID>_API_KEY`, upper case, with `-` changed to `_`. The config holds the name of the variable, never the key.
- `~/.uas/.env`:
  - Format: `NAME=value`, one per line; `#` starts a comment.
  - UAS loads it at start-up. A variable that is already set in the shell wins and is not changed.
  - UAS writes the file atomically with mode 0600. If the file has looser permissions, UAS warns.
- The Settings page sends a typed key to the server, and the server writes it to `~/.uas/.env`. No response ever sends the key back. The page shows only where the key comes from: `Key from your shell`, `Key saved in ~/.uas/.env`, or `No key`.
- After the page saves a key, UAS checks it once with the provider's model list call and shows `Key works` or the provider's error text.
- The audit log records "key set" or "key removed" with the provider id, never the value.
- UAS stops reading `apiKey` from `~/.uas/config.json`. `uas doctor` reports any key it finds there, and `uas doctor --fix` moves it to `~/.uas/.env`.

### 3. Plan sign-in

- The list: Claude, ChatGPT (Codex), Gemini plan, Copilot. These are the existing IN-015 adapters in `src/intelligence/providers/subscription.ts`.
- A plan has a **Sign in** button only when its terms gate is `allowed` and UAS has a client ID for it. Otherwise the plan is locked and shows one note:
  - Claude: "Anthropic's terms do not allow other apps to use Claude plan sign-in. Use an Anthropic API key instead."
  - ChatGPT (Codex): "OpenAI allows this, but UAS does not have its own OpenAI app ID (client ID) yet. Use an OpenAI API key for now."
  - Gemini plan, Copilot: "UAS has not checked this provider's rules yet. Use an API key or another provider."
- The sign-in uses the existing device code flow (RFC 8628). The page shows the code and the link, then waits. The login goes to the OS keychain (`KeychainTokenStore`), as it does today. **Sign out** revokes the login and deletes it.
- After sign-in, the plan still needs its on/off switch turned on.

### 4. The Settings page

- Sidebar and page layout: see Phase 7e in `UASplan.md` (2026-12-14). Phase 7e makes the whole interface lighter (sidebar groups, sub-pages, hidden advanced controls, side panel). It decides where Settings sits in the sidebar, and it may split the five sections below into sub-pages.
- A new dashboard view, `dashboard/src/views/SettingsView.tsx`, with a "Settings" item in the side navigation. It uses the v3 section, row and chip patterns (as in CC-024), with i18n keys for all text.
- It has five sections:
  1. **Providers** — one row per provider: name, on/off switch, key or login state, Sign in / Sign out, the note for locked plans, and "reachable" for local providers. A form adds a custom endpoint (name, base URL, key variable name); it is saved with `enabled: true`, because adding it is the user's own action.
  2. **Default model** — moved from the Models page Routing card. It lists models from enabled providers only. Routes stay on the Models page, which shows a link: "Default model is in Settings".
  3. **Spending limit** — new: a maximum cost in USD for each task. Config: `spendingLimit.perTaskUsd`. The runtime passes it to the existing `CostEngine` task scope (`block` mode). When it is empty, there is no limit.
  4. **Language** — new: a picker that calls the existing `setLocale`. The choice is saved in the browser, as today.
  5. **Theme** — Light or Dark, using the existing `useTheme`. The header button stays.
- Server mode: only an admin can change Providers, Default model and Spending limit. Other users see these sections read-only. Everyone can change their own Language and Theme.
- Applying changes: the goal is that a change works at once (the runtime rebuilds its provider router). If the implementation plan finds that too big, the page shows "Restart UAS to apply" after each saved change.

### 5. First run

- When no provider is on, every dashboard page shows one banner: "No provider is on. Open Settings." with a link.
- `uas run` and `uas chat` fail with one clear message instead of a stack trace: `No provider is on. Open Settings (<dashboard URL>) or run: uas provider on <name>`.

### 6. Command line

- `uas provider list`: name, on/off, key or login state, and the note for locked plans.
- `uas provider on <name>` and `uas provider off <name>`.
- `uas auth list|login|logout` stays as it is.

### 7. Old setups

- `uas doctor` warns about:
  - Ollama off while it is reachable: "Ollama is off. Turn it on: uas provider on ollama".
  - Keys in `~/.uas/config.json`.
  - Providers in the config with no `enabled` field.
- `uas doctor --fix` only moves keys to `~/.uas/.env`. It never turns a provider on.
- The release notes say that nothing is on by default any more, Ollama included.

## API

New routes. Each one needs the dashboard token, and each change needs admin in server mode.

- `GET /api/v1/settings`: providers (id, kind `api|plan|local|custom`, enabled, credential source `shell|envFile|login|none`, note, reachable), the default model, the spending limit.
- `POST /api/v1/settings/providers/:id` with `{ enabled }`.
- `PUT /api/v1/settings/providers/:id/key` with `{ key }`, then `DELETE` to remove it. The response holds only the check result.
- `POST /api/v1/settings/providers/:id/sign-in`: starts the device flow and returns `{ userCode, verificationUrl, expiresAt }`. `GET` on the same path polls it. `DELETE` signs out.
- `POST /api/v1/settings/providers` with `{ id, baseUrl, apiKeyEnv? }`: adds a custom endpoint.
- `POST /api/v1/settings` with `{ defaultModel?, spendingLimit? }`.

`POST /api/v1/routing` stays for routes.

## Errors

- `~/.uas/.env` cannot be written: show the path and the OS error, and change nothing.
- Key check fails: keep the key, and show the provider's error and "Key saved, but it did not work".
- No keychain (for example Linux without `secret-tool`): plan rows show "Sign-in needs the system keychain" and stay locked.
- Sign-in denied or timed out: show the message and save nothing.
- Turning on a provider with no key or login: the switch works and the row shows "Needs a key" or "Needs sign-in"; the provider is not registered until it has one.

## Tests

- Unit: nothing registered with an empty config; only enabled providers are registered; a key alone does not turn a provider on; `.env` loading (the shell wins, parsing, 0600 written, warning on looser permissions); `apiKey` in the config is ignored; locked plan notes; the residency allowlist holds only enabled providers; the clear "No provider is on" error.
- API: the settings routes; no response contains a key; admin-only changes in server mode.
- CLI: `uas provider list|on|off`; `uas doctor` warnings and `--fix`.
- Dashboard: `SettingsView` tests. An e2e test covers the first run: banner, then Settings, then Ollama on, then the banner is gone.

## Out of scope

- Driving the Claude Code or Codex apps (option A was rejected).
- Any bypass for locked plans.
- Moving routes, DLP or other advanced settings to Settings.
- Spending limits per day, per user or per team.
- Registering UAS with OpenAI for a client ID (a user action, outside the code).

## Open items for the implementation plan

1. Apply changes at once, or show "Restart UAS"?
2. Check Google's (Gemini plan) and GitHub's (Copilot) current terms. Update the notes or open the gates.
3. Find the steps to register UAS with OpenAI for "Sign in with ChatGPT", and list them for the user.
