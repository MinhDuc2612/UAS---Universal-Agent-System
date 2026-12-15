import type { ReactNode } from 'react';
import { useT } from '../i18n';

/**
 * Phase 7e: CLI lines and expert editors sit behind one closed "Advanced"
 * fold, so a page shows its main list first. The browser's own <details>:
 * no state, and keyboard and screen readers work as they are.
 */
export function Advanced({ children }: { children: ReactNode }) {
  const t = useT();
  return (
    <details className="adv">
      <summary>{t('app.advanced')}</summary>
      {children}
    </details>
  );
}
