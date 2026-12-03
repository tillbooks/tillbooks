/**
 * D237 round 2, the bill drawer: the corrections of a POSTED bill under Mehr (US-A17.14, US-A17.6),
 * draft editing (`update_vendor_bill_draft`), the second person above the threshold (US-A17.17) and the
 * coding proposal (US-A17.21). Asserted on the values sent and the words shown.
 */
import { describe, it, expect } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { BASE, billWith, caps, getBillRow, ok, openBill, pick, reject, renderBills, writesOf } from './testKit';

const POSTED = 'vbill_2';
const DRAFT = 'vbill_1';

async function openFix(dialog: HTMLElement, item: string) {
  await userEvent.click(within(dialog).getByRole('button', { name: 'Mehr zu dieser Rechnung' }));
  await userEvent.click(await screen.findByRole('menuitem', { name: item }));
  const form = dialog.querySelector('.bill-fix') as HTMLElement;
  expect(form).not.toBeNull();
  return form;
}

describe('a posted bill is corrected without a storno', () => {
  it('Umbuchen sends the new account to reclassify_vendor_bill, one key, and re-reads the list', async () => {
    const { calls, dialog } = await openBill({ ...BASE, reclassify_vendor_bill: ok({ vendorBillId: POSTED, correctionId: 'vbc_1' }) }, POSTED);
    const form = await openFix(dialog, 'Umbuchen');
    const readsBefore = writesOf(calls, 'list_vendor_bills').length;
    await pick(form, 'Aufwand- oder Aktivkonto', '6570 Informatik, Software und Lizenzen');
    await userEvent.click(within(form).getByRole('button', { name: 'Umbuchen' }));
    await waitFor(() => expect(writesOf(calls, 'reclassify_vendor_bill')).toHaveLength(1));
    const sent = writesOf(calls, 'reclassify_vendor_bill')[0] ?? {};
    expect(sent).toMatchObject({ workspaceId: 'ws_test', vendorBillId: POSTED, expenseAccountId: 'acc_57' });
    expect(sent).not.toHaveProperty('costCenterId');
    expect(typeof sent.idempotencyKey).toBe('string');
    expect(await within(dialog).findByText('Umgebucht.')).toBeInTheDocument();
    await waitFor(() => expect(writesOf(calls, 'list_vendor_bills').length).toBeGreaterThan(readsBefore));
  });

  it('MWST korrigieren offers the other codes, sends the chosen one and says the engine’s Vorsteuer delta', async () => {
    const { calls, dialog } = await openBill(
      { ...BASE, correct_vendor_bill_vat: ok({ vendorBillId: POSTED, vorsteuerDeltaMinor: -8100 }) },
      POSTED,
    );
    const form = await openFix(dialog, 'MWST korrigieren');
    await userEvent.click(within(form).getByLabelText('Neuer MWST-Code'));
    // The current code (VST-M) is not offered: a no-op correction cannot be produced here.
    expect(screen.queryByRole('option', { name: 'Vorsteuer Material' })).not.toBeInTheDocument();
    await userEvent.click(await screen.findByRole('option', { name: 'Keine MWST' }));
    await userEvent.click(within(form).getByRole('button', { name: 'Korrigieren' }));
    await waitFor(() => expect(writesOf(calls, 'correct_vendor_bill_vat')).toHaveLength(1));
    expect(writesOf(calls, 'correct_vendor_bill_vat')[0]).toMatchObject({ vendorBillId: POSTED, taxCode: 'none' });
    expect(await within(dialog).findByText(/MWST korrigiert, Vorsteuer .*81\.00/)).toBeInTheDocument();
  });

  it('a changes_payable refusal reads in words and keeps the form open with its key', async () => {
    const { calls, dialog } = await openBill(
      { ...BASE, correct_vendor_bill_vat: reject({ error: 'changes_payable', vendorBillId: POSTED }) },
      POSTED,
    );
    const form = await openFix(dialog, 'MWST korrigieren');
    await pick(form, 'Neuer MWST-Code', 'Vorsteuer Investitionen');
    await userEvent.click(within(form).getByRole('button', { name: 'Korrigieren' }));
    expect(await within(dialog).findByText(/würde ändern, was der Lieferant zugut hat/)).toBeInTheDocument();
    await userEvent.click(within(form).getByRole('button', { name: 'Korrigieren' }));
    await waitFor(() => expect(writesOf(calls, 'correct_vendor_bill_vat')).toHaveLength(2));
    const [first, second] = writesOf(calls, 'correct_vendor_bill_vat');
    expect(second?.idempotencyKey).toBe(first?.idempotencyKey);
  });

  it('needs_input_tax_code reads in words', async () => {
    const { dialog } = await openBill({ ...BASE, correct_vendor_bill_vat: reject({ error: 'needs_input_tax_code', taxCode: 'UST81' }) }, POSTED);
    const form = await openFix(dialog, 'MWST korrigieren');
    await pick(form, 'Neuer MWST-Code', 'Vorsteuer Investitionen');
    await userEvent.click(within(form).getByRole('button', { name: 'Korrigieren' }));
    expect(await within(dialog).findByText('Dieser MWST-Code beschreibt Umsatz, nicht Einkauf. Nimm einen Vorsteuer-Code, Bezugsteuer, Einfuhrsteuer, oder keinen.')).toBeInTheDocument();
    expect(dialog.querySelector('.bill-fix')).not.toHaveTextContent('needs_input_tax_code');
  });

  it('Referenz korrigieren sends the number and a QR reference to update_vendor_bill_reference', async () => {
    const { calls, dialog } = await openBill({ ...BASE, update_vendor_bill_reference: ok({ vendorBillId: POSTED }) }, POSTED);
    const form = await openFix(dialog, 'Referenz korrigieren');
    const number = form.querySelector('#bill-fix-ref') as HTMLInputElement;
    await userEvent.clear(number);
    await userEvent.type(number, 'LG-2026-0093A');
    await pick(form, 'Zahlungsreferenz', 'QR-Referenz');
    await userEvent.type(form.querySelector('#bill-fix-payref') as HTMLElement, '210000000003139471430009017');
    await userEvent.click(within(form).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(writesOf(calls, 'update_vendor_bill_reference')).toHaveLength(1));
    expect(writesOf(calls, 'update_vendor_bill_reference')[0]).toMatchObject({
      vendorBillId: POSTED,
      vendorReference: 'LG-2026-0093A',
      paymentReferenceKind: 'qrr',
      paymentReference: '210000000003139471430009017',
    });
  });

  it('a corrected bill carries the quiet marker in the drawer and on its row', async () => {
    const canned = { ...BASE, list_vendor_bills: ok(billWith(POSTED, { corrected: true })) };
    const { dialog } = await openBill(canned, POSTED);
    expect(within(dialog).getByText('korrigiert')).toBeInTheDocument();
    const row = getBillRow('LG-2026-0093');
    expect(within(row).getByText('korrigiert')).toBeInTheDocument();
  });

  it('a withheld retention is released under Mehr with its due date (kr-line-retention)', async () => {
    const canned = {
      ...BASE,
      list_vendor_bills: ok(billWith(POSTED, { retentionMinor: 5000 })),
      release_bill_retention: ok({ vendorBillId: POSTED, releaseBillId: 'vbill_r', amountMinor: 5000 }),
    };
    const { calls, dialog } = await openBill(canned, POSTED);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Mehr zu dieser Rechnung' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: /^Rückbehalt .*50\.00 freigeben$/ }));
    const form = dialog.querySelector('.bill-fix') as HTMLElement;
    await userEvent.type(within(form).getByLabelText('Fällig am'), '2027-07-31');
    await userEvent.click(within(form).getByRole('button', { name: 'Freigeben' }));
    await waitFor(() => expect(writesOf(calls, 'release_bill_retention')).toHaveLength(1));
    expect(writesOf(calls, 'release_bill_retention')[0]).toMatchObject({ vendorBillId: POSTED, dueDate: '2027-07-31' });
    expect(await within(dialog).findByText('Rückbehalt freigegeben.')).toBeInTheDocument();
  });

  it('a released retention is not offered again', async () => {
    const canned = { ...BASE, list_vendor_bills: ok(billWith(POSTED, { retentionMinor: 5000, retentionReleaseBillId: 'vbill_r' })) };
    const { dialog } = await openBill(canned, POSTED);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Mehr zu dieser Rechnung' }));
    await screen.findByRole('menuitem', { name: 'Umbuchen' });
    expect(screen.queryByRole('menuitem', { name: /^Rückbehalt/ })).not.toBeInTheDocument();
  });

  it('a posted bill names its own voucher number in the drawer title (kr-head-own-number)', async () => {
    const canned = { ...BASE, list_vendor_bills: ok(billWith(POSTED, { entryNumber: '2026-0042' })) };
    const { dialog } = await openBill(canned, POSTED);
    expect(within(dialog).getByText('Rechnung LG-2026-0093 · Beleg 2026-0042')).toBeInTheDocument();
  });
});

