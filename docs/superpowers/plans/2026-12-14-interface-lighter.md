# Phase 7e — Lighter Interface Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the dashboard lighter. The sidebar has 6 entries, and the other pages become tabs. Empty side boxes go away. CLI lines go behind one "Advanced" fold. The Blocked banner touches the header. All 12 pages keep their content.

**Architecture:** `App` keeps one `view` state. It holds 13 page keys: the 12 old pages plus the new Settings › General. A `NAV` table puts the pages into 6 sidebar entries. An entry with more than one page shows a tab row under the header, in the Sessions filter style. Most layout fixes are CSS (`:has()`). One shared `<Advanced>` component wraps the CLI lines; it is the browser's own `<details>`. Four views get small changes.

**Tech Stack:** React 18, Vite, TypeScript (strict), vitest + Testing Library, Playwright e2e. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-14-phase7e-page-check.md` (option A, approved 2026-12-14). The design: `UAS Dashboard Design – UAS Dashboard v3 PC.html` in the main checkout.

## Status and how to run (read first)

Updated 2026-12-14, evening.

**Where to build:** `/Users/minhduc/UAS` (the main checkout), branch `feat/phase7e`. This plan file stays at `/Users/minhduc/UAS/.claude/worktrees/phase7d-spec/docs/superpowers/plans/2026-12-14-interface-lighter.md` (also on branch `worktree-phase7d-spec`). Read it by that full path.

**Qwen's first try is not used.** Before this plan existed, Qwen built the old direction in `UASplan.md`: sidebar groups (Project / System / Extend), Models tabs (Providers / Models / Routing), Org tabs, Project worktrees behind a toggle, Permissions "first 5 rules", 13 new text keys. That is option B, which the user did not pick. Every part conflicts with this plan, and the plan's "replace this with that" steps need the unchanged files. (The try passed typecheck and 109 unit tests; prettier failed on 2 files; e2e was not run.) Step 0 keeps it on its own branch and gives a clean start.

**Step 0 (the user runs it once, before Task 1):**

```bash
cd /Users/minhduc/UAS
git switch -c phase7e-qwen-try
git add -u dashboard
git commit -m "wip(dashboard): Phase 7e sidebar groups try (option B, not used)"
git switch feat/phase7e
git status --short
```

Expected: no `dashboard/` lines in `git status --short`. `feat/phase7e` is at `e2be1c0`, the base this plan was written against.

**One task per fresh session.** One task needs about 80k–110k tokens. A session that does more runs out. Prompt for each session (change `N`):

> Read only these parts of /Users/minhduc/UAS/.claude/worktrees/phase7d-spec/docs/superpowers/plans/2026-12-14-interface-lighter.md: "Status and how to run", "Global Constraints", "Changes from the approved report" and "Task N". Do Task N step by step in /Users/minhduc/UAS on branch feat/phase7e. Copy the plan's code exactly. Do not read all of dashboard/src/styles.css; use grep to find each block to replace. Do not commit. When the task's checks pass, tick the task in the Progress list below and print the task's commit block.

**Progress** (tick a task when its checks pass):

- [ ] Task 1: Shell — 6 sidebar entries, tab rows, Settings › General
- [ ] Task 2: Layout fixes
- [ ] Task 3: Blocked banner
- [ ] Task 4: The "Advanced" fold (the biggest task; if a session runs out, the next one starts at the first unticked step)
- [ ] Task 5: Agents task form
- [ ] Task 6: Session panel counts
- [ ] Task 7: Settings › Permissions and API
- [ ] Task 8: Changelog and the full check
- [ ] Claude reviews the branch; then the user opens the PR

## Global Constraints

- No new dependencies.
- Every new text key goes into all 17 files in `dashboard/src/i18n/locales/`. `i18n.test.tsx` checks that each file has all of English's keys. This plan adds exactly 4 keys: `nav.settings`, `nav.general`, `app.advanced`, `agentsView.newTask`.
- TypeScript is strict, with `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`.
- All 12 old pages keep their content. Nothing is deleted from the interface.
- No server code changes.
- Before Task 1: if `node_modules` is missing at the repo root, run `npm ci` there.
- Run commands from the repo root (`/Users/minhduc/UAS`). Unit tests: `npm run test -w dashboard -- <files>`. All unit tests: `npm run dashboard:test`. Types: `npm run typecheck -w dashboard`. Lint: `npm run lint`. Format: `npx prettier --write <files>`. Browser tests (builds first): `npm run dashboard:e2e`.
- Commits: the user commits and pushes. Do not commit or push on your own. At the end of each task, give the user one ready-to-paste block: `cd`, `git add <exact files>`, `git commit -m`, `git push`. Leave the `Co-Authored-By: Claude`, `Claude-Session` and "Generated with Claude Code" lines out of commit and PR text.

## Changes from the approved report (facts found while planning)

1. **Monitor goes to Project › Monitor, not into the session panel.** Runs started with `uas run` get a random trace id (`src/runtime/factory.ts:127`), so they never show as sessions. The panel would hide them. Monitor reads the project's `.uas/traces` folder, so it fits under Project. A second tab row on top of the Sessions filter row would also look like two filter rows. The session panel still gets Monitor's tool and risk counts (Task 6).
2. **Project keeps its session table.** Delete lives there. A finished task keeps its row in the task list for 10 minutes, so a session deleted from the session panel would still show. Moving Delete needs server work.
3. **Agents: no per-agent Tools and Permissions columns.** All agents share one policy, and the server has no per-agent tool list. Each row would repeat the same text. The one policy line above the table stays. "+ New task" opens the form below the table, not in a side panel.
4. **Blocked chip shows the call's kind: `⏸ BLOCKED · FILE`.** The server has no risk level for approvals. The kind (`file`, `command`, `network`) is real data.
5. **Settings tabs now: General · Permissions · Org · API.** Providers comes with Phase 7d Plan 2. General has only the language now; Phase 7d adds default model and spending limit. "Team" keeps its old label "Org", so no new text is needed in 17 languages.
6. **Models and Marketplace change less.** Models already groups models by provider; only the routing editor moves behind "Advanced". Marketplace already has Import and Publish as header links; only its CLI line moves.

## File map

| File | Change | Task |
|---|---|---|
| `dashboard/src/App.tsx` | 6 sidebar entries, tab rows, General page, picker only on sign-in; banner text | 1, 3 |
| `dashboard/src/views/GeneralView.tsx` | **new**: Settings › General (language) | 1 |
| `dashboard/src/i18n/locales/*.json` (17) | 4 new keys | 1 |
| `dashboard/src/styles.css` | tabs, Settings rule, `.page` clash, panels, tiles, empty headers, Advanced, API groups | 1, 2, 4, 7 |
| `dashboard/src/views/{Marketplace,Project,Org,Permissions}View.tsx` | `className="page"` → `"stack"` | 2 |
| `dashboard/src/components/Advanced.tsx` | **new**: the "Advanced" fold | 4 |
| `dashboard/src/views/{Agents,Marketplace,Permissions,Project,Memory,Monitor,Models}View.tsx` | CLI line or routing editor inside `<Advanced>` | 4 |
| `dashboard/src/views/AgentsView.tsx` | task form opens from "+ New task" or Start | 5 |
| `dashboard/src/views/SessionPanel.tsx` | tool and risk counts | 6 |
| `dashboard/src/views/PermissionsView.tsx` | "No limits set" as one line | 7 |
| `dashboard/src/views/ApiView.tsx` | routes grouped by area | 7 |
| Tests: `Shell.test.tsx`, `a11y.test.tsx`, `i18n/locales.test.tsx`, `views/AdvancedViews.test.tsx`, `views/Views.test.tsx`, `views/ApiView.test.tsx`, `components/Advanced.test.tsx` (**new**), `e2e/advanced.spec.ts`, `e2e/dashboard.spec.ts` | | all |
| `CHANGELOG.md` | Unreleased note | 8 |

---

### Task 1: Shell — 6 sidebar entries, tab rows, Settings › General

**Files:**
- Modify: `dashboard/src/i18n/locales/*.json` (all 17)
- Create: `dashboard/src/views/GeneralView.tsx`
- Modify: `dashboard/src/App.tsx`
- Modify: `dashboard/src/styles.css` (`.nav button[aria-current='page']` block near line 303; `.filters button[aria-pressed='true']` near line 1247)
- Test: `dashboard/src/Shell.test.tsx`, `dashboard/src/a11y.test.tsx`, `dashboard/src/i18n/locales.test.tsx`, `dashboard/e2e/advanced.spec.ts`

**Interfaces:**
- Produces: `ViewKey` gains `'general'`. `NAV: readonly NavEntry[]`, with `NavEntry = { label: MessageKey; tabs: readonly [ViewKey, ...ViewKey[]] }`. A tab row is `<div className="filters" role="group" aria-label={entry label}>` with buttons that carry `aria-current="page"`. Text keys `nav.settings`, `nav.general`, `app.advanced` (used in Task 4), `agentsView.newTask` (used in Task 5).
- Consumes: nothing new.

- [ ] **Step 1: Add the 4 new texts to all 17 language files**

Run from the repo root. The script puts each key after an anchor key, keeps the order, and writes the same format (2-space JSON and a final newline; all 17 files round-trip byte for byte).

```bash
node --input-type=module -e '
import { readFileSync, writeFileSync } from "node:fs";
const dir = "dashboard/src/i18n/locales";
// [new key, put after this key, text per language]
const ADD = [
  ["nav.settings", "nav.api", { en: "Settings", ar: "الإعدادات", de: "Einstellungen", es: "Ajustes", fr: "Paramètres", hi: "सेटिंग्स", id: "Pengaturan", it: "Impostazioni", ja: "設定", ko: "설정", pl: "Ustawienia", pt: "Configurações", ru: "Настройки", tr: "Ayarlar", uk: "Налаштування", vi: "Cài đặt", "zh-CN": "设置" }],
  ["nav.general", "nav.api", { en: "General", ar: "عام", de: "Allgemein", es: "General", fr: "Général", hi: "सामान्य", id: "Umum", it: "Generale", ja: "一般", ko: "일반", pl: "Ogólne", pt: "Geral", ru: "Общие", tr: "Genel", uk: "Загальні", vi: "Chung", "zh-CN": "常规" }],
  ["app.advanced", "app.blockedCount", { en: "Advanced", ar: "متقدم", de: "Erweitert", es: "Avanzado", fr: "Avancé", hi: "उन्नत", id: "Lanjutan", it: "Avanzate", ja: "詳細", ko: "고급", pl: "Zaawansowane", pt: "Avançado", ru: "Дополнительно", tr: "Gelişmiş", uk: "Додатково", vi: "Nâng cao", "zh-CN": "高级" }],
  ["agentsView.newTask", "agentsView.newAgent", { en: "+ New task", ar: "+ مهمة جديدة", de: "+ Neue Aufgabe", es: "+ Nueva tarea", fr: "+ Nouvelle tâche", hi: "+ नया कार्य", id: "+ Tugas baru", it: "+ Nuova attività", ja: "+ 新しいタスク", ko: "+ 새 작업", pl: "+ Nowe zadanie", pt: "+ Nova tarefa", ru: "+ Новая задача", tr: "+ Yeni görev", uk: "+ Нове завдання", vi: "+ Tác vụ mới", "zh-CN": "+ 新建任务" }],
];
for (const locale of Object.keys(ADD[0][2])) {
  const file = `${dir}/${locale}.json`;
  const out = {};
  for (const [k, v] of Object.entries(JSON.parse(readFileSync(file, "utf8")))) {
    out[k] = v;
    for (const [key, after, texts] of ADD) {
      if (after !== k) continue;
      if (texts[locale] === undefined) throw new Error(`${key}: no ${locale} text`);
      out[key] = texts[locale];
    }
  }
  for (const [key] of ADD) if (out[key] === undefined) throw new Error(`${locale}: ${key} not added`);
  writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
}
'
```

Check: `git diff --stat dashboard/src/i18n/locales` shows 17 files, 4 lines added in each.

- [ ] **Step 2: Write the failing tests**

In `dashboard/src/Shell.test.tsx`, replace the first test (`'sidebar has the 12 views; the header title follows the view; the clock runs'`) with these two tests:

```tsx
  it('sidebar has 6 entries; the header title follows the entry; the clock runs (Phase 7e)', async () => {
    server();
    render(<App />);
    await settle();
    const nav = screen.getByRole('navigation', { name: 'Primary' });
    expect(within(nav).getAllByRole('button').map((b) => b.textContent)).toEqual([
      'Status',
      'Agents',
      'Models',
      'Sessions',
      'Project',
      'Settings',
    ]);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Status');
    fireEvent.click(within(nav).getByRole('button', { name: 'Models' }));
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Models');
    expect(within(nav).getByRole('button', { name: 'Models' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByText(/^\d\d:\d\d:\d\d$/)).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Live');
    expect(screen.getByText('local-only')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'UAS' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Dark/ })).toBeInTheDocument();
  });

  it('an entry with more than one page shows tabs; Settings › General has the language picker (Phase 7e)', async () => {
    server();
    render(<App />);
    await settle();
    const nav = screen.getByRole('navigation', { name: 'Primary' });
    const names = (group: HTMLElement): Array<string | null> =>
      within(group).getAllByRole('button').map((b) => b.textContent);
    expect(screen.queryByRole('group', { name: 'Status' })).toBeNull(); // one page: no tab row

    fireEvent.click(within(nav).getByRole('button', { name: 'Agents' }));
    const agents = screen.getByRole('group', { name: 'Agents' });
    expect(names(agents)).toEqual(['Agents', 'Workflows', 'Marketplace']);
    expect(within(agents).getByRole('button', { name: 'Agents' })).toHaveAttribute('aria-current', 'page');
    fireEvent.click(within(agents).getByRole('button', { name: 'Workflows' }));
    expect(within(agents).getByRole('button', { name: 'Workflows' })).toHaveAttribute('aria-current', 'page');
    expect(within(nav).getByRole('button', { name: 'Agents' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Agents');

    fireEvent.click(within(nav).getByRole('button', { name: 'Project' }));
    expect(names(screen.getByRole('group', { name: 'Project' }))).toEqual(['Project', 'Memory', 'Monitor']);

    expect(screen.queryByRole('combobox', { name: 'Language' })).toBeNull();
    fireEvent.click(within(nav).getByRole('button', { name: 'Settings' }));
    expect(names(screen.getByRole('group', { name: 'Settings' }))).toEqual(['General', 'Permissions', 'Org', 'API']);
    expect(screen.getByRole('combobox', { name: 'Language' })).toBeInTheDocument();
  });
```

In `dashboard/src/a11y.test.tsx`, replace the test `'every control in every view has a name'` with:

```tsx
  it('every control on every page has a name (6 entries, their tabs)', async () => {
    bareServer();
    render(<App />);
    const entries = within(await screen.findByRole('navigation')).getAllByRole('button');
    expect(entries).toHaveLength(6);
    const problems: string[] = [];
    let pages = 0;
    for (const entry of entries) {
      fireEvent.click(entry);
      const label = entry.textContent ?? '';
      const tabs = screen.queryByRole('group', { name: label });
      for (const tab of tabs !== null ? within(tabs).getAllByRole('button') : [entry]) {
        fireEvent.click(tab);
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
        });
        problems.push(...unnamed().map((p) => `${label} › ${tab.textContent ?? ''}, ${p}`));
        pages += 1;
      }
    }
    expect(pages).toBe(13); // the 12 old pages + Settings › General
    expect(problems).toEqual([]);
  });
```

In `dashboard/src/i18n/locales.test.tsx`, add this helper under `renderApp()`:

```tsx
/** Phase 7e: the language picker is in Settings › General. */
function openSettings(): void {
  fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: en['nav.settings'] }));
}
```

Then, in both tests of `describe('CC-010: picker on the real menu')`, add `openSettings();` on the line after `await renderApp();`.

In `dashboard/e2e/advanced.spec.ts`, replace the `open` helper with:

```ts
/** Opens a sidebar entry, then one of its tabs when given (Phase 7e: 6 entries; the other pages are tabs). */
async function open(page: Page, entry: string, tab?: string): Promise<void> {
  await page.goto(`/#token=${E2E_KEY}`);
  await expect(page.getByRole('status').first()).toHaveText(/Live/);
  await page.getByRole('navigation').getByRole('button', { name: entry, exact: true }).click();
  if (tab !== undefined)
    await page.getByRole('group', { name: entry }).getByRole('button', { name: tab, exact: true }).click();
}
```

and change these calls in the same file:

```ts
await open(page, 'Workflows');   // becomes: await open(page, 'Agents', 'Workflows');
await open(page, 'Memory');      // becomes: await open(page, 'Project', 'Memory');
await open(page, 'Monitor');     // becomes: await open(page, 'Project', 'Monitor');
```

In the test `'project: worktrees state and two-step session delete; permissions load'`, replace:

```ts
  await page.getByRole('navigation').getByRole('button', { name: 'Permissions', exact: true }).click();
