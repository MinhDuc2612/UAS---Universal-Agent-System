# Changelog

## Unreleased

### Phase 7: provider experience and live resources

- Resources now refresh live CPU and memory usage. Providers are off until explicitly enabled, with a first-run Settings banner and clear CLI errors.
- Settings › General holds the default model, per-task spending limit, language and theme. Settings › Providers adds switches, environment-file keys and official plan sign-in with notes for plans that are still locked.
- Models › + Add model discovers or accepts custom model IDs and applies them without a restart. Ollama models can be downloaded from Settings › Providers with progress.
- Provider changes apply in the running router. New keys stay in the private environment file, legacy JSON keys migrate with `uas doctor --fix`, and `uas provider list|on|off` covers terminal users. Setup notes: `docs/guides/provider-sign-in.md`.

### Providers: a curated model list

- A custom provider can declare `models: [...]` in `~/.uas/config.json` and then offers exactly that list.
- A call for a model outside the list is refused, and the error names the list.

### Dashboard: a lighter interface (Phase 7e)

- The sidebar has 6 entries: Status, Agents, Models, Sessions, Project, Settings. The other pages are tabs: Agents › Workflows, Marketplace; Project › Memory, Monitor; Settings › General, Permissions, Org, API.
- The language picker is in Settings › General (and on the sign-in page).
- The Blocked banner touches the header and names the kind of call, for example `⏸ BLOCKED · FILE`.
- A side panel shows only when you pick an item. Below 1200 px the 4 Status tiles wrap to 2×2.
- CLI lines and the routing editor sit behind a closed "Advanced" fold. On Agents, the task form opens from "+ New task" or a row's Start.
- The session panel counts the trace's tool calls and risk events. API routes are grouped by area. "No limits set" is one line.
