/** `vat_no_code_state` on the card: whom or what the word holds for reads in words, in both languages. */
import { describe, expect, it } from 'vitest';

import { CATALOG } from '../../i18n';
import { argumentRows } from './vorschlagDetails';

describe('a drafted word on a cost without MWST', () => {
  it.each([
    ['de-CH', 'Gilt für', 'Nur diese Buchung', 'Dieser Lieferant auf diesem Konto', 'Zurücknehmen'],
    ['en', 'Applies to', 'This entry only', 'This supplier on this account', 'Take back'],
  ] as const)('%s', (locale, label, entry, supplier, takeBack) => {
    const t = (key: string): string => String(key.split('.').reduce<unknown>((at, part) => (at as Record<string, unknown> | undefined)?.[part], CATALOG[locale]) ?? key);
    const scope = (value: string, names: Record<string, string> = {}) => argumentRows(t, locale, { scope: value }, names).map((r) => [r.label, r.value]);
    expect(scope('entry')).toEqual([[label, entry]]);
    expect(scope('supplier')).toEqual([[label, supplier]]);
    expect(scope('supplier', { scope: 'Hof Lindenau · 6000 Mietaufwand' })).toEqual([[label, 'Hof Lindenau · 6000 Mietaufwand']]);
    expect(argumentRows(t, locale, { takeBack: 'vatnocode_1' }, { takeBack: '14 · 2026-07-02' }).map((r) => [r.label, r.value])).toEqual([[takeBack, '14 · 2026-07-02']]);
  });
});