```

with:

```ts
  await page.getByRole('navigation').getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('group', { name: 'Settings' }).getByRole('button', { name: 'Permissions', exact: true }).click();
```

- [ ] **Step 3: Run the unit tests to see them fail**

Run: `npm run test -w dashboard -- src/Shell.test.tsx src/a11y.test.tsx src/i18n/locales.test.tsx`
Expected: FAIL. The sidebar has 12 buttons, not 6. There is no group named "Agents". There is no "Settings" button.

- [ ] **Step 4: Create `dashboard/src/views/GeneralView.tsx`**

```tsx
import { LanguagePicker, useT } from '../i18n';

/**
 * Settings › General (Phase 7e). The language picker, moved here from the
 * sidebar foot. Phase 7d adds the default model and the spending limit.
 */
export function GeneralView() {
  const t = useT();
  return (
    <section className="sec" aria-label={t('nav.general')}>
      <div className="sec-head">
        <h2 className="sec-title">{t('app.language')}</h2>
      </div>
      <div className="line">
        <LanguagePicker />
      </div>
    </section>
  );
}
```

- [ ] **Step 5: Change `dashboard/src/App.tsx`**

5a. Add the import under `import { ApiView } from './views/ApiView';`:

```tsx
import { GeneralView } from './views/GeneralView';
```

5b. Replace the `ViewKey` type and the `NAV` array (lines 28-55) with:

```tsx
type ViewKey =
  | 'status'
  | 'agents'
  | 'models'
  | 'sessions'
  | 'project'
  | 'workflows'
  | 'memory'
  | 'monitor'
  | 'permissions'
  | 'org'
  | 'marketplace'
  | 'api'
  | 'general';

