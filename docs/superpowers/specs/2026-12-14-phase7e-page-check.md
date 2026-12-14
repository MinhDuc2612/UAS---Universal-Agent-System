# Phase 7e — Page Check and Page Plan (APPROVED: option A)

Date: 2026-12-14. Status: the user chose option A on 2026-12-14. Build plan: `docs/superpowers/plans/2026-12-14-interface-lighter.md`. It lists 6 small changes from this report that facts in the code forced (section "Changes from the approved report"). No code changed yet.

User's words: "too damn chunky rn and the design isnt accurate to the planned html design", "I wanna make pages in general sub-pages orr any other measures so the interface looks less chunky".

## How the check was done

- Real UAS API server and the built dashboard (`main`, same source as this branch), a fake model, 4 test tasks (3 done, 1 waiting for approval). All data in a temporary folder, never `~/.uas`.
- Every page at 1400×900 and 1100×800, dark theme. The 4 designed pages also at 1400×900 light theme.
- The 4 design pages from `UAS Dashboard Design – UAS Dashboard v3 PC.html`, same sizes and themes, side by side.

## What I found

### The 4 designed pages

| Page | Match | Differences |
|---|---|---|
| Status | close | Extra space above and below the Blocked banner. |
| Sessions | close | Only the banner space. |
| Models | partly | Design groups models under each provider (kind, URL, key state, "reachable"). App shows a large, always-open routing editor (raw JSON box). |
| Agents | no | Design is one table: Agent, Model, State, Tools, Permissions, Stop/Start. App adds a policy line, an empty table with headers, a "Start a task" form and a CLI line. |

All 4 pages:
- **Blocked banner.** Design: the banner touches the header, and the text is "BLOCKED · HIGH RISK" plus the command in bold. App: a gap above and below the banner, and only "BLOCKED" plus the id.
- **Light theme.** The colors match the design.

### The whole interface

1. **Sidebar:** 12 items in one flat list. The design has 4.
2. **Empty boxes:** Workflows, Memory, Monitor and API show an empty right box ("Select a … to …"). At 1100 px it hides itself, which is good.
3. **Repeats:** the same task list shows on 4 pages: Status (Active sessions), Sessions, Project (Sessions table) and Monitor (Runs).
4. **CLI lines:** 7 boxes end with a `$ uas …` line (Agents, Project, Memory, Monitor, Permissions, Org, Marketplace).
5. **Org:** in local mode the whole page is one sentence ("server mode only").
6. **API:** one list of 92 routes, 3.4 screens long, 92 buttons.
7. **1100 px:** the 4 top tiles on Status cut their text ("all reach…", "no limit s…").

## Proposed sidebar (option A, recommended)

Six entries. The top four are the design's own four. All 12 pages keep their content.

```
Status
Agents        tabs: Agents · Workflows · Marketplace
Models        provider groups (design); routing rules behind "Advanced"
Sessions  (1) filters: All · Running · Blocked · Failed; Monitor's trace, tools and risk move into the session side panel
Project       tabs: Project · Memory
──────────
Settings      tabs: General · Providers · Permissions · Team · API
```

Where each old page goes:

| Old page | New place |
|---|---|
| Status, Agents, Models, Sessions, Project | stay |
| Workflows | Agents › Workflows |
| Marketplace | Agents › Marketplace |
| Monitor | Sessions (session side panel: trace, tools, risk) |
| Memory | Project › Memory |
| Permissions | Settings › Permissions |
| Org | Settings › Team (local mode: one line, "server mode only") |
| API | Settings › API |
| (new, Phase 7d) | Settings › General (default model, spending limit, language, theme) and Settings › Providers |

Tabs use the design's own tab style (the Sessions filter tabs).

**Option B (smaller change):** keep 12 sidebar items, put them in groups (top 4, "Work", "Admin"), and close the groups by default. The sidebar stays long when a group is open, and it does not look like the design.

## Rules for every page

- The Blocked banner touches the header, as in the design. Text: "BLOCKED · <risk>" and the command in bold.
- The side panel opens only when you pick an item. With nothing picked, the list uses the full width.
- One full list per thing. Other pages show a short list with "All →", as Status does now.
- CLI lines go behind one "Advanced" toggle per page (off by default). Empty states keep their CLI line, because there it helps you start.
- Empty states are one line, with no empty table headers.
- The Status top tiles wrap to 2×2 below 1200 px, so the text is not cut.

## Per-page plan

| Page | Change |
|---|---|
| Status | Banner spacing; tiles wrap below 1200 px. |
| Agents | One table as in the design (Tools and Permissions columns, Stop/Start). The policy line becomes the Permissions column. "Start a task" becomes a "+ New task" button that opens the side panel. |
| Agents › Workflows | Full-width list; details in the side panel when picked. |
| Agents › Marketplace | Search and installed sources in one box; "Import" and "Publish" as header links. |
| Models | Provider groups as in the design. "Set active" sets the default model. The routing rules (JSON) go behind "Advanced". A "Manage providers →" link opens Settings › Providers. |
| Sessions | Unchanged list. The session side panel adds Monitor's trace, tool count and risk. |
| Project | Header line (name, branch, path) and Worktrees. The sessions table becomes a count and a "Sessions →" link. |
| Project › Memory | Full-width list and search; read a memory in the side panel. |
| Settings › General | Phase 7d: default model, spending limit, language (moves from the sidebar foot), theme. |
| Settings › Providers | Phase 7d: provider switches, keys, plan notes. |
| Settings › Permissions | Rules table and one "Always needs approval" box. Resource limits become one line when none are set. |
| Settings › Team | The Org page. In local mode: one line and the `uas serve --server` command. |
| Settings › API | Routes grouped by area (Tasks, Sessions, Models, …); groups closed by default; filter stays; "Try a call" in the side panel. |

## Order

1. Done: the user picked option A (2026-12-14).
2. Done: the Phase 7e build plan, `docs/superpowers/plans/2026-12-14-interface-lighter.md` (8 tasks).
3. The Phase 7d Settings page is built inside the new Settings tabs (Plan 2 of Phase 7d).
