/**
 * D340 (bills-typo): the form names what looks mistyped while `bills.typo_check` is `warn`, shows nothing while it is
 * off, and the opened draft shows what the engine answered. The names and figures are invented.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { BASE, ok, pick, renderBills, openBillRow, listFixture, type Handler } from './testKit';

const settings = (check: string): Handler => (input) => {
  const values: Record<string, unknown> = { 'bills.typo_check': check, 'bills.typo_days': 365, 'bills.typo_rate_percent': 10, 'audit.ask_reason': 'never' };
  return ok({ setting: { key: input.key, value: values[String(input.key)] ?? '' } });
};
const EUR = ok({ contacts: [{ id: 'v-eur', name: 'Lindenwerk GmbH', partyRole: 'vendor', defaultCurrency: 'EUR' }] });

async function openForm(check: string) {
  const calls = renderBills({ ...BASE, list_contacts: EUR, settings_get: settings(check), get_exchange_rate: ok({ rate: '0.94', rateAsOf: '2026-06-30' }) });
  await userEvent.click(await screen.findByRole('button', { name: 'Rechnung erfassen' }));
  const dialog = await screen.findByRole('dialog');
  await waitFor(() => expect(within(dialog).getByLabelText('Lieferant')).toBeInTheDocument());
  await pick(dialog, 'Lieferant', 'Lindenwerk GmbH');
  const rate = await waitFor(() => {
    const el = dialog.querySelector<HTMLInputElement>('#bill-fx-rate');
    if (el === null || el.value === '') throw new Error('no rate yet');
    return el;
  });
  await userEvent.clear(rate);
  await userEvent.type(rate, '9.4');
  return { calls, dialog, rate };
}

describe('bills-typo', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-07-19T10:00:00Z') });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('names a rate ten times the one on file, and ties the words to the field', async () => {
    const { dialog, rate } = await openForm('warn');
    expect(await within(dialog).findByText('Hinterlegt ist 0.94')).toBeInTheDocument();
    expect(rate).toHaveAttribute('aria-describedby', 'bill-fx-rate-typo');
    await userEvent.clear(rate);
    await userEvent.type(rate, '0.95');
    await waitFor(() => expect(within(dialog).queryByText('Hinterlegt ist 0.94')).toBeNull());
  });

  it('off (the default) shows nothing and reads no limit', async () => {
    const { calls, dialog } = await openForm('off');
    expect(dialog.querySelector('.bill-typo')).toBeNull();
    expect(calls.some((c) => c.action === 'settings_get' && c.input.key === 'bills.typo_days')).toBe(false);
  });

  it('the opened draft says what the engine found odd', async () => {
    const draft = listFixture.bills.find((b) => b.status === 'draft') as (typeof listFixture.bills)[number];
    const unusualValues = [
      { field: 'dueDate', reason: 'before_bill_date', value: '2025-10-01', comparedWith: '2026-07-01' },
      { field: 'fxRate', reason: 'far_from_table_rate', value: '9.4', comparedWith: '0.94' },
      { field: 'somethingNew', reason: 'x', value: '', comparedWith: '' },
    ];
    renderBills({ ...BASE, list_vendor_bills: ok({ ...listFixture, bills: listFixture.bills.map((b) => (b.id === draft.id ? { ...b, unusualValues } : b)) }) });
    const panel = await openBillRow(String(draft.vendorReference));
    expect(within(panel).getByText('Fällig: liegt vor dem Rechnungsdatum')).toBeInTheDocument();
    expect(within(panel).getByText('Kurs 9.4, hinterlegt 0.94')).toBeInTheDocument();
    expect(panel.querySelectorAll('.bill-note')).toHaveLength(2);
  });
});
