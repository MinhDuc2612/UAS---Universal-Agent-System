import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { PermissionsInfo } from '../api/types';
import { errText } from '../hooks/usePoll';
import { useT } from '../i18n';
import { Advanced } from '../components/Advanced';

/**
 * Permissions view (re-planned CC-025). Read-only: the policy layers every
 * tool call goes through (most restrictive wins) as one list of rules, then
 * what always needs approval, then resource limits. Edit `~/.uas/policy.json`
 * or `<project>/.uas/policy.json` to change them; a project file can only tighten.
 */
export function PermissionsView() {
  const [info, setInfo] = useState<PermissionsInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const t = useT();

  useEffect(() => {
    api
      .permissions()
      .then(setInfo)
      .catch((e: unknown) => setError(errText(e)));
  }, []);

  if (error !== null) return <p className="lead err">{error}</p>;
  if (info === null) return <p className="lead">{t('permissionsView.loading')}</p>;

  const limits = Object.entries(info.resourceLimits).filter(([, v]) => v !== undefined);

  return (
    <div className="stack">
      <section className="sec" aria-label={t('permissionsView.rulesTitle')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('permissionsView.rulesTitle')}</h2>
        </div>
        <div className="grid-table">
          <div className="grow rule-row grow-head" aria-hidden="true">
            <span>{t('permissionsView.colLayer')}</span>
            <span>{t('permissionsView.colRule')}</span>
            <span>{t('permissionsView.colEffect')}</span>
            <span>{t('permissionsView.colKind')}</span>
            <span>{t('permissionsView.colMatch')}</span>
            <span>{t('permissionsView.colActions')}</span>
          </div>
          {info.layers.flatMap((layer) =>
            layer.rules.map((r) => (
              <div className="grow rule-row" key={`${layer.name}/${r.name}`}>
                <span className="faint">{layer.name}</span>
                <span className="mono ellipsis">{r.name}</span>
                <span className={r.effect !== 'allow' ? 'err' : r.requiresApproval === true ? 'warn' : 'ok'}>
                  {r.effect}
                  {r.requiresApproval === true ? ` + ${t('permissionsView.approval')}` : ''}
                </span>
                <span className="dim">{r.kind}</span>
                <span className="mono ellipsis">
                  <bdi>{r.match ?? t('permissionsView.all')}</bdi>
                </span>
                <span className="dim">{r.actions?.join(', ') ?? t('permissionsView.all')}</span>
              </div>
            ))
          )}
        </div>
        <Advanced>
          <div className="sec-foot mono" dir="ltr">
            <span className="ok">$</span> edit ~/.uas/policy.json
          </div>
        </Advanced>
      </section>

      <section className="sec" aria-label={t('permissionsView.alwaysApproval')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('permissionsView.alwaysApproval')}</h2>
        </div>
        <div className="grow kv-row">
          <span className="dim">{t('permissionsView.protectedFiles')}</span>
          <span className="chips">
            {info.protectedConfigs.map((p) => (
              <span key={p} className="chip mono">
                {p}
              </span>
            ))}
          </span>
        </div>
        <div className="grow kv-row">
          <span className="dim">{t('permissionsView.gatedOps')}</span>
          <span className="chips">
            {info.gatedOps.map((g) => (
              <span key={g} className="chip mono">
                {g}
              </span>
            ))}
          </span>
        </div>
      </section>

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
    </div>
  );
}
