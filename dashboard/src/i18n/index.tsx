/**
 * Dashboard translations (CC-010). English (`locales/en.json`) is the source
 * and the fallback. A language is one more JSON file in `locales/` with the
 * same keys; the picker lists it by itself. No library: a lookup, `{name}`
 * slots, and the browser's own language names (Intl.DisplayNames).
 *
 * ponytail: no plural rules; write texts that read well with any number
 * ("Sessions: {count}"). Add Intl.PluralRules when a text needs it.
 */
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import en from './locales/en.json';

export type MessageKey = keyof typeof en;
export type Vars = Readonly<Record<string, string | number>>;
type Messages = Partial<Record<MessageKey, string>>;

const FILES = import.meta.glob<Messages>('./locales/*.json', { eager: true, import: 'default' });
const MESSAGES: Readonly<Record<string, Messages>> = Object.fromEntries(
  Object.entries(FILES).map(([path, m]) => [path.replace(/^.*\/(.+)\.json$/, '$1'), m])
);

/** Every language there is a file for, English first. */
export const LOCALES: readonly string[] = [
  'en',
  ...Object.keys(MESSAGES)
    .filter((l) => l !== 'en')
    .sort(),
];

const STORAGE_KEY = 'uas-locale';
const RTL: ReadonlySet<string> = new Set(['ar', 'fa', 'he', 'ur']);
const base = (tag: string): string => tag.toLowerCase().split('-')[0] ?? '';

/** Put `vars` into `{name}` slots; a slot with no value stays as it is. */
export function format(template: string, vars: Vars = {}): string {
  return template.replace(/\{(\w+)\}/g, (slot, name: string) => (name in vars ? String(vars[name]) : slot));
}

/** The text for `key` in `locale`, else the English text. */
export function translate(locale: string, key: MessageKey, vars?: Vars): string {
  return format(MESSAGES[locale]?.[key] ?? en[key], vars);
}

/**
 * The language to show: the saved choice when there is a file for it; else
 * the first browser language with a file (exact, else the same base language:
 * pt-BR → pt); else English.
 */
export function pickLocale(
  saved: string | null,
  browser: readonly string[],
  have: readonly string[] = LOCALES
): string {
  if (saved !== null && have.includes(saved)) return saved;
  for (const tag of browser) {
    const match = have.find((l) => l.toLowerCase() === tag.toLowerCase()) ?? have.find((l) => base(l) === base(tag));
    if (match !== undefined) return match;
  }
  return 'en';
}

interface I18n {
  readonly locale: string;
  readonly setLocale: (locale: string) => void;
  readonly t: (key: MessageKey, vars?: Vars) => string;
}

/** Without a provider (component tests), everything is English. */
const I18nContext = createContext<I18n>({
  locale: 'en',
  setLocale: () => undefined,
  t: (key, vars) => translate('en', key, vars),
});

function savedLocale(): string | null {
  try {
    return globalThis.localStorage?.getItem(STORAGE_KEY) ?? null;
  } catch {
    return null; // storage blocked: use the browser languages
  }
}

/** Picks the language once, keeps `<html lang dir>` in step, and saves a choice the user makes. */
export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocale] = useState(() => pickLocale(savedLocale(), globalThis.navigator?.languages ?? []));

  useEffect(() => {
    document.documentElement.lang = locale;
    document.documentElement.dir = RTL.has(base(locale)) ? 'rtl' : 'ltr';
  }, [locale]);

  const value = useMemo<I18n>(
    () => ({
      locale,
      setLocale: (next) => {
        setLocale(next);
        try {
          globalThis.localStorage?.setItem(STORAGE_KEY, next);
        } catch {
          // storage blocked: the choice lasts until reload
        }
      },
      t: (key, vars) => translate(locale, key, vars),
    }),
    [locale]
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export const useI18n = (): I18n => useContext(I18nContext);
export const useT = (): I18n['t'] => useI18n().t;

/** A language's name in that language (Tiếng Việt, 日本語), from the browser. */
function nativeName(locale: string): string {
  try {
    return new Intl.DisplayNames([locale], { type: 'language' }).of(locale) ?? locale;
  } catch {
    return locale;
  }
}

/** Header language picker. */
export function LanguagePicker() {
  const { locale, setLocale, t } = useI18n();
  return (
    <select className="btn" aria-label={t('app.language')} value={locale} onChange={(e) => setLocale(e.target.value)}>
      {LOCALES.map((l) => (
        <option key={l} value={l} lang={l}>
          {nativeName(l)}
        </option>
      ))}
    </select>
  );
}
