/** The «MWST fällig» tile: which period it names, what it says without a sum, and where its click leads. */
import { describe, expect, it } from 'vitest';
import de from './messages.de-CH.json';
import { drillHref, followsPeriod } from './Uebersicht';
import { hasFigure, valueOf } from './Kpi';
import { vatLeadLine, vatTips, vatWithoutCodeLine } from './vatTile';
import { vatPeriodQuery } from '../Insights/DataPanel';
import { periodRange } from '../VatReturn/model';

const t = (key: string, params: Record<string, string | number> = {}): string => {
  const word = key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], de) as string;
  return word.replace(/\{(\w+)\}/g, (_, k: string) => String(params[k]));
};
const Q3 = { period: '2026-Q3', dueDate: '2026-11-29' };
const Q4 = { period: '2026-Q4', dueDate: '2027-02-28' };
const tile = (detail: Record<string, unknown>, valueRappen: number | null = 40500) => ({ tile: 'mwst_due', valueRappen: valueRappen as number, currency: 'CHF', detail });
const plain = (tips: string[]) => tips.map((x) => x.replace(/\u00a0/g, ' '));

describe('MWST fällig', () => {
  it('names the period and its date; a credit as a credit', () => {
    expect(vatLeadLine(t, tile({ ...Q3, unmarked: [Q3] }))).toBe('Q3/2026, fällig 29.11.');
    expect(vatLeadLine(t, tile(Q4, -793800))).toBe('Q4/2026, Guthaben');
    expect(vatLeadLine(t, { tile: 'ap_aging', detail: {} })).toBeNull();
  });

  it('says on hover whose sum it is, and which periods nobody marked, six at most', () => {
    expect(plain(vatTips(t, tile({ ...Q3, withoutTaxCodeMinor: 0, unmarked: [Q3] })))).toEqual(['Q3/2026, fällig 29.11.2026: CHF 405.00 laut MWST-Abrechnung.', 'Nicht als bezahlt markiert: Q3/2026.']);
    const many = Array.from({ length: 9 }, (_, i) => ({ ...Q3, period: `${2017 + i}-Q3` }));
    expect(vatTips(t, tile({ ...Q3, unmarked: many }))[1]).toBe('Nicht als bezahlt markiert: Q3/2017, Q3/2018, Q3/2019, Q3/2020, Q3/2021, Q3/2022 und 3 weitere.');
    expect(vatTips(t, tile({ ...Q4, unmarked: [] }))).toHaveLength(1);
    // A part is marked as paid already, after another rhythm: the figure is the rest and says so.
    expect(plain(vatTips(t, tile({ ...Q3, unmarked: [], paidMinor: 8100, paidParts: [{ period: '2026-M07', at: '2026-08-20T08:00:00.000Z' }] })))).toEqual(['Q3/2026, fällig 29.11.2026: noch CHF 405.00. Vom Betrag der MWST-Abrechnung sind CHF 81.00 schon als bezahlt markiert (07/2026).']);
    expect(plain(vatTips(t, tile({ ...Q4, unmarked: [] }, -793800)))).toEqual(["Q4/2026: Guthaben CHF 7'938.00 laut MWST-Abrechnung."]);
  });

  it('puts the MWST without a tax code beside the figure, only when there is any', () => {
    const some = tile({ ...Q3, withoutTaxCodeMinor: 81000 }, 0);
    expect(vatWithoutCodeLine(t, some)?.replace(/\u00a0/g, ' ')).toBe('CHF 810.00 ohne Steuercode');
    expect(plain(vatTips(t, some))[1]).toContain('kamen auf den MWST-Konten CHF 810.00 dazu');
    expect(vatWithoutCodeLine(t, tile({ ...Q3, withoutTaxCodeMinor: 0 }))).toBeNull();
    expect(vatWithoutCodeLine(t, { tile: 'cash', detail: { withoutTaxCodeMinor: 5 } })).toBeNull();
  });

  it('a return without a sum shows a dash, stays on the page and says where the reason is', () => {
    const none = tile({ ...Q3, refusal: 'ist_not_implemented', unmarked: [Q3] }, null);
    expect(hasFigure(none)).toBe(true);
    expect(valueOf(t as never, none).text).toBe('–');
    expect(vatTips(t, none)[0]).toBe('Q3/2026, fällig 29.11.2026: Die MWST-Abrechnung nennt keinen Betrag und sagt, warum.');
  });

  it('follows the page range only as the running period', () => {
    expect(followsPeriod(tile({ ...Q3, figure: 'next_open' }) as never)).toBe(false);
    expect(followsPeriod(tile({ ...Q4, figure: 'running' }) as never)).toBe(true);
  });

  it('the click opens exactly that period, under the one parameter the page reads', () => {
    expect(drillHref({ studioRoute: '/mwst', mcpTool: 'vat_return', params: { workspaceId: 'w', periodStart: '2026-07-01', periodEnd: '2026-09-30' }, studioParams: { period: '2026-Q3' } })).toBe('/mwst?period=2026-Q3');
    expect(vatPeriodQuery({ periodStart: '2026-07-01', periodEnd: '2026-09-30' })).toBe('?period=2026-Q3');
    expect(vatPeriodQuery({ periodStart: '2026-07-01', periodEnd: '2026-12-31' })).toBe('?period=2026-H2');
    expect(vatPeriodQuery({ periodStart: '2026-07-01', periodEnd: '2026-07-31' })).toBe('?period=2026-M07');
    expect(vatPeriodQuery({ periodStart: '2026-01-01', periodEnd: '2026-12-31' })).toBe('?period=2026-Y');
    expect(vatPeriodQuery({ periodStart: '2026-07-01', periodEnd: '2026-08-31' })).toBe('');
  });

  it('older periods read as one range when none is missing, months and years too', () => {
    expect(periodRange(['2025-Q4', '2026-Q1', '2026-Q2'])).toEqual({ from: 'Q4/2025', to: 'Q2/2026' });
    expect(periodRange(['2025-M12', '2026-M01', '2026-M02'])).toEqual({ from: '12/2025', to: '02/2026' });
    expect(periodRange(['2023-Y', '2024-Y', '2025-Y'])).toEqual({ from: '2023', to: '2025' });
    expect(periodRange(['2026-M01', '2026-M02', '2026-M04'])).toBeNull();
    expect(periodRange(['2026-Q1', '2026-Q2', '2026-M07'])).toBeNull();
  });

});
