import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';
import type { AuditEntry, CostReport, KillState, OrgPolicyBundle, OrgTeam, OrgUser, Role } from '../api/types';
import { errText } from '../hooks/usePoll';

const ROLES: Role[] = ['viewer', 'service-account', 'developer', 'admin'];
const usd = (n: number): string => `$${n.toFixed(4)}`;

/**
 * Org view (CC-012). Admin only: users + roles, teams, org policy, audit
 * log, kill switch, and spending limits with a cost report. An org admin
 * sees and changes their own org only (the server enforces it).
 */
export function OrgView() {
  const [users, setUsers] = useState<OrgUser[]>([]);
  const [teams, setTeams] = useState<OrgTeam[]>([]);
  const [policy, setPolicy] = useState<OrgPolicyBundle | null>(null);
  const [kill, setKill] = useState<KillState | null>(null);
  const [costs, setCosts] = useState<CostReport | null>(null);
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [filter, setFilter] = useState({ actor: '', action: '' });
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [newUser, setNewUser] = useState({ name: '', role: 'developer' as Role });
  const [newTeam, setNewTeam] = useState('');
  const [bundle, setBundle] = useState('');
  const [reason, setReason] = useState('');

  const load = useCallback(async () => {
    try {
      const [u, t, k, c] = await Promise.all([api.users(), api.teams(), api.killSwitch(), api.costs()]);
      setUsers(u.users);
      setTeams(t.teams);
      setKill(k);
      setCosts(c);
      setPolicy(await api.orgPolicy().catch(() => null)); // 404 = none published yet
      setError(null);
    } catch (e) {
      setError(errText(e));
    }
  }, []);

  const loadAudit = useCallback(async () => {
    try {
      setAudit((await api.audit({ ...filter, limit: 100 })).entries);
    } catch (e) {
      setError(errText(e));
    }
  }, [filter]);

  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    void loadAudit();
  }, [loadAudit]);

  /** Run a change, show its error or note, then reload. */
  const act = async (fn: () => Promise<unknown>, done?: string): Promise<void> => {
    try {
      await fn();
      setNote(done ?? null);
      await load();
    } catch (e) {
      setError(errText(e));
    }
  };

  if (error !== null && users.length === 0) {
    return <p className="state error">{error.includes('403') ? 'Admins only.' : error}</p>;
  }
  const name = (id: string): string => users.find((u) => u.id === id)?.name ?? id;

  return (
    <div>
      {error !== null && <p className="state error">{error}</p>}
      {note !== null && <p className="state">{note}</p>}

      <div className="card">
        <h2>Kill switch</h2>
        {kill?.engaged ? (
          <p>
            <span className="badge err">ENGAGED</span> by {kill.by ?? '?'} at {kill.at ?? '?'}
            {kill.reason ? ` — ${kill.reason}` : ''}
          </p>
        ) : (
          <p>
            <span className="badge on">off</span> Agents run normally.
          </p>
        )}
        {kill?.engaged ? (
          <button className="btn" onClick={() => void act(() => api.setKillSwitch(false), 'Kill switch released.')}>
            Release
          </button>
        ) : (
          <>
            <input
              aria-label="Reason"
              placeholder="Reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
            <button
              className="btn danger"
              onClick={() =>
                void act(() => api.setKillSwitch(true, reason), 'Kill switch engaged: all agent runs stop.')
              }
            >
              Engage kill switch
            </button>
          </>
        )}
      </div>

      <div className="card">
        <h2>Users</h2>
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Kind</th>
              <th>Role</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id}>
                <td>{u.name}</td>
                <td>{u.kind}</td>
                <td>
                  <select
                    aria-label={`Role of ${u.name}`}
                    value={u.role}
                    onChange={(e) => void act(() => api.updateUser(u.id, { role: e.target.value as Role }))}
                  >
                    {ROLES.map((r) => (
                      <option key={r}>{r}</option>
                    ))}
                  </select>
                </td>
                <td>
                  <button
                    className="btn"
                    onClick={() => void act(() => api.updateUser(u.id, { disabled: !u.disabled }))}
                  >
                    {u.disabled ? 'Enable' : 'Disable'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <input
          aria-label="New user name"
          placeholder="Name"
          value={newUser.name}
          onChange={(e) => setNewUser({ ...newUser, name: e.target.value })}
        />
        <select
          aria-label="New user role"
          value={newUser.role}
          onChange={(e) => setNewUser({ ...newUser, role: e.target.value as Role })}
        >
          {ROLES.map((r) => (
            <option key={r}>{r}</option>
          ))}
        </select>
        <button
          className="btn"
          disabled={newUser.name.trim() === ''}
          onClick={() => void act(() => api.addUser(newUser.name.trim(), newUser.role), `Added ${newUser.name}.`)}
        >
          Add user
        </button>
      </div>

      <div className="card">
        <h2>Teams</h2>
        {teams.length === 0 && <p className="state">No teams.</p>}
        {teams.map((t) => (
          <div key={t.id}>
            <strong>{t.name}</strong>{' '}
            {t.members.map((m) => (
              <span key={m} className="badge">
                {name(m)}{' '}
                <button
                  className="btn"
                  aria-label={`Remove ${name(m)} from ${t.name}`}
                  onClick={() => void act(() => api.setTeamMember(t.id, m, false))}
                >
                  ×
                </button>
              </span>
            ))}
            <select
              aria-label={`Add member to ${t.name}`}
              value=""
              onChange={(e) => e.target.value && void act(() => api.setTeamMember(t.id, e.target.value, true))}
            >
              <option value="">+ member</option>
              {users
                .filter((u) => !t.members.includes(u.id))
                .map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                  </option>
                ))}
            </select>
          </div>
        ))}
        <input
          aria-label="New team name"
          placeholder="Team name"
          value={newTeam}
          onChange={(e) => setNewTeam(e.target.value)}
        />
        <button
          className="btn"
          disabled={newTeam.trim() === ''}
          onClick={() => void act(() => api.addTeam(newTeam.trim()), `Added team ${newTeam}.`)}
        >
          Add team
        </button>
      </div>

      <div className="card">
        <h2>Spending limits + costs</h2>
        {costs !== null && (
          <>
            <div className="grid">
              <div className="stat">
                <div className="label">Cost used</div>
                <div className="value">
                  {usd(costs.used.costUsd)}
                  {costs.limits.maxCostUsd !== undefined ? ` / ${usd(costs.limits.maxCostUsd)}` : ''}
                </div>
              </div>
              <div className="stat">
                <div className="label">Model calls</div>
                <div className="value">
                  {costs.used.calls}
                  {costs.limits.maxCalls !== undefined ? ` / ${costs.limits.maxCalls}` : ''}
                </div>
              </div>
            </div>
            <table className="table">
              <thead>
                <tr>
                  <th>User / team</th>
                  <th>Calls</th>
                  <th>Cost</th>
                </tr>
              </thead>
              <tbody>
                {costs.users.map((r) => (
                  <tr key={r.actor}>
                    <td>{r.name}</td>
                    <td>{r.calls}</td>
                    <td>{usd(r.costUsd)}</td>
                  </tr>
                ))}
                {costs.teams.map((r) => (
                  <tr key={r.id}>
                    <td>team {r.name}</td>
                    <td>{r.calls}</td>
                    <td>{usd(r.costUsd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="dim">Limits are `resourceLimits` in the org policy below.</p>
          </>
        )}
      </div>

      <div className="card">
        <h2>Org policy</h2>
        {policy === null ? (
          <p className="state">No org policy published.</p>
        ) : (
          <>
            <p>
              Version {policy.version}, issued {policy.issuedAt}
            </p>
            <pre className="mono">{JSON.stringify(policy.policy, null, 2)}</pre>
          </>
        )}
        <textarea
          aria-label="Signed policy bundle"
          placeholder="Paste a signed bundle (uas policy sign <policy.json>)"
          value={bundle}
          onChange={(e) => setBundle(e.target.value)}
        />
        <button
          className="btn"
          disabled={bundle.trim() === ''}
          onClick={() =>
            void act(async () => {
              let parsed: unknown;
              try {
                parsed = JSON.parse(bundle);
              } catch {
                throw new Error('The bundle is not valid JSON');
              }
              await api.installOrgPolicy(parsed);
              setBundle('');
            }, 'Org policy installed.')
          }
        >
          Install policy
        </button>
      </div>

      <div className="card">
        <h2>Audit log</h2>
        <input
          aria-label="Filter actor"
          placeholder="actor id"
          value={filter.actor}
          onChange={(e) => setFilter({ ...filter, actor: e.target.value })}
        />
        <input
          aria-label="Filter action"
          placeholder="action, e.g. policy.violation"
          value={filter.action}
          onChange={(e) => setFilter({ ...filter, action: e.target.value })}
        />
        <table className="table">
          <thead>
            <tr>
              <th>Time</th>
              <th>Actor</th>
              <th>Action</th>
              <th>Target</th>
              <th>Outcome</th>
            </tr>
          </thead>
          <tbody>
            {audit.map((e) => (
              <tr key={e.seq}>
                <td className="mono">{e.ts}</td>
                <td>{e.actor !== undefined ? name(e.actor) : ''}</td>
                <td className="mono">{e.action}</td>
                <td className="mono">{e.target ?? ''}</td>
                <td>{e.outcome ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
