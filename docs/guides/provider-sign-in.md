# Provider plan sign-in

UAS uses official OAuth flows and the OS keychain. It never drives Claude Code or Codex, scrapes browser sessions, or reuses another application's tokens. A locked plan cannot be enabled by editing the dashboard or config.

## Current support

| Plan | State | What is needed before UAS can offer it |
| --- | --- | --- |
| Claude | Locked by Anthropic's terms | No third-party plan sign-in. Use an Anthropic API key. |
| ChatGPT (Codex) | Locked until an OpenAI client is registered | Register an OAuth client or implement OpenAI's open-source dynamic registration flow. |
| Gemini Ultra | Locked until Google approves UAS | Apply and be accepted into Google's coding-app partner pilot. |
| GitHub Copilot | Locked until UAS registers and wires the SDK | Create a GitHub OAuth App and integrate the official Copilot SDK. |

Custom subscriptions with `terms: "allowed"` already work from **Settings › Providers**. Signing in does not turn the plan on; enable it separately after sign-in.

## OpenAI: register Sign in with ChatGPT

Official guides:

- [Request a client ID](https://developers.openai.com/siwc/request-client-id)
- [Open-source registration and sign-in](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)

For a registered OpenAI client:

1. In the OpenAI Platform dashboard, select your organization and open **OAuth apps**. If it is missing, ask an organization owner for access.
2. Select **Register app** and enter each exact callback URL for review. UAS desktop sign-in uses a loopback callback; do not replace it with a different host or path during the same attempt.
3. Test with accounts that belong to the organization. Wait for approval if OpenAI requests changes.
4. When the production client says **Ready to publish**, publish it so people outside the organization can sign in.
5. Add the client to a custom `subscriptions` entry with its OAuth endpoints, then sign in and enable the plan.

OpenAI also documents an open-source dynamic-registration flow. UAS has not implemented that flow yet; a static registered client is currently required. Do not use `dynamic_agent_client` as though it were an issued client ID.

## Google: apply for the coding-app pilot

Official guides:

- [Use Google AI Ultra in eligible coding agents](https://aistudio.google.com/docs/google-ai-plan-in-other-apps)
- [Connect with Gemini interest form](https://aistudio.google.com/docs/google-ai-ultra-coding-app-interest)

Google currently allows plan sign-in only through approved coding-app partners. Apply for the pilot and wait for Google's partner terms and integration guide. UAS is not an approved partner. Do not reuse an Antigravity login or unofficial proxy; a Gemini API key remains the supported alternative.

## GitHub: use the official Copilot SDK

Official guides:

- [GitHub OAuth setup](https://docs.github.com/en/copilot/how-tos/copilot-sdk/setup/github-oauth)
- [Copilot authentication](https://docs.github.com/en/copilot/how-tos/copilot-sdk/auth/authenticate)

Create a GitHub OAuth App (or GitHub App), use its exact callback URL, and integrate the official Copilot SDK. UAS has not completed that SDK integration. Do not reuse VS Code's OAuth identity or undocumented Copilot endpoints.
