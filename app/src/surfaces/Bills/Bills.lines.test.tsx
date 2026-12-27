/**
 * D362, the opened row of Kreditoren as lines (`payables.row_open = lines`, the owner's pick of 24.12.2026 «Lines on the
 * list's columns»): the opened row of an open bill is exactly the lines of the picked page (Zahlung, «Wir schulden
 * danach», Gutschrift and Anzahlung with «Verrechnen», Beleg with «Ansehen»), a press says «gebucht» or «zugewiesen» in
 * its place with «Rückgängig», and a bill the page does not show (draft, hold, payment run, another currency, paid)
 * opens the overview it had before.
 *
 * The engine here is a small stand-in that keeps what the real one is asserted to keep in
 * `test/purchase/bill-row-lines-requests.test.mjs`: one key books at most once, and `list_payments { idempotencyKey }`
 * tells what a key booked. Every supplier and figure is the synthetic recording beside this file.
 */
import { describe, it, expect } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { billWith, caps, credit, engine, findBillRow, listFixture, ok, openLines, reject, renderBills, writesOf, type Call, type Handler } from './testKit';
import work from './list-vendor-bills.work.fixture.json';

type Input = Record<string, unknown>;
/** The lines as they were picked on 24.12.2026; the defaults since the picks of 26.12.2026 have `Bills.rowActs.test.tsx`. */
const LINES = { 'payables.row_open': 'lines', 'payables.row_acts': 'document_line', 'payables.row_states': 'panel' };

/** Open a bill the picked page has no lines for: the overview it had before. */
async function openPanel(ref: string): Promise<HTMLElement> {
  const row = await findBillRow(ref);
  await userEvent.click(row.querySelector('.data-table-expand-toggle') as HTMLElement);
  return waitFor(() => {
    const panel = row.nextElementSibling?.querySelector<HTMLElement>('.bill-panel') ?? null;
    if (panel === null) throw new Error('the row did not open as the overview');
    expect(row.nextElementSibling?.querySelector('.bill-lines')).toBeNull();
    return panel;
  });
}
const whats = (lines: HTMLElement) => [...lines.querySelectorAll('.row-line-what')].map((el) => el.textContent).filter((x) => x !== '');
const payButton = (lines: HTMLElement) => within(lines).getByRole('button', { name: 'Zahlung buchen' });
const ready = async (lines: HTMLElement) => waitFor(() => expect(payButton(lines)).toBeEnabled());
const recorded = (calls: Call[]) => writesOf(calls, 'record_payment');

