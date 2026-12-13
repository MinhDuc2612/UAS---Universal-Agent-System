import { useEffect, useState } from 'react';
import { StatusPill } from './components/StatusPill';
import { useConnection } from './hooks/useConnection';
import { useTheme } from './hooks/useTheme';
import { api, signedInWithSso, UNAUTHORIZED, type SignInMethod } from './api/client';
import { SignIn } from './components/SignIn';
import type { UasId } from './api/types';
import { StatusView } from './views/StatusView';
import { AgentsView } from './views/AgentsView';
import { ModelsView } from './views/ModelsView';
import { SessionsView } from './views/SessionsView';
import { ProjectView } from './views/ProjectView';
import { WorkflowsView } from './views/WorkflowsView';
import { MemoryView } from './views/MemoryView';
import { MonitorView } from './views/MonitorView';
import { PermissionsView } from './views/PermissionsView';
import { OrgView } from './views/OrgView';
import { MarketplaceView } from './views/MarketplaceView';
import { ApiView } from './views/ApiView';
import { footerMode, type FooterMode } from './footerMode';
import { LanguagePicker, useT, type MessageKey } from './i18n';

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
  | 'api';

const NAV: Array<{ key: ViewKey; label: MessageKey }> = [
  { key: 'status', label: 'nav.status' },
  { key: 'agents', label: 'nav.agents' },
  { key: 'models', label: 'nav.models' },
  { key: 'sessions', label: 'nav.sessions' },
  { key: 'project', label: 'nav.project' },
  { key: 'workflows', label: 'nav.workflows' },
  { key: 'memory', label: 'nav.memory' },
  { key: 'monitor', label: 'nav.monitor' },
  { key: 'permissions', label: 'nav.permissions' },
  { key: 'org', label: 'nav.org' },
  { key: 'marketplace', label: 'nav.marketplace' },
  { key: 'api', label: 'nav.api' },
];

const MODE: Record<FooterMode, MessageKey> = {
  'local-only': 'mode.local-only',
  hybrid: 'mode.hybrid',
  disconnected: 'mode.disconnected',
};

/** Views that use the list + side panel layout. */
const WITH_PANEL: ReadonlySet<ViewKey> = new Set(['sessions', 'workflows', 'memory', 'monitor']);

/**
 * UAS Dashboard shell (CC-002, M10). Header (brand + nav + theme + connection
 * pill), the active core view, and a footer showing the runtime mode
 * (local-only / hybrid / disconnected — v3 rule 8). The side panel is dimmed
 * while the API is unreachable (v3 rule 2).
 */
export function App() {
  const [view, setView] = useState<ViewKey>('status');
  const { theme, toggle } = useTheme();
  const t = useT();
  const { state, refresh, lastOk } = useConnection();
  const [remote, setRemote] = useState<readonly UasId[]>([]);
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
      .then((p) => setRemote(p.remote))
      .catch(() => {});
  }, [state]);

  const mode = footerMode(state, remote);

  // While the API is unreachable, mark the document so the session side panel
  // dims and live actions lock (v3 rule 2).
  useEffect(() => {
    document.body.classList.toggle('disconnected', state !== 'connected');
  }, [state]);

  return (
    <div className="app">
      <a className="skip-link" href="#main">
        {t('app.skipToMain')}
      </a>
      <header className="header">
        <div className="brand">
          <span className="logo">UAS</span>
          <span className="tagline">{t('app.tagline')}</span>
        </div>
        {signIn.length === 0 && (
          <nav className="nav" aria-label={t('nav.primary')}>
            {NAV.map((n) => (
              <button key={n.key} aria-current={view === n.key ? 'page' : undefined} onClick={() => setView(n.key)}>
                {t(n.label)}
              </button>
            ))}
          </nav>
        )}
        <div className="spacer" />
        <StatusPill state={state} />
        {signedInWithSso && signIn.length === 0 && (
          <button className="btn" onClick={signOut}>
            {t('app.signOut')}
          </button>
        )}
        <LanguagePicker />
        <button
          className="icon-btn"
          onClick={toggle}
          aria-label={t(theme === 'dark' ? 'app.themeToLight' : 'app.themeToDark')}
        >
          {theme === 'dark' ? '☀' : '☾'}
        </button>
      </header>

      {state === 'disconnected' && (
        <div className="banner" role="alert">
          <span>◌</span>
          <span>
            {t('app.connectionLost', {
              time: lastOk !== null ? lastOk.toLocaleTimeString() : t('app.connectionLostBefore'),
            })}
          </span>
          <button className="btn" onClick={() => void refresh()}>
            {t('app.reconnect')}
          </button>
        </div>
      )}

      <main className="main" id="main" tabIndex={-1}>
        {signIn.length > 0 ? (
          <SignIn methods={signIn} />
        ) : (
          <div className={WITH_PANEL.has(view) ? 'view' : 'view single'}>
            {view === 'status' && <StatusView connection={state} />}
            {view === 'agents' && <AgentsView connection={state} />}
            {view === 'models' && <ModelsView />}
            {view === 'sessions' && <SessionsView />}
            {view === 'project' && <ProjectView connection={state} />}
            {view === 'workflows' && <WorkflowsView connection={state} />}
            {view === 'memory' && <MemoryView connection={state} />}
            {view === 'monitor' && <MonitorView />}
            {view === 'permissions' && <PermissionsView />}
            {view === 'org' && <OrgView />}
            {view === 'marketplace' && <MarketplaceView connection={state} />}
            {view === 'api' && <ApiView connection={state} />}
          </div>
        )}
      </main>

      {/* Not before sign-in: the runtime mode is not known yet. */}
      {signIn.length === 0 && (
        <footer className="footer">
          <span className={`mode ${mode}`}>{t(MODE[mode])}</span>
          <span>{t('app.footerApi')}</span>
          <div className="spacer" />
          <button className="btn" onClick={() => void refresh()}>
            {t('app.refresh')}
          </button>
        </footer>
      )}
    </div>
  );
}
