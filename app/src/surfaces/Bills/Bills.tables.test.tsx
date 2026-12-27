/**
 * D311: the Gutschriften, the Anzahlungen, the Fälligkeit and the Ausgaben on the shared list: they sort by
 * value, filter, total the rows shown and say their currency. Every supplier and figure is invented.
 */
import { describe, it, expect } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { BASE, ok, renderBills, type Handler } from './testKit';

const column = (table: HTMLElement, key: string): string[] => [...table.querySelectorAll(`tbody [data-col="${key}"]`)].map((c) => (c.textContent ?? '').replace('’', "'").trim());
const table = (caption: string | RegExp) => screen.findByRole('table', { name: caption });
const sortBy = (scope: HTMLElement, head: RegExp) => userEvent.click(within(scope).getByRole('button', { name: head }));
async function filterBy(scope: HTMLElement, head: string, text: string) {
  await userEvent.click(within(scope).getByRole('button', { name: `Filter ${head}` }));
  await userEvent.type(screen.getByRole('textbox', { name: `Filter ${head}` }), text);
}

const credit = (id: string, vendorName: string, creditDate: string, grossMinor: number, currency = 'CHF', over: Record<string, unknown> = {}) => ({
  id, vendorId: `v_${id}`, vendorName, creditDate, vendorReference: `GS-${id}`, correctsBillId: null, currency, netMinor: grossMinor, taxCode: null, taxAmountMinor: 0,
  grossMinor, status: 'posted', appliedMinor: 0, refundedMinor: 0, openMinor: grossMinor, text: null, applications: [], ...over,
});
const prepayment = (id: string, vendorName: string, date: string, amountMinor: number, openMinor = amountMinor) => ({
  id, vendorId: `v_${id}`, vendorName, date, amountMinor, currency: 'CHF', purchaseOrderId: null, text: `Probe ${id}`, status: 'posted', appliedMinor: amountMinor - openMinor, refundedMinor: 0, openMinor, applications: [],
});

const LISTS: Record<string, Handler> = {
  ...BASE,
  list_vendor_credits: ok({ credits: [credit('1', 'Zaun Probe AG', '2026-03-01', 90000), credit('2', 'Ahorn Probe GmbH', '2026-02-01', 1000, 'CHF', { status: 'draft', openMinor: 1000 })], total: 2 }),
  list_supplier_prepayments: ok({ prepayments: [prepayment('1', 'Zaun Probe AG', '2026-03-01', 90000, 0), prepayment('2', 'Ahorn Probe GmbH', '2026-02-01', 1000)], total: 2, openMinor: 1000 }),
};

describe('Gutschriften and Anzahlungen on the shared list', () => {
  it('sort by value, filter, and name the currency once in the head', async () => {
    renderBills(LISTS, '/bills?tab=credits');
    const credits = await table('Liste der Lieferantengutschriften');
    await within(credits).findByText('Zaun Probe AG');
    expect(column(credits, 'gross')).toEqual(['900.00', '10.00']);
    expect(within(credits).getByRole('columnheader', { name: /^Total inkl/ })).toHaveTextContent('CHF');
    // A draft has nothing open.
    expect(column(credits, 'open')).toEqual(['900.00', '']);
    await sortBy(credits, /^Total inkl\. MWST CHF/);
    expect(column(credits, 'gross')).toEqual(['10.00', '900.00']);
    await filterBy(credits, 'Lieferant', 'Zaun');
    expect(column(credits, 'vendor')).toEqual(['Zaun Probe AG']);

    const paid = await table(/Anzahlungen/);
    expect(column(paid, 'vendor')).toEqual(['Zaun Probe AG', 'Ahorn Probe GmbH']);
    await sortBy(paid, /^Betrag CHF/);
    expect(column(paid, 'amount')).toEqual(['10.00', '900.00']);
    await filterBy(paid, 'Lieferant', 'Ahorn');
    expect(column(paid, 'vendor')).toEqual(['Ahorn Probe GmbH']);
    // The figure above the list is account 1190's and does not follow the filter.
    expect(screen.getByText(/CHF 10\.00/)).toBeInTheDocument();
  });

  it('credits in two currencies each say their own', async () => {
    renderBills({ ...LISTS, list_vendor_credits: ok({ credits: [credit('1', 'Zaun Probe AG', '2026-03-01', 90000), credit('2', 'Ahorn Probe GmbH', '2026-02-01', 1000, 'EUR')], total: 2 }) }, '/bills?tab=credits');
    const credits = await table('Liste der Lieferantengutschriften');
    await within(credits).findByText('Zaun Probe AG');
    expect(column(credits, 'gross').join(' ')).toMatch(/CHF.*900\.00.*EUR.*10\.00/);
    expect(within(credits).getByRole('columnheader', { name: /^Total inkl/ })).not.toHaveTextContent('CHF');
  });

  it('a list that stopped at the ceiling says so', async () => {
    const many = Array.from({ length: 1000 }, (_, i) => credit(String(i), `Probe ${i}`, '2026-03-01', 100));
    renderBills({ ...LISTS, list_vendor_credits: ok({ credits: many, total: 1000 }) }, '/bills?tab=credits');
    expect(await screen.findByText(/ersten 1.000/)).toBeInTheDocument();
  });
});

