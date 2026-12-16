import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi as mock } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { App } from '../App';
import en from './locales/en.json';
import { I18nProvider, LOCALES } from './index';

/**
 * CC-010 Job 7: the dashboard in 16 languages. `i18n.test.tsx` already checks
 * each file has English's keys and `{slots}`; this checks the set is complete,
 * the files are really translated, and the picker switches the live menu.
 */
const WANTED = ['es', 'fr', 'de', 'it', 'pt', 'ru', 'uk', 'pl', 'tr', 'ar', 'hi', 'ja', 'ko', 'zh-CN', 'vi', 'id'];

const FILES = import.meta.glob<Record<string, string>>('./locales/*.json', { eager: true, import: 'default' });
const messages = (locale: string): Record<string, string> => FILES[`./locales/${locale}.json`] ?? {};
/** One text; a missing one gives a name no element has, so the test fails. */
const text = (locale: string, key: keyof typeof en): string => messages(locale)[key] ?? `(missing ${locale} ${key})`;

afterEach(() => {
  mock.unstubAllGlobals();
  localStorage.clear();
  document.documentElement.lang = '';
  document.documentElement.dir = '';
});

describe('CC-010: 16 languages', () => {
  it('has a file for each, and the picker lists them', () => {
    for (const l of WANTED) expect(LOCALES, l).toContain(l);
  });

  // Names, units and short labels (CPU, RAM, Ollama) stay the same in many
  // languages, but a file where most text is still English was not translated.
  it.each(WANTED)('%s: most text differs from English', (l) => {
    const m = messages(l);
    expect(Object.keys(m).length, `${l}.json missing`).toBeGreaterThan(0);
    const keys = Object.keys(en) as (keyof typeof en)[];
    const same = keys.filter((k) => m[k] === en[k]).length;
    expect(same / keys.length).toBeLessThan(0.25);
  });
});

/** A server that answers the health check and nothing else. */
function bareServer(): void {
  mock.stubGlobal(
    'fetch',
    mock.fn(async (input: RequestInfo | URL) => {
      const ok = String(input).endsWith('/health');
      return new Response(JSON.stringify(ok ? { ok: true } : { error: 'not found' }), {
        status: ok ? 200 : 404,
        headers: { 'content-type': 'application/json' },
      });
    })
  );
}

async function renderApp(): Promise<void> {
  bareServer();
  render(
    <I18nProvider>
      <App />
    </I18nProvider>
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

/** Phase 7e: the language picker is in Settings › General. */
function openSettings(): void {
  fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: en['nav.settings'] }));
}

describe('CC-010: picker on the real menu', () => {
  it('Tiếng Việt changes the menu and <html lang>', async () => {
    await renderApp();
    openSettings();
    fireEvent.change(screen.getByRole('combobox', { name: en['app.language'] }), { target: { value: 'vi' } });
    const nav = screen.getByRole('navigation', { name: text('vi', 'nav.primary') });
    expect(within(nav).getByRole('button', { name: text('vi', 'nav.agents') })).toBeInTheDocument();
    expect(text('vi', 'nav.agents')).not.toBe(en['nav.agents']);
    expect(document.documentElement.lang).toBe('vi');
    expect(document.documentElement.dir).toBe('ltr');
  });

  it('Arabic turns the page right-to-left', async () => {
    await renderApp();
    openSettings();
    fireEvent.change(screen.getByRole('combobox', { name: en['app.language'] }), { target: { value: 'ar' } });
    expect(document.documentElement.dir).toBe('rtl');
    expect(screen.getByRole('combobox', { name: text('ar', 'app.language') })).toHaveValue('ar');
  });
});
