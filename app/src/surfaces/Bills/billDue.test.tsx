/**
 * D341 (bills-due): «Fälligkeit ändern» stands in the menu of an opened bill only where the engine says the date may
 * change, asks a reason where the company wants one, and the history names both days. Names and figures are invented.
 */
import { describe, it, expect } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { BASE, ok, renderBills, openBillRow, listFixture, writesOf } from './testKit';
import { parseHistory } from './BillHistory';

const posted = listFixture.bills.find((b) => b.id === 'vbill_2') as (typeof listFixture.bills)[number];
const listWith = (dueChange?: string) =>
  ok({ ...listFixture, bills: listFixture.bills.map((b) => (b.id === posted.id ? { ...b, ...(dueChange === undefined ? {} : { dueChange }) } : b)) });

async function openMenu(dueChange?: string) {
  const calls = renderBills({ ...BASE, list_vendor_bills: listWith(dueChange), change_vendor_bill_due_date: ok({ vendorBillId: posted.id }) });
  const panel = await openBillRow(posted.vendorReference as string);
  await userEvent.click(within(panel).getByRole('button', { name: /^Aktionen/ }));
  return { calls, panel };
}

describe('bills-due', () => {
  it('offers nothing while the engine does not allow it', async () => {
    await openMenu();
    expect(await screen.findByRole('menuitem', { name: 'Gutschrift erfassen' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Fälligkeit ändern' })).toBeNull();
  });

  it('asks the day and the reason, then sends both once', async () => {
    const { calls, panel } = await openMenu('reason');
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Fälligkeit ändern' }));
    const day = within(panel).getByRole('textbox', { name: 'Neue Fälligkeit' });
    fireEvent.change(day, { target: { value: '31.12.2026' } });
    const send = within(panel).getByRole('button', { name: 'Fälligkeit ändern' });
    expect(send).toBeDisabled();
    expect(send).toHaveAttribute('title', 'Grund angeben');
    await userEvent.type(within(panel).getByRole('textbox', { name: 'Grund' }), 'Frist verlängert');
    await userEvent.click(send);
    await waitFor(() => expect(writesOf(calls, 'change_vendor_bill_due_date')).toHaveLength(1));
    expect(writesOf(calls, 'change_vendor_bill_due_date')[0]).toMatchObject({ vendorBillId: posted.id, dueDate: '2026-12-31', reason: 'Frist verlängert' });
  });

  it('reads both days and the reason out of the history', () => {
    const [event] = parseHistory({
      events: [{ at: '2026-07-19T10:00:00Z', kind: 'change_due_date', label: 'x', actor: 'a', detail: { fromDueDate: '2026-07-01', toDueDate: '2026-08-31', reason: 'mehr Zeit' } }],
    });
    expect(event?.due).toEqual({ from: '2026-07-01', to: '2026-08-31', reason: 'mehr Zeit' });
  });
});