interface NavEntry {
  readonly label: MessageKey;
  /** Its pages; the first opens on click. More than one shows a tab row under the header. */
  readonly tabs: readonly [ViewKey, ...ViewKey[]];
}

const STATUS_ENTRY: NavEntry = { label: 'nav.status', tabs: ['status'] };

/** Phase 7e: 6 sidebar entries (the design's 4, Project, Settings); the other pages are tabs. */
const NAV: readonly NavEntry[] = [
  STATUS_ENTRY,
  { label: 'nav.agents', tabs: ['agents', 'workflows', 'marketplace'] },
  { label: 'nav.models', tabs: ['models'] },
  { label: 'nav.sessions', tabs: ['sessions'] },
  { label: 'nav.project', tabs: ['project', 'memory', 'monitor'] },
  { label: 'nav.settings', tabs: ['general', 'permissions', 'org', 'api'] },
];

/** A tab's name: the page's old sidebar label (`nav.general` is new). */
const tabLabel = (key: ViewKey): MessageKey => `nav.${key}`;
```

`tabLabel` type-checks because the return type is a union of string literals, so TypeScript gives the template string the type `` `nav.${ViewKey}` `` and checks that all 13 keys exist.

5c. Replace the line

```tsx
  const title = NAV.find((n) => n.key === view)?.label ?? 'nav.status';
```

with:

```tsx
  const entry = NAV.find((n) => n.tabs.includes(view)) ?? STATUS_ENTRY;
```

5d. Replace the sidebar `<nav>` block (`{!signingIn && ( <nav className="nav" …> … </nav> )}`) with:

```tsx
        {!signingIn && (
          <nav className="nav" aria-label={t('nav.primary')}>
            {NAV.map((n) => (
              <button
                key={n.label}
                className={n.label === 'nav.settings' ? 'sep' : undefined}
                aria-current={n === entry ? 'page' : undefined}
                onClick={() => setView(n.tabs[0])}
              >
                {t(n.label)}
                {n.label === 'nav.sessions' && blocked > 0 && (
                  <>
                    <span className="count" aria-hidden="true">
                      {blocked}
                    </span>
                    <span className="sr-only"> {t('app.blockedCount', { count: blocked })}</span>
                  </>
                )}
              </button>
            ))}
          </nav>
        )}