describe('a draft is edited in place', () => {
  it('Speichern sends the edited fields with the currency to update_vendor_bill_draft and keeps the drawer open', async () => {
    const { calls, dialog } = await openBill({ ...BASE, update_vendor_bill_draft: ok({ vendorBillId: DRAFT }) }, DRAFT);
    const save = within(dialog).getByRole('button', { name: 'Speichern' });
    expect(save).toBeDisabled();
    const amount = dialog.querySelector('#bill-amount') as HTMLInputElement;
    await userEvent.clear(amount);
    await userEvent.type(amount, '1200');
    await waitFor(() => expect(save).toBeEnabled());
    await userEvent.click(save);
    await waitFor(() => expect(writesOf(calls, 'update_vendor_bill_draft')).toHaveLength(1));
    const sent = writesOf(calls, 'update_vendor_bill_draft')[0] ?? {};
    expect(sent).toMatchObject({ vendorBillId: DRAFT, amountMinor: 120000, currency: 'CHF', expenseAccountId: 'acc_56', taxCode: 'VST-M' });
    expect(sent).not.toHaveProperty('receiptRef');
    // Saved: nothing left to save, and the drawer is still open on the draft.
    await waitFor(() => expect(save).toBeDisabled());
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('with a retention account set, the draft offers the Garantierückbehalt and saves it as retentionMinor', async () => {
    const settings = (input: Record<string, unknown>) =>
      input.key === 'bills.retention_account' ? ok({ setting: { key: 'bills.retention_account', value: '2980' } }) : ok({ setting: { key: String(input.key), value: 'never' } });
    const { calls, dialog } = await openBill({ ...BASE, settings_get: settings, update_vendor_bill_draft: ok({ vendorBillId: DRAFT }) }, DRAFT);
    const field = (await within(dialog).findByLabelText('Garantierückbehalt')) as HTMLInputElement;
    await userEvent.type(field, '50');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(writesOf(calls, 'update_vendor_bill_draft')).toHaveLength(1));
    expect(writesOf(calls, 'update_vendor_bill_draft')[0]).toMatchObject({ vendorBillId: DRAFT, retentionMinor: 5000 });
  });

  it('Mehr Angaben opens the supply date, title and note, and Speichern sends them (kr-head-supply-date, kr-head-note)', async () => {
    const { calls, dialog } = await openBill({ ...BASE, update_vendor_bill_draft: ok({ vendorBillId: DRAFT }) }, DRAFT);
    expect(within(dialog).queryByLabelText('Titel')).not.toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Mehr Angaben' }));
    await userEvent.type(within(dialog).getByLabelText('Leistungsdatum'), '2026-06-30');
    await userEvent.type(within(dialog).getByLabelText('Titel'), 'Wartung Juni');
    await userEvent.type(within(dialog).getByLabelText('Notiz'), 'mit Vertrag abgleichen');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(writesOf(calls, 'update_vendor_bill_draft')).toHaveLength(1));
    expect(writesOf(calls, 'update_vendor_bill_draft')[0]).toMatchObject({ supplyDate: '2026-06-30', title: 'Wartung Juni', note: 'mit Vertrag abgleichen' });
  });

  it('without a retention account the field is not there', async () => {
    const { dialog } = await openBill(BASE, DRAFT);
    expect(within(dialog).queryByLabelText('Garantierückbehalt')).not.toBeInTheDocument();
  });

  it('Buchen on an edited draft saves first, then posts that draft', async () => {
    const { calls, dialog } = await openBill(
      { ...BASE, update_vendor_bill_draft: ok({ vendorBillId: DRAFT }), post_vendor_bill: ok({ vendorBillId: DRAFT }) },
      DRAFT,
    );
    const reference = dialog.querySelector('#bill-reference') as HTMLInputElement;
    await userEvent.clear(reference);
    await userEvent.type(reference, 'LG-2026-0107B');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writesOf(calls, 'post_vendor_bill')).toHaveLength(1));
    const order = calls.map((c) => c.action).filter((a) => a === 'update_vendor_bill_draft' || a === 'post_vendor_bill');
    expect(order).toEqual(['update_vendor_bill_draft', 'post_vendor_bill']);
    expect(writesOf(calls, 'update_vendor_bill_draft')[0]).toMatchObject({ vendorReference: 'LG-2026-0107B' });
  });

  it('a refused save does not post', async () => {
    const { calls, dialog } = await openBill(
      { ...BASE, update_vendor_bill_draft: reject({ error: 'needs_tax_code', field: 'taxCode' }), post_vendor_bill: ok({ vendorBillId: DRAFT }) },
      DRAFT,
    );
    const amount = dialog.querySelector('#bill-amount') as HTMLInputElement;
    await userEvent.clear(amount);
    await userEvent.type(amount, '1200');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writesOf(calls, 'update_vendor_bill_draft')).toHaveLength(1));
    expect((await within(dialog).findAllByRole('alert')).length).toBeGreaterThan(0);
    expect(writesOf(calls, 'post_vendor_bill')).toHaveLength(0);
  });
});

