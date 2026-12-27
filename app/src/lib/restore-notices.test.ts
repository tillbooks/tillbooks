// G04 item 17: the one line about numbers, and when there is none.
import { describe, expect, it } from 'vitest';

import { restoreNotices } from './restore-notices';

const t = (key: string, vars: Record<string, string> = {}) => `${key.replace('data.restore.numbers.', '')}(${Object.values(vars).join('|')})`;
const invoice = { series: 'invoice', place: '2026', next: 'R-2026-0002' };
const notices = (series: object[], backupTakenAt: string | null = '2026-07-16T09:00:00.000Z') => restoreNotices({ documentNumbers: { backupTakenAt, series } }, t, 'de-CH');

describe('restoreNotices, the numbers', () => {
  it('says nothing when the source used nothing later, when the series moved, or when an older engine sent no numbers', () => {
    expect(notices([{ ...invoice, sourceKnown: true }])).toEqual([]);
    expect(notices([{ ...invoice, sourceKnown: true, sourceNumbers: [{ from: 'R-2026-0001', to: 'R-2026-0001' }], sourceLast: 'R-2026-0001', movedFrom: 'R-2026-0001' }])).toEqual([]);
    expect(restoreNotices({}, t, 'de-CH')).toEqual([]);
  });

  it('names what comes twice before what nobody can know, as one line', () => {
    const later = { series: 'quote', place: '2026', next: 'O-2026-0002', sourceKnown: true, sourceNumbers: [{ from: 'O-2026-0002', to: 'O-2026-0003' }], sourceLast: 'O-2026-0003' };
    expect(notices([{ ...invoice, sourceKnown: false }, later])).toEqual(['twice.other(range(O-2026-0002|O-2026-0003))']);
  });

  it('names only what was used, a single number as one, and says when there is more', () => {
    const n = (x: string) => ({ from: x, to: x });
    const row = { ...invoice, sourceKnown: true, sourceNumbers: [n('R-2026-0500')], sourceLast: 'R-2026-0500' };
    expect(notices([row])).toEqual(['twice.one(R-2026-0500)']);
    expect(notices([{ ...row, sourceNumbersMore: 4 }])).toEqual(['twice.other(R-2026-0500 more())']);
    expect(notices([{ ...row, sourceNumbers: ['a', 'b', 'c', 'd'].map(n) }])).toEqual(['twice.other(a, b, c more())']);
  });

  it('says nothing of invoices the caller may not list', () => {
    expect(notices([{ series: 'invoice', place: null, sourceKnown: false }])).toEqual([]);
  });

  it('without a reading: the day of the backup when the bundle names one, and the next invoice', () => {
    expect(notices([{ ...invoice, sourceKnown: false }])).toEqual(['unknown(16.07.2026|R-2026-0002)']);
    expect(notices([{ ...invoice, sourceKnown: false }], null)).toEqual(['unknownNoDate(R-2026-0002)']);
  });
});