```

5e. Replace the start of the `.tools` block in the sidebar foot:

```tsx
          <div className="tools">
            <LanguagePicker />
            {signedInWithSso && !signingIn && (
```

with:

```tsx
          <div className="tools">
            {/* The picker lives in Settings › General; the sign-in page has no Settings, so it keeps one here. */}
            {signingIn && <LanguagePicker />}
            {signedInWithSso && !signingIn && (
```

5f. Replace `{!signingIn && <h1>{t(title)}</h1>}` with:

```tsx
          {!signingIn && <h1>{t(entry.label)}</h1>}
```

5g. In `<main>`, replace:

```tsx
          {signingIn ? (
            <SignIn methods={signIn} />
          ) : (
            <div className={WITH_PANEL.has(view) ? 'view' : 'view single'}>
```

with:

```tsx
          {signingIn ? (
            <SignIn methods={signIn} />
          ) : (
            <>
              {entry.tabs.length > 1 && (
                <div className="filters" role="group" aria-label={t(entry.label)}>
                  {entry.tabs.map((k) => (
                    <button key={k} aria-current={view === k ? 'page' : undefined} onClick={() => setView(k)}>
                      {t(tabLabel(k))}
                    </button>
                  ))}
                </div>
              )}
              <div className={WITH_PANEL.has(view) ? 'view' : 'view single'}>
```

and replace the end of that block:

```tsx
              {view === 'api' && <ApiView connection={state} />}
            </div>
          )}
        </main>
```

with:

```tsx
              {view === 'api' && <ApiView connection={state} />}
              {view === 'general' && <GeneralView />}
              </div>
            </>
          )}
        </main>
```

5h. In the doc comment above `export function App()`, replace `Sidebar (logo, 12 views,` with `Sidebar (logo, 6 entries whose extra pages are tabs,`.

- [ ] **Step 6: Add the CSS**

In `dashboard/src/styles.css`, after the block

```css
[dir='rtl'] .nav button[aria-current='page'] {
  box-shadow: inset -2px 0 0 var(--accent);
}
```

add:

```css
/* Phase 7e: Settings sits under a rule, apart from the work pages. */
.nav button.sep {
  margin-top: 8px;
  border-top: 1px solid var(--border);
}
```

and replace

```css
.filters button[aria-pressed='true'] {
```

with

```css
.filters button[aria-pressed='true'],
.filters button[aria-current='page'] {
```

- [ ] **Step 7: Format and run the tests to see them pass**

Run: `npx prettier --write dashboard/src/App.tsx dashboard/src/views/GeneralView.tsx dashboard/src/Shell.test.tsx dashboard/src/a11y.test.tsx dashboard/src/i18n/locales.test.tsx dashboard/e2e/advanced.spec.ts`
Run: `npm run test -w dashboard -- src/Shell.test.tsx src/a11y.test.tsx src/i18n/locales.test.tsx`
Expected: PASS.
Run: `npm run dashboard:test && npm run typecheck -w dashboard && npm run lint`
Expected: all PASS.

- [ ] **Step 8: Run the browser tests**

Run: `npm run dashboard:e2e`
Expected: PASS (`advanced.spec.ts` now opens Workflows, Memory, Monitor and Permissions through their tabs).

- [ ] **Step 9: Commit (block for the user)**

```bash
cd /Users/minhduc/UAS
git add dashboard/src/App.tsx dashboard/src/views/GeneralView.tsx dashboard/src/styles.css dashboard/src/i18n/locales/ dashboard/src/Shell.test.tsx dashboard/src/a11y.test.tsx dashboard/src/i18n/locales.test.tsx dashboard/e2e/advanced.spec.ts
git commit -m "feat(dashboard): 6 sidebar entries, other pages as tabs; Settings > General (Phase 7e)"
git push -u origin feat/phase7e
```

---

### Task 2: Layout fixes — banner gap, empty side boxes, Status tiles, empty table headers

**Files:**
- Modify: `dashboard/src/styles.css`
- Modify: `dashboard/src/views/MarketplaceView.tsx`, `ProjectView.tsx`, `OrgView.tsx`, `PermissionsView.tsx` (class name only)
- Test: `dashboard/e2e/dashboard.spec.ts`, `dashboard/e2e/advanced.spec.ts`

**Interfaces:**
- Produces: CSS class `.stack` (a page body: its boxes in a column). Task 7 puts a `.line.empty` directly inside `.stack`.
- Consumes: nothing.

The root cause of the banner gap: `styles.css` has two `.page` rules. The second one (near line 1790, for 4 page bodies) adds `gap: 12px`. It also hits the shell's `.page` column (header, banner, main), so there is a 12 px gap above and below the banner.

- [ ] **Step 1: Write the failing browser tests**

In `dashboard/e2e/dashboard.spec.ts`, in the test `'approval gate: a task waits, shows why and impact, Approve lets it write'`, after the line `await expect(banner).toContainText('package.json');`, add:

```ts
  // Phase 7e: the banner touches the header, as in the design (no gap above it).
  const head = await page.locator('header.topbar').boundingBox();
  const box = await banner.boundingBox();
  expect(box?.y).toBeCloseTo((head?.y ?? 0) + (head?.height ?? 0), 0);
```

At the end of the same file, add:

```ts
test('below 1200 px the 4 Status tiles wrap to 2×2 (Phase 7e)', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.goto(`/#token=${E2E_KEY}`);
  const cells = page.getByRole('group', { name: 'Summary' }).locator('.cell');
  await expect(cells).toHaveCount(4);
  const first = await cells.nth(0).boundingBox();
  const third = await cells.nth(2).boundingBox();
  expect(third?.y ?? 0).toBeGreaterThan(first?.y ?? 0);
});
```

In `dashboard/e2e/advanced.spec.ts`, in the memory test, on the line after `await open(page, 'Project', 'Memory');`, add:

```ts
  // Phase 7e: no empty side box; the panel shows once a memory is picked.
  await expect(page.getByRole('complementary', { name: 'Memory detail' })).toBeHidden();
```

- [ ] **Step 2: Run them to see them fail**

Run: `npm run dashboard:e2e -- --grep "approval gate|2×2|memory"`
Expected: FAIL. The banner starts 12 px below the header. The tiles are on one row at 1100 px. The empty "Memory detail" panel is visible at the default 1280 px viewport.

- [ ] **Step 3: Rename the page-body class**

Run:

```bash
sed -i '' 's/className="page"/className="stack"/g' dashboard/src/views/MarketplaceView.tsx dashboard/src/views/ProjectView.tsx dashboard/src/views/OrgView.tsx dashboard/src/views/PermissionsView.tsx
grep -rn 'className="page"' dashboard/src
```

Expected: only `dashboard/src/App.tsx` is listed.

In `dashboard/src/styles.css`, replace:

```css
.page {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.page > .lead {
  max-width: 90ch;
}
```

with:

```css
/* A page body: its boxes in a column. Not `.page`: that is the shell's column,
   and a gap there put space around the Blocked banner (Phase 7e). */
.stack {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.stack > .lead {
  max-width: 90ch;
}
```

- [ ] **Step 4: Hide empty side panels at every width**

Replace:

```css
/* Below 1200px the panel covers the page, so it shows only when something is picked. */
@media (max-width: 1200px) {
  .panel:has(> .empty) {
    display: none;
  }
}
```

with:

```css
/* Phase 7e: the side panel shows only when something is picked; until then the list takes the full width. */
.panel:has(> .empty) {
  display: none;
}

.view:has(> .panel > .empty) {
  grid-template-columns: 1fr;
}
```

- [ ] **Step 5: Wrap the Status tiles below 1200 px**

After the `.strip { … }` block (it has `grid-template-columns: repeat(4, minmax(0, 1fr));`), add:

```css
/* Phase 7e: below 1200px the 4 tiles wrap to 2×2, so their text is not cut. */
@media (max-width: 1200px) {
  .strip {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .strip > .cell:nth-child(-n + 2) {
    border-bottom: 1px solid var(--border);
  }
}
```

- [ ] **Step 6: Hide the column header row of an empty list**

After the block

```css
.grid-table {
  overflow-x: auto;
}
```

add:

```css
/* Phase 7e: an empty list is one line; its column header row hides. */
.grid-table:has(> .line.empty) > .grow-head {
  display: none;
}
```

- [ ] **Step 7: Run the tests to see them pass**

Run: `npx prettier --write dashboard/src/styles.css dashboard/e2e/dashboard.spec.ts dashboard/e2e/advanced.spec.ts`
Run: `npm run dashboard:e2e`
Expected: PASS.
Run: `npm run dashboard:test && npm run lint`
Expected: PASS.

- [ ] **Step 8: Commit (block for the user)**

```bash
cd /Users/minhduc/UAS
git add dashboard/src/styles.css dashboard/src/views/MarketplaceView.tsx dashboard/src/views/ProjectView.tsx dashboard/src/views/OrgView.tsx dashboard/src/views/PermissionsView.tsx dashboard/e2e/dashboard.spec.ts dashboard/e2e/advanced.spec.ts
git commit -m "fix(dashboard): banner touches the header, no empty side boxes, tiles wrap below 1200px (Phase 7e)"
git push -u origin feat/phase7e
```

---

### Task 3: Blocked banner — the call's kind in the chip, the call in bold

**Files:**
- Modify: `dashboard/src/App.tsx` (the `.gate-banner` block)
- Test: `dashboard/src/Shell.test.tsx`

**Interfaces:**
- Consumes: `PendingApproval.kind` (`'file' | 'command' | 'network' | …`) and `PendingApproval.action?` from `dashboard/src/api/types.ts`.
- Produces: nothing new.

- [ ] **Step 1: Write the failing test**

In `dashboard/src/Shell.test.tsx`, in the test that renders the blocked task (it has `screen.getByRole('region', { name: 'Waiting for approval' })`), replace:

```tsx
    expect(banner).toHaveTextContent('⏸ BLOCKED');
    expect(banner).toHaveTextContent('file write');
```

with:

```tsx
    expect(within(banner).getByText('⏸ BLOCKED · FILE')).toBeInTheDocument();
    expect(within(banner).getByText('file write').tagName).toBe('B');
```

- [ ] **Step 2: Run it to see it fail**

Run: `npm run test -w dashboard -- src/Shell.test.tsx`
Expected: FAIL: no element with the text "⏸ BLOCKED · FILE".

- [ ] **Step 3: Change the banner in `dashboard/src/App.tsx`**

Replace:

```tsx
            <span className="gate-chip">{t('gate.blocked')}</span>
            <span className="gate-text" dir="ltr">
              {shortId(gateRow.key)}
              {'  '}
              {gate.kind} {gate.action ?? ''}
              {'  →  '}
              {gate.target}
            </span>
```

with:

```tsx
            {/* The server has no risk level, so the chip names the kind of call (file, command, network). */}
            <span className="gate-chip">
              {t('gate.blocked')} · {gate.kind.toUpperCase()}
            </span>
            <span className="gate-text" dir="ltr">
              {shortId(gateRow.key)}
              {'  '}
              <b>
                {gate.kind} {gate.action ?? ''}
              </b>
              {'  →  '}
              {gate.target}
            </span>
```

- [ ] **Step 4: Run the tests to see them pass**

Run: `npx prettier --write dashboard/src/App.tsx dashboard/src/Shell.test.tsx`
Run: `npm run test -w dashboard -- src/Shell.test.tsx`
Expected: PASS.
Run: `npm run dashboard:e2e -- --grep "approval gate"`
Expected: PASS (the e2e checks the text `file write`, which is still there).

- [ ] **Step 5: Commit (block for the user)**

```bash
cd /Users/minhduc/UAS
git add dashboard/src/App.tsx dashboard/src/Shell.test.tsx
git commit -m "feat(dashboard): Blocked banner names the kind of call, the call in bold (Phase 7e)"
git push -u origin feat/phase7e
```

---

### Task 4: The "Advanced" fold for CLI lines and the routing editor

**Files:**
- Create: `dashboard/src/components/Advanced.tsx`
- Create: `dashboard/src/components/Advanced.test.tsx`
- Modify: `dashboard/src/views/AgentsView.tsx`, `MarketplaceView.tsx`, `PermissionsView.tsx`, `ProjectView.tsx`, `MemoryView.tsx`, `MonitorView.tsx`, `ModelsView.tsx`
- Modify: `dashboard/src/styles.css` (append at the end)
- Test: `dashboard/src/views/AdvancedViews.test.tsx`, `dashboard/e2e/advanced.spec.ts`

**Interfaces:**
- Consumes: text key `app.advanced` (Task 1).
- Produces: `export function Advanced({ children }: { children: ReactNode })`. It renders `<details className="adv"><summary>Advanced</summary>{children}</details>`, closed by default.

Not wrapped: Org's `uas serve --server` line. It is the empty state's way out, so it stays visible. Not wrapped: the curl line in API › Try a call; it shows only after you pick a route.

- [ ] **Step 1: Write the failing tests**

Create `dashboard/src/components/Advanced.test.tsx`:

```tsx
import '@testing-library/jest-dom/vitest';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Advanced } from './Advanced';

describe('Advanced (Phase 7e)', () => {
  it('is closed by default and holds what it is given', () => {
    render(
      <Advanced>
        <p>uas run "task"</p>
      </Advanced>
    );
    const fold = screen.getByText('Advanced').closest('details');
    expect(fold).not.toHaveAttribute('open');
    expect(fold).toContainElement(screen.getByText('uas run "task"'));
  });
});
```

In `dashboard/src/views/AdvancedViews.test.tsx`, in the test `'Start on a row picks that agent for the task form; Run starts the task (CC-023)'`, after the line

```tsx
    expect(screen.getByText(/uas run "task" --agent reviewer/)).toBeInTheDocument();
```

add:

```tsx
    expect(screen.getByText(/uas run "task" --agent reviewer/).closest('details')).not.toHaveAttribute('open');
```

In `dashboard/e2e/advanced.spec.ts`, in the test `'models: Set active and Save routing write the config file and say to restart'`, on the line before `await page.getByLabel('Default model').fill('mock:e2e');`, add:

```ts
  await page.getByText('Advanced', { exact: true }).click(); // Phase 7e: the routing editor is folded away
```

- [ ] **Step 2: Run them to see them fail**

Run: `npm run test -w dashboard -- src/components/Advanced.test.tsx src/views/AdvancedViews.test.tsx`
Expected: FAIL. `./Advanced` does not exist, and the CLI line has no `<details>` around it.

- [ ] **Step 3: Create `dashboard/src/components/Advanced.tsx`**

```tsx
import type { ReactNode } from 'react';
import { useT } from '../i18n';

/**
 * Phase 7e: CLI lines and expert editors sit behind one closed "Advanced"
 * fold, so a page shows its main list first. The browser's own <details>:
 * no state, and keyboard and screen readers work as they are.
 */
export function Advanced({ children }: { children: ReactNode }) {
  const t = useT();
  return (
    <details className="adv">
      <summary>{t('app.advanced')}</summary>
      {children}
    </details>
  );
}
```

- [ ] **Step 4: Wrap the 6 CLI lines and the routing editor**

In each file below, add `import { Advanced } from '../components/Advanced';` after the other `../components/` imports (or after the last import when there is none), then make the change shown.

`dashboard/src/views/AgentsView.tsx`, replace:

```tsx
        <div className="sec-foot mono" dir="ltr">
          <span className="ok">$</span> uas run "task"{agent !== '' ? ` --agent ${agent}` : ''}
          {model !== '' ? ` --model ${model}` : ''}
        </div>
```

with:

```tsx
        <Advanced>
          <div className="sec-foot mono" dir="ltr">
            <span className="ok">$</span> uas run "task"{agent !== '' ? ` --agent ${agent}` : ''}
            {model !== '' ? ` --model ${model}` : ''}
          </div>
        </Advanced>
```

`dashboard/src/views/MarketplaceView.tsx`, replace:

```tsx
        <div className="sec-foot mono" dir="ltr">
          <span className="ok">$</span> uas capability install &lt;name&gt; &lt;folder&gt;
        </div>
```

with:

```tsx
        <Advanced>
          <div className="sec-foot mono" dir="ltr">
            <span className="ok">$</span> uas capability install &lt;name&gt; &lt;folder&gt;
          </div>
        </Advanced>
```

`dashboard/src/views/PermissionsView.tsx`, replace:

```tsx
        <div className="sec-foot mono" dir="ltr">
          <span className="ok">$</span> edit ~/.uas/policy.json
        </div>
```

with:

```tsx
        <Advanced>
          <div className="sec-foot mono" dir="ltr">
            <span className="ok">$</span> edit ~/.uas/policy.json
          </div>
        </Advanced>
```

`dashboard/src/views/ProjectView.tsx`, replace:

```tsx
        <div className="sec-foot mono" dir="ltr">
          <span className="ok">$</span> git worktree list
        </div>
```

with:

```tsx
        <Advanced>
          <div className="sec-foot mono" dir="ltr">
            <span className="ok">$</span> git worktree list
          </div>
        </Advanced>
```

`dashboard/src/views/MemoryView.tsx`, replace:

```tsx
        <div className="sec-foot mono" dir="ltr">
          <span className="ok">$</span> uas memory search "query"
        </div>
```

with:

```tsx
        <Advanced>
          <div className="sec-foot mono" dir="ltr">
            <span className="ok">$</span> uas memory search "query"
          </div>
        </Advanced>
```

`dashboard/src/views/MonitorView.tsx`, replace:

```tsx
        <div className="sec-foot mono" dir="ltr">
          <span className="ok">$</span> ls .uas/traces
        </div>
```

with:

```tsx
        <Advanced>
          <div className="sec-foot mono" dir="ltr">
            <span className="ok">$</span> ls .uas/traces
          </div>
        </Advanced>
```

`dashboard/src/views/ModelsView.tsx`, replace:

```tsx
      <RoutingCard models={models} info={routing} onSaved={loadRouting} />
```

with:

```tsx
      <Advanced>
        <RoutingCard models={models} info={routing} onSaved={loadRouting} />
      </Advanced>
```

- [ ] **Step 5: Add the CSS**

Append to the end of `dashboard/src/styles.css`:

```css
/* ---- Phase 7e: the "Advanced" fold (CLI lines, the routing editor) ---- */
.adv > summary {
  width: fit-content;
  padding: 6px 12px;
  color: var(--faint);
  font-size: 12px;
  cursor: pointer;
}

.adv > summary:hover,
.adv[open] > summary {
  color: var(--dim);
}

.sec > .adv {
  border-top: 1px solid var(--border);
}

.adv > .sec-foot {
  border-top: 0;
  padding-top: 0;
}
```

- [ ] **Step 6: Run the tests to see them pass**

Run: `npx prettier --write dashboard/src/components/Advanced.tsx dashboard/src/components/Advanced.test.tsx dashboard/src/views/*.tsx dashboard/src/styles.css dashboard/e2e/advanced.spec.ts`
Run: `npm run dashboard:test && npm run typecheck -w dashboard && npm run lint`
Expected: PASS.
Run: `npm run dashboard:e2e`
Expected: PASS.

- [ ] **Step 7: Commit (block for the user)**

```bash
cd /Users/minhduc/UAS
git add dashboard/src/components/Advanced.tsx dashboard/src/components/Advanced.test.tsx dashboard/src/views/AgentsView.tsx dashboard/src/views/MarketplaceView.tsx dashboard/src/views/PermissionsView.tsx dashboard/src/views/ProjectView.tsx dashboard/src/views/MemoryView.tsx dashboard/src/views/MonitorView.tsx dashboard/src/views/ModelsView.tsx dashboard/src/styles.css dashboard/src/views/AdvancedViews.test.tsx dashboard/e2e/advanced.spec.ts
git commit -m "feat(dashboard): CLI lines and the routing editor behind one Advanced fold (Phase 7e)"
git push -u origin feat/phase7e
```

---

### Task 5: Agents — the task form opens from "+ New task" or a row's Start

**Files:**
- Modify: `dashboard/src/views/AgentsView.tsx`
- Test: `dashboard/src/views/AdvancedViews.test.tsx`

**Interfaces:**
- Consumes: text key `agentsView.newTask` (Task 1); `<Advanced>` (Task 4, already in this section).
- Produces: nothing new. `AgentsView` props stay the same.

- [ ] **Step 1: Write the failing tests**

In `dashboard/src/views/AdvancedViews.test.tsx`, inside `describe('AgentsView (CC-004)', …)`, add:

```tsx
  it('the task form is closed until + New task (Phase 7e)', async () => {
    serve({ 'GET /api/v1/models': { models: [] }, 'GET /api/v1/agents': { agents: [] } });
    render(<AgentsView connection="connected" tasks={[]} onDone={vi.fn()} onGo={vi.fn()} />);
    await screen.findByText('No saved agents. An agent is a name + model + prompt you can reuse.');
    expect(screen.queryByLabelText('Task')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '+ New task' }));
    expect(screen.getByLabelText('Task')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '+ New task' })).toHaveAttribute('aria-expanded', 'true');
  });
```

In the test `'Start on a row picks that agent for the task form; Run starts the task (CC-023)'`, after the line

```tsx
    expect(screen.getByLabelText('Agent (optional)')).toHaveValue('reviewer');
```

add:

```tsx
    expect(screen.getByLabelText('Task')).toHaveFocus();
```

- [ ] **Step 2: Run them to see them fail**

Run: `npm run test -w dashboard -- src/views/AdvancedViews.test.tsx`
Expected: FAIL. The "Task" field shows before any click, and there is no "+ New task" button.

- [ ] **Step 3: Change `dashboard/src/views/AgentsView.tsx`**

3a. Add under `import { useEffect, useRef, useState } from 'react';`:

```tsx
import { flushSync } from 'react-dom';
```

3b. Under `const [starting, setStarting] = useState(false);`, add:

```tsx
  /** Phase 7e: the task form shows only when asked for ("+ New task" or a row's Start). */
  const [taskOpen, setTaskOpen] = useState(false);
```

3c. Replace `prepare`:

```tsx
  function prepare(id: string) {
    setAgent(id);
    taskInput.current?.focus();
  }
```

with:

```tsx
  function prepare(id: string) {
    // The form must be on the page before its field can take focus.
    flushSync(() => {
      setAgent(id);
      setTaskOpen(true);
    });
    taskInput.current?.focus();
  }
```

3d. After the closing `</p>` of the policy line (the `<p className="lead">` block), add the error line, so errors show when the form is closed too:

```tsx
      {error !== null && <p className="line error">{error}</p>}
```

and delete the old error line inside the "Start a task" section:

```tsx
        {error !== null && <p className="line error">{error}</p>}
```

3e. Replace the "Saved agents" header:

```tsx
        <div className="sec-head">
          <h2 className="sec-title">{t('agentsView.saved')}</h2>
          <button
            className="link-btn acc"
            {...locked}
            onClick={() => setEditing({ draft: { ...NEW_AGENT }, isNew: true })}
          >
            {t('agentsView.newAgent')}
          </button>
        </div>
```

with:

```tsx
        <div className="sec-head">
          <h2 className="sec-title">{t('agentsView.saved')}</h2>
          <div className="sec-tools">
            <button
              className="link-btn acc"
              {...locked}
              aria-expanded={taskOpen}
              onClick={() => setTaskOpen(!taskOpen)}
            >
              {t('agentsView.newTask')}
            </button>
            <button
              className="link-btn acc"
              {...locked}
              onClick={() => setEditing({ draft: { ...NEW_AGENT }, isNew: true })}
            >
              {t('agentsView.newAgent')}
            </button>
          </div>
        </div>
```

3f. Wrap the whole "Start a task" section (from the `<section className="sec">` whose title is `t('agentsView.startTitle')` to its `</section>`) in `{taskOpen && ( … )}`. Keep every line inside the section as it is after Task 4. Only the first and last lines below are new:

```tsx
      {taskOpen && (
        <section className="sec">
          …the section's lines, unchanged…
        </section>
      )}
```

3g. In the doc comment above `export function AgentsView`, replace `Start fills the task form below with that agent;` with `Start opens the task form below with that agent ("+ New task" opens it empty);`.

- [ ] **Step 4: Run the tests to see them pass**

Run: `npx prettier --write dashboard/src/views/AgentsView.tsx dashboard/src/views/AdvancedViews.test.tsx`
Run: `npm run test -w dashboard -- src/views/AdvancedViews.test.tsx`
Expected: PASS.
Run: `npm run dashboard:test && npm run typecheck -w dashboard && npm run lint && npm run dashboard:e2e -- --grep "agents"`
Expected: PASS (the e2e clicks "Start e2e-reviewer", which opens the form).

- [ ] **Step 5: Commit (block for the user)**

```bash
cd /Users/minhduc/UAS
git add dashboard/src/views/AgentsView.tsx dashboard/src/views/AdvancedViews.test.tsx
git commit -m "feat(dashboard): Agents task form opens from + New task or Start (Phase 7e)"
git push -u origin feat/phase7e
```

---

### Task 6: Session panel — Monitor's tool and risk counts

**Files:**
- Modify: `dashboard/src/views/SessionPanel.tsx`
- Test: `dashboard/src/views/Views.test.tsx`

**Interfaces:**
- Consumes: `TraceEvent.kind` (`'tool.call'`, `'risk'`, …) from `dashboard/src/api/types.ts`; existing text keys `monitorView.colTools` ("Tools") and `monitorView.colRisk` ("Risk").
- Produces: nothing new.

The counts go in their own `<span>`, so the existing test that reads the exact text `Events: 1` (`Views.test.tsx:336`) still passes.

- [ ] **Step 1: Write the failing test**

In `dashboard/src/views/Views.test.tsx`, inside `describe('Sessions (CC-022)', …)`, add:

```tsx
  it('the panel counts the trace’s tool calls and risk events (Phase 7e, from Monitor)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              events: [
                { seq: 1, ts: '2026-12-14T10:00:00Z', runId: 'task_1', kind: 'tool.call', data: { tool: 'read_file' } },
                { seq: 2, ts: '2026-12-14T10:00:01Z', runId: 'task_1', kind: 'tool.call', data: { tool: 'write_file' } },
                { seq: 3, ts: '2026-12-14T10:00:02Z', runId: 'task_1', kind: 'risk', data: { category: 'file' } },
              ],
            }),
            { status: 200 }
          )
      )
    );
    const row = sessionRows([], TASKS, [APPROVAL]).find((r) => r.key === 's-1')!;
    render(<SessionPanel row={row} approval={undefined} connection="connected" onClose={() => {}} onDone={() => {}} />);
    expect(await screen.findByText('Tools 2 · Risk 1')).toBeInTheDocument();
  });
```

- [ ] **Step 2: Run it to see it fail**

Run: `npm run test -w dashboard -- src/views/Views.test.tsx`
Expected: FAIL: no element with the text "Tools 2 · Risk 1".

- [ ] **Step 3: Change `dashboard/src/views/SessionPanel.tsx`**

3a. Under `const stoppable = …;`, add:

```tsx
  // Phase 7e: Monitor's per-run counts, from the trace this panel already reads.
  const tools = events.filter((e) => e.kind === 'tool.call').length;
  const risks = events.filter((e) => e.kind === 'risk').length;
```

3b. Replace:

```tsx
        <span className="mono faint">
          {taskId !== undefined ? t('panel.events', { count: events.length }) : (messages?.length ?? '')}
        </span>
      </div>
```

with:

```tsx
        <span className="mono faint">
          {taskId !== undefined ? t('panel.events', { count: events.length }) : (messages?.length ?? '')}
        </span>
        {taskId !== undefined && (
          <span className={risks > 0 ? 'mono err' : 'mono faint'}>
            {t('monitorView.colTools')} {tools} · {t('monitorView.colRisk')} {risks}
          </span>
        )}
      </div>
```

- [ ] **Step 4: Run the tests to see them pass**

Run: `npx prettier --write dashboard/src/views/SessionPanel.tsx dashboard/src/views/Views.test.tsx`
Run: `npm run test -w dashboard -- src/views/Views.test.tsx`
Expected: PASS.
Run: `npm run dashboard:test && npm run typecheck -w dashboard && npm run lint`
Expected: PASS.

- [ ] **Step 5: Commit (block for the user)**

```bash
cd /Users/minhduc/UAS
git add dashboard/src/views/SessionPanel.tsx dashboard/src/views/Views.test.tsx
git commit -m "feat(dashboard): session panel counts tool calls and risk events (Phase 7e)"
git push -u origin feat/phase7e
```

---

### Task 7: Settings › Permissions and API — lighter

**Files:**
- Modify: `dashboard/src/views/PermissionsView.tsx`
- Modify: `dashboard/src/views/ApiView.tsx`
- Modify: `dashboard/src/styles.css` (append at the end)
- Test: `dashboard/src/views/AdvancedViews.test.tsx`, `dashboard/src/views/ApiView.test.tsx`

**Interfaces:**
- Consumes: existing text keys `permissionsView.limitsTitle`, `permissionsView.noLimits`. `ApiRouteInfo` from `dashboard/src/api/types.ts`.
- Produces: nothing new.

- [ ] **Step 1: Write the failing tests**

In `dashboard/src/views/AdvancedViews.test.tsx`, inside `describe('PermissionsView', …)`, add:

```tsx
  it('no limits set: one line, no box (Phase 7e)', async () => {
    serve({
      'GET /api/v1/permissions': { layers: [], resourceLimits: {}, protectedConfigs: [], gatedOps: [], delegation: {} },
    });
    render(<PermissionsView />);
    expect(await screen.findByText('Resource limits: No limits set.')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Resource limits' })).toBeNull();
  });
```

In `dashboard/src/views/ApiView.test.tsx`, add this helper under `afterEach(() => vi.unstubAllGlobals());`:

```tsx
/** Opens a route group (Phase 7e: groups are closed until opened, or while filtering). */
async function openArea(area: string): Promise<void> {
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(`^${area}`) }));
}
```

Add this test inside `describe('CC-010: API explorer', …)`:

```tsx
  it('groups the routes by area, closed until opened or filtered (Phase 7e)', async () => {
    serve();
    render(<ApiView connection="connected" />);
    const memory = await screen.findByRole('button', { name: /^memory/ });
    expect(memory).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('button', { name: 'Try POST /api/v1/memory' })).toBeNull();
    fireEvent.click(memory);
    expect(memory).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'Try POST /api/v1/memory' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try GET /api/v1/sessions' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Filter by method, path or text'), { target: { value: 'sessions' } });
    expect(screen.getByRole('button', { name: 'Try GET /api/v1/sessions' })).toBeInTheDocument();
  });