describe('the second person above bills.approval_threshold_minor (US-A17.17)', () => {
  const settings = (threshold: number) => (input: Record<string, unknown>) =>
    input.key === 'bills.approval_threshold_minor'
      ? ok({ setting: { key: input.key, value: threshold } })
      : ok({ setting: { key: input.key, value: 'never' } });
  const history = ok({ events: [{ at: '2026-06-01T08:00:00.000Z', kind: 'create', label: 'erfasst', actor: 'u_anna' }] });

  it('a person other than the drafter sees Freigeben und buchen, and it sends approve_vendor_bill', async () => {
    const { calls, dialog } = await openBill(
      { ...BASE, settings_get: settings(50000), get_vendor_bill_history: history, approve_vendor_bill: ok({ vendorBillId: DRAFT }) },
      DRAFT,
      caps('u_beat'),
    );
    const approve = await within(dialog).findByRole('button', { name: 'Freigeben und buchen' });
    expect(within(dialog).queryByRole('button', { name: 'Buchen' })).not.toBeInTheDocument();
    await userEvent.click(approve);
    await waitFor(() => expect(writesOf(calls, 'approve_vendor_bill')).toHaveLength(1));
    expect(writesOf(calls, 'approve_vendor_bill')[0]).toMatchObject({ vendorBillId: DRAFT });
    expect(writesOf(calls, 'post_vendor_bill')).toHaveLength(0);
  });

  it('Zurückschicken asks for the required reason and sends it to reject_vendor_bill', async () => {
    const { calls, dialog } = await openBill(
      { ...BASE, settings_get: settings(50000), get_vendor_bill_history: history, reject_vendor_bill: ok({ vendorBillId: DRAFT }) },
      DRAFT,
      caps('u_beat'),
    );
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Zurückschicken' }));
    const send = within(dialog).getByRole('button', { name: 'Zurückschicken' });
    expect(send).toBeDisabled();
    await userEvent.type(dialog.querySelector('#bill-reject-reason') as HTMLElement, 'Konto 6570 statt 6500');
    await userEvent.click(send);
    await waitFor(() => expect(writesOf(calls, 'reject_vendor_bill')).toHaveLength(1));
    expect(writesOf(calls, 'reject_vendor_bill')[0]).toMatchObject({ vendorBillId: DRAFT, reason: 'Konto 6570 statt 6500' });
  });

  it('the drafter keeps Buchen, and needs_approval reads in words', async () => {
    const { dialog } = await openBill(
      {
        ...BASE,
        settings_get: settings(50000),
        get_vendor_bill_history: history,
        post_vendor_bill: reject({ error: 'needs_approval', vendorBillId: DRAFT, thresholdMinor: 50000 }),
      },
      DRAFT,
      caps('u_anna'),
    );
    await waitFor(() => expect(within(dialog).queryByRole('button', { name: 'Freigeben und buchen' })).not.toBeInTheDocument());
    await userEvent.click(within(dialog).getByRole('button', { name: 'Buchen' }));
    expect(await within(dialog).findByText(/eine zweite Person gibt sie frei/i)).toBeInTheDocument();
  });

  it('a sent-back draft shows the reason', async () => {
    const { dialog } = await openBill(
      { ...BASE, list_vendor_bills: ok(billWith(DRAFT, { rejectedReason: 'Beleg fehlt' })) },
      DRAFT,
    );
    expect(within(dialog).getByText('Zurückgeschickt: Beleg fehlt')).toBeInTheDocument();
  });

  it('with the threshold at 0 (the default) nothing of it shows', async () => {
    const { dialog } = await openBill(BASE, DRAFT, caps('u_beat'));
    expect(within(dialog).getByRole('button', { name: 'Buchen' })).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Zurückschicken' })).not.toBeInTheDocument();
  });
});

