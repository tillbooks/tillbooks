/**
 * D257 item 6 (owner, 30.11.2026): the Studio's language is the person preference `appearance.language`
 * (`de-CH` default, `en` selectable on Meine Einstellungen).
 *
 * This stamp sits inside both the `I18nProvider` and the `PrefsProvider` (`main.tsx`), reads the preference
 * through the one preference store and hands it to the i18n context, so the first paint after the preferences
 * load and every later change both switch every `t()` at once. It also sets `<html lang>`, so a screen reader
 * and the browser's hyphenation follow the language on the page.
 */
import { useLayoutEffect } from 'react';

import { useI18n, type Locale } from '../i18n';
import { usePref } from '../lib/prefs';

export const LANGUAGE_PREF = 'appearance.language';

/** A stored value the Studio does not carry reads as the default, never as a broken catalog. */
export function localeOf(value: string): Locale {
  return value === 'en' ? 'en' : 'de-CH';
}

export function LocaleStamp(): null {
  const [language] = usePref<string>(LANGUAGE_PREF);
  const { locale, setLocale } = useI18n();
  const wanted = localeOf(language);
  useLayoutEffect(() => {
    if (wanted !== locale) setLocale(wanted);
    document.documentElement.lang = wanted;
  }, [wanted, locale, setLocale]);
  return null;
}
