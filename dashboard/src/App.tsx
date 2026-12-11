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
import { footerMode } from './footerMode';

type ViewKey =
  'status' | 'agents' | 'models' | 'sessions' | 'project' | 'workflows' | 'memory' | 'monitor' | 'permissions' | 'org';

const NAV: Array<{ key: ViewKey; label: string }> = [
  { key: 'status', label: 'Status' },
  { key: 'agents', label: 'Agents' },
  { key: 'models', label: 'Models' },
  { key: 'sessions', label: 'Sessions' },
  { key: 'project', label: 'Project' },
  { key: 'workflows', label: 'Workflows' },
  { key: 'memory', label: 'Memory' },
  { key: 'monitor', label: 'Monitor' },
  { key: 'permissions', label: 'Permissions' },
  { key: 'org', label: 'Org' },
];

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
      <header className="header">
        <div className="brand">
          <span className="logo">UAS</span>
          <span className="tagline">Local · Secure · Cost-Smart</span>
        </div>
        {signIn.length === 0 && (
          <nav className="nav" aria-label="Primary">
            {NAV.map((n) => (
              <button key={n.key} aria-current={view === n.key ? 'page' : undefined} onClick={() => setView(n.key)}>
                {n.label}
              </button>
            ))}
          </nav>
        )}
        <div className="spacer" />
        <StatusPill state={state} />
        {signedInWithSso && signIn.length === 0 && (
          <button className="btn" onClick={signOut}>
            Sign out
          </button>
        )}
        <button
          className="icon-btn"
          onClick={toggle}
          aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
        >
          {theme === 'dark' ? '☀' : '☾'}
        </button>
      </header>

      {state === 'disconnected' && (
        <div className="banner" role="alert">
          <span>◌</span>
          <span>
            Connection lost. Showing data from{' '}
            <span className="mono">
              {lastOk !== null ? lastOk.toLocaleTimeString() : 'before the connection was lost'}
            </span>
            . Retrying.
          </span>
          <button className="btn" onClick={() => void refresh()}>
            Reconnect
          </button>
        </div>
      )}

      <main className="main">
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
          </div>
        )}
      </main>

      {/* Not before sign-in: the runtime mode is not known yet. */}
      {signIn.length === 0 && (
        <footer className="footer">
          <span className={`mode ${mode}`}>{mode}</span>
          <span>UAS native API (IP-004)</span>
          <div className="spacer" />
          <button className="btn" onClick={() => void refresh()}>
            Refresh
          </button>
        </footer>
      )}
    </div>
  );
}