describe('kr-agent-coding: the supplier’s last coding is a proposal, never filled silently', () => {
  it('shows the proposal once a supplier is chosen and fills account and code only on Übernehmen', async () => {
    const calls = renderBills({
      ...BASE,
      suggest_vendor_bill_coding: ok({
        vendorId: 'contact_3',
        suggestion: { expenseAccountId: 'acc_57', expenseAccountNumber: '6570', expenseAccountName: 'Informatik, Software und Lizenzen', taxCode: 'VST-I', costCenterId: null },
      }),
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Rechnung erfassen' }));
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(within(dialog).getByLabelText('Lieferant')).toBeInTheDocument());
    await pick(dialog, 'Lieferant', 'Werkstoff AG');
    const proposal = await within(dialog).findByText(/Vorschlag aus der letzten Rechnung: 6570/);
    expect(writesOf(calls, 'suggest_vendor_bill_coding')[0]).toMatchObject({ vendorId: 'contact_3' });
    // Nothing filled yet.
    expect(within(dialog).getByLabelText('Aufwand- oder Aktivkonto')).not.toHaveTextContent('6570');
    await userEvent.click(within(proposal.parentElement as HTMLElement).getByRole('button', { name: 'Übernehmen' }));
    expect(within(dialog).getByLabelText('Aufwand- oder Aktivkonto')).toHaveTextContent('6570 Informatik, Software und Lizenzen');
    expect(within(dialog).getByLabelText('Vorsteuer')).toHaveTextContent('Vorsteuer Investitionen');
  });
});