```

Then open the groups in the 4 existing tests that click a route right after load:

- `'sends a call with the example body…'`: replace `fireEvent.click(await screen.findByRole('button', { name: 'Try POST /api/v1/memory' }));` with:

  ```tsx
      await openArea('memory');
      fireEvent.click(screen.getByRole('button', { name: 'Try POST /api/v1/memory' }));
  ```

- `'an error answer is shown, not thrown…'`: replace `fireEvent.click(await screen.findByRole('button', { name: 'Try GET /api/v1/memory/:id' }));` with:

  ```tsx
      await openArea('memory');
      fireEvent.click(screen.getByRole('button', { name: 'Try GET /api/v1/memory/:id' }));
  ```

- `'sends only to this server…'`: replace `fireEvent.click(await screen.findByRole('button', { name: 'Try GET /api/v1/sessions' }));` with:

  ```tsx
      await openArea('sessions');
      fireEvent.click(screen.getByRole('button', { name: 'Try GET /api/v1/sessions' }));
  ```

- `'a route the role may not call, and a lost connection, lock Send'`: replace `fireEvent.click(await screen.findByRole('button', { name: 'Try GET /api/v1/admin/audit' }));` with:

  ```tsx
      await openArea('admin');
      await openArea('sessions');
      fireEvent.click(screen.getByRole('button', { name: 'Try GET /api/v1/admin/audit' }));
  ```

  (This test later clicks "Try GET /api/v1/sessions", so both groups open here.)

- [ ] **Step 2: Run them to see them fail**

Run: `npm run test -w dashboard -- src/views/AdvancedViews.test.tsx src/views/ApiView.test.tsx`
Expected: FAIL. "Resource limits" is still a box. There is no "memory" group button.

- [ ] **Step 3: Permissions — one line when no limits are set**

In `dashboard/src/views/PermissionsView.tsx`, replace:

```tsx
      <section className="sec" aria-label={t('permissionsView.limitsTitle')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('permissionsView.limitsTitle')}</h2>
        </div>
        {limits.length === 0 ? (
          <p className="line empty">{t('permissionsView.noLimits')}</p>
        ) : (
          limits.map(([k, v]) => (
            <div className="grow kv-row" key={k}>
              <span className="mono dim">{k}</span>
              <span className="mono">{String(v)}</span>
            </div>
          ))
        )}
      </section>
