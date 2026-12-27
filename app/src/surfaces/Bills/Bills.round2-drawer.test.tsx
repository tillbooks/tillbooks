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

  const OTHER_LINE = { stands: 'VST-I', standsFormLine: '405', proposed: 'VST-M', proposedFormLine: '400', vorsteuerMinor: 24300, setting: 'bills.reclass_vat_box' };
  const ACCOUNT = 'Aufwand- oder Aktivkonto';
  const OTHER = '6570 Informatik, Software und Lizenzen';
  const move = async (before: Record<string, unknown> | null, after: Record<string, unknown> | null = null) => {
    const { calls, dialog } = await openBill({ ...BASE, vendor_bill_reclass_vat: ok({ vatCode: before }), reclassify_vendor_bill: ok({ vendorBillId: POSTED, ...(after === null ? {} : { vatCode: after }) }) }, POSTED);
    const form = await openFix(dialog, 'Umbuchen');
    expect(within(form).queryByLabelText(/^Vorsteuer/)).toBeNull();
    await pick(form, ACCOUNT, OTHER);
    await waitFor(() => expect(within(form).getByRole('button', { name: 'Umbuchen' })).toBeEnabled());
    const book = async () => {
      await userEvent.click(within(form).getByRole('button', { name: 'Umbuchen' }));
      await waitFor(() => expect(writesOf(calls, 'reclassify_vendor_bill')).toHaveLength(1));
      return writesOf(calls, 'reclassify_vendor_bill')[0] ?? {};
    };
    return { calls, dialog, form, book };
  };

  it('Umbuchen to an account of the other Ziffer: the field stands there filled in, one button books both, the line says it', async () => {
    const { calls, dialog, form, book } = await move({ ...OTHER_LINE, follows: true }, { ...OTHER_LINE, followed: true });
    expect(writesOf(calls, 'vendor_bill_reclass_vat')).toEqual([{ workspaceId: 'ws_test', vendorBillId: POSTED, expenseAccountId: 'acc_57' }]);
    expect(within(form).getByLabelText('Vorsteuer')).toHaveTextContent('Ziffer 400, Material und Dienstleistungen');
    expect(await book()).toMatchObject({ expenseAccountId: 'acc_57', vatBox: 'follow' });
    expect(await within(dialog).findByText(/^Umgebucht\. Vorsteuer CHF.243\.00 neu auf Ziffer 400\.$/)).toBeInTheDocument();
  });

  it('the person leaves the Ziffer: sent as that, and said', async () => {
    const { dialog, form, book } = await move({ ...OTHER_LINE, follows: true }, { ...OTHER_LINE, followed: false });
    await pick(form, 'Vorsteuer', 'Ziffer 405, Investitionen, übriger Aufwand');
    expect(await book()).toMatchObject({ vatBox: 'name' });
    expect(await within(dialog).findByText(/^Umgebucht\. Vorsteuer CHF.243\.00 bleibt auf Ziffer 405\.$/)).toBeInTheDocument();
  });

  it('where the company leaves the Ziffer, the field stands on the old one', async () => {
    const { form, book } = await move({ ...OTHER_LINE, follows: false });
    expect(within(form).getByLabelText('Vorsteuer')).toHaveTextContent('Ziffer 405');
    expect(await book()).toMatchObject({ vatBox: 'name' });
  });

  it('opened again, the form starts without the field', async () => {
    const first = await move({ ...OTHER_LINE, follows: true });
    await userEvent.click(within(first.form).getByRole('button', { name: 'Abbrechen' }));
    const again = await openFix(first.dialog, 'Umbuchen');
    expect(within(again).queryByLabelText('Vorsteuer')).toBeNull();
  });

  it.each([
    ['inside one Ziffer', null, /^Umgebucht\.$/],
    ['the Vorsteuer was typed from the paper', { ...OTHER_LINE, follows: false, refusal: { ok: false, error: 'changes_deduction' } }, /bleibt auf Ziffer 405\.$/],
  ])('no field: %s', async (_name, before, said) => {
    const { dialog, form, book } = await move(before, before === null ? null : { ...before, followed: false });
    expect(within(form).queryByLabelText('Vorsteuer')).toBeNull();
    expect(await book()).not.toHaveProperty('vatBox');
    expect(await within(dialog).findByText(said)).toBeInTheDocument();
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

  it('a Skonto taken at the old code is said in words', async () => {
    const { dialog } = await openBill({ ...BASE, correct_vendor_bill_vat: reject({ error: 'old_code_in_use', vendorBillId: POSTED, paymentId: 'pay_1' }) }, POSTED);
    const form = await openFix(dialog, 'MWST korrigieren');
    await pick(form, 'Neuer MWST-Code', 'Vorsteuer Investitionen');
    await userEvent.click(within(form).getByRole('button', { name: 'Korrigieren' }));
    expect(await within(dialog).findByText(/Nimm das zuerst zurück/)).toBeInTheDocument();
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

  it('a bill without a supplier number is titled by supplier and date, never by its id', async () => {
    const { dialog } = await openBill({ ...BASE, list_vendor_bills: ok(billWith(POSTED, { vendorReference: null })) }, POSTED);
    expect(dialog).toHaveAccessibleName(/^Rechnung .*[A-Za-z].*, \d{2}\.\d{2}\.\d{4}/);
    expect(dialog.getAttribute('aria-label') ?? dialog.textContent).not.toContain('vbill_');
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

  it('US-D00.14a: a draft with lines shows their account, amount and code read-only and sends none of them; net or gross stays a choice', async () => {
    const canned = { ...BASE, list_vendor_bills: ok(billWith(DRAFT, { lineCount: 2, taxCode: 'mixed' })), update_vendor_bill_draft: ok({ vendorBillId: DRAFT }) };
    const { calls, dialog } = await openBill(canned, DRAFT);
    expect(dialog.querySelector('#bill-amount')).toBeDisabled();
    expect(within(dialog).getByLabelText('Aufwand- oder Aktivkonto')).toBeDisabled();
    expect(within(dialog).getByLabelText('Vorsteuer')).toBeDisabled();
    expect(within(dialog).getByText('Betrag, Konto und Vorsteuer stehen auf den Positionen dieser Rechnung.')).toBeInTheDocument();
    // The choice that stays open is about the lines, so it says so.
    expect(within(dialog).getByLabelText('Positionen netto')).toBeEnabled();
    const reference = dialog.querySelector('#bill-reference') as HTMLInputElement;
    await userEvent.clear(reference);
    await userEvent.type(reference, 'LG-2026-0107C');
    await userEvent.click(dialog.querySelector('#bill-is-net') as HTMLElement);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(writesOf(calls, 'update_vendor_bill_draft')).toHaveLength(1));
    const sent = writesOf(calls, 'update_vendor_bill_draft')[0] ?? {};
    expect(sent).toMatchObject({ vendorBillId: DRAFT, vendorReference: 'LG-2026-0107C', amountIsGross: false });
    for (const owned of ['amountMinor', 'taxCode', 'expenseAccountId']) expect(sent).not.toHaveProperty(owned);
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

  // Paper critic 18.12.2026: the approval names the version it approves, so the engine posts that bill or
  // refuses approval_version_mismatch, never a bill another writer changed after this drawer read it.
  it('Freigeben und buchen sends the fingerprint of the bill it shows', async () => {
    const { calls, dialog } = await openBill(
      {
        ...BASE,
        list_vendor_bills: ok(billWith(DRAFT, { approvalFingerprint: 'vbf1:shown' })),
        settings_get: settings(50000),
        get_vendor_bill_history: history,
        approve_vendor_bill: ok({ vendorBillId: DRAFT }),
      },
      DRAFT,
      caps('u_beat'),
    );
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Freigeben und buchen' }));
    await waitFor(() => expect(writesOf(calls, 'approve_vendor_bill')).toHaveLength(1));
    expect(writesOf(calls, 'approve_vendor_bill')[0]).toMatchObject({ vendorBillId: DRAFT, expectedFingerprint: 'vbf1:shown' });
  });

  it('an edited draft is saved first and the approval carries the saved draft\'s fingerprint', async () => {
    const { calls, dialog } = await openBill(
      {
        ...BASE,
        list_vendor_bills: ok(billWith(DRAFT, { approvalFingerprint: 'vbf1:before' })),
        settings_get: settings(50000),
        get_vendor_bill_history: history,
        update_vendor_bill_draft: ok({ vendorBillId: DRAFT, vendorBill: { id: DRAFT, approvalFingerprint: 'vbf1:saved' } }),
        approve_vendor_bill: ok({ vendorBillId: DRAFT }),
      },
      DRAFT,
      caps('u_beat'),
    );
    const amount = dialog.querySelector('#bill-amount') as HTMLInputElement;
    await userEvent.clear(amount);
    await userEvent.type(amount, '1200');
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Freigeben und buchen' }));
    await waitFor(() => expect(writesOf(calls, 'approve_vendor_bill')).toHaveLength(1));
    const order = calls.map((c) => c.action).filter((a) => a === 'update_vendor_bill_draft' || a === 'approve_vendor_bill');
    expect(order).toEqual(['update_vendor_bill_draft', 'approve_vendor_bill']);
    expect(writesOf(calls, 'approve_vendor_bill')[0]).toMatchObject({ expectedFingerprint: 'vbf1:saved' });
  });

  // Critic 18.12.2026 F2: save, another writer edits, the list re-read arrives under the open drawer, Freigeben.
  // The fields still show the saved figures, so the call must carry the SAVED fingerprint, never the re-read one.
  it('a re-read after another writer\'s edit never lends its fingerprint to the figures the drawer shows', async () => {
    let reads = 0;
    const { calls, dialog } = await openBill(
      {
        ...BASE,
        list_vendor_bills: () => {
          reads += 1;
          return reads === 1
            ? ok(billWith(DRAFT, { approvalFingerprint: 'vbf1:before' }))
            : ok(billWith(DRAFT, { approvalFingerprint: 'vbf1:other-writer', grossMinor: 4000000, payableMinor: 4000000 }));
        },
        settings_get: settings(50000),
        get_vendor_bill_history: history,
        update_vendor_bill_draft: ok({ vendorBillId: DRAFT, vendorBill: { id: DRAFT, approvalFingerprint: 'vbf1:saved' } }),
        approve_vendor_bill: ok({ vendorBillId: DRAFT }),
      },
      DRAFT,
      caps('u_beat'),
    );
    const amount = dialog.querySelector('#bill-amount') as HTMLInputElement;
    await userEvent.clear(amount);
    await userEvent.type(amount, '1200');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(writesOf(calls, 'update_vendor_bill_draft')).toHaveLength(1));
    await waitFor(() => expect(reads).toBeGreaterThan(1));
    await userEvent.click(await within(screen.getByRole('dialog')).findByRole('button', { name: 'Freigeben und buchen' }));
    await waitFor(() => expect(writesOf(calls, 'approve_vendor_bill')).toHaveLength(1));
    expect(writesOf(calls, 'approve_vendor_bill')[0]).toMatchObject({ expectedFingerprint: 'vbf1:saved' });
  });

  it('a bill changed meanwhile reads as approval_version_mismatch, in words', async () => {
    const { dialog } = await openBill(
      {
        ...BASE,
        list_vendor_bills: ok(billWith(DRAFT, { approvalFingerprint: 'vbf1:shown' })),
        settings_get: settings(50000),
        get_vendor_bill_history: history,
        approve_vendor_bill: reject({ error: 'approval_version_mismatch', vendorBillId: DRAFT }),
      },
      DRAFT,
      caps('u_beat'),
    );
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Freigeben und buchen' }));
    expect(await within(dialog).findByText(/Die Rechnung hat sich geändert, seit du sie geöffnet hast/)).toBeInTheDocument();
  });

  // Critic round 2, R2-F1: update_vendor_bill_draft is a patch, so a second writer's change to a field the
  // drawer does not send rides into the save echo. The drawer therefore sends its stamp on EVERY save, and the
  // engine (a compare-and-set in its write transaction) refuses a save against a bill the drawer never showed.
  // The fake below is that engine: it holds the bill's current fingerprint and checks the sent stamp.
  function casEngine(current: { fp: string }) {
    return (input: Record<string, unknown>) =>
      input.expectedFingerprint !== current.fp
        ? reject({ error: 'approval_version_mismatch', vendorBillId: DRAFT, expectedFingerprint: input.expectedFingerprint ?? null, actualFingerprint: current.fp })
        : ((current.fp = `${current.fp}+edit`), ok({ vendorBillId: DRAFT, vendorBill: { id: DRAFT, approvalFingerprint: current.fp } }));
  }

  it('every save sends the stamp it shows, and a second save sends the echo of the first', async () => {
    const server = { fp: 'vbf2:shown' };
    const { calls, dialog } = await openBill(
      {
        ...BASE,
        list_vendor_bills: ok(billWith(DRAFT, { approvalFingerprint: 'vbf2:shown' })),
        settings_get: settings(50000),
        get_vendor_bill_history: history,
        update_vendor_bill_draft: casEngine(server),
        approve_vendor_bill: ok({ vendorBillId: DRAFT }),
      },
      DRAFT,
      caps('u_beat'),
    );
    const amount = dialog.querySelector('#bill-amount') as HTMLInputElement;
    await userEvent.clear(amount);
    await userEvent.type(amount, '1200');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(writesOf(calls, 'update_vendor_bill_draft')).toHaveLength(1));
    expect(writesOf(calls, 'update_vendor_bill_draft')[0]).toMatchObject({ expectedFingerprint: 'vbf2:shown' });
    const live = screen.getByRole('dialog');
    const again = live.querySelector('#bill-amount') as HTMLInputElement;
    await userEvent.clear(again);
    await userEvent.type(again, '1300');
    await userEvent.click(await within(live).findByRole('button', { name: 'Freigeben und buchen' }));
    await waitFor(() => expect(writesOf(calls, 'approve_vendor_bill')).toHaveLength(1));
    expect(writesOf(calls, 'update_vendor_bill_draft')[1]).toMatchObject({ expectedFingerprint: 'vbf2:shown+edit' });
    expect(writesOf(calls, 'approve_vendor_bill')[0]).toMatchObject({ expectedFingerprint: 'vbf2:shown+edit+edit' });
  });

  it('a save whose echo would carry a fingerprint the drawer never showed is refused, never adopted, and nothing is approved', async () => {
    // Another writer moved the Eingangsdatum after this drawer opened: the bill on the server is not the shown one.
    const server = { fp: 'vbf2:other-writer' };
    const { calls, dialog } = await openBill(
      {
        ...BASE,
        list_vendor_bills: ok(billWith(DRAFT, { approvalFingerprint: 'vbf2:shown' })),
        settings_get: settings(50000),
        get_vendor_bill_history: history,
        update_vendor_bill_draft: casEngine(server),
        approve_vendor_bill: ok({ vendorBillId: DRAFT }),
      },
      DRAFT,
      caps('u_beat'),
    );
    const amount = dialog.querySelector('#bill-amount') as HTMLInputElement;
    await userEvent.clear(amount);
    await userEvent.type(amount, '1200');
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Freigeben und buchen' }));
    expect(await within(dialog).findByText(/Die Rechnung hat sich geändert, seit du sie geöffnet hast/)).toBeInTheDocument();
    expect(writesOf(calls, 'update_vendor_bill_draft')[0]).toMatchObject({ expectedFingerprint: 'vbf2:shown' });
    expect(writesOf(calls, 'approve_vendor_bill')).toHaveLength(0);
    // A second click sends the SAME old stamp: the refusal's actualFingerprint was never adopted silently.
    await userEvent.click(within(dialog).getByRole('button', { name: 'Freigeben und buchen' }));
    await waitFor(() => expect(writesOf(calls, 'update_vendor_bill_draft')).toHaveLength(2));
    expect(writesOf(calls, 'update_vendor_bill_draft')[1]).toMatchObject({ expectedFingerprint: 'vbf2:shown' });
    expect(writesOf(calls, 'approve_vendor_bill')).toHaveLength(0);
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
