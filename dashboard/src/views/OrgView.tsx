import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';
import type { AuditEntry, CostReport, KillState, OrgPolicyBundle, OrgTeam, OrgUser, Role } from '../api/types';
import { errText } from '../hooks/usePoll';
import { useT } from '../i18n';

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
  const t = useT();

  const load = useCallback(async () => {
    try {
      const [u, tm, k, c] = await Promise.all([api.users(), api.teams(), api.killSwitch(), api.costs()]);
      setUsers(u.users);
      setTeams(tm.teams);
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
    // Local mode has no users (404); a non-admin may not see them (403). Say why, in a v3 section.
    const serverOnly = error.includes(' 404 ');
    return (
      <section className="sec">
        <div className="sec-head">
          <h2 className="sec-title">{t('orgView.users')}</h2>
        </div>
        <p className={serverOnly || error.includes('403') ? 'line empty' : 'line error'}>
          {serverOnly ? t('orgView.serverOnly') : error.includes('403') ? t('orgView.adminsOnly') : error}
        </p>
        {serverOnly && (
          <div className="sec-foot mono" dir="ltr">
            <span className="ok">$</span> uas serve --server
          </div>
        )}
      </section>
    );
  }
  const name = (id: string): string => users.find((u) => u.id === id)?.name ?? id;

  return (
    <div>
      {error !== null && <p className="state error">{error}</p>}
      {note !== null && <p className="state">{note}</p>}

      <div className="card">
        <h2>{t('orgView.killSwitch')}</h2>
        {kill?.engaged ? (
          <p>
            <span className="badge err">{t('orgView.engaged')}</span>{' '}
            {t('orgView.engagedBy', { by: kill.by ?? '?', at: kill.at ?? '?' })}
            {kill.reason ? ` — ${kill.reason}` : ''}
          </p>
        ) : (
          <p>
            <span className="badge on">{t('orgView.off')}</span> {t('orgView.runNormally')}
          </p>
        )}
        {kill?.engaged ? (
          <button className="btn" onClick={() => void act(() => api.setKillSwitch(false), t('orgView.released'))}>
            {t('orgView.release')}
          </button>
        ) : (
          <>
            <input
              aria-label={t('orgView.reason')}
              placeholder={t('orgView.reason')}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
            <button
              className="btn danger"
              onClick={() => void act(() => api.setKillSwitch(true, reason), t('orgView.engagedNote'))}
            >
              {t('orgView.engage')}
            </button>
          </>
        )}
      </div>

      <div className="card">
        <h2>{t('orgView.users')}</h2>
        <table className="table">
          <thead>
            <tr>
              <th>{t('orgView.colName')}</th>
              <th>{t('orgView.colKind')}</th>
              <th>{t('orgView.colRole')}</th>
              <th>{t('orgView.colStatus')}</th>
            </tr>
          </thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id}>
                <td>{u.name}</td>
                <td>{u.kind}</td>
                <td>
                  <select
                    aria-label={t('orgView.roleOf', { name: u.name })}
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
                    {u.disabled ? t('orgView.enable') : t('orgView.disable')}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <input
          aria-label={t('orgView.newUserName')}
          placeholder={t('orgView.namePlaceholder')}
          value={newUser.name}
          onChange={(e) => setNewUser({ ...newUser, name: e.target.value })}
        />
        <select
          aria-label={t('orgView.newUserRole')}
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
          onClick={() =>
            void act(
              () => api.addUser(newUser.name.trim(), newUser.role),
              t('orgView.addedUser', { name: newUser.name })
            )
          }
        >
          {t('orgView.addUser')}
        </button>
      </div>

      <div className="card">
        <h2>{t('orgView.teams')}</h2>
        {teams.length === 0 && <p className="state">{t('orgView.noTeams')}</p>}
        {teams.map((team) => (
          <div key={team.id}>
            <strong>{team.name}</strong>{' '}
            {team.members.map((m) => (
              <span key={m} className="badge">
                {name(m)}{' '}
                <button
                  className="btn"
                  aria-label={t('orgView.removeMember', { member: name(m), team: team.name })}
                  onClick={() => void act(() => api.setTeamMember(team.id, m, false))}
                >
                  ×
                </button>
              </span>
            ))}
            <select
              aria-label={t('orgView.addMember', { team: team.name })}
              value=""
              onChange={(e) => e.target.value && void act(() => api.setTeamMember(team.id, e.target.value, true))}
            >
              <option value="">{t('orgView.memberOption')}</option>
              {users
                .filter((u) => !team.members.includes(u.id))
                .map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                  </option>
                ))}
            </select>
          </div>
        ))}
        <input
          aria-label={t('orgView.newTeamName')}
          placeholder={t('orgView.teamPlaceholder')}
          value={newTeam}
          onChange={(e) => setNewTeam(e.target.value)}
        />
        <button
          className="btn"
          disabled={newTeam.trim() === ''}
          onClick={() => void act(() => api.addTeam(newTeam.trim()), t('orgView.addedTeam', { name: newTeam }))}
        >
          {t('orgView.addTeam')}
        </button>
      </div>

      <div className="card">
        <h2>{t('orgView.spending')}</h2>
        {costs !== null && (
          <>
            <div className="grid">
              <div className="stat">
                <div className="label">{t('orgView.costUsed')}</div>
                <div className="value">
                  {usd(costs.used.costUsd)}
                  {costs.limits.maxCostUsd !== undefined ? ` / ${usd(costs.limits.maxCostUsd)}` : ''}
                </div>
              </div>
              <div className="stat">
                <div className="label">{t('orgView.modelCalls')}</div>
                <div className="value">
                  {costs.used.calls}
                  {costs.limits.maxCalls !== undefined ? ` / ${costs.limits.maxCalls}` : ''}
                </div>
              </div>
            </div>
            <table className="table">
              <thead>
                <tr>
                  <th>{t('orgView.colWho')}</th>
                  <th>{t('orgView.colCalls')}</th>
                  <th>{t('orgView.colCost')}</th>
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
                    <td>{t('orgView.teamRow', { name: r.name })}</td>
                    <td>{r.calls}</td>
                    <td>{usd(r.costUsd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="dim">{t('orgView.limitsNote')}</p>
          </>
        )}
      </div>

      <div className="card">
        <h2>{t('orgView.policy')}</h2>
        {policy === null ? (
          <p className="state">{t('orgView.noPolicy')}</p>
        ) : (
          <>
            <p>{t('orgView.policyVersion', { version: policy.version, issued: policy.issuedAt })}</p>
            <pre className="mono">{JSON.stringify(policy.policy, null, 2)}</pre>
          </>
        )}
        <textarea
          aria-label={t('orgView.bundleLabel')}
          placeholder={t('orgView.bundlePlaceholder')}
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
                throw new Error(t('orgView.bundleInvalid'));
              }
              await api.installOrgPolicy(parsed);
              setBundle('');
            }, t('orgView.policyInstalled'))
          }
        >
          {t('orgView.installPolicy')}
        </button>
      </div>

      <div className="card">
        <h2>{t('orgView.audit')}</h2>
        <input
          aria-label={t('orgView.filterActor')}
          placeholder={t('orgView.actorPlaceholder')}
          value={filter.actor}
          onChange={(e) => setFilter({ ...filter, actor: e.target.value })}
        />
        <input
          aria-label={t('orgView.filterAction')}
          placeholder={t('orgView.actionPlaceholder')}
          value={filter.action}
          onChange={(e) => setFilter({ ...filter, action: e.target.value })}
        />
        <table className="table">
          <thead>
            <tr>
              <th>{t('orgView.colTime')}</th>
              <th>{t('orgView.colActor')}</th>
              <th>{t('orgView.colAction')}</th>
              <th>{t('orgView.colTarget')}</th>
              <th>{t('orgView.colOutcome')}</th>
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
