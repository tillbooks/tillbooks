/**
 * The three forms of the dots, docked beside the list (`payables.row_acts = run_and_menu`): what each shows, what it sends
 * and when, and that the row behind it stays open. The engine is the stand-in of `testKit`.
 */
import { describe, it, expect } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { billWith, engine, findBillRow, listFixture, ok, reject, renderBills, writesOf, type Handler } from './testKit';
import { areEqual, equalParts, referenceKind } from './BillDock';
import type { VendorBill } from './model';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';

const BOOK: Record<string, string> = { 'bills.hold_reason': 'none', 'bills.correct_booked': 'booking_day', 'bills.due_change': 'free', 'bills.parts': 'on', 'audit.ask_reason': 'never' };
const OPEN = { canCorrect: true, dueChange: 'free', partsChange: true, dueDate: '2026-07-31', billDate: '2026-07-01' };
const LINES = [
  { position: 1, text: 'Kartonbecher', accountId: 'acc_41', netMinor: 60000, taxMinor: 4860, grossMinor: 64860 },
  { position: 2, text: 'Deckel', accountId: 'acc_41', netMinor: 40000, taxMinor: 3240, grossMinor: 43240 },
];
const one = (extra: Record<string, unknown>) => billWith('vbill_3', extra).bills.find((b) => b.id === 'vbill_3');

function setup(extra: Record<string, unknown> = {}, more: Record<string, Handler> = {}, prefs: Record<string, string> = {}) {
  const e = engine(billWith('vbill_3', { ...OPEN, ...extra }));
  return renderBills(
    {
      ...e.canned,
      settings_get: (input) => ok({ setting: { key: input.key, value: BOOK[input.key as string] ?? null } }),
      get_vendor_bill: () => ok({ vendorBill: one({ ...OPEN, ...extra }), lines: LINES, payments: [] }),
      list_accounts: ok(listAccountsFixture),
      ...more,
    },
    '/bills',
    undefined,
    { 'payables.row_open': 'lines', ...prefs },
  );
}
async function dock(name: string, title: string): Promise<HTMLElement> {
  const row = await findBillRow('WA-4471');
  await userEvent.click(within(row).getByRole('button', { name: 'Aktionen für WA-4471' }));
  await userEvent.click(await screen.findByRole('menuitem', { name: new RegExp(`^${name}`) }));
  return screen.findByRole('complementary', { name: title });
}
const facts = (panel: HTMLElement) => [...panel.querySelectorAll('.bill-dock-fact')].map((el) => (el.textContent ?? '').replace(/\s+/g, ' ').trim());
const gone = () => waitFor(() => expect(document.querySelector('.wsp-panel')).toBeNull());

