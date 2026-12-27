/** The closed list of page explanations: every entry has its words in both languages, and a mark moves only where the panel is in reach. */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { I18nProvider, useT } from '../i18n';
import { sayExplain } from './PageExplain';
import { PAGE_EXPLAINS, questionKey, type PageExplainEntry, type PageExplainKey } from './pageExplains';

const KEYS = Object.keys(PAGE_EXPLAINS) as PageExplainKey[];
const SRC = join(__dirname, '..');
const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    return e.isDirectory() ? sources(path) : /\.tsx$/.test(e.name) && !/\.test\.tsx$/.test(e.name) ? [readFileSync(path, 'utf8')] : [];
  });

const words = (locale: 'de-CH' | 'en') => renderHook(() => useT(), { wrapper: ({ children }) => <I18nProvider initialLocale={locale}>{children}</I18nProvider> }).result.current;

describe('the closed list of page explanations', () => {
  it.each(['de-CH', 'en'] as const)('has a question and every sentence in %s, with no open placeholder', (locale) => {
    const t = words(locale);
    for (const of of KEYS) {
      const question = t(questionKey(of));
      expect(question, of).not.toBe(questionKey(of));
      expect(question.endsWith('?'), `${of}: ${question}`).toBe(true);
      const entry: PageExplainEntry = PAGE_EXPLAINS[of];
      const say = sayExplain(of, t, Object.fromEntries((entry.values ?? []).map((v) => [v, 30])));
      const keys = [...entry.body, ...(entry.articles ?? []), ...(entry.example === undefined ? [] : [entry.example])];
      const lines = [...say.said, ...say.articles, ...(say.example === null ? [] : [say.example])];
      lines.forEach((line, i) => {
        expect(line, `${of} ${keys[i]}`).not.toBe(keys[i]);
        // `{{…}}` is the automations' own sign, `{name}` an unfilled place.
        expect(line.replace(/\{\{[^}]*\}\}/g, ''), `${of} ${keys[i]}`).not.toMatch(/\{\w+\}/);
      });
    }
  });

  it('asks one question once: only entries that say so share theirs', () => {
    const seen = new Map<string, string>();
    const t = words('de-CH');
    for (const of of KEYS) {
      const question = t(questionKey(of));
      const was = seen.get(question);
      expect(was === undefined || was === questionKey(of), `${of}: ${question}`).toBe(true);
      seen.set(question, questionKey(of));
    }
  });

  it('a value the entry does not name is not said', () => {
    const t = (key: string, params?: Record<string, string | number>) => `${key} ${JSON.stringify(params ?? {})}`;
    expect(sayExplain('termsNone', t, { name: 'Muster AG', days: 30 }).said[0]).toBe('invoice.terms.fromNone {"name":"Muster AG"}');
  });

  it('every entry stands on a page', () => {
    const all = sources(SRC).join('\n');
    expect(KEYS.filter((of) => !new RegExp(`['"]${of}['"]`).test(all))).toEqual([]);
  });
});
