import { useEffect, useRef, useState } from 'react';
import { StatusPill } from './components/StatusPill';
import { useConnection } from './hooks/useConnection';
import { useWork } from './hooks/useWork';
import { approvalOf, providerLabel, sessionRows, shortId } from './components/status';
import { useTheme } from './hooks/useTheme';
import { api, signedInWithSso, UNAUTHORIZED, type SignInMethod } from './api/client';
import { SignIn } from './components/SignIn';
import type { UasId } from './api/types';
import { StatusView } from './views/StatusView';
import { AgentsView } from './views/AgentsView';
import { ModelsView } from './views/ModelsView';
import { SessionsView } from './views/SessionsView';
import { SessionPanel } from './views/SessionPanel';
import { ProjectView } from './views/ProjectView';
import { WorkflowsView } from './views/WorkflowsView';
import { MemoryView } from './views/MemoryView';
import { MonitorView } from './views/MonitorView';
import { PermissionsView } from './views/PermissionsView';
import { OrgView } from './views/OrgView';
import { MarketplaceView } from './views/MarketplaceView';
import { ApiView } from './views/ApiView';
import { GeneralView } from './views/GeneralView';
import { ProvidersView } from './views/ProvidersView';
import { footerMode, type FooterMode } from './footerMode';
import { LanguagePicker, useT, type MessageKey } from './i18n';
import logoDark from './assets/uas-logo-dark.png';
import logoLight from './assets/uas-logo-light.png';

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
  | 'general'
  | 'providers';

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
  { label: 'nav.settings', tabs: ['general', 'providers', 'permissions', 'org', 'api'] },
];

/** A tab's name: the page's old sidebar label (`nav.general` is new). */
const TAB_LABEL: Record<ViewKey, MessageKey> = {
  status: 'nav.status',
  agents: 'nav.agents',
  models: 'nav.models',
  sessions: 'nav.sessions',
  project: 'nav.project',
  workflows: 'nav.workflows',
  memory: 'nav.memory',
  monitor: 'nav.monitor',
  permissions: 'nav.permissions',
  org: 'nav.org',
  marketplace: 'nav.marketplace',
  api: 'nav.api',
  general: 'nav.general',
  providers: 'nav.providers',
};

const MODE: Record<FooterMode, MessageKey> = {
  'local-only': 'mode.local-only',
  hybrid: 'mode.hybrid',
  disconnected: 'mode.disconnected',
};

/** Views with their own list + side panel layout (the session panel is App's third column). */
const WITH_PANEL: ReadonlySet<ViewKey> = new Set(['models', 'workflows', 'memory', 'monitor', 'api']);

/** How long a toast stays (v3: 2.4 s). */
const TOAST_MS = 2400;

/** HH:MM:SS (24 h, local time), the v3 clock and stale-time format. */
function clockText(d: Date): string {
  return d.toTimeString().slice(0, 8);
}

/** Header clock: the time, once a second; — while the data is not live. Its own component, so only it re-renders. */
function Clock({ live }: { live: boolean }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (!live) return;
    setNow(new Date());
    const timer = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  return <div className="clock">{live ? clockText(now) : '—'}</div>;
}

/**
 * UAS Dashboard shell (CC-002, v3 design CC-020). Sidebar (logo, 6 entries whose extra pages are tabs,
 * runtime mode + host), header (view title, clock, theme, Live state), the
 * stale banner, the gate banner and the active view; the session side panel
 * (CC-022) is the third column on any view. The page dims and live actions
 * lock while the API is unreachable (v3 rule 2).
 */