describe('the panel beside the list', () => {
  it('stands beside it, no dialog over it; the row stays open; Escape and the cross close it and the focus goes back to the dots', async () => {
    setup();
    let panel = await dock('Bearbeiten', '2');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.querySelector('.bill-lines')).not.toBeNull();
    await waitFor(() => expect(panel.contains(document.activeElement)).toBe(true));
    await userEvent.keyboard('{Escape}');
    await gone();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Aktionen für WA-4471' })));
    panel = await dock('In Teilen zahlen', 'In Teilen zahlen');
    await userEvent.click(within(panel).getByRole('button', { name: /^Schliessen/ }));
    await gone();
    expect(document.querySelector('.bill-lines')).not.toBeNull();
  });

  it('another row takes it away', async () => {
    setup();
    await dock('Bearbeiten', '2');
    const other = listFixture.bills.find((b) => b.id !== 'vbill_3' && b.vendorReference !== null)!;
    await userEvent.click(within(await findBillRow(other.vendorReference as string)).getAllByRole('button')[0]!);
    await gone();
  });

  it('`document_line` keeps the whole editor and the drawer of the parts', async () => {
    setup({}, {}, { 'payables.row_acts': 'document_line' });
    await userEvent.click(within(await findBillRow('WA-4471')).getAllByRole('button')[0]!);
    await waitFor(() => expect(document.querySelector('.bill-lines')).not.toBeNull());
    await userEvent.click(within(document.querySelector<HTMLElement>('.bill-lines')!).getByRole('button', { name: 'Bearbeiten' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(document.querySelector('.wsp-panel')).toBeNull();
  });
});

describe('Bearbeiten', () => {
  it('shows what the bill holds, line by line with its account, and leads to the whole editor', async () => {
    setup({ grossMinor: 108100 });
    const panel = await dock('Bearbeiten', '2');
    await waitFor(() => expect(facts(panel)).toContain('Kartonbecher 4400 Bezogene Fremdleistungen600.00'));
    expect(facts(panel)).toEqual(expect.arrayContaining(['Belegdatum01.07.2026', 'Fällig31.07.2026', 'Deckel 4400 Bezogene Fremdleistungen400.00', 'Vorsteuer81.00', "Total CHF1'081.00"]));
    await userEvent.click(within(panel).getByRole('button', { name: /Alles bearbeiten/ }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    await gone();
  });

  it('stores a field once as it is left, alone, and nothing when nothing changed', async () => {
    const calls = setup({}, { update_vendor_bill_reference: ok({ vendorBillId: 'vbill_3' }) });
    const panel = await dock('Bearbeiten', '2');
    const number = within(panel).getByLabelText('Beleg-Nr.');
    await userEvent.click(number);
    await userEvent.tab();
    expect(writesOf(calls, 'update_vendor_bill_reference')).toEqual([]);
    await userEvent.clear(number);
    await userEvent.type(number, 'RE 77{Enter}');
    await userEvent.tab();
    await waitFor(() => expect(writesOf(calls, 'update_vendor_bill_reference')).toHaveLength(1));
    expect(writesOf(calls, 'update_vendor_bill_reference')[0]).toMatchObject({ vendorBillId: 'vbill_3', vendorReference: 'RE 77' });
    expect(writesOf(calls, 'update_vendor_bill_reference')[0]).not.toHaveProperty('paymentReference');
  });

  it('a refused reference stays as typed with its cause; Escape stores nothing', async () => {
    const calls = setup({}, { update_vendor_bill_reference: reject({ error: 'invalid_payment_reference', field: 'paymentReference' }) });
    let panel = await dock('Bearbeiten', '2');
    const reference = within(panel).getByLabelText('Zahlungsreferenz');
    await userEvent.type(reference, '123');
    await userEvent.tab();
    expect(await within(panel).findByRole('alert')).toHaveTextContent('Die Zahlungsreferenz ist ungültig');
    expect(reference).toHaveValue('123');
    expect(writesOf(calls, 'update_vendor_bill_reference')[0]).toMatchObject({ paymentReferenceKind: 'qrr', paymentReference: '123' });
    await userEvent.click(within(panel).getByRole('button', { name: /^Schliessen/ }));
    await gone();
    const before = writesOf(calls, 'update_vendor_bill_reference').length;
    panel = await dock('Bearbeiten', '2');
    await userEvent.type(within(panel).getByLabelText('Beleg-Nr.'), 'x{Escape}');
    await gone();
    expect(writesOf(calls, 'update_vendor_bill_reference')).toHaveLength(before);
  });

  it('a bill in a payment run shows its fields, read only', async () => {
    const calls = setup({ liveBatchId: 'batch_1' });
    const panel = await dock('Bearbeiten', '2');
    const number = within(panel).getByLabelText('Beleg-Nr.');
    expect(number).toHaveAttribute('readonly');
    await userEvent.type(number, 'x');
    await userEvent.tab();
    expect(writesOf(calls, 'update_vendor_bill_reference')).toEqual([]);
  });

  it('reads the kind from the reference', () => {
    expect([referenceKind(' '), referenceKind('RF18 5390 0754 7034'), referenceKind('21 00000 00003 13947 14300 09017')]).toEqual(['none', 'scor', 'qrr']);
  });
});

describe('In Teilen zahlen', () => {
  const owed = { payableMinor: 342080, openMinor: 342080, dueDate: '2026-12-31', billDate: '2026-12-01' };

  it('equal parts a month apart, the odd Rappen in the first, always together what the bill owes', () => {
    expect(equalParts(owed, 3)).toEqual([{ dueDate: '2026-12-31', amountMinor: 114028 }, { dueDate: '2027-01-31', amountMinor: 114026 }, { dueDate: '2027-02-28', amountMinor: 114026 }]);
    // Partly paid: the first part holds what is settled too, so each part still open is as large as the others.
    const partly = { ...owed, openMinor: 300000 };
    for (const n of [2, 3, 4]) {
      const parts = equalParts(partly, n)!;
      expect(parts.reduce((sum, p) => sum + p.amountMinor, 0)).toBe(342080);
      expect(parts[0]!.amountMinor - 42080).toBe(300000 / n);
      expect(areEqual(parts.map((p) => ({ ...p, openMinor: p.amountMinor })), 42080)).toBe(true);
    }
    expect(equalParts({ ...owed, openMinor: 3 }, 4)).toBeNull();
    expect(areEqual([{ dueDate: '2026-12-31', amountMinor: 300000, openMinor: 300000 }, { dueDate: '2027-01-31', amountMinor: 42080, openMinor: 42080 }], 0)).toBe(false);
  });

  it('a press stores at once; Keine makes it one sum again', async () => {
    let parts: unknown[] = [];
    const now = () => ({ ...OPEN, ...(parts.length === 0 ? {} : { parts }) });
    const calls = setup({}, {
      list_vendor_bills: () => ok(billWith('vbill_3', now())),
      set_vendor_bill_parts: (input) => {
        parts = (input.parts as { amountMinor: number }[]).map((p) => ({ ...p, openMinor: p.amountMinor }));
        return ok({ vendorBillId: 'vbill_3' });
      },
    });
    const bill = one(OPEN) as unknown as VendorBill;
    const panel = await dock('In Teilen zahlen', 'In Teilen zahlen');
    await userEvent.click(within(panel).getByRole('radio', { name: '3' }));
    await waitFor(() => expect(writesOf(calls, 'set_vendor_bill_parts')).toHaveLength(1));
    expect(writesOf(calls, 'set_vendor_bill_parts')[0]).toMatchObject({ vendorBillId: 'vbill_3', parts: equalParts(bill, 3) });
    await waitFor(() => expect(facts(panel)).toHaveLength(4));
    await waitFor(() => expect(within(panel).getByRole('radio', { name: 'Keine' })).toBeEnabled());
    await userEvent.click(within(panel).getByRole('radio', { name: 'Keine' }));
    await waitFor(() => expect(writesOf(calls, 'set_vendor_bill_parts')).toHaveLength(2));
    expect(writesOf(calls, 'set_vendor_bill_parts')[1]).toMatchObject({ parts: [] });
    await waitFor(() => expect(facts(panel)).toHaveLength(1));
  });

  it('a refusal stands in the panel and the old number is pressed again', async () => {
    setup({}, { set_vendor_bill_parts: reject({ error: 'in_payment_run' }) });
    const panel = await dock('In Teilen zahlen', 'In Teilen zahlen');
    await userEvent.click(within(panel).getByRole('radio', { name: '2' }));
    expect(await within(panel).findByRole('alert')).toHaveTextContent('Zahlungslauf');
    expect(within(panel).getByRole('radio', { name: 'Keine' })).toBeChecked();
  });

  it('parts agreed by hand stand with their days and amounts and are not made equal', async () => {
    const gross = (one({}) as unknown as VendorBill).payableMinor;
    const calls = setup({ parts: [{ dueDate: '2026-07-31', amountMinor: gross - 10000, openMinor: gross - 10000 }, { dueDate: '2026-09-15', amountMinor: 10000, openMinor: 10000 }] });
    const panel = await dock('Teile ändern', 'In Teilen zahlen');
    expect(within(panel).getByLabelText('Teil 1, Betrag')).toHaveValue(((gross - 10000) / 100).toFixed(2));
    expect(within(panel).getByRole('radio', { name: '2' })).toBeChecked();
    expect(writesOf(calls, 'set_vendor_bill_parts')).toEqual([]);
  });
});

describe('Gutschrift erfassen', () => {
  const created = ok({ vendorCreditId: 'vcred_1' });
  const fill = async (panel: HTMLElement) => {
    await userEvent.type(within(panel).getByLabelText('Betrag CHF'), '150');
    await userEvent.click(within(panel).getByRole('button', { name: 'Gutschrift buchen' }));
  };

  it('the bill filled in, created and booked in one press; then the panel is gone and the credits are read again', async () => {
    const calls = setup({}, { create_vendor_credit: created, post_vendor_credit: ok({ vendorCreditId: 'vcred_1' }) });
    const panel = await dock('Gutschrift erfassen', 'Gutschrift erfassen');
    expect(within(panel).getByLabelText('Text')).toHaveValue('Nachlass auf 2');
    expect(within(panel).getByRole('button', { name: 'Gutschrift buchen' })).toBeDisabled();
    await waitFor(() => expect(writesOf(calls, 'list_vendor_credits').length).toBeGreaterThan(0));
    const reads = writesOf(calls, 'list_vendor_credits').length;
    await fill(panel);
    await gone();
    expect(writesOf(calls, 'create_vendor_credit')).toHaveLength(1);
    expect(writesOf(calls, 'create_vendor_credit')[0]).toMatchObject({ correctsBillId: 'vbill_3', amountMinor: 15000, text: 'Nachlass auf 2' });
    expect(writesOf(calls, 'post_vendor_credit')).toHaveLength(1);
    expect(writesOf(calls, 'post_vendor_credit')[0]).toMatchObject({ vendorCreditId: 'vcred_1' });
    await waitFor(() => expect(writesOf(calls, 'list_vendor_credits').length).toBeGreaterThan(reads));
    expect(document.querySelector('.bill-lines')).not.toBeNull();
  });

  it('booking refused: the next press books the same draft with the same key, and its amount cannot change', async () => {
    let tries = 0;
    const calls = setup({}, { create_vendor_credit: created, post_vendor_credit: () => ((tries += 1) === 1 ? (reject({ error: 'period_locked' })) : ok({})) });
    const panel = await dock('Gutschrift erfassen', 'Gutschrift erfassen');
    await fill(panel);
    expect(await within(panel).findByRole('alert')).toHaveTextContent('Entwurf');
    expect(within(panel).getByLabelText('Betrag CHF')).toHaveAttribute('readonly');
    await userEvent.click(within(panel).getByRole('button', { name: 'Gutschrift buchen' }));
    await gone();
    expect(writesOf(calls, 'create_vendor_credit')).toHaveLength(1);
    const posts = writesOf(calls, 'post_vendor_credit');
    expect(posts).toHaveLength(2);
    expect(posts[1]!.idempotencyKey).toBe(posts[0]!.idempotencyKey);
  });

  it('an answer that got lost asks the same question with the same key', async () => {
    let tries = 0;
    const calls = setup({}, { create_vendor_credit: () => ((tries += 1) === 1 ? (reject({ error: 'transport_error' })) : created), post_vendor_credit: ok({}) });
    const panel = await dock('Gutschrift erfassen', 'Gutschrift erfassen');
    await fill(panel);
    await within(panel).findByRole('alert');
    await userEvent.click(within(panel).getByRole('button', { name: 'Gutschrift buchen' }));
    await gone();
    const asked = writesOf(calls, 'create_vendor_credit');
    expect(asked).toHaveLength(2);
    expect(asked[1]!.idempotencyKey).toBe(asked[0]!.idempotencyKey);
  });

  it('a bill on several accounts: the engine names them, one is chosen, then it books', async () => {
    const calls = setup({}, {
      create_vendor_credit: (input) => (input.expenseAccountId === undefined ? (reject({ error: 'needs_account', reason: 'several_accounts', accounts: [{ accountId: 'acc_41', number: '4400' }, { accountId: 'acc_56', number: '6500' }] })) : created),
      post_vendor_credit: ok({}),
    });
    const panel = await dock('Gutschrift erfassen', 'Gutschrift erfassen');
    await fill(panel);
    await userEvent.click(await within(panel).findByRole('combobox', { name: 'Konto' }));
    await userEvent.click(await screen.findByRole('option', { name: '6500 Verwaltungs- und Bürokosten' }));
    await userEvent.click(within(panel).getByRole('button', { name: 'Gutschrift buchen' }));
    await gone();
    expect(writesOf(calls, 'create_vendor_credit').at(-1)).toMatchObject({ expenseAccountId: 'acc_56' });
  });
});
