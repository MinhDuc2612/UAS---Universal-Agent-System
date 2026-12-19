# Provider sign-in

UAS uses official sign-in flows and the OS keychain. It never drives Claude Code or Codex, scrapes browser sessions, or reuses another app's tokens. A locked way cannot be turned on from the dashboard or config.

Every provider shows every way to add it. A way that is not allowed still shows, locked, with a note. Signing in never turns a provider on: turn it on after you sign in (`uas provider on <id>` or the switch in **Settings › Providers**).

## Ways to add a provider

| Way | What you do | Cost |
| --- | --- | --- |
| `key` | Paste an API key in **Settings › Providers** (saved in `~/.uas/.env`, mode 0600) or set it in your shell | Counted per token |
| `plan` | Sign in with a paid plan. Tokens go to the OS keychain | Your plan's limits |
| `key-sign-in` | Sign in. The provider gives UAS an API key | Counted per token |
| `local` | Nothing. Runs on this machine | Free |
| `custom` | Give a URL (OpenAI or Anthropic format) and a key | Counted per token |

## Current support

| Provider | Way | State |
| --- | --- | --- |
| Anthropic | `key` | Works |
| Anthropic | `plan` (Claude Pro/Max) | Locked: Anthropic's terms do not allow other apps. Use a key. |
| OpenAI | `key` | Works |
| OpenAI | `plan` (ChatGPT Plus/Pro, "Sign in with ChatGPT") | Works. See below. |
| Google | `key` (Gemini API) | Works |
| Google | `plan` (Gemini) | Locked: Google allows only approved coding-app partners. Use a key. |
| GitHub | `plan` (Copilot) | Locked: needs the official Copilot SDK. Planned. |
| OpenRouter | `key` and `key-sign-in` | Works. See below. |
| Ollama | `local` | Works |
| Any OpenAI- or Anthropic-format server | `custom` | Works |

Planned next: Hugging Face, GitHub Models, and key presets (xAI, Kimi, Mistral, DeepSeek, MiniMax, Z.ai, Qwen). After that: cloud sign-in (Azure OpenAI, Vertex AI, Bedrock).

## ChatGPT plan

1. Sign in: `uas auth login chatgpt`, or **Settings › Providers › ChatGPT plan › Sign in**. Your browser opens OpenAI's page.
2. Turn it on: `uas provider on chatgpt`.
3. Use a model name with the `chatgpt/` prefix, for example `uas run --model chatgpt/gpt-6.2-sol "explain this repo"`.
   OpenAI retires plan models over time. If you get "model is not supported when using Codex with a ChatGPT account", pick a current model from <https://learn.chatgpt.com/docs/models>.

- Use counts against your ChatGPT plan, not money. When the plan limit is reached, UAS stops and links to <https://chatgpt.com/settings/usage>. It does not switch to another provider by itself.
- On the first sign-in, UAS registers itself with OpenAI. It keeps the app ID OpenAI gives it in the keychain (`chatgpt-client`) and uses it again next time.
- Sign out: `uas auth logout chatgpt`. UAS cancels the sign-in at OpenAI and deletes the tokens.
- If sign-in fails with `invalid_client`, OpenAI may want to approve UAS first ([request a client ID](https://developers.openai.com/siwc/request-client-id)). Please report it.

## OpenRouter

One provider, two ways:

- **Key:** paste it in **Settings › Providers › OpenRouter › Set key**, or set `OPENROUTER_API_KEY` in your shell.
- **Sign in:** `uas auth login openrouter`. OpenRouter makes a key named "UAS", and UAS saves it in the OS keychain. Add `--save-to env` to save it in `~/.uas/.env` instead.

UAS uses the shell or `.env` key first, then the keychain key. It keeps one copy only.

Turn it on with `uas provider on openrouter`. Model names start with `openrouter/`, for example `openrouter/anthropic/claude-sonnet-4.5`. UAS counts cost from OpenRouter's published per-token prices. Models without a fixed price (for example `openrouter/auto`), and calls made while the price list cannot load, are counted as $0. To cover them, add an entry under `prices` in your config, using the prefixed model name. Prices are USD per million tokens:

```json
{ "prices": { "openrouter/openrouter/auto": { "inputPerMTokens": 3, "outputPerMTokens": 15 } } }
```

Sign out with `uas auth logout openrouter`. This deletes the keychain copy. The key still works at OpenRouter until you cancel it at <https://openrouter.ai/keys>.

## Google: Gemini plan

Google allows plan sign-in only through approved coding-app partners ([details](https://aistudio.google.com/docs/google-ai-plan-in-other-apps)). UAS is not an approved partner. Do not reuse an Antigravity login or an unofficial proxy. Use a Gemini API key.

## GitHub: Copilot

Copilot sign-in needs a GitHub OAuth App and the official Copilot SDK ([setup](https://docs.github.com/en/copilot/how-tos/copilot-sdk/setup/github-oauth)). The SDK runs its own agent with its own tools, so UAS will decide how to use it in a later part. Do not reuse VS Code's OAuth identity or undocumented Copilot endpoints.
