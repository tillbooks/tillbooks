/**
 * D342 (bills-parts): «In Teilen zahlen» stands in the menu of an opened bill only where the engine says so. The last
 * amount is what the others leave, so the parts sent always add up to the bill. Names and figures are invented.
 */
import { describe, it, expect } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { formatMoney } from '../../i18n';
import { BASE, ok, renderBills, openBillRow, listFixture, writesOf } from './testKit';

const posted = listFixture.bills.find((b) => b.id === 'vbill_2') as (typeof listFixture.bills)[number];
const listWith = (extra: Record<string, unknown>) => ok({ ...listFixture, bills: listFixture.bills.map((b) => (b.id === posted.id ? { ...b, ...extra } : b)) });
const PARTS = [
  { dueDate: '2026-08-01', amountMinor: 1000, openMinor: 0 },
  { dueDate: '2026-09-01', amountMinor: posted.payableMinor - 1000, openMinor: posted.payableMinor - 1000 },
];

async function open(extra: Record<string, unknown>) {
  const calls = renderBills({ ...BASE, list_vendor_bills: listWith(extra), set_vendor_bill_parts: ok({ vendorBillId: posted.id }) });
  const panel = await openBillRow(posted.vendorReference as string);
  return { calls, panel };
}
const menu = async (panel: HTMLElement, name: string) => {
  await userEvent.click(within(panel).getByRole('button', { name: /^Aktionen/ }));
  return screen.queryByRole('menuitem', { name });
};

describe('bills-parts', () => {
  it('offers nothing while the engine does not allow it', async () => {
    const { panel } = await open({});
    expect(await menu(panel, 'In Teilen zahlen')).toBeNull();
    expect(within(panel).queryByRole('table', { name: 'In Teilen zahlen' })).toBeNull();
  });

  it('sends the typed parts, the last one as the rest of the bill, once', async () => {
    const { calls, panel } = await open({ partsChange: true });
    await userEvent.click((await menu(panel, 'In Teilen zahlen')) as HTMLElement);
    const save = within(panel).getByRole('button', { name: 'Teile speichern' });
    expect(save).toBeDisabled();
    fireEvent.change(within(panel).getByRole('textbox', { name: 'Teil 1, fällig' }), { target: { value: '01.12.2026' } });
    fireEvent.change(within(panel).getByRole('textbox', { name: 'Teil 1, Betrag' }), { target: { value: '10.00' } });
    fireEvent.change(within(panel).getByRole('textbox', { name: 'Teil 2, fällig' }), { target: { value: '31.12.2026' } });
    expect(within(panel).queryByRole('textbox', { name: 'Teil 2, Betrag' })).toBeNull();
    expect(within(panel).getByLabelText('Teil 2, Betrag')).toHaveTextContent(/^Rest/);
    await userEvent.click(save);
    await waitFor(() => expect(writesOf(calls, 'set_vendor_bill_parts')).toHaveLength(1));
    expect(writesOf(calls, 'set_vendor_bill_parts')[0]).toMatchObject({
      vendorBillId: posted.id,
      parts: [{ dueDate: '2026-12-01', amountMinor: 1000 }, { dueDate: '2026-12-31', amountMinor: posted.payableMinor - 1000 }],
    });
  });

  it('a third part takes half of the rest, and a sum above the bill is not sent', async () => {
    const { panel } = await open({ partsChange: true });
    await userEvent.click((await menu(panel, 'In Teilen zahlen')) as HTMLElement);
    await userEvent.click(within(panel).getByRole('button', { name: /^Teil hinzufügen/ }));
    expect(within(panel).getAllByRole('textbox', { name: /Betrag$/ })).toHaveLength(2);
    fireEvent.change(within(panel).getByRole('textbox', { name: 'Teil 1, Betrag' }), { target: { value: '99999999.00' } });
    expect(within(panel).getByLabelText('Teil 3, Betrag')).toHaveAttribute('data-short', 'true');
    expect(within(panel).getByRole('button', { name: 'Teile speichern' })).toBeDisabled();
  });

  it('shows the parts with what is open, the day due next, and takes them back in one step', async () => {
    const { calls, panel } = await open({ partsChange: true, parts: PARTS, nextDueDate: '2026-09-01' });
    const table = within(panel).getByRole('table', { name: 'In Teilen zahlen' });
    expect(within(table).getAllByRole('row')).toHaveLength(3);
    expect(within(table).getByText('01.08.2026')).toBeInTheDocument();
    // The head says what the next day asks for, not the whole bill.
    expect(within(panel).getByText(/^01\.09\.2026: /)).toHaveTextContent(formatMoney(posted.payableMinor - 1000, posted.currency));
    await userEvent.click((await menu(panel, 'Teile ändern')) as HTMLElement);
    await userEvent.click(within(panel).getByRole('button', { name: 'Wieder in einer Summe' }));
    await waitFor(() => expect(writesOf(calls, 'set_vendor_bill_parts')).toHaveLength(1));
    expect(writesOf(calls, 'set_vendor_bill_parts')[0]).toMatchObject({ parts: [] });
  });
});
