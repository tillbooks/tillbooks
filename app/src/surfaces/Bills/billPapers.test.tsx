/** D342 (buy-proof): the bill says what its supplier owes; held by it, the bill goes through with a reason. */
import { describe, expect, it } from 'vitest';
import { waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { BASE, listFixture, ok, openBillRow, renderBills, writesOf, type Handler } from './testKit';

const REF = 'LG-2026-0093';
const withPapers = (extra: Record<string, unknown>): Record<string, Handler> => ({
  ...BASE,
  list_vendor_bills: ok({ ...listFixture, bills: listFixture.bills.map((b) => (b.id === 'vbill_2' ? { ...b, ...extra } : b)) }),
  set_vendor_bill_hold: ok({ vendorBillId: 'vbill_2', held: false }),
});
const OWED = [{ name: 'Versicherungsnachweis', state: 'expired', validUntil: '2026-05-31' }, { name: 'Bewilligung', state: 'missing', validUntil: null }];

describe('D342: papers a supplier owes, on its bill', () => {
  it('a note names them and the bill stays payable', async () => {
    renderBills(withPapers({ papersOwed: OWED }));
    const panel = await openBillRow(REF);
    expect(within(panel).getByText('Vom Lieferanten fehlt: Versicherungsnachweis (abgelaufen am 31.05.2026), Bewilligung')).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Zum Lieferanten' })).toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: 'Zur Zahlung freigeben' })).not.toBeInTheDocument();
  });

  it('held, "Zur Zahlung freigeben" asks why where the company asks for reasons, and lets this bill through', async () => {
    const calls = renderBills({ ...withPapers({ papersOwed: OWED, heldByPapers: true, holdReason: 'Unterlagen fehlen: Versicherungsnachweis (abgelaufen), Bewilligung' }), settings_get: (input: Record<string, unknown>) => ok({ setting: input.key === 'bills.hold_reason' ? { key: 'bills.hold_reason', value: 'typed' } : { key: 'audit.ask_reason', value: 'never' } }) });
    const panel = await openBillRow(REF);
    expect(within(panel).getByText(/^Zahlung zurückgehalten, es fehlt: Versicherungsnachweis/)).toBeInTheDocument();
    await userEvent.click(within(panel).getByRole('button', { name: 'Zur Zahlung freigeben' }));
    expect(writesOf(calls, 'set_vendor_bill_hold')).toHaveLength(0);
    await userEvent.type(within(panel).getByRole('textbox', { name: 'Grund, ohne Unterlagen zu zahlen' }), 'Telefonisch bestätigt{Enter}');
    await waitFor(() => expect(writesOf(calls, 'set_vendor_bill_hold')).toHaveLength(1));
    expect(writesOf(calls, 'set_vendor_bill_hold')[0]).toMatchObject({ vendorBillId: 'vbill_2', hold: false, reason: 'Telefonisch bestätigt' });
  });

  it('held, "Zur Zahlung freigeben" lets it through at the press: a hold asks nothing by default', async () => {
    const calls = renderBills(withPapers({ papersOwed: OWED, heldByPapers: true, holdReason: 'Unterlagen fehlen: Bewilligung' }));
    const panel = await openBillRow(REF);
    await userEvent.click(within(panel).getByRole('button', { name: 'Zur Zahlung freigeben' }));
    await waitFor(() => expect(writesOf(calls, 'set_vendor_bill_hold')).toHaveLength(1));
    expect(writesOf(calls, 'set_vendor_bill_hold')[0]).toMatchObject({ vendorBillId: 'vbill_2', hold: false });
    expect(writesOf(calls, 'set_vendor_bill_hold')[0]).not.toHaveProperty('reason');
  });
});

describe('ERP error 17: the supplier is paid abroad', () => {
  it('one line on the open bill says it', async () => {
    renderBills(withPapers({ accountAbroad: 'AT' }));
    expect(within(await openBillRow(REF)).getByText(/^Konto im Ausland \(AT\)/)).toBeInTheDocument();
  });
});