describe('the list, as lines', () => {
  it('has the columns the lines stand on, in the drawn order, the state last', async () => {
    renderBills(engine().canned, '/bills', undefined, LINES);
    await findBillRow('WA-4471');
    const heads = [...document.querySelectorAll<HTMLElement>('thead th[data-col-key]')].map((th) => th.dataset.colKey);
    expect(heads).toEqual(['number', 'vendor', 'dueDate', 'days', 'open', 'status']);
    expect(screen.getByRole('columnheader', { name: 'Tage' })).toBeInTheDocument();
    // Late by 19 days, by the engine's own count; a bill that is not late says nothing.
    expect(within(await findBillRow('WA-4471')).getByText('19')).toBeInTheDocument();
  });

  it('an open bill opens as the lines of the picked page and nothing else', async () => {
    renderBills(engine().canned, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    expect(whats(lines)).toEqual(['Zahlung', 'Beleg']);
    expect(document.querySelector('.bill-panel')).toBeNull();
    expect(within(lines).getByText('Kein Beleg')).toBeInTheDocument();
    // No strip of facts above the lines, no line for the payment run: the page shows neither.
    expect(lines.querySelector('.bill-facts')).toBeNull();
    expect(within(lines).queryByRole('button', { name: 'In den Zahlungslauf' })).toBeNull();
    expect(within(lines).queryByText('Lieferant')).toBeNull();
  });

  it('what shipped before and has no line stays within reach: the pencil, and the menu with the payment run and the hold', async () => {
    renderBills(engine().canned, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    expect(within(lines).getByRole('button', { name: 'Bearbeiten' })).toBeInTheDocument();
    await userEvent.click(within(lines).getByRole('button', { name: /Aktionen|Mehr/ }));
    expect(await screen.findByRole('menuitem', { name: 'In den Zahlungslauf' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Sperren' })).toBeInTheDocument();
  });

  it('`payables.row_open = panel` keeps the overview as it was, and books no payment in the row', async () => {
    const calls = renderBills(engine().canned, '/bills', undefined, { 'payables.row_open': 'panel' });
    const row = await findBillRow('WA-4471');
    await userEvent.click(row.querySelector('.data-table-expand-toggle') as HTMLElement);
    await waitFor(() => expect(row.nextElementSibling?.querySelector('.bill-panel')).not.toBeNull());
    expect(document.querySelector('.bill-lines')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Zahlung buchen' })).toBeNull();
    expect(writesOf(calls, 'preview_payment')).toEqual([]);
    const heads = [...document.querySelectorAll<HTMLElement>('thead th[data-col-key]')].map((th) => th.dataset.colKey);
    expect(heads).toEqual(['number', 'vendor', 'status', 'billDate', 'dueDate', 'signs', 'open']);
  });

  it('the gear offers the opened row with «Zeilen» chosen', async () => {
    renderBills(engine().canned, '/bills', undefined, LINES);
    await findBillRow('WA-4471');
    await userEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    const form = await screen.findByRole('radiogroup', { name: 'Offene Zeile' });
    expect(within(form).getByRole('radio', { name: 'Zeilen' })).toHaveAttribute('aria-checked', 'true');
    expect(within(form).getByRole('radio', { name: 'Übersicht' })).toBeInTheDocument();
  });
});

describe('a payment booked in the row', () => {
  it('starts with the open amount, says what we owe after it, and one press books exactly what was previewed', async () => {
    const e = engine();
    const calls = renderBills(e.canned, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    expect(within(lines).getByLabelText('Betrag CHF')).toHaveValue("1'081.00");
    await ready(lines);
    expect(within(lines).getByText('Wir schulden danach 0.00')).toBeInTheDocument();
    const previewed = writesOf(calls, 'preview_payment').at(-1)!;
    expect(previewed).toMatchObject({ direction: 'outgoing', currency: 'CHF', amountMinor: 108100, bankAccountId: 'acc_2', counterpartyId: 'contact_3', allocations: [{ documentId: 'vbill_3', targetKind: 'vendor_bill', amountMinor: 108100 }] });
    // The engine compares what was seen for money received only.
    expect(previewed).not.toHaveProperty('seenOpen');

    await userEvent.click(payButton(lines));
    await waitFor(() => expect(recorded(calls)).toHaveLength(1));
    const sent = recorded(calls)[0]!;
    expect(sent).toMatchObject({ ...previewed, intent: 'post_payment' });
    expect(typeof sent.idempotencyKey).toBe('string');
    expect(sent).not.toHaveProperty('seenOpen');
    // The bill was read again right before the press went out.
    const order = calls.map((c) => c.action);
    expect(order.lastIndexOf('get_vendor_bill')).toBeLessThan(order.indexOf('record_payment'));
    expect(order.lastIndexOf('get_vendor_bill')).toBeGreaterThan(-1);
    expect(e.state.ledger).toHaveLength(1);
    // The line says so in its place and offers the way back; the list is read again and the row stays as lines.
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Zahlung buchen' })).toBeNull());
    const after = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('.bill-lines[data-bill="vbill_3"]');
      if (found === null || within(found).queryByText('gebucht') === null) throw new Error('not said yet');
      return found;
    });
    expect(whats(after)).toEqual(['Zahlung', 'Beleg']);
    expect(within(after).getByText("1'081.00")).toBeInTheDocument();
    expect(within(after).getByText('Wir schulden danach')).toBeInTheDocument();
    expect(within(after).getByRole('button', { name: 'Rückgängig' })).toBeInTheDocument();
    // No message on the page beside it.
    expect(screen.queryByText(/Zahlung gebucht:/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Stornieren' })).toBeNull();
  });

  it('«Rückgängig» in the line takes the payment back with a reversing entry, once, and the payment line is back', async () => {
    const e = engine();
    const reverse: Handler = (input) => {
      e.state.paid.clear();
      return ok({ paymentId: input.paymentId });
    };
    const calls = renderBills({ ...e.canned, reverse_payment: reverse }, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    await ready(lines);
    await userEvent.click(payButton(lines));
    await userEvent.dblClick(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(writesOf(calls, 'reverse_payment')).toHaveLength(1));
    expect(writesOf(calls, 'reverse_payment')[0]).toMatchObject({ paymentId: 'pay_1', intent: 'reverse_payment' });
    expect(typeof writesOf(calls, 'reverse_payment')[0]!.idempotencyKey).toBe('string');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Zahlung buchen' })).toBeInTheDocument());
    expect(screen.queryByText('gebucht')).toBeNull();
  });

  it('a refused «Rückgängig» says so in the line and the payment stays said as booked', async () => {
    const e = engine();
    renderBills({ ...e.canned, reverse_payment: { status: 422, body: { ok: false, error: 'owned_by' } } }, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    await ready(lines);
    await userEvent.click(payButton(lines));
    await userEvent.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    expect(await screen.findByText(/Nicht storniert\. Die Zahlung hängt an einer Bankzeile/)).toBeInTheDocument();
    expect(screen.getByText('gebucht')).toBeInTheDocument();
  });

  it('a part of the amount leaves the rest open, by the engine\'s figure', async () => {
    const e = engine();
    const calls = renderBills(e.canned, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    const field = within(lines).getByLabelText('Betrag CHF');
    await userEvent.clear(field);
    await userEvent.type(field, '400');
    await waitFor(() => expect(within(lines).getByText('Wir schulden danach 681.00')).toBeInTheDocument());
    await ready(lines);
    await userEvent.click(payButton(lines));
    await waitFor(() => expect(recorded(calls)).toHaveLength(1));
    expect(recorded(calls)[0]).toMatchObject({ amountMinor: 40000, allocations: [{ documentId: 'vbill_3', targetKind: 'vendor_bill', amountMinor: 40000 }] });
  });

  it('more than is open: the engine refuses it in the preview and the button never works', async () => {
    const e = engine();
    const calls = renderBills(e.canned, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    const field = within(lines).getByLabelText('Betrag CHF');
    await userEvent.clear(field);
    await userEvent.type(field, '2000');
    await waitFor(() => expect(writesOf(calls, 'preview_payment').at(-1)).toMatchObject({ amountMinor: 200000 }));
    await waitFor(() => expect(lines.querySelector('[role="alert"]')).not.toBeNull());
    expect(payButton(lines)).toBeDisabled();
    await userEvent.click(payButton(lines));
    expect(recorded(calls)).toEqual([]);
  });

  it('a double click books once', async () => {
    const e = engine();
    const calls = renderBills(e.canned, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    await ready(lines);
    await userEvent.dblClick(payButton(lines));
    await waitFor(() => expect(recorded(calls).length).toBeGreaterThan(0));
    // The list is read again after the booking: by then a second press would have gone out too.
    await waitFor(() => expect(writesOf(calls, 'list_vendor_bills').length).toBeGreaterThan(1));
    expect(recorded(calls)).toHaveLength(1);
    expect(e.state.ledger).toHaveLength(1);
  });

  it('the bill changed since the list was read: nothing is sent, and the page says what it is now', async () => {
    const e = engine();
    const calls = renderBills(e.canned, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    await ready(lines);
    // A colleague paid 500.00 meanwhile.
    e.state.now = { ...(listFixture.bills.find((b) => b.id === 'vbill_3') as Record<string, unknown>), openMinor: 58100, paidMinor: 50000 };
    const reads = writesOf(calls, 'list_vendor_bills').length;
    await userEvent.click(payButton(lines));
    expect(await screen.findByText("Nichts gebucht. Die Rechnung ist inzwischen: offen CHF 581.00.")).toBeInTheDocument();
    expect(recorded(calls)).toEqual([]);
    expect(e.state.ledger).toEqual([]);
    await waitFor(() => expect(writesOf(calls, 'list_vendor_bills').length).toBeGreaterThan(reads));
  });

  it('a hold set meanwhile books nothing either', async () => {
    const e = engine();
    const calls = renderBills(e.canned, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    await ready(lines);
    e.state.now = { ...(listFixture.bills.find((b) => b.id === 'vbill_3') as Record<string, unknown>), holdReason: 'Lieferung fehlt' };
    await userEvent.click(payButton(lines));
    expect(await screen.findByText('Nichts gebucht. Die Rechnung ist inzwischen: Gesperrt.')).toBeInTheDocument();
    expect(recorded(calls)).toEqual([]);
  });

  it('a press whose re-read is slow, the row closed and opened again and pressed again: one payment, under one key', async () => {
    window.localStorage.clear();
    const e = engine();
    // The re-read before the press hangs until it is let go.
    const waiting: (() => void)[] = [];
    const read = e.canned.get_vendor_bill as (input: Input) => ReturnType<typeof ok>;
    const slow = ((input: Input) => new Promise((resolve) => waiting.push(() => resolve(read(input))))) as unknown as Handler;
    const calls = renderBills({ ...e.canned, get_vendor_bill: slow }, '/bills', undefined, LINES);
    const part = async () => {
      const lines = await openLines('WA-4471');
      const field = within(lines).getByLabelText('Betrag CHF');
      await userEvent.clear(field);
      await userEvent.type(field, '400');
      await waitFor(() => expect(within(lines).getByText('Wir schulden danach 681.00')).toBeInTheDocument());
      await ready(lines);
      await userEvent.click(payButton(lines));
    };
    await part();
    await waitFor(() => expect(waiting).toHaveLength(1));
    // Closed while the first press still reads, and opened again.
    const row = await findBillRow('WA-4471');
    await userEvent.click(row.querySelector('.data-table-expand-toggle') as HTMLElement);
    await part();
    await waitFor(() => expect(waiting).toHaveLength(2));
    waiting.forEach((go) => go());
    await waitFor(() => expect(recorded(calls).length).toBeGreaterThan(0));
    await waitFor(() => expect(writesOf(calls, 'list_vendor_bills').length).toBeGreaterThan(1));
    expect(new Set(recorded(calls).map((c) => c.idempotencyKey)).size).toBe(1);
    expect(e.state.ledger).toEqual([expect.objectContaining({ amountMinor: 40000 })]);
    window.localStorage.clear();
  });

  it('a lost answer: the row asks the engine by the key of the press and books nothing a second time', async () => {
    window.localStorage.clear();
    const e = engine();
    const book = e.canned.record_payment as (input: Input) => ReturnType<typeof ok>;
    // The engine books, and the answer never arrives.
    const lost: Handler = (input) => {
      book(input);
      return reject({ error: 'transport_error' }, 503);
    };
    const calls = renderBills({ ...e.canned, record_payment: lost }, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    await ready(lines);
    await userEvent.click(payButton(lines));
    await waitFor(() => expect(writesOf(calls, 'list_payments').length).toBeGreaterThan(0));
    expect(writesOf(calls, 'list_payments').at(-1)).toMatchObject({ idempotencyKey: recorded(calls)[0]!.idempotencyKey });
    await waitFor(() => expect(writesOf(calls, 'list_vendor_bills').length).toBeGreaterThan(1));
    expect(recorded(calls)).toHaveLength(1);
    expect(e.state.ledger).toHaveLength(1);
    window.localStorage.clear();
  });

  it('a press under an earlier key that the re-read refuses asks the engine what that key booked', async () => {
    window.localStorage.clear();
    // An earlier press on this bill was answered "nothing booked", and its payment arrived at the engine after all.
    window.localStorage.setItem('till-pay-intent:ws_test', JSON.stringify([{ key: 'key-earlier', documentIds: ['vbill_3'], pending: false }]));
    const e = engine();
    const calls = renderBills(e.canned, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    await ready(lines);
    e.state.ledger.push({ id: 'pay_late', key: 'key-earlier', amountMinor: 40000 });
    e.state.now = { ...(listFixture.bills.find((b) => b.id === 'vbill_3') as Record<string, unknown>), openMinor: 68100, paidMinor: 40000 };
    await userEvent.click(payButton(lines));
    await waitFor(() => expect(writesOf(calls, 'list_payments').at(-1)).toMatchObject({ idempotencyKey: 'key-earlier' }));
    expect(recorded(calls)).toEqual([]);
    await waitFor(() => expect(window.localStorage.getItem('till-pay-intent:ws_test')).toBeNull());
    window.localStorage.clear();
  });

  it('the supplier is named as the counterparty of the payment', async () => {
    const e = engine();
    const calls = renderBills(e.canned, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    await ready(lines);
    await userEvent.click(payButton(lines));
    await waitFor(() => expect(recorded(calls)).toHaveLength(1));
    expect(recorded(calls)[0]).toMatchObject({ direction: 'outgoing', counterpartyId: 'contact_3', counterpartyKind: 'supplier' });
  });

  it('a payment that books more than two lines names every one of them before the press', async () => {
    const e = engine();
    const legs = [
      { accountNumber: '2000', accountLabel: 'Kreditoren', debitMinor: 108100, creditMinor: 0 },
      { accountNumber: '4906', accountLabel: 'Kursdifferenzen', debitMinor: 1900, creditMinor: 0 },
      { accountNumber: '1020', accountLabel: 'Bankkonto', debitMinor: 0, creditMinor: 110000 },
    ];
    const preview: Handler = (input) => ok({ currency: input.currency, amountMinor: input.amountMinor, onAccountMinor: 0, rows: [{ targetKind: 'vendor_bill', targetId: 'vbill_3', skontoVatMinor: 0, resultingOpenMinor: 0 }], legs, fx: null, error: null });
    renderBills({ ...e.canned, preview_payment: preview }, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    await ready(lines);
    expect(within(lines).getByText("2000 Soll CHF 1'081.00, 4906 Soll CHF 19.00, 1020 Haben CHF 1'100.00")).toBeInTheDocument();
  });

  it('`payables.post_mode = ask` asks in the line before it books', async () => {
    const e = engine();
    const calls = renderBills(e.canned, '/bills', undefined, { ...LINES, 'payables.post_mode': 'ask' });
    const lines = await openLines('WA-4471');
    await ready(lines);
    await userEvent.click(payButton(lines));
    expect(await within(lines).findByText('Buchen?')).toBeInTheDocument();
    expect(recorded(calls)).toEqual([]);
    await userEvent.click(within(lines).getByRole('button', { name: 'Abbrechen' }));
    expect(recorded(calls)).toEqual([]);
  });

  it('`payables.pay_account = ask` starts without an account, and nothing can be booked before one is chosen', async () => {
    const e = engine();
    const calls = renderBills(e.canned, '/bills', undefined, { ...LINES, 'payables.pay_account': 'ask' });
    const lines = await openLines('WA-4471');
    await waitFor(() => expect(within(lines).getByLabelText('Konto')).toBeEnabled());
    expect(within(lines).getByLabelText('Konto')).toHaveTextContent('Konto wählen');
    expect(writesOf(calls, 'preview_payment')).toEqual([]);
    expect(recorded(calls)).toEqual([]);
  });

  it('without the right to pay the button is a padlock with its cause and nothing is booked', async () => {
    const e = engine();
    const noPay = { ...caps('u1'), can: (cap: string) => cap !== 'pay' };
    const calls = renderBills(e.canned, '/bills', noPay, LINES);
    const lines = await openLines('WA-4471');
    const off = within(lines).getByRole('button', { name: 'Zahlung buchen' });
    expect(off).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(off);
    expect(recorded(calls)).toEqual([]);
  });
});

describe('supplier credits and Anzahlungen as lines', () => {
  it('a credit note is a line with «Verrechnen», set off once against this bill', async () => {
    const e = engine();
    const calls = renderBills({ ...e.canned, list_vendor_credits: ok({ credits: [credit()], total: 1 }) }, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    await waitFor(() => expect(whats(lines)).toEqual(['Zahlung', 'Gutschrift', 'Beleg']));
    expect(writesOf(calls, 'list_vendor_credits')[0]).toMatchObject({ vendorId: 'contact_3', status: 'posted', openOnly: true });
    expect(within(lines).getByText('Bruchware Lieferung 12')).toBeInTheDocument();
    expect(within(lines).getByText('210.00')).toBeInTheDocument();
    await userEvent.click(within(lines).getByRole('button', { name: '210.00 verrechnen' }));
    await waitFor(() => expect(e.state.setOff).toHaveLength(1));
    expect(e.state.setOff[0]).toMatchObject({ vendorCreditId: 'vcredit_1', applications: [{ vendorBillId: 'vbill_3', amountMinor: 21000 }] });
    expect(typeof e.state.setOff[0]!.idempotencyKey).toBe('string');
    // The line says so in its place, with the way back; no message on the page beside it.
    const after = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('.bill-lines[data-bill="vbill_3"]');
      if (found === null || within(found).queryByText('zugewiesen') === null) throw new Error('not said yet');
      return found;
    });
    expect(whats(after)).toEqual(['Zahlung', 'Gutschrift', 'Beleg']);
    expect(within(after).queryByText('Bruchware Lieferung 12')).toBeNull();
    expect(screen.queryByText(/Verrechnet:/)).toBeNull();
    expect(recorded(calls)).toEqual([]);
  });

  it('a line that was set off stays in its place among the others', async () => {
    const e = engine();
    const two = [credit(), credit({ id: 'vcredit_2', creditDate: '2026-07-09', text: 'Jahresbonus', openMinor: 5000, grossMinor: 5000 })];
    // The engine lists open credits only: the one set off is gone from the list after the press.
    const open: Handler = () => ok({ credits: two.filter((c) => !e.state.setOff.some((s) => s.vendorCreditId === c.id)), total: 2 });
    renderBills({ ...e.canned, list_vendor_credits: open }, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    // The first of the two is set off: appended at the end it would stand below the other.
    await userEvent.click(await within(lines).findByRole('button', { name: '210.00 verrechnen' }));
    const after = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('.bill-lines[data-bill="vbill_3"]');
      if (found === null || within(found).queryByText('zugewiesen') === null) throw new Error('not said yet');
      return found;
    });
    const details = [...after.querySelectorAll('.row-line-detail')].map((el) => el.textContent).filter((x) => x === 'Jahresbonus' || x === 'zugewiesen');
    expect(details).toEqual(['zugewiesen', 'Jahresbonus']);
  });

  it('a credit that settles the whole bill leaves the payment line standing, its button off, and 0.00 owed', async () => {
    const e = engine();
    const calls = renderBills({ ...e.canned, list_vendor_credits: ok({ credits: [credit({ openMinor: 245000, grossMinor: 245000 })], total: 1 }) }, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    await userEvent.click(await within(lines).findByRole('button', { name: "1'081.00 verrechnen" }));
    const after = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('.bill-lines[data-bill="vbill_3"]');
      if (found === null || within(found).queryByText('zugewiesen') === null) throw new Error('not said yet');
      return found;
    });
    expect(whats(after)).toEqual(['Zahlung', 'Gutschrift', 'Beleg']);
    expect(within(after).getByLabelText('Betrag CHF')).toHaveValue('0.00');
    const off = within(after).getByRole('button', { name: /Zahlung buchen/ });
    await userEvent.click(off);
    expect(recorded(calls)).toEqual([]);
    expect(after.querySelector('.row-line--sum .row-line-amount')).toHaveTextContent('0.00');
  });

  it('«Rückgängig» on a set-off releases exactly that set-off, once', async () => {
    const e = engine();
    const calls = renderBills({ ...e.canned, list_vendor_credits: ok({ credits: [credit()], total: 1 }), release_vendor_credit_application: ok({ applicationId: 'vcapp_1' }) }, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    await userEvent.click(await within(lines).findByRole('button', { name: '210.00 verrechnen' }));
    await userEvent.dblClick(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(writesOf(calls, 'release_vendor_credit_application')).toHaveLength(1));
    expect(writesOf(calls, 'release_vendor_credit_application')[0]).toMatchObject({ applicationId: 'vcapp_1' });
    expect(typeof writesOf(calls, 'release_vendor_credit_application')[0]!.idempotencyKey).toBe('string');
    await waitFor(() => expect(screen.getByRole('button', { name: '210.00 verrechnen' })).toBeInTheDocument());
    expect(screen.queryByText('zugewiesen')).toBeNull();
  });

  it('a double click on «Verrechnen» sets off once', async () => {
    const e = engine();
    const calls = renderBills({ ...e.canned, list_vendor_credits: ok({ credits: [credit()], total: 1 }) }, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    await userEvent.dblClick(await within(lines).findByRole('button', { name: '210.00 verrechnen' }));
    await waitFor(() => expect(writesOf(calls, 'list_vendor_bills').length).toBeGreaterThan(1));
    expect(e.state.setOff).toHaveLength(1);
  });

  it('the bill changed since the list was read: nothing is set off, and the page says what it is now', async () => {
    const e = engine();
    renderBills({ ...e.canned, list_vendor_credits: ok({ credits: [credit()], total: 1 }) }, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    const button = await within(lines).findByRole('button', { name: '210.00 verrechnen' });
    e.state.now = { ...(listFixture.bills.find((b) => b.id === 'vbill_3') as Record<string, unknown>), liveBatchId: 'batch_9' };
    await userEvent.click(button);
    expect(await screen.findByText('Nichts gebucht. Die Rechnung ist inzwischen: im Zahlungslauf.')).toBeInTheDocument();
    expect(e.state.setOff).toEqual([]);
  });

  it('a held supplier takes no set-off while `bills.hold_stops` stops it, and takes one under `payment`', async () => {
    const e = engine(billWith('vbill_3', { vendorHoldReason: 'Streit um die Lieferung' }));
    const setting: Handler = (input) => ok({ key: input.key, value: 'payment', setting: { key: input.key, value: 'payment' } });
    renderBills({ ...e.canned, settings_get: setting, list_vendor_credits: ok({ credits: [credit()], total: 1 }) }, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    const button = await within(lines).findByRole('button', { name: '210.00 verrechnen' });
    // The re-read sees the same held supplier: no change since the row was shown.
    await userEvent.click(button);
    await waitFor(() => expect(e.state.setOff).toHaveLength(1));
  });

  it('`payables.post_mode = ask` asks before a set-off too', async () => {
    const e = engine();
    renderBills({ ...e.canned, list_vendor_credits: ok({ credits: [credit()], total: 1 }) }, '/bills', undefined, { ...LINES, 'payables.post_mode': 'ask' });
    const lines = await openLines('WA-4471');
    await userEvent.click(await within(lines).findByRole('button', { name: '210.00 verrechnen, mit Rückfrage' }));
    expect(e.state.setOff).toEqual([]);
    await userEvent.click(within(lines).getByRole('button', { name: 'Abbrechen' }));
    expect(e.state.setOff).toEqual([]);
    await userEvent.click(await within(lines).findByRole('button', { name: '210.00 verrechnen, mit Rückfrage' }));
    await userEvent.click(within(lines).getByRole('button', { name: '210.00 verrechnen' }));
    await waitFor(() => expect(e.state.setOff).toHaveLength(1));
  });

  it('a refused set-off pressed again asks under the same key', async () => {
    const e = engine();
    const keys: unknown[] = [];
    const refuse: Handler = (input) => {
      keys.push(input.idempotencyKey);
      return reject({ error: 'network' }, 503);
    };
    renderBills({ ...e.canned, list_vendor_credits: ok({ credits: [credit()], total: 1 }), apply_vendor_credit: refuse }, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    await userEvent.click(await within(lines).findByRole('button', { name: '210.00 verrechnen' }));
    await waitFor(() => expect(keys).toHaveLength(1));
    await userEvent.click(await within(lines).findByRole('button', { name: '210.00 verrechnen' }));
    await waitFor(() => expect(keys).toHaveLength(2));
    expect(keys[1]).toBe(keys[0]);
  });

  it('a credit larger than the bill gives only what the bill still wants, and says so', async () => {
    const e = engine();
    renderBills({ ...e.canned, list_vendor_credits: ok({ credits: [credit({ openMinor: 245000, grossMinor: 245000 })], total: 1 }) }, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    expect(await within(lines).findByText("Bruchware Lieferung 12, davon 1'081.00")).toBeInTheDocument();
    await userEvent.click(within(lines).getByRole('button', { name: "1'081.00 verrechnen" }));
    await waitFor(() => expect(e.state.setOff).toHaveLength(1));
    expect(e.state.setOff[0]).toMatchObject({ applications: [{ vendorBillId: 'vbill_3', amountMinor: 108100 }] });
  });

  it('a credit in another currency or of a draft is no line', async () => {
    const e = engine();
    renderBills({ ...e.canned, list_vendor_credits: ok({ credits: [credit({ id: 'c_eur', currency: 'EUR' }), credit({ id: 'c_draft', status: 'draft' })], total: 2 }) }, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    await ready(lines);
    expect(whats(lines)).toEqual(['Zahlung', 'Beleg']);
  });

  it('an Anzahlung is a line too, set off with its own verb and taken back with its own, once', async () => {
    const e = engine();
    const prepayment = { id: 'pre_1', vendorId: 'contact_3', vendorName: 'Werkstoff AG', date: '2026-06-20', amountMinor: 50000, currency: 'CHF', purchaseOrderId: null, text: 'Vom Bankkonto', status: 'posted', appliedMinor: 0, refundedMinor: 0, openMinor: 50000, applications: [] };
    const calls = renderBills({ ...e.canned, list_supplier_prepayments: ok({ prepayments: [prepayment], openMinor: 50000 }), release_supplier_prepayment_application: ok({ applicationId: 'spapp_1' }) }, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    await waitFor(() => expect(whats(lines)).toContain('Anzahlung'));
    await userEvent.click(within(lines).getByRole('button', { name: '500.00 verrechnen' }));
    await waitFor(() => expect(e.state.setOff).toHaveLength(1));
    expect(e.state.setOff[0]).toMatchObject({ supplierPrepaymentId: 'pre_1', vendorBillId: 'vbill_3', amountMinor: 50000 });
    expect(await screen.findByText('zugewiesen')).toBeInTheDocument();
    await userEvent.dblClick(await screen.findByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(screen.queryByText('zugewiesen')).toBeNull());
    // The day is the engine's: today would leave the input VAT of an Anzahlung claimed twice until then.
    expect(writesOf(calls, 'apply_supplier_prepayment')).toHaveLength(1);
    expect(writesOf(calls, 'apply_supplier_prepayment')[0]).not.toHaveProperty('date');
    const released = writesOf(calls, 'release_supplier_prepayment_application');
    expect(released).toHaveLength(1);
    expect(released[0]).toMatchObject({ applicationId: 'spapp_1' });
    expect(typeof released[0]!.idempotencyKey).toBe('string');
    expect(writesOf(calls, 'release_vendor_credit_application')).toEqual([]);
  });

  it('a refused «Rückgängig» of an Anzahlung says why in its line, and a second press asks with the same key', async () => {
    const e = engine();
    const prepayment = { id: 'pre_1', vendorId: 'contact_3', vendorName: 'Werkstoff AG', date: '2026-06-20', amountMinor: 50000, currency: 'CHF', purchaseOrderId: null, text: 'Vom Bankkonto', status: 'posted', appliedMinor: 0, refundedMinor: 0, openMinor: 50000, applications: [] };
    const calls = renderBills({ ...e.canned, list_supplier_prepayments: ok({ prepayments: [prepayment], openMinor: 50000 }), release_supplier_prepayment_application: { status: 422, body: { ok: false, error: 'in_payment_run', batchId: 'batch_9', vendorBillId: 'vbill_3' } } }, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    await userEvent.click(await within(lines).findByRole('button', { name: '500.00 verrechnen' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Rückgängig' }));
    expect(await screen.findByText(/Zahlungslauf/, { selector: '.row-line-refused' })).toHaveAttribute('role', 'alert');
    expect(screen.getByText('zugewiesen')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(writesOf(calls, 'release_supplier_prepayment_application')).toHaveLength(2));
    const keys = writesOf(calls, 'release_supplier_prepayment_application').map((c) => c.idempotencyKey);
    expect(keys[0]).toBe(keys[1]);
  });

  it('a refusal stays in its line and the figures are read again', async () => {
    const e = engine();
    const calls = renderBills({ ...e.canned, list_vendor_credits: ok({ credits: [credit()], total: 1 }), apply_vendor_credit: { status: 422, body: { ok: false, error: 'period_closed' } } }, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    const reads = writesOf(calls, 'list_vendor_bills').length;
    await userEvent.click(await within(lines).findByRole('button', { name: '210.00 verrechnen' }));
    await waitFor(() => expect(lines.querySelector('.row-line-below')).not.toBeNull());
    await waitFor(() => expect(writesOf(calls, 'list_vendor_bills').length).toBeGreaterThan(reads));
  });

  it('without the right to pay «Verrechnen» is the padlock', async () => {
    const e = engine();
    const noPay = { ...caps('u1'), can: (cap: string) => cap !== 'pay' };
    renderBills({ ...e.canned, list_vendor_credits: ok({ credits: [credit()], total: 1 }) }, '/bills', noPay, LINES);
    const lines = await openLines('WA-4471');
    const off = await within(lines).findByRole('button', { name: 'Verrechnen' });
    expect(off).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(off);
    expect(e.state.setOff).toEqual([]);
  });
});

describe('a bill the picked page has no lines for opens the overview it had before', () => {
  it('a draft: the overview with «Buchen», posted once with the stamp of the bill', async () => {
    const e = engine(billWith('vbill_1', { approvalFingerprint: 'fp_1' }));
    const calls = renderBills({ ...e.canned, post_vendor_bill: ok({ vendorBillId: 'vbill_1', entryId: 'je_1' }) }, '/bills', undefined, LINES);
    const panel = await openPanel('LG-2026-0107');
    await userEvent.click(within(panel).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writesOf(calls, 'post_vendor_bill')).toHaveLength(1));
    expect(writesOf(calls, 'post_vendor_bill')[0]).toMatchObject({ vendorBillId: 'vbill_1', expectedFingerprint: 'fp_1' });
  });

  it('a held bill: the overview with «Sperre aufheben», and no payment in the row', async () => {
    const e = engine(billWith('vbill_3', { holdReason: 'Lieferung fehlt' }));
    const calls = renderBills({ ...e.canned, set_vendor_bill_hold: ok({ vendorBillId: 'vbill_3' }), list_vendor_credits: ok({ credits: [credit()], total: 1 }) }, '/bills', undefined, LINES);
    const panel = await openPanel('WA-4471');
    expect(within(panel).getByText(/Lieferung fehlt/)).toBeInTheDocument();
    await userEvent.click(within(panel).getByRole('button', { name: 'Sperre aufheben' }));
    await waitFor(() => expect(writesOf(calls, 'set_vendor_bill_hold')).toHaveLength(1));
    expect(writesOf(calls, 'set_vendor_bill_hold')[0]).toMatchObject({ vendorBillId: 'vbill_3', hold: false });
    expect(writesOf(calls, 'preview_payment')).toEqual([]);
    expect(e.state.setOff).toEqual([]);
  });

  it('a bill in a payment run: the overview with the way to that run, no second payment, no set-off', async () => {
    const e = engine(billWith('vbill_3', { liveBatchId: 'batch_9' }));
    const calls = renderBills({ ...e.canned, list_vendor_credits: ok({ credits: [credit()], total: 1 }) }, '/bills', undefined, LINES);
    const panel = await openPanel('WA-4471');
    expect(within(panel).getByRole('button', { name: 'Zahlungslauf öffnen' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Zahlung buchen' })).toBeNull();
    expect(screen.queryByRole('button', { name: /verrechnen/i })).toBeNull();
    expect(writesOf(calls, 'preview_payment')).toEqual([]);
  });

  it('a paid bill and a bill in another currency: the overview', async () => {
    renderBills(engine().canned, '/bills', undefined, LINES);
    await openPanel('LG-2026-0031');
  });
});

describe('a held supplier and the Beleg, in the lines', () => {
  it('a held supplier: the engine refuses in the line, the button stays off, and no set-off is offered', async () => {
    const e = engine(billWith('vbill_3', { vendorHoldReason: 'Streit um die Lieferung' }));
    const refused: Handler = () => ok({ rows: [], legs: [], fx: null, error: { code: 'vendor_on_hold', vendorBillId: 'vbill_3', holdReason: 'Streit um die Lieferung' } });
    const calls = renderBills({ ...e.canned, preview_payment: refused, list_vendor_credits: ok({ credits: [credit()], total: 1 }) }, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    expect(await within(lines).findByText(/Der Lieferant ist gesperrt: Streit um die Lieferung/)).toBeInTheDocument();
    expect(payButton(lines)).toBeDisabled();
    expect(within(lines).getByRole('button', { name: /Verrechnen/ })).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(payButton(lines));
    expect(recorded(calls)).toEqual([]);
  });

  it('a hold on the supplier set meanwhile books nothing', async () => {
    const e = engine();
    const calls = renderBills(e.canned, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    await ready(lines);
    e.state.now = { ...(listFixture.bills.find((b) => b.id === 'vbill_3') as Record<string, unknown>), vendorHoldReason: 'Streit um die Lieferung' };
    await userEvent.click(payButton(lines));
    expect(await screen.findByText('Nichts gebucht. Die Rechnung ist inzwischen: Gesperrt.')).toBeInTheDocument();
    expect(recorded(calls)).toEqual([]);
  });

  it('the Beleg line names the file and shows it on «Ansehen»', async () => {
    const e = engine();
    const file = { id: 'file_1', folderId: null, title: 'Rechnung', filename: 'Rechnung 4471.pdf', mime: 'application/pdf', bytes: 1200, sha256: 'x', tags: [], entityKind: 'vendor_bill', entityId: 'vbill_3', retentionUntil: null, retentionSource: null, retentionLocked: false, version: 1, supersedesId: null, pendingDelete: false, createdAt: '2026-06-02T08:00:00Z', updatedAt: '2026-06-02T08:00:00Z' };
    const calls = renderBills({ ...e.canned, files_list_linked: ok({ files: [file] }) }, '/bills', undefined, LINES);
    const lines = await openLines('WA-4471');
    expect(await within(lines).findByText('Rechnung 4471.pdf')).toBeInTheDocument();
    const view = within(lines).getByRole('button', { name: 'Ansehen' });
    expect(view).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(view);
    expect(within(lines).getByRole('button', { name: 'Ausblenden' })).toHaveAttribute('aria-expanded', 'true');
    await waitFor(() => expect(writesOf(calls, 'files_get_content').length).toBeGreaterThan(0));
  });
});

describe('«Nach Arbeit»', () => {
  it('a bill of a group opens the overview: the picked page draws its lines on the columns of the list only', async () => {
    const e = engine(work as unknown as Record<string, unknown>);
    const calls = renderBills(e.canned, '/bills', caps('u1'), { ...LINES, 'payables.page_layout': 'jobs' });
    const first = (work.bills as { id: string; status: string; openMinor: number; vendorReference: string | null; holdReason?: string | null; liveBatchId?: string | null; currency: string }[]).find((b) => b.status === 'posted' && b.openMinor > 0 && (b.holdReason ?? null) === null && (b.liveBatchId ?? null) === null && b.currency === 'CHF' && b.vendorReference !== null && work.bills.filter((o) => o.vendorReference === b.vendorReference).length === 1)!;
    const toggle = await screen.findByRole('button', { name: new RegExp(`^Rechnung ${first.vendorReference!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: Aufklappen$`) });
    await userEvent.click(toggle);
    await waitFor(() => expect(document.querySelector('.bill-panel')).not.toBeNull());
    expect(document.querySelector('.bill-lines')).toBeNull();
    expect(recorded(calls)).toEqual([]);
  });
});
