import { Fragment, useState } from 'react';
import { api } from '../api/client';
import type { OllamaPullStatus, ProviderRow, SettingsInfo, SubscriptionStatus } from '../api/types';
import { errText, usePoll } from '../hooks/usePoll';
import { useT } from '../i18n';

function credential(row: ProviderRow, t: ReturnType<typeof useT>): string {
  if (row.credential === 'shell') return t('providersView.credentialShell');
  if (row.credential === 'envFile') return t('providersView.credentialEnvFile');
  if (row.credential === 'keychain') return t('providersView.credentialKeychain');
  if (row.credential === 'login') return t('providersView.signedIn');
  if (row.credential === 'not-needed') return t('providersView.noKeyNeeded');
  return t('providersView.noKey');
}

/** Company names are brands: the same in every language. */
const GROUP_NAMES: Readonly<Record<string, string>> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  google: 'Google',
  github: 'GitHub',
  openrouter: 'OpenRouter',
  ollama: 'Ollama',
};

/** Settings › Providers: explicit switches, keys, local downloads and official plan sign-in. */
export function ProvidersView() {
  const [info, setInfo] = useState<SettingsInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState('');
  const [keyFor, setKeyFor] = useState('');
  const [key, setKey] = useState('');
  const [keyResult, setKeyResult] = useState('');
  const [auth, setAuth] = useState<Readonly<Record<string, SubscriptionStatus>>>({});
  const [model, setModel] = useState('qwen3:8b');
  const [pull, setPull] = useState<OllamaPullStatus | null>(null);
  const t = useT();

  const refresh = (): void => {
    api
      .settings()
      .then(setInfo)
      .catch((e: unknown) => setError(errText(e)));
  };
  usePoll(refresh, 30_000);
  const pendingAuth = Object.values(auth).some((s) => s.state === 'pending');
  usePoll(
    () => {
      for (const [id, status] of Object.entries(auth)) {
        if (status.state !== 'pending') continue;
        api
          .planSignInStatus(id)
          .then((next) => {
            setAuth((old) => ({ ...old, [id]: next }));
            if (next.state === 'signed-in') refresh();
          })
          .catch((e: unknown) => setAuth((old) => ({ ...old, [id]: { state: 'error', error: errText(e) } })));
      }
    },
    1000,
    pendingAuth
  );
  usePoll(
    () => {
      if (model === '') return;
      api
        .ollamaPullStatus(model)
        .then(setPull)
        .catch(() => {});
    },
    1000,
    pull?.state === 'downloading'
  );

  async function toggle(row: ProviderRow): Promise<void> {
    setBusy(row.id);
    setError(null);
    try {
      await api.setProviderEnabled(row.id, !row.enabled);
      refresh();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy('');
    }
  }

  async function saveKey(row: ProviderRow): Promise<void> {
    setBusy(row.id);
    setKeyResult('');
    try {
      const result = await api.setProviderKey(row.id, key);
      setKeyResult(
        result.works ? t('providersView.keyWorks') : t('providersView.keyFailed', { error: result.error ?? '' })
      );
      setKey('');
      refresh();
    } catch (e) {
      setKeyResult(errText(e));
    } finally {
      setBusy('');
    }
  }

  async function signIn(row: ProviderRow): Promise<void> {
    setBusy(row.id);
    try {
      const status = await api.startPlanSignIn(row.id);
      setAuth((old) => ({ ...old, [row.id]: status }));
    } catch (e) {
      setAuth((old) => ({ ...old, [row.id]: { state: 'error', error: errText(e) } }));
    } finally {
      setBusy('');
    }
  }

  async function signOut(row: ProviderRow): Promise<void> {
    setBusy(row.id);
    try {
      const next = await api.signOutPlan(row.id);
      setAuth((old) => ({ ...old, [row.id]: next }));
      refresh();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy('');
    }
  }

  async function download(): Promise<void> {
    if (model.trim() === '') return;
    setBusy('pull');
    setError(null);
    try {
      setPull(await api.startOllamaPull(model.trim()));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy('');
    }
  }

  const percent =
    pull?.total !== undefined && pull.total > 0
      ? Math.min(100, Math.round((pull.received / pull.total) * 100))
      : undefined;
  return (
    <div className="status">
      <section className="sec" aria-label={t('providersView.downloadTitle')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('providersView.downloadTitle')}</h2>
        </div>
        <div className="form">
          <div className="field grow-field">
            <label htmlFor="ollama-model">{t('providersView.modelId')}</label>
            <input
              id="ollama-model"
              dir="ltr"
              value={model}
              onChange={(e) => {
                setModel(e.target.value);
                setPull(null);
              }}
            />
          </div>
          <button
            className="btn primary"
            disabled={busy === 'pull' || pull?.state === 'downloading'}
            onClick={() => void download()}
          >
            {pull?.state === 'downloading' ? t('providersView.downloading') : t('providersView.download')}
          </button>
        </div>
        {pull !== null && (
          <p className={pull.state === 'error' ? 'line error' : 'line small'}>
            {pull.state === 'done'
              ? t('providersView.downloadDone', { model })
              : pull.state === 'error'
                ? pull.error
                : t('providersView.pullProgress', { percent: percent === undefined ? '…' : `${percent}%` })}
          </p>
        )}
      </section>

      <section className="sec" aria-label={t('providersView.title')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('providersView.title')}</h2>
        </div>
        {error !== null && <p className="line error">{error}</p>}
        {info === null ? (
          <p className="line empty">{t('providersView.loading')}</p>
        ) : (
          info.providers.map((row, i) => {
            const status = auth[row.id];
            const signsIn = (row.way === 'plan' || row.way === 'key-sign-in') && !row.locked;
            const newGroup = i === 0 || info.providers[i - 1]?.group !== row.group;
            return (
              <Fragment key={row.id}>
                {newGroup && (
                  <h3 className="provider-group">{GROUP_NAMES[row.group] ?? t('providersView.groupCustom')}</h3>
                )}
                <div className="provider-setting">
                  <div className="provider-setting-main">
                    <b>{row.name}</b>
                    <span className="dim small">{credential(row, t)}</span>
                    {row.note !== undefined && <span className="faint small">{row.note}</span>}
                  </div>
                  <div className="provider-actions">
                    {row.kind !== 'plan' && row.keyEnv !== undefined && row.credential !== 'keychain' && (
                      <>
                        <button
                          className="link-btn"
                          onClick={() => {
                            setKeyFor(keyFor === row.id ? '' : row.id);
                            setKeyResult('');
                          }}
                        >
                          {t('providersView.setKey')}
                        </button>
                        {(row.credential === 'shell' || row.credential === 'envFile') && (
                          <button className="link-btn" onClick={() => void api.deleteProviderKey(row.id).then(refresh)}>
                            {t('providersView.removeKey')}
                          </button>
                        )}
                      </>
                    )}
                    {signsIn && row.credential === 'none' && (
                      <button
                        className="link-btn acc"
                        disabled={busy === row.id || status?.state === 'pending'}
                        onClick={() => void signIn(row)}
                      >
                        {status?.state === 'pending' ? t('providersView.pending') : t('providersView.signIn')}
                      </button>
                    )}
                    {(row.credential === 'login' || row.credential === 'keychain') && (
                      <button className="link-btn" disabled={busy === row.id} onClick={() => void signOut(row)}>
                        {t('providersView.signOut')}
                      </button>
                    )}
                    <button
                      className="row-btn"
                      role="switch"
                      aria-checked={row.enabled}
                      aria-label={`${row.enabled ? t('providersView.turnOff') : t('providersView.turnOn')} ${row.name}`}
                      disabled={busy === row.id || (row.kind === 'plan' && row.locked)}
                      onClick={() => void toggle(row)}
                    >
                      {row.enabled ? t('providersView.on') : t('providersView.off')}
                    </button>
                  </div>
                  {keyFor === row.id && (
                    <div className="provider-key-form">
                      <input
                        aria-label={t('providersView.keyFor', { name: row.name })}
                        type="password"
                        dir="ltr"
                        autoComplete="off"
                        value={key}
                        placeholder={row.keyEnv}
                        onChange={(e) => setKey(e.target.value)}
                      />
                      <button
                        className="btn"
                        disabled={key === '' || busy === row.id}
                        onClick={() => void saveKey(row)}
                      >
                        {t('providersView.saveKey')}
                      </button>
                    </div>
                  )}
                  {keyFor === row.id && keyResult !== '' && <p className="line small">{keyResult}</p>}
                  {status?.state === 'pending' && status.verificationUrl !== undefined && (
                    <p className="line small">
                      {status.userCode !== undefined && <strong className="mono">{status.userCode} · </strong>}
                      <a className="acc" href={status.verificationUrl} target="_blank" rel="noreferrer noopener">
                        {t('providersView.openSignIn')}
                      </a>
                    </p>
                  )}
                  {status?.state === 'signed-out' && status.note !== undefined && (
                    <p className="line small">{status.note}</p>
                  )}
                  {status?.state === 'error' && <p className="line error">{status.error}</p>}
                </div>
              </Fragment>
            );
          })
        )}
      </section>
    </div>
  );
}