const REPORTS: Record<string, Handler> = {
  ...BASE,
  vendor_aging: ok({
    asOf: '2026-06-30', baseCurrency: 'CHF', bucketKeys: ['0-30', '90+'],
    vendors: [
      { vendorId: 'a', vendorName: 'Zaun Probe AG', notDueMinor: 0, buckets: { '0-30': 0, '90+': 200000 }, totalMinor: 200000, bills: 1 },
      { vendorId: 'b', vendorName: 'Ahorn Probe GmbH', notDueMinor: 50000, buckets: { '0-30': 10000, '90+': 0 }, totalMinor: 60000, bills: 2 },
    ],
    columnTotals: { notDueMinor: 50000, buckets: { '0-30': 10000, '90+': 200000 } },
    totalMinor: 260000,
  }),
  vendor_spend: ok({
    from: '2026-01-01', to: '2026-06-30', baseCurrency: 'CHF',
    vendors: [
      { vendorId: 'a', vendorName: 'Zaun Probe AG', netMinor: 200000, grossMinor: 216200 },
      { vendorId: 'b', vendorName: 'Ahorn Probe GmbH', netMinor: 60000, grossMinor: 64860 },
    ],
    netMinor: 260000,
  }),
};
const total = (scope: HTMLElement) => (scope.querySelector('tfoot')?.textContent ?? '').replace(/’/g, "'");

describe('the reports on the shared list', () => {
  it('Fälligkeit: the total follows the filter, and a zero stays empty', async () => {
    renderBills(REPORTS, '/bills?tab=reports');
    const aging = await table('Fälligkeit');
    await within(aging).findByText('Zaun Probe AG');
    expect(total(aging)).toContain("2'600.00");
    await sortBy(aging, /^Total CHF/);
    expect(column(aging, 'vendor')).toEqual(['Ahorn Probe GmbH', 'Zaun Probe AG']);
    await filterBy(aging, 'Lieferant', 'Ahorn');
    await waitFor(() => expect(column(aging, 'vendor')).toEqual(['Ahorn Probe GmbH']));
    expect(total(aging)).toContain('600.00');
    expect(total(aging)).not.toContain("2'600.00");
    // Nothing of the rows shown is over 90 days: the foot says nothing there, not 0.00.
    const foot = [...aging.querySelectorAll('tfoot tr > :not(.data-table-end)')].map((c) => (c.textContent ?? '').replace(/’/g, "'"));
    expect(foot.slice(1)).toEqual(['500.00', '100.00', '', '600.00']);
  });

  it('Ausgaben: sorts by value, and the net total follows the filter', async () => {
    renderBills(REPORTS, '/bills?tab=reports');
    await userEvent.click(await screen.findByRole('radio', { name: 'Ausgaben' }));
    const spend = await table('Ausgaben');
    await within(spend).findByText('Zaun Probe AG');
    expect(column(spend, 'net')).toEqual(["2'000.00", '600.00']);
    expect(total(spend)).toContain("2'600.00");
    await sortBy(spend, /^Netto CHF/);
    expect(column(spend, 'net')).toEqual(['600.00', "2'000.00"]);
    await filterBy(spend, 'Lieferant', 'Zaun');
    expect(total(spend)).toContain("2'000.00");
    expect(total(spend)).not.toContain("2'600.00");
  });
});