```

with:

```tsx
      {limits.length === 0 ? (
        <p className="line empty">
          {t('permissionsView.limitsTitle')}: {t('permissionsView.noLimits')}
        </p>
      ) : (
        <section className="sec" aria-label={t('permissionsView.limitsTitle')}>
          <div className="sec-head">
            <h2 className="sec-title">{t('permissionsView.limitsTitle')}</h2>
          </div>
          {limits.map(([k, v]) => (
            <div className="grow kv-row" key={k}>
              <span className="mono dim">{k}</span>
              <span className="mono">{String(v)}</span>
            </div>
          ))}
        </section>
      )}
```

- [ ] **Step 4: API — routes grouped by area**

In `dashboard/src/views/ApiView.tsx`:

4a. Under `const [sending, setSending] = useState(false);`, add:

```tsx
  /** Phase 7e: route groups the user opened (all open while filtering). */
  const [openAreas, setOpenAreas] = useState<ReadonlySet<string>>(new Set());
  const toggleArea = (area: string): void =>
    setOpenAreas((old) => {
      const next = new Set(old);
      if (!next.delete(area)) next.add(area);
      return next;
    });
```

4b. Under `const isPicked = …;`, add:

```tsx
  /** The routes by area (`/api/v1/<area>/…`), in the server's order. */
  const areas = new Map<string, ApiRouteInfo[]>();
  for (const r of shown) {
    const area = r.path.split('/')[3] ?? '';
    areas.set(area, [...(areas.get(area) ?? []), r]);
  }
