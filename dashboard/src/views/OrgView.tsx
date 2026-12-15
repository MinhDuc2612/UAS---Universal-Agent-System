import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';
import type { AuditEntry, CostReport, KillState, OrgPolicyBundle, OrgTeam, OrgUser, Role } from '../api/types';
import { errText } from '../hooks/usePoll';
import { useT } from '../i18n';

const ROLES: Role[] = ['viewer', 'service-account', 'developer', 'admin'];
const usd = (n: number): string => `$${n.toFixed(4)}`;
/** Audit outcomes that mean something was stopped or went wrong. */
const BAD = new Set(['denied', 'blocked', 'failed', 'breached', 'rejected']);

/**
 * Org view (CC-012, re-planned CC-025). Admin only. The kill switch is one bar
 * on top; then users + roles, teams, spending, org policy and the audit log,
 * each as a list with its add form under it. An org admin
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
  const [installing, setInstalling] = useState(false);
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
    <div className="stack">
      {error !== null && <p className="lead err">{error}</p>}
      {note !== null && (
        <p className="lead" role="status">
          {note}
        </p>
      )}

      <section className={kill?.engaged ? 'killbar on' : 'killbar'} aria-label={t('orgView.killSwitch')}>
        <h2 className="sec-title">{t('orgView.killSwitch')}</h2>
        {kill?.engaged ? (
          <>
            <strong className="err">■ {t('orgView.engaged')}</strong>
            <span className="dim">
              {t('orgView.engagedBy', { by: kill.by ?? '?', at: kill.at ?? '?' })}
              {kill.reason ? ` — ${kill.reason}` : ''}
            </span>
            <button
              className="btn push"
              onClick={() => void act(() => api.setKillSwitch(false), t('orgView.released'))}
            >
              {t('orgView.release')}
            </button>
          </>
        ) : (
          <>
            <span className="ok">● {t('orgView.off')}</span>
            <span className="dim">{t('orgView.runNormally')}</span>
            <input
              className="push"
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
      </section>

      <section className="sec" aria-label={t('orgView.users')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('orgView.users')}</h2>
          <span className="count">{users.length}</span>
        </div>
        <div className="grid-table">
          <div className="grow user-row grow-head" aria-hidden="true">
            <span>{t('orgView.colName')}</span>
            <span>{t('orgView.colRole')}</span>
            <span>{t('orgView.colStatus')}</span>
          </div>
          {users.map((u) => (
            <div className="grow user-row" key={u.id}>
              <span className="cell-main">
                <span className={u.disabled ? 'name faint' : 'name'}>{u.name}</span>
                <span className="sub">{u.kind}</span>
              </span>
              <span>
                <select
                  aria-label={t('orgView.roleOf', { name: u.name })}
                  value={u.role}
                  onChange={(e) => void act(() => api.updateUser(u.id, { role: e.target.value as Role }))}
                >
                  {ROLES.map((r) => (
                    <option key={r}>{r}</option>
                  ))}
                </select>
              </span>
              <span>
                <button
                  className="link-btn"
                  onClick={() => void act(() => api.updateUser(u.id, { disabled: !u.disabled }))}
                >
                  {u.disabled ? t('orgView.enable') : t('orgView.disable')}
                </button>
              </span>
            </div>
          ))}
        </div>
        <div className="form foot">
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
      </section>

      <section className="sec" aria-label={t('orgView.teams')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('orgView.teams')}</h2>
          <span className="count">{teams.length}</span>
        </div>
        {teams.length === 0 && <p className="line empty">{t('orgView.noTeams')}</p>}
        {teams.map((team) => (
          <div className="grow team-row" key={team.id}>
            <span className="name">{team.name}</span>
            <span className="chips">
              {team.members.map((m) => (
                <span key={m} className="chip">
                  {name(m)}{' '}
                  <button
                    className="link-btn"
                    aria-label={t('orgView.removeMember', { member: name(m), team: team.name })}
                    onClick={() => void act(() => api.setTeamMember(team.id, m, false))}
                  >
                    ×
                  </button>
                </span>
              ))}
            </span>
            <span>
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
            </span>
          </div>
        ))}
        <div className="form foot">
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
      </section>

      <section className="sec" aria-label={t('orgView.spending')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('orgView.spending')}</h2>
        </div>
        {costs !== null && (
          <>
            <div className="spend-sum">
              <span>
                <span className="k">{t('orgView.costUsed')}</span>
                <span className="v" dir="ltr">
                  {usd(costs.used.costUsd)}
                  {costs.limits.maxCostUsd !== undefined ? ` / ${usd(costs.limits.maxCostUsd)}` : ''}
                </span>
              </span>
              <span>
                <span className="k">{t('orgView.modelCalls')}</span>
                <span className="v" dir="ltr">
                  {costs.used.calls}
                  {costs.limits.maxCalls !== undefined ? ` / ${costs.limits.maxCalls}` : ''}
                </span>
              </span>
            </div>
            <div className="grid-table">
              <div className="grow spend-row grow-head" aria-hidden="true">
                <span>{t('orgView.colWho')}</span>
                <span>{t('orgView.colCalls')}</span>
                <span>{t('orgView.colCost')}</span>
              </div>
              {costs.users.map((r) => (
                <div className="grow spend-row" key={r.actor}>
                  <span>{r.name}</span>
                  <span className="mono dim">{r.calls}</span>
                  <span className="mono">{usd(r.costUsd)}</span>
                </div>
              ))}
              {costs.teams.map((r) => (
                <div className="grow spend-row" key={r.id}>
                  <span className="dim">{t('orgView.teamRow', { name: r.name })}</span>
                  <span className="mono dim">{r.calls}</span>
                  <span className="mono">{usd(r.costUsd)}</span>
                </div>
              ))}
            </div>
            <div className="sec-foot">{t('orgView.limitsNote')}</div>
          </>
        )}
      </section>

      <section className="sec" aria-label={t('orgView.policy')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('orgView.policy')}</h2>
          <button className="link-btn acc" aria-expanded={installing} onClick={() => setInstalling(!installing)}>
            + {t('orgView.installPolicy')}
          </button>
        </div>
        {installing && (
          <div className="editor" role="group" aria-label={t('orgView.installPolicy')}>
            <textarea
              className="mono"
              dir="ltr"
              rows={5}
              aria-label={t('orgView.bundleLabel')}
              placeholder={t('orgView.bundlePlaceholder')}
              value={bundle}
              onChange={(e) => setBundle(e.target.value)}
            />
            <div className="actions">
              <button
                className="btn primary push"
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
                    setInstalling(false);
                  }, t('orgView.policyInstalled'))
                }
              >
                {t('orgView.installPolicy')}
              </button>
            </div>
          </div>
        )}
        {policy === null ? (
          <p className="line empty">{t('orgView.noPolicy')}</p>
        ) : (
          <>
            <p className="line dim">
              {t('orgView.policyVersion', { version: policy.version, issued: policy.issuedAt })}
            </p>
            <pre className="out" dir="ltr">
              {JSON.stringify(policy.policy, null, 2)}
            </pre>
          </>
        )}
      </section>

      <section className="sec" aria-label={t('orgView.audit')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('orgView.audit')}</h2>
          <div className="sec-tools">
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
          </div>
        </div>
        <div className="grid-table">
          <div className="grow audit-row grow-head" aria-hidden="true">
            <span>{t('orgView.colTime')}</span>
            <span>{t('orgView.colActor')}</span>
            <span>{t('orgView.colAction')}</span>
            <span>{t('orgView.colTarget')}</span>
            <span>{t('orgView.colOutcome')}</span>
          </div>
          {audit.map((e) => (
            <div className="grow audit-row" key={e.seq}>
              <span className="mono faint">
                <bdi>{e.ts}</bdi>
              </span>
              <span className="ellipsis">{e.actor !== undefined ? name(e.actor) : ''}</span>
              <span className="mono ellipsis">{e.action}</span>
              <span className="mono dim ellipsis">{e.target ?? ''}</span>
              <span className={BAD.has(e.outcome ?? '') ? 'err' : 'dim'}>{e.outcome ?? ''}</span>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
