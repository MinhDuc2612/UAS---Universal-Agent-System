import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { ProviderDetail, ProviderSaveResult } from '../api/types';
import { providerLabel } from '../components/status';
import { errText } from '../hooks/usePoll';
import { useT } from '../i18n';

const NIM_URL = 'https://integrate.api.nvidia.com/v1';
const slug = (name: string): string =>
  name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

interface Props {
  readonly providers: readonly ProviderDetail[];
  readonly onClose: () => void;
  readonly onSaved: (result: ProviderSaveResult) => void;
}

/** Beginner-friendly provider setup; the existing Advanced JSON editor stays available beside it. */
export function AddModelPanel({ providers, onClose, onSaved }: Props) {
  const curated = providers.filter((p) => p.curated === true);
  const [choice, setChoice] = useState(curated[0]?.id ?? 'new');
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState(curated[0]?.endpoint ?? NIM_URL);
  const [apiKey, setApiKey] = useState('');
  const [manual, setManual] = useState('');
  const [discovered, setDiscovered] = useState<readonly string[]>([]);
  const [selected, setSelected] = useState<readonly string[]>([]);
  const [makeDefault, setMakeDefault] = useState(false);
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tested, setTested] = useState(false);
  const t = useT();

  useEffect(() => {
    const existing = curated.find((p) => p.id === choice);
    setBaseUrl(choice === 'new' ? NIM_URL : (existing?.endpoint ?? ''));
    setDiscovered([]);
    setSelected([]);
    setTested(false);
    setError(null);
  }, [choice]);

  const providerId = choice === 'new' ? slug(name) : choice;
  const credentials = (): { providerId: string; baseUrl: string; apiKey?: string } => ({
    providerId,
    baseUrl: baseUrl.trim(),
    ...(apiKey !== '' ? { apiKey } : {}),
  });

  async function test(): Promise<void> {
    if (providerId === '' || baseUrl.trim() === '') {
      setError(t(choice === 'new' && providerId === '' ? 'addModel.needName' : 'addModel.needEndpoint'));
      return;
    }
    setBusy('test');
    setError(null);
    setTested(false);
    try {
      const result = await api.testProvider(credentials());
      setDiscovered(result.models);
      setSelected([]);
      setTested(true);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  }

  async function save(): Promise<void> {
    const entered = manual
      .split(/\r?\n/)
      .map((id) => id.trim())
      .filter(Boolean);
    const models = [...new Set([...selected, ...entered])];
    if (providerId === '') {
      setError(t('addModel.needName'));
      return;
    }
    if (models.length === 0) {
      setError(t('addModel.needModels'));
      return;
    }
    setBusy('save');
    setError(null);
    try {
      const result = await api.saveProvider({
        ...credentials(),
        ...(choice === 'new' ? { newProvider: true, name: name.trim() } : {}),
        models,
        makeDefault,
      });
      onSaved(result);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <h2>{t('addModel.title')}</h2>
      <button className="panel-close" aria-label={t('panel.close')} onClick={onClose}>
        ×
      </button>
      <form
        className="add-model-form"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <fieldset disabled={busy !== null}>
          <div className="field">
            <label htmlFor="add-provider">{t('addModel.provider')}</label>
            <select id="add-provider" value={choice} onChange={(e) => setChoice(e.target.value)}>
              {curated.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name ?? providerLabel(p.id)}
                </option>
              ))}
              <option value="new">{t('addModel.newProvider')}</option>
            </select>
          </div>
          {choice === 'new' && (
            <div className="field">
              <label htmlFor="add-provider-name">{t('addModel.providerName')}</label>
              <input
                id="add-provider-name"
                value={name}
                placeholder={t('addModel.providerNamePlaceholder')}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
          )}
          <div className="field">
            <label htmlFor="add-endpoint">{t('addModel.endpoint')}</label>
            <input
              id="add-endpoint"
              dir="ltr"
              type="url"
              value={baseUrl}
              placeholder={NIM_URL}
              onChange={(e) => setBaseUrl(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="add-api-key">{t('addModel.apiKey')}</label>
            <input
              id="add-api-key"
              dir="ltr"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={apiKey}
              placeholder={choice === 'new' ? '' : t('addModel.keepKey')}
              onChange={(e) => setApiKey(e.target.value)}
            />
            <span className="faint small">{t('addModel.keyHelp')}</span>
          </div>
          <div className="actions">
            <button className="btn" type="button" onClick={() => void test()}>
              {busy === 'test' ? t('addModel.fetching') : t('addModel.fetch')}
            </button>
          </div>
          {tested && (
            <p className="ok small" role="status">
              {discovered.length === 0 ? t('addModel.noDiscovered') : t('addModel.found')}
            </p>
          )}
          {discovered.length > 0 && (
            <div className="model-picker">
              {discovered.map((id) => (
                <label className="check-row mono" key={id}>
                  <input
                    type="checkbox"
                    checked={selected.includes(id)}
                    onChange={() =>
                      setSelected((old) => (old.includes(id) ? old.filter((m) => m !== id) : [...old, id]))
                    }
                  />
                  <span>{id}</span>
                </label>
              ))}
            </div>
          )}
          <div className="field">
            <label htmlFor="add-model-ids">{t('addModel.manual')}</label>
            <textarea
              id="add-model-ids"
              dir="ltr"
              rows={4}
              value={manual}
              placeholder="deepseek-ai/deepseek-v3.2"
              onChange={(e) => setManual(e.target.value)}
            />
            <span className="faint small">{t('addModel.manualHelp')}</span>
          </div>
          <label className="check-row">
            <input type="checkbox" checked={makeDefault} onChange={(e) => setMakeDefault(e.target.checked)} />
            <span>{t('addModel.makeDefault')}</span>
          </label>
          {error !== null && (
            <p className="line error" role="alert">
              {error}
            </p>
          )}
          <div className="actions">
            <button className="btn primary" type="submit">
              {busy === 'save' ? t('addModel.saving') : t('addModel.save')}
            </button>
            <button className="btn" type="button" onClick={onClose}>
              {t('addModel.cancel')}
            </button>
          </div>
        </fieldset>
      </form>
    </>
  );
}