```

4c. Replace the route rows — from

```tsx
            {shown.map((r) => (
              <button
                key={`${r.method} ${r.path}`}
```

down to and including the matching

```tsx
              </button>
            ))}
```

— with:

```tsx
            {[...areas].map(([area, list]) => {
              const open = needle !== '' || openAreas.has(area);
              return (
                <div key={area}>
                  <button className="grow api-area" aria-expanded={open} onClick={() => toggleArea(area)}>
                    <span aria-hidden="true">{open ? '▾' : '▸'}</span>
                    <span className="mono">{area}</span>
                    <span className="count">{list.length}</span>
                  </button>
                  {open &&
                    list.map((r) => (
                      <button
                        key={`${r.method} ${r.path}`}
                        className={r.allowed ? 'grow route-row' : 'grow route-row off'}
                        aria-current={isPicked(r) ? 'true' : undefined}
                        aria-label={t('apiView.tryRoute', { route: `${r.method} ${r.path}` })}
                        onClick={() => pick(r)}
                      >
                        <span className={`method method-${r.method.toLowerCase()}`}>{r.method}</span>
                        <span className="mono ellipsis">
                          <bdi>{r.path}</bdi>
                        </span>
                        <span className="ellipsis" dir="auto">
                          {r.summary}
                        </span>
                        <span className="mono dim">{r.permission}</span>
                      </button>
                    ))}
                </div>
              );
            })}