export function App() {
  const [view, setView] = useState<ViewKey>('status');
  const { theme, toggle } = useTheme();
  const t = useT();
  const { state, refresh, lastOk } = useConnection();
  const [remote, setRemote] = useState<readonly UasId[]>([]);
  const [providerCount, setProviderCount] = useState(0);
  const [signIn, setSignIn] = useState<readonly SignInMethod[]>([]);

  // The server refuses this tab's key: offer its company sign-in, when it has one.
  useEffect(() => {
    let asked = false;
    const ask = (): void => {
      if (asked) return;
      asked = true;
      api
        .signInMethods()
        .then((r) => setSignIn(r.methods))
        .catch(() => (asked = false));
    };
    window.addEventListener(UNAUTHORIZED, ask);
    return () => window.removeEventListener(UNAUTHORIZED, ask);
  }, []);

  const signOut = (): void => {
    // After an error too (the login may have ended already): the reload shows the sign-in page.
    void api
      .signOut()
      .catch(() => {})
      .then(() => window.location.reload());
  };

  useEffect(() => {
    if (state !== 'connected') return;
    api
      .providers()
      .then((p) => {
        setRemote(p.remote);
        setProviderCount(p.providers.length);
      })
      .catch(() => {});
  }, [state]);

  const mode = footerMode(state, remote);
  const live = state === 'connected';
  const work = useWork(live);
  // The selected session: a row key, or the task id it had before its session was known.
  const [selected, setSelected] = useState<string | null>(null);
  const [toast, setToast] = useState('');
  const toastTimer = useRef<ReturnType<typeof setTimeout>>();

  const rows =
    work.sessions === null && work.tasks === null
      ? null
      : sessionRows(work.sessions ?? [], work.tasks ?? [], work.approvals);
  const selectedRow = rows?.find((r) => r.key === selected || r.taskId === selected);
  const blocked = rows?.filter((r) => r.state === 'blocked').length ?? 0;
  const gate = work.approvals[0];
  const gateRow = gate !== undefined ? rows?.find((r) => approvalOf(r, [gate]) !== undefined) : undefined;

  const say = (message: string): void => {
    setToast(message);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(''), TOAST_MS);
    work.refresh();
  };

  // Esc closes the session panel.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setSelected(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // While the API is unreachable, mark the document so the page dims, the
  // session side panel locks and live actions lock (v3 rule 2).
  useEffect(() => {
    document.body.classList.toggle('disconnected', !live);
  }, [live]);

  const signingIn = signIn.length > 0;
  const entry = NAV.find((n) => n.tabs.includes(view)) ?? STATUS_ENTRY;
  // The time goes in a mono span: split the translated sentence around it.
  const [lostBefore = '', lostAfter = ''] = t('app.connectionLost', { time: '\u0000' }).split('\u0000');

  return (
    <div className="app">
      <a className="skip-link" href="#main">
        {t('app.skipToMain')}
      </a>
      <div className="side">
        <div className="logo">
          <img src={theme === 'dark' ? logoDark : logoLight} alt="UAS" />
        </div>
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
        <div className="side-foot">
          {/* Not before sign-in: the runtime mode is not known yet. */}
          {!signingIn && (
            <div>
              <span className={mode === 'disconnected' ? 'glyph-off' : 'glyph-on'} aria-hidden="true">
                {mode === 'disconnected' ? '◌' : '●'}
              </span>{' '}
              {t(MODE[mode])}
              {mode === 'hybrid' && ` · ${t('mode.active', { providers: remote.map(providerLabel).join(', ') })}`}
            </div>
          )}
          <div className="host">{window.location.host}</div>
          <div className="tools">
            {/* The picker lives in Settings › General; the sign-in page has no Settings, so it keeps one here. */}
            {signingIn && <LanguagePicker />}
            {signedInWithSso && !signingIn && (
              <button className="btn" onClick={signOut}>
                {t('app.signOut')}
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="page">
        <header className="topbar">
          {!signingIn && <h1>{t(entry.label)}</h1>}
          <Clock live={live} />
          <button
            className="theme-btn"
            onClick={toggle}
            title={t(theme === 'dark' ? 'app.themeToLight' : 'app.themeToDark')}
          >
            <span aria-hidden="true">{theme === 'dark' ? '☾' : '☀'}</span>{' '}
            {t(theme === 'dark' ? 'app.themeDark' : 'app.themeLight')}
          </button>
          <StatusPill state={state} />
        </header>

        {state === 'disconnected' && (
          <div className="banner" role="alert">
            <span aria-hidden="true">◌</span>
            <span>
              {lostBefore}
              <span className="mono">{lastOk !== null ? clockText(lastOk) : t('app.connectionLostBefore')}</span>
              {lostAfter}
            </span>
            <button className="link" onClick={() => void refresh()}>
              {t('app.reconnect')}
            </button>
          </div>
        )}

        {!signingIn && state === 'connected' && providerCount === 0 && (
          <div className="banner" role="status">
            <span>{t('providersView.noProvider')}</span>
            <button className="link-btn acc" onClick={() => setView('providers')}>
              {t('providersView.openSettings')}
            </button>
          </div>
        )}

        {!signingIn && gate !== undefined && gateRow !== undefined && (
          <div className="gate-banner" role="region" aria-label={t('approvalsCard.aria')}>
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
            <button className="gate-open" onClick={() => setSelected(gateRow.key)}>
              {t('gate.review')}
            </button>
          </div>
        )}

        <main className="content" id="main" tabIndex={-1}>
          {signingIn ? (
            <SignIn methods={signIn} />
          ) : (
            <>
              {entry.tabs.length > 1 && (
                <div className="filters" role="group" aria-label={t(entry.label)}>
                  {entry.tabs.map((k) => (
                    <button key={k} aria-current={view === k ? 'page' : undefined} onClick={() => setView(k)}>
                      {t(TAB_LABEL[k])}
                    </button>
                  ))}
                </div>
              )}
              <div className={WITH_PANEL.has(view) ? 'view' : 'view single'}>
                {view === 'status' && (
                  <StatusView connection={state} tasks={work.tasks} onGo={setView} onOpen={setSelected} />
                )}
                {view === 'agents' && (
                  <AgentsView connection={state} tasks={work.tasks} onDone={say} onGo={() => setView('permissions')} />
                )}
                {view === 'models' && <ModelsView connection={state} onDone={say} />}
                {view === 'sessions' && (
                  <SessionsView rows={rows} live={live} selected={selectedRow?.key ?? null} onOpen={setSelected} />
                )}
                {view === 'project' && <ProjectView connection={state} />}
                {view === 'workflows' && <WorkflowsView connection={state} />}
                {view === 'memory' && <MemoryView connection={state} />}
                {view === 'monitor' && <MonitorView />}
                {view === 'permissions' && <PermissionsView />}
                {view === 'org' && <OrgView />}
                {view === 'marketplace' && <MarketplaceView connection={state} />}
                {view === 'api' && <ApiView connection={state} />}
                {view === 'general' && <GeneralView theme={theme} onToggleTheme={toggle} />}
                {view === 'providers' && <ProvidersView />}
              </div>
            </>
          )}
        </main>
      </div>

      {!signingIn && selectedRow !== undefined && (
        <SessionPanel
          row={selectedRow}
          approval={approvalOf(selectedRow, work.approvals)}
          connection={state}
          onClose={() => setSelected(null)}
          onDone={say}
        />
      )}

      {toast !== '' && (
        <div className="toast" role="status">
          {toast}
        </div>
      )}
    </div>
  );
}
