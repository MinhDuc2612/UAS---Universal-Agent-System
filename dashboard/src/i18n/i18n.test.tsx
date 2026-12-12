import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import en from './locales/en.json';
import { format, I18nProvider, LanguagePicker, LOCALES, pickLocale, translate, useT } from './index';

/**
 * Dashboard translations (CC-010). English is the source; every other file in
 * `locales/` must have exactly its keys and its `{placeholders}`. Keys are
 * typed, so a wrong key in a view is a compile error; this test catches the
 * rest: missing or extra keys in a language file, and English text no view uses.
 */

const FILES = import.meta.glob<Record<string, string>>('./locales/*.json', { eager: true, import: 'default' });
const SOURCES = import.meta.glob<string>(['../**/*.{ts,tsx}', '!../**/*.test.{ts,tsx}'], {
  eager: true,
  query: '?raw',
  import: 'default',
});
const placeholders = (s: string): string[] => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1] ?? '').sort();

afterEach(() => localStorage.clear());

describe('CC-010: language files', () => {
  const english = en as Record<string, string>;

  it('English has keys, and no empty text', () => {
    expect(Object.keys(english).length).toBeGreaterThan(20);
    for (const [k, v] of Object.entries(english)) expect(v.trim(), k).not.toBe('');
  });

  for (const [path, messages] of Object.entries(FILES)) {
    it(`${path}: same keys and placeholders as English, no empty text`, () => {
      expect(Object.keys(messages).sort()).toEqual(Object.keys(english).sort());
      for (const [k, v] of Object.entries(messages)) {
        expect(v.trim(), `${path} ${k}`).not.toBe('');
        expect(placeholders(v), `${path} ${k}`).toEqual(placeholders(english[k] ?? ''));
      }
    });
  }

  it('every English key is used by some source file', () => {
    const code = Object.values(SOURCES).join('\n');
    const unused = Object.keys(english).filter((k) => !code.includes(`'${k}'`));
    expect(unused).toEqual([]);
  });

  it('LOCALES lists every file, English first', () => {
    expect(LOCALES[0]).toBe('en');
    expect([...LOCALES].sort()).toEqual(
      Object.keys(FILES)
        .map((p) => p.replace(/^.*\/(.+)\.json$/, '$1'))
        .sort()
    );
  });
});

describe('CC-010: translate', () => {
  it('fills placeholders and leaves unknown ones', () => {
    expect(format('Hello {name}, {n} new', { name: 'Duc', n: 3 })).toBe('Hello Duc, 3 new');
    expect(format('Hello {name}', {})).toBe('Hello {name}');
  });

  it('falls back to English for a language it does not have', () => {
    expect(translate('xx', 'nav.status')).toBe(en['nav.status']);
  });
});

describe('CC-010: pickLocale', () => {
  const have = ['en', 'pt', 'zh-CN', 'vi'] as const;
  it('a saved choice wins when that file exists', () => {
    expect(pickLocale('vi', ['en-US'], have)).toBe('vi');
    expect(pickLocale('xx', ['vi-VN'], have)).toBe('vi');
  });
  it('browser languages: exact first, then the same base language', () => {
    expect(pickLocale(null, ['zh-CN'], have)).toBe('zh-CN');
    expect(pickLocale(null, ['pt-BR'], have)).toBe('pt');
    expect(pickLocale(null, ['zh-TW'], have)).toBe('zh-CN');
    expect(pickLocale(null, ['de-DE', 'vi'], have)).toBe('vi');
  });
  it('English when nothing matches', () => {
    expect(pickLocale(null, ['de-DE'], have)).toBe('en');
    expect(pickLocale(null, [], have)).toBe('en');
  });
});

function Hello() {
  const t = useT();
  return <p>{t('nav.status')}</p>;
}

describe('CC-010: provider and picker', () => {
  it('without a provider, English', () => {
    render(<Hello />);
    expect(screen.getByText(en['nav.status'])).toBeInTheDocument();
  });

  it('sets <html lang> and keeps the choice', () => {
    render(
      <I18nProvider>
        <LanguagePicker />
        <Hello />
      </I18nProvider>
    );
    expect(document.documentElement.lang).toBe('en');
    expect(document.documentElement.dir).toBe('ltr');
    const picker = screen.getByRole('combobox', { name: en['app.language'] });
    expect(picker).toHaveValue('en');
    fireEvent.change(picker, { target: { value: 'en' } });
    expect(localStorage.getItem('uas-locale')).toBe('en');
  });

  it('names each language in its own language', () => {
    render(
      <I18nProvider>
        <LanguagePicker />
      </I18nProvider>
    );
    expect(screen.getByRole('option', { name: 'English' })).toBeInTheDocument();
  });
});
