/** D330: an agent's change of `fxRevaluation` is a proposal, so its card reads in words, in both languages. */
import { describe, expect, it } from 'vitest';

import { CATALOG } from '../../i18n';
import { argumentRows } from './vorschlagDetails';
import { verbWords } from './vorschlagView';

describe('D330: a drafted change of what the revaluation values', () => {
  it.each([
    ['de-CH', 'Kursdifferenz eines Kontos: buchen oder nicht', 'Kursdifferenz am Abschluss', 'Nie buchen'],
    ['en', 'Exchange difference of an account: post or not', 'Exchange difference at closing', 'Never post'],
  ] as const)('%s', (locale, verb, label, value) => {
    const t = (key: string): string => String(key.split('.').reduce<unknown>((at, part) => (at as Record<string, unknown> | undefined)?.[part], CATALOG[locale]) ?? key);
    expect(verbWords(t, 'update_account')).toBe(verb);
    const rows = argumentRows(t, locale, { accountId: 'acc_1', fxRevaluation: 'never' }, {}, new Set(), new Map([['acc_1', '1025 Bank EUR']]));
    expect(rows.map((r) => r.value)).toEqual(['1025 Bank EUR', value]);
    expect(rows[1]?.label).toBe(label);
  });
});
