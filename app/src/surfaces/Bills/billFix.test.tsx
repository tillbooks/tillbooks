/**
 * D340 (bills-fix): «Korrigieren» stands in the menu only where the engine says so, sends one call, and opens the draft the
 * engine answered. Names and figures are invented.
 */
import { describe, it, expect } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { BASE, ok, renderBills, openBillRow, listFixture, writesOf } from './testKit';

const posted = listFixture.bills.find((b) => b.id === 'vbill_2') as (typeof listFixture.bills)[number];
const copy = { ...posted, id: 'vbill_new', status: 'draft', displayStatus: 'draft', entryId: null, entryNumber: null, replacesBillId: posted.id };
const listWith = (extra: Record<string, unknown>) => ok({ ...listFixture, bills: listFixture.bills.map((b) => (b.id === posted.id ? { ...b, ...extra } : b)) });

describe('bills-fix', () => {
  it('is not offered while the engine does not allow it', async () => {
    renderBills({ ...BASE });
    const panel = await openBillRow(posted.vendorReference as string);
    await userEvent.click(within(panel).getByRole('button', { name: /^Aktionen/ }));
    await screen.findByRole('menuitem', { name: 'Gutschrift erfassen' });
    expect(screen.queryByRole('menuitem', { name: 'Korrigieren' })).toBeNull();
  });

  it('voids and opens the draft in one click', async () => {
    const calls = renderBills({
      ...BASE,
      list_vendor_bills: listWith({ canCorrect: true }),
      correct_vendor_bill: ok({ vendorBillId: copy.id, replacesBillId: posted.id, vendorBill: copy }),
      get_vendor_bill: ok({ vendorBill: copy, payments: [] }),
    });
    const panel = await openBillRow(posted.vendorReference as string);
    await userEvent.click(within(panel).getByRole('button', { name: /^Aktionen/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Korrigieren' }));
    await userEvent.type(within(panel).getByRole('textbox', { name: 'Grund (freiwillig)' }), 'Betrag falsch');
    await userEvent.click(within(panel).getByRole('button', { name: 'Stornieren und neu öffnen' }));
    await waitFor(() => expect(writesOf(calls, 'correct_vendor_bill')).toHaveLength(1));
    expect(writesOf(calls, 'correct_vendor_bill')[0]).toMatchObject({ vendorBillId: posted.id, reason: 'Betrag falsch' });
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it.each([[['asset', 'vendor_credit']], [undefined]])('the draft says what stayed with the voided bill, and nothing when all came along (%s)', async (notCarried) => {
    renderBills({
      ...BASE,
      list_vendor_bills: listWith({ canCorrect: true }),
      correct_vendor_bill: ok({ vendorBillId: copy.id, replacesBillId: posted.id, vendorBill: copy, ...(notCarried === undefined ? {} : { notCarried }) }),
      get_vendor_bill: ok({ vendorBill: copy, payments: [] }),
    });
    const panel = await openBillRow(posted.vendorReference as string);
    await userEvent.click(within(panel).getByRole('button', { name: /^Aktionen/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Korrigieren' }));
    await userEvent.click(within(panel).getByRole('button', { name: 'Stornieren und neu öffnen' }));
    const dialog = await screen.findByRole('dialog');
    // The drawer stands before its form has read the vendors: the note comes with the form.
    await within(dialog).findByLabelText(/^Betrag/);
    const note = within(dialog).queryByRole('note');
    if (notCarried === undefined) expect(note).toBeNull();
    else expect(note).toHaveTextContent('Bleibt bei der stornierten Rechnung: Anlage, Gutschrift');
  });

  it('a voided bill leads to the one that replaced it', async () => {
    renderBills({ ...BASE, list_vendor_bills: listWith({ status: 'void', displayStatus: 'void', openMinor: 0, replacedByBillId: 'vbill_new' }), get_vendor_bill: ok({ vendorBill: { ...posted, id: 'vbill_new', entryNumber: '2026-0144' }, payments: [] }) });
    const panel = await openBillRow(posted.vendorReference as string);
    expect(within(panel).getByText('Ersetzt durch')).toBeInTheDocument();
    // Both carry the supplier's reference: the other bill is named by its own Beleg-Nr.
    expect(await within(panel).findByRole('link', { name: '2026-0144' })).toHaveAttribute('href', '/bills?bill=vbill_new');
  });
});
