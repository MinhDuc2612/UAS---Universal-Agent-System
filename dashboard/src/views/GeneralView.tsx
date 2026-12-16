import { LanguagePicker, useT } from '../i18n';

/**
 * Settings › General (Phase 7e). The language picker, moved here from the
 * sidebar foot. Phase 7d adds the default model and the spending limit.
 */
export function GeneralView() {
  const t = useT();
  return (
    <section className="sec" aria-label={t('nav.general')}>
      <div className="sec-head">
        <h2 className="sec-title">{t('app.language')}</h2>
      </div>
      <div className="line">
        <LanguagePicker />
      </div>
    </section>
  );
}
