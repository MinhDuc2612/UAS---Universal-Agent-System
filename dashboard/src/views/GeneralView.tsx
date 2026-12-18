import { useState } from 'react';
import { api } from '../api/client';
import type { ModelInfo, SettingsInfo } from '../api/types';
import { usePoll, errText } from '../hooks/usePoll';
import type { Theme } from '../hooks/useTheme';
import { LanguagePicker, useT } from '../i18n';

interface Props {
  readonly theme: Theme;
  readonly onToggleTheme: () => void;
}

/** Settings › General: default model, per-task spending, language and theme. */
export function GeneralView({ theme, onToggleTheme }: Props) {
  const [info, setInfo] = useState<SettingsInfo | null>(null);
  const [models, setModels] = useState<readonly ModelInfo[]>([]);
  const [limit, setLimit] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const t = useT();
  usePoll(() => {
    api
      .settings()
      .then((settings) => {
        setInfo(settings);
        setLimit(settings.spendingLimit.perTaskUsd?.toString() ?? '');
      })
      .catch((e: unknown) => setError(errText(e)));
    api
      .models()
      .then((result) => setModels(result.models))
      .catch(() => {});
  }, 30_000);

  async function saveDefault(id: string): Promise<void> {
    setError('');
    try {
      await api.saveSettings({ defaultModel: id === '' ? null : id });
      setMessage(t('general.saved'));
      setInfo((old) => (old === null ? old : { ...old, defaultModel: id === '' ? null : id }));
    } catch (e) {
      setError(errText(e));
    }
  }

  async function saveLimit(): Promise<void> {
    setError('');
    try {
      await api.saveSettings({ spendingLimit: limit.trim() === '' ? null : Number(limit) });
      setMessage(t('general.saved'));
    } catch (e) {
      setError(errText(e));
    }
  }

  return (
    <div className="status">
      <section className="sec" aria-label={t('general.defaultModel')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('general.defaultModel')}</h2>
        </div>
        <div className="form">
          <div className="field grow-field">
            <label htmlFor="general-model">{t('general.defaultModel')}</label>
            <select
              id="general-model"
              value={info?.defaultModel ?? ''}
              onChange={(e) => void saveDefault(e.target.value)}
            >
              <option value="">{t('general.noDefault')}</option>
              {models.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.name}
                </option>
              ))}
            </select>
          </div>
        </div>
      </section>

      <section className="sec" aria-label={t('general.spendingLimit')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('general.spendingLimit')}</h2>
        </div>
        <div className="form">
          <div className="field grow-field">
            <label htmlFor="general-limit">{t('general.spendingLimit')}</label>
            <input
              id="general-limit"
              type="number"
              min="0"
              step="0.01"
              dir="ltr"
              value={limit}
              placeholder={t('general.noLimit')}
              onChange={(e) => setLimit(e.target.value)}
            />
            <span className="faint small">{t('general.spendingHelp')}</span>
          </div>
          <button className="btn" onClick={() => void saveLimit()}>
            {t('general.save')}
          </button>
        </div>
        {message !== '' && <p className="line ok">{message}</p>}
        {error !== '' && <p className="line error">{error}</p>}
      </section>

      <section className="sec" aria-label={t('app.language')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('app.language')}</h2>
        </div>
        <div className="line">
          <LanguagePicker />
        </div>
      </section>

      <section className="sec" aria-label={t('general.theme')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('general.theme')}</h2>
        </div>
        <div className="line">
          <button className="btn" onClick={onToggleTheme}>
            {theme === 'dark' ? t('general.light') : t('general.dark')}
          </button>
        </div>
      </section>
    </div>
  );
}