```

4d. In the doc comment above `export function ApiView`, replace `every route of the native API as one list,` with `every route of the native API, grouped by area (Phase 7e: closed until opened, open while filtering),`.

- [ ] **Step 5: Add the CSS**

Append to the end of `dashboard/src/styles.css`:

```css
/* Phase 7e: API routes grouped by area; a group opens on click or while filtering. */
.api-area {
  grid-template-columns: 14px max-content 1fr;
  width: 100%;
  border: 0;
  background: none;
  color: var(--dim);
  font: inherit;
  text-align: start;
  cursor: pointer;
}

.api-area:hover {
  background: var(--bg-elev-2);
}
```

- [ ] **Step 6: Run the tests to see them pass**

Run: `npx prettier --write dashboard/src/views/PermissionsView.tsx dashboard/src/views/ApiView.tsx dashboard/src/styles.css dashboard/src/views/AdvancedViews.test.tsx dashboard/src/views/ApiView.test.tsx`
Run: `npm run test -w dashboard -- src/views/AdvancedViews.test.tsx src/views/ApiView.test.tsx`
Expected: PASS.
Run: `npm run dashboard:test && npm run typecheck -w dashboard && npm run lint && npm run dashboard:e2e`
Expected: PASS.

- [ ] **Step 7: Commit (block for the user)**

```bash
cd /Users/minhduc/UAS
git add dashboard/src/views/PermissionsView.tsx dashboard/src/views/ApiView.tsx dashboard/src/styles.css dashboard/src/views/AdvancedViews.test.tsx dashboard/src/views/ApiView.test.tsx
git commit -m "feat(dashboard): API routes grouped by area; no-limits as one line (Phase 7e)"
git push -u origin feat/phase7e
```

---

### Task 8: Changelog and the full check

**Files:**
- Create or modify: `CHANGELOG.md`

- [ ] **Step 1: Write the note**

Add to `CHANGELOG.md` under `## Unreleased`. If the file does not exist, create it with `# Changelog` as the first line, then `## Unreleased`. (The Phase 7d plan writes to the same heading; keep both notes.)

```markdown
### Dashboard: a lighter interface (Phase 7e)

- The sidebar has 6 entries: Status, Agents, Models, Sessions, Project, Settings. The other pages are tabs: Agents › Workflows, Marketplace; Project › Memory, Monitor; Settings › General, Permissions, Org, API.
- The language picker is in Settings › General (and on the sign-in page).
- The Blocked banner touches the header and names the kind of call, for example `⏸ BLOCKED · FILE`.
- A side panel shows only when you pick an item. Below 1200 px the 4 Status tiles wrap to 2×2.
- CLI lines and the routing editor sit behind a closed "Advanced" fold. On Agents, the task form opens from "+ New task" or a row's Start.
- The session panel counts the trace's tool calls and risk events. API routes are grouped by area. "No limits set" is one line.
```

- [ ] **Step 2: Run every check**

Run: `npm run typecheck -w dashboard && npm run lint && npm run format:check && npm run dashboard:test && npm run dashboard:e2e`
Expected: all PASS.

- [ ] **Step 3: Look at it**

Run `uas serve` and open the dashboard at 1400×900 and 1100×800, dark and light. Check against `UAS Dashboard Design – UAS Dashboard v3 PC.html`:
- 6 sidebar entries, Settings under a rule.
- No gap above or below the Blocked banner.
- Workflows, Memory, Monitor and API: the list uses the full width until you pick an item.
- No `$ …` lines until you open "Advanced" (Org in local mode still shows `uas serve --server`).

- [ ] **Step 4: Commit (block for the user)**

```bash
cd /Users/minhduc/UAS
git add CHANGELOG.md
git commit -m "docs: changelog for the lighter dashboard (Phase 7e)"
git push -u origin feat/phase7e
```

---

## Self-review

**Spec coverage (approved report, option A):**
- 6 sidebar entries with tabs: Task 1. Monitor's place changed (see "Changes from the approved report", item 1).
- Banner touches the header: Task 2 (root cause: the `.page` class clash). Banner text: Task 3 (kind instead of risk, item 4).
- Side panel only when an item is picked: Task 2.
- One full list per thing: Status already shows a short list with "All sessions →". Project keeps its session table (item 2).
- CLI lines behind "Advanced"; empty states keep theirs: Task 4.
- One-line empty states, no empty table headers: Task 2 (headers), Task 7 (limits).
- Status tiles 2×2 below 1200 px: Task 2.
- Per page: Agents (Task 5; item 3), Models (Task 4; item 6), Sessions panel counts (Task 6), Project (Tasks 2, 4), Memory (Tasks 1, 2, 4), Workflows (Tasks 1, 2), Marketplace (Tasks 1, 2, 4; item 6), Settings › General (Task 1; item 5), Permissions (Tasks 1, 4, 7), Org (Tasks 1, 2), API (Tasks 1, 7).
- Settings › Providers and General's default model and spending limit: Phase 7d Plan 2, by design.

**Names checked against the code (2026-12-14):** `ViewKey`, `NAV`, `WITH_PANEL`, `useWork`, `say`, `shortId` (App); `.filters`, `.nav`, `.strip`, `.cell`, `.grid-table`, `.grow-head`, `.line.empty`, `.panel > .empty`, `.sec-foot`, `.sec-tools` (styles.css); `prepare`, `taskInput`, `NEW_AGENT`, `locked` (AgentsView); `events`, `stoppable`, `panel.events` (SessionPanel); `shown`, `needle`, `isPicked`, `pick` (ApiView); `limits` (PermissionsView); `api.run(taskId)` returns `{ events }`; `usePoll` calls once at start, so the Task 6 test sees the counts at once; `E2E_ROOT` is wiped at e2e start; test helpers `serve`, `sent` (AdvancedViews.test), `serve`, `calls` (ApiView.test), `server`, `settle` (Shell.test), `bareServer`, `unnamed` (a11y.test), `TASKS`, `APPROVAL`, `OLD_SESSION` (Views.test).

**Tests that change on purpose:** Shell.test (12 → 6 entries; banner text), a11y.test (walks the tabs too), locales.test (opens Settings first), ApiView.test (opens groups), e2e `advanced.spec.ts` (tabs; Advanced on Models). `Views.test.tsx:336` (`Events: 1`) is kept by putting the counts in their own span.
