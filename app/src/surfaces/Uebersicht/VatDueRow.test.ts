// r-home-row (12.12.2026): a MWST period is ONE line on the card, the earliest due step stands for it; other
// Pendenzen pass through untouched. Synthetic items.
import { describe, it, expect } from 'vitest';

import { isVatPeriodStep, oneVatRowPerPeriod, vatPeriodBounds, vatPeriodName, vatPeriodVorschlaege } from './VatDueRow';
import type { VorschlagItem } from '../Agent/vorschlagView';

const step = (period: string, dueAt: string, id: string) => ({
  queueId: 'checklist_items_due',
  entityId: id,
  subtitleParams: { template: 'MWST-Periode', checklistKind: 'vat_period' },
  titleParams: { period, title: id },
  dueAt,
});

describe('the one MWST line', () => {
  it('keeps the earliest due step per period and every other Pendenz', () => {
    const dunning = { queueId: 'dunning_run', entityId: 'dr_1', subtitleParams: {}, titleParams: {}, dueAt: '2026-11-01' };
    const out = oneVatRowPerPeriod([step('2026-Q3', '2026-11-30', 'a'), step('2026-Q3', '2026-10-30', 'b'), dunning, step('2026-Q2', '2026-08-31', 'c')]);
    expect(out.map((x) => x.entityId).sort()).toEqual(['b', 'c', 'dr_1']);
  });

  it('knows a MWST-Periode step from another checklist and names the period', () => {
    expect(isVatPeriodStep(step('2026-Q3', '2026-11-30', 'a'))).toBe(true);
    expect(isVatPeriodStep({ queueId: 'checklist_items_due', subtitleParams: { checklistKind: 'month_close' } })).toBe(false);
    expect(vatPeriodName('2026-Q3')).toBe('Q3/2026');
    expect(vatPeriodName('2026-H2')).toBe('H2/2026');
  });
});

// D272, r-agent (b): the agent row is a read-only view of Vorschläge that ALREADY exist for the period's bank lines.
describe('the agent row under the MWST line', () => {
  const v = (id: string, date: string | null, over: Partial<VorschlagItem> = {}) =>
    ({
      actionId: id,
      actionTool: 'book_bank_line',
      status: 'pending',
      payload: { bankTxnId: `bt_${id}` },
      lineFacts: date === null ? null : { date, counterparty: 'Muster AG', text: null, amountMinor: -10_000, currency: 'CHF' },
      ...over,
    }) as unknown as VorschlagItem;

  it('knows the bounds of a quarter and a half-year', () => {
    expect(vatPeriodBounds('2026-Q3')).toEqual({ start: '2026-07-01', end: '2026-09-30' });
    expect(vatPeriodBounds('2027-Q1')).toEqual({ start: '2027-01-01', end: '2027-03-31' });
    expect(vatPeriodBounds('2026-H2')).toEqual({ start: '2026-07-01', end: '2026-12-31' });
    expect(vatPeriodBounds('2026')).toBeNull();
  });

  it('keeps only the undecided bank-line proposals dated inside the period; nothing else becomes one', () => {
    const items = [
      v('in', '2026-08-14'),
      v('edge', '2026-09-30'),
      v('before', '2026-06-30'),
      v('decided', '2026-08-01', { status: 'approved' }),
      v('other', '2026-08-01', { actionTool: 'create_invoice' }),
      v('nodate', null),
    ];
    expect(vatPeriodVorschlaege(items, '2026-Q3').map((i) => i.actionId)).toEqual(['in', 'edge']);
    // No Vorschläge for the period: no row (the component draws nothing for an empty list).
    expect(vatPeriodVorschlaege(items, '2026-Q4')).toEqual([]);
  });
});
