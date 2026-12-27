/**
 * D237 round 2, the Kreditoren views beside the bills: the supplier credit notes (A49), the Anzahlungen
 * (A47), the CSV import and export, and the four reports. Asserted on the values sent and the figures
 * and words shown. Every supplier is invented.
 */
import { describe, it, expect } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { BASE, findBillRow, listFixture, ok, openBillRow, pick, reject, renderBills, writesOf, type Handler } from './testKit';

const POSTED = listFixture.bills.find((b) => b.id === 'vbill_2');
if (POSTED === undefined) throw new Error('the recording has no vbill_2');

const CREDIT = {
  id: 'vcr_1',
  vendorId: 'contact_2',
  vendorName: 'Lieferant GmbH',
  creditDate: '2026-06-10',
  vendorReference: 'GS-0042',
  correctsBillId: 'vbill_2',
  currency: 'CHF',
  netMinor: 10000,
  taxCode: 'VST-M',
  taxAmountMinor: 810,
  grossMinor: 10810,
  expenseAccountId: 'acc_56',
  text: null,
  status: 'posted',
  appliedMinor: 0,
  refundedMinor: 0,
  openMinor: 10810,
  entryId: 'je_9',
  reversalEntryId: null,
  voidReason: null,
  applications: [],
  createdAt: '2026-06-10T08:00:00.000Z',
  postedAt: '2026-06-10T08:00:00.000Z',
};

const CREDITS: Record<string, Handler> = {
  ...BASE,
  list_vendor_credits: ok({ credits: [CREDIT], total: 1 }),
  get_vendor_bill: ok({ vendorBill: POSTED }),
};

async function openCreditRow() {
  const row = await screen.findByRole('row', { name: /GS-0042/ });
  await userEvent.click(within(row).getByRole('button', { name: /^Gutschrift GS-0042 öffnen/ }));
}

describe('A49: supplier credit notes', () => {
  it('"Gutschrift erfassen" on a bill row opens the form with that bill; Buchen creates and posts it', async () => {
    const calls = renderBills({
      ...CREDITS,
      create_vendor_credit: ok({ vendorCreditId: 'vcr_2' }),
      post_vendor_credit: ok({ vendorCreditId: 'vcr_2', entryId: 'je_10' }),
    });
    const panel = await openBillRow('LG-2026-0093');
    await userEvent.click(within(panel).getByRole('button', { name: 'Aktionen für LG-2026-0093' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Gutschrift erfassen' }));
    const dialog = await screen.findByRole('dialog', { name: 'Gutschrift erfassen' });
    expect(await within(dialog).findByText(/Korrigiert LG-2026-0093 von Lieferant GmbH/)).toBeInTheDocument();
    // The bill brings supplier, account and code: none of them is asked.
    expect(within(dialog).queryByLabelText('Lieferant')).not.toBeInTheDocument();
    await userEvent.type(dialog.querySelector('#credit-amount') as HTMLElement, '108.10');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writesOf(calls, 'post_vendor_credit')).toHaveLength(1));
    const created = writesOf(calls, 'create_vendor_credit')[0] ?? {};
    expect(created).toMatchObject({ correctsBillId: 'vbill_2', amountMinor: 10810 });
    expect(created).not.toHaveProperty('vendorId');
    expect(typeof created.creditDate).toBe('string');
    expect(writesOf(calls, 'post_vendor_credit')[0]).toMatchObject({ vendorCreditId: 'vcr_2' });
  });

  it('a refused post keeps the created draft: the retry posts THAT draft, never a second one', async () => {
    let posts = 0;
    const calls = renderBills(
      {
        ...CREDITS,
        create_vendor_credit: ok({ vendorCreditId: 'vcr_3' }),
        post_vendor_credit: () => (++posts === 1 ? reject({ error: 'period_locked' }) : ok({ vendorCreditId: 'vcr_3' })),
      },
      '/bills?tab=credits&creditFor=vbill_2',
    );
    const dialog = await screen.findByRole('dialog', { name: 'Gutschrift erfassen' });
    await within(dialog).findByText(/Korrigiert LG-2026-0093/);
    await userEvent.type(dialog.querySelector('#credit-amount') as HTMLElement, '50');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Buchen' }));
    expect(await within(dialog).findByText(/Periode ist abgeschlossen/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writesOf(calls, 'post_vendor_credit')).toHaveLength(2));
    expect(writesOf(calls, 'create_vendor_credit')).toHaveLength(1);
  });

  it('US-D00.14a: a bill on several accounts asks which one the credit reduces, from the accounts the engine names', async () => {
    const calls = renderBills(
      {
        ...CREDITS,
        create_vendor_credit: (input) =>
          input.expenseAccountId === undefined
            ? reject({ error: 'needs_account', field: 'expenseAccountId', reason: 'several_accounts', accounts: [{ accountId: 'acc_56', number: '6500', netMinor: 100000 }, { accountId: 'acc_x', number: '4400', netMinor: 50000 }] })
            : ok({ vendorCreditId: 'vcr_4' }),
        post_vendor_credit: ok({ vendorCreditId: 'vcr_4', entryId: 'je_11' }),
      },
      '/bills?tab=credits&creditFor=vbill_2',
    );
    const dialog = await screen.findByRole('dialog', { name: 'Gutschrift erfassen' });
    await within(dialog).findByText(/Korrigiert LG-2026-0093/);
    expect(within(dialog).queryByLabelText('Aufwand- oder Aktivkonto')).not.toBeInTheDocument();
    await userEvent.type(dialog.querySelector('#credit-amount') as HTMLElement, '50');
    const post = within(dialog).getByRole('button', { name: 'Buchen' });
    await userEvent.click(post);
    expect(await within(dialog).findByText('Wähle das Konto, das die Gutschrift mindert.')).toBeInTheDocument();
    expect(within(dialog).getByText(/Lieferant und MWST kommen von der Rechnung/)).toBeInTheDocument();
    expect(post).toBeDisabled();
    await userEvent.click(within(dialog).getByLabelText('Aufwand- oder Aktivkonto'));
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(['6500 Verwaltungs- und Bürokosten', '4400']);
    await userEvent.click(screen.getByRole('option', { name: '4400' }));
    await userEvent.click(post);
    await waitFor(() => expect(writesOf(calls, 'post_vendor_credit')).toHaveLength(1));
    expect(writesOf(calls, 'create_vendor_credit')[1]).toMatchObject({ correctsBillId: 'vbill_2', expenseAccountId: 'acc_x' });
  });

  it('without a bill the supplier, account and code are asked, and an output code reads in words', async () => {
    const calls = renderBills(
      { ...CREDITS, create_vendor_credit: reject({ error: 'needs_input_tax_code', taxCode: 'UST81' }) },
      '/bills?tab=credits',
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Gutschrift erfassen' }));
    const dialog = await screen.findByRole('dialog', { name: 'Gutschrift erfassen' });
    await waitFor(() => expect(within(dialog).getByLabelText('Lieferant')).toBeInTheDocument());
    await pick(dialog, 'Lieferant', 'Werkstoff AG');
    await userEvent.type(dialog.querySelector('#credit-amount') as HTMLElement, '20');
    await pick(dialog, 'Aufwand- oder Aktivkonto', '6500 Verwaltungs- und Bürokosten');
    await pick(dialog, 'Vorsteuer', 'Vorsteuer Material');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Als Entwurf speichern' }));
    await waitFor(() => expect(writesOf(calls, 'create_vendor_credit')).toHaveLength(1));
    expect(writesOf(calls, 'create_vendor_credit')[0]).toMatchObject({ vendorId: 'contact_3', expenseAccountId: 'acc_56', taxCode: 'VST-M', amountMinor: 2000 });
    expect(await within(dialog).findByText(/korrigiert einen Vorsteuer-Code/)).toBeInTheDocument();
  });

  it('lists the credits with the engine’s figures, and Verrechnen sets one off against an open bill of the supplier', async () => {
    const calls = renderBills(
      { ...CREDITS, apply_vendor_credit: ok({ vendorCreditId: 'vcr_1' }) },
      '/bills?tab=credits',
    );
    const row = await screen.findByRole('row', { name: /GS-0042/ });
    expect(row).toHaveTextContent(/108\.10/);
    expect(within(row).getByText('Offen')).toBeInTheDocument();
    await openCreditRow();
    await userEvent.click(await screen.findByRole('button', { name: 'Verrechnen' }));
    // Only the supplier's posted bills are asked for.
    await waitFor(() => expect(writesOf(calls, 'list_vendor_bills').some((i) => i.vendorId === 'contact_2' && i.status === 'posted')).toBe(true));
    const amount = await screen.findByLabelText('Betrag für LG-2026-0093');
    await userEvent.type(amount, '108.10');
    const group = screen.getByRole('group', { name: 'Verrechnen' });
    await userEvent.click(within(group).getByRole('button', { name: 'Verrechnen' }));
    await waitFor(() => expect(writesOf(calls, 'apply_vendor_credit')).toHaveLength(1));
    expect(writesOf(calls, 'apply_vendor_credit')[0]).toMatchObject({
      vendorCreditId: 'vcr_1',
      applications: [{ vendorBillId: 'vbill_2', amountMinor: 10810 }],
    });
  });

  it('Rückzahlung books to the bank ledger account, and Stornieren asks first', async () => {
    const calls = renderBills(
      { ...CREDITS, refund_vendor_credit: ok({ vendorCreditId: 'vcr_1' }), void_vendor_credit: ok({ vendorCreditId: 'vcr_1' }) },
      '/bills?tab=credits',
    );
    await openCreditRow();
    await userEvent.click(await screen.findByRole('button', { name: 'Rückzahlung' }));
    const group = screen.getByRole('group', { name: 'Rückzahlung' });
    expect(within(group).getByLabelText('Bankkonto')).toHaveTextContent('1020 Bankkonto');
    await userEvent.click(within(group).getByRole('button', { name: 'Rückzahlung buchen' }));
    await waitFor(() => expect(writesOf(calls, 'refund_vendor_credit')).toHaveLength(1));
    expect(writesOf(calls, 'refund_vendor_credit')[0]).toMatchObject({ vendorCreditId: 'vcr_1', amountMinor: 10810, bankAccountId: 'acc_2' });

    await userEvent.click(await screen.findByRole('button', { name: 'Mehr zu dieser Gutschrift' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Stornieren' }));
    expect(writesOf(calls, 'void_vendor_credit')).toHaveLength(0);
    expect(screen.getByText(/Gutschrift stornieren\?/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Stornieren' }));
    await waitFor(() => expect(writesOf(calls, 'void_vendor_credit')).toHaveLength(1));
  });
});

const PREPAYMENT = {
  id: 'spp_1',
  vendorId: 'contact_3',
  vendorName: 'Werkstoff AG',
  date: '2026-05-02',
  amountMinor: 500000,
  currency: 'CHF',
  purchaseOrderId: null,
  text: 'Anzahlung Fräse',
  status: 'posted',
  appliedMinor: 0,
  refundedMinor: 0,
  openMinor: 500000,
  entryId: 'je_20',
  reversalEntryId: null,
  applications: [],
};

describe('A47: Anzahlungen', () => {
  it('lists them with the open total 1190 should hold, and sets one off against a bill', async () => {
    const calls = renderBills(
      { ...BASE, list_supplier_prepayments: ok({ prepayments: [PREPAYMENT], total: 1, openMinor: 500000 }), apply_supplier_prepayment: ok({ supplierPrepaymentId: 'spp_1' }) },
      '/bills?tab=prepayments',
    );
    expect(await screen.findByText(/Offen auf 1190/)).toHaveTextContent(/5['’]?000\.00/);
    const row = await screen.findByRole('row', { name: /Werkstoff AG/ });
    await userEvent.click(within(row).getByRole('button', { name: /Anzahlung an Werkstoff AG/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Verrechnen' }));
    const group = screen.getByRole('group', { name: 'Verrechnen' });
    await pick(group, 'Rechnung', /WA-4471/);
    await userEvent.click(within(group).getByRole('button', { name: 'Verrechnen' }));
    await waitFor(() => expect(writesOf(calls, 'apply_supplier_prepayment')).toHaveLength(1));
    // The amount defaults to the smaller of the bill's and the Anzahlung's open amount.
    expect(writesOf(calls, 'apply_supplier_prepayment')[0]).toMatchObject({ supplierPrepaymentId: 'spp_1', vendorBillId: 'vbill_3', amountMinor: 108100 });
    expect(writesOf(calls, 'apply_supplier_prepayment')[0], 'the engine chooses the day').not.toHaveProperty('date');
  });

  it('a chart without 1190 reads "Konto 1190 fehlt im Kontenplan"', async () => {
    const calls = renderBills(
      {
        ...BASE,
        list_supplier_prepayments: ok({ prepayments: [], total: 0, openMinor: 0 }),
        create_supplier_prepayment: reject({ error: 'needs_anzahlung_account', number: '1190', reason: 'missing' }),
      },
      '/bills?tab=prepayments',
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Anzahlung erfassen' }));
    const dialog = await screen.findByRole('dialog', { name: 'Anzahlung erfassen' });
    await waitFor(() => expect(within(dialog).getByLabelText('Lieferant')).toBeInTheDocument());
    await pick(dialog, 'Lieferant', 'Werkstoff AG');
    await userEvent.type(dialog.querySelector('#prepay-amount') as HTMLElement, '5000');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Anzahlung buchen' }));
    await waitFor(() => expect(writesOf(calls, 'create_supplier_prepayment')).toHaveLength(1));
    expect(writesOf(calls, 'create_supplier_prepayment')[0]).toMatchObject({ vendorId: 'contact_3', amountMinor: 500000, bankAccountId: 'acc_2' });
    expect(await within(dialog).findByText(/Konto 1190 fehlt im Kontenplan/)).toBeInTheDocument();
  });
});

describe('kr-io: the CSV import and export', () => {
  it('previews first, shows each skipped row’s reason in words, then imports under the same key', async () => {
    const preview = {
      preview: true,
      importable: 2,
      created: [],
      skipped: [
        { line: 3, reason: 'the supplier is unknown or not unique by name' },
        { line: 5, reason: 'no active account 6599' },
      ],
    };
    const calls = renderBills({
      ...BASE,
      import_vendor_bills: (input) =>
        input.preview === true ? ok(preview) : ok({ ...preview, preview: false, created: [{ line: 2, vendorBillId: 'vb_a' }, { line: 4, vendorBillId: 'vb_b' }], refused: [] }),
    });
    await findBillRow('LG-2026-0093');
    const file = new File(['supplier,invoice_number,bill_date,amount,tax_code,account\n'], 'kreditoren.csv', { type: 'text/csv' });
    await userEvent.upload(screen.getByTestId('bills-import-file'), file);
    const dialog = await screen.findByRole('dialog', { name: 'Import kreditoren.csv' });
    expect(await within(dialog).findByText('2 Zeilen werden als Entwurf importiert.')).toBeInTheDocument();
    expect(within(dialog).getByText('Lieferant unbekannt oder nicht eindeutig')).toBeInTheDocument();
    expect(within(dialog).getByText('Kein aktives Konto 6599')).toBeInTheDocument();
    expect(writesOf(calls, 'import_vendor_bills')[0]).toMatchObject({ preview: true });
    await userEvent.click(within(dialog).getByRole('button', { name: '2 importieren' }));
    await waitFor(() => expect(writesOf(calls, 'import_vendor_bills')).toHaveLength(2));
    const [first, second] = writesOf(calls, 'import_vendor_bills');
    expect(second).not.toHaveProperty('preview');
    expect(second?.idempotencyKey).toBe(first?.idempotencyKey);
    expect(await within(dialog).findByText('2 Entwürfe importiert.')).toBeInTheDocument();
  });

  it('Herunterladen asks the engine for the bills or the payments as CSV', async () => {
    const calls = renderBills({ ...BASE, export_vendor_bills: ok({ what: 'payments', filename: 'kreditoren-payments-2026-06-30.csv', csv: 'payment_id\n', rows: 0 }) });
    await findBillRow('LG-2026-0093');
    await userEvent.click(screen.getByRole('button', { name: 'Herunterladen' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Zahlungen als CSV' }));
    await waitFor(() => expect(writesOf(calls, 'export_vendor_bills')).toHaveLength(1));
    expect(writesOf(calls, 'export_vendor_bills')[0]).toMatchObject({ what: 'payments' });
  });
});

describe('the Kreditoren reports', () => {
  const REPORTS: Record<string, Handler> = {
    ...BASE,
    vendor_aging: ok({
      asOf: '2026-06-30',
      baseCurrency: 'CHF',
      bucketKeys: ['0-30', '31-60', '61-90', '90+'],
      vendors: [{ vendorId: 'contact_3', vendorName: 'Werkstoff AG', notDueMinor: 0, buckets: { '0-30': 0, '31-60': 0, '61-90': 0, '90+': 216200 }, totalMinor: 216200, bills: 2 },
        { vendorId: 'contact_4', vendorName: 'Papier Probe GmbH', notDueMinor: 50000, buckets: { '0-30': 10810, '31-60': 0, '61-90': 0, '90+': 0 }, totalMinor: 60810, bills: 2 }],
      columnTotals: { notDueMinor: 50000, buckets: { '0-30': 10810, '31-60': 0, '61-90': 0, '90+': 216200 } },
      totalMinor: 277010,
    }),
    vendor_vorsteuer: ok({
      from: '2026-01-01',
      to: '2026-06-30',
      vendors: [{ vendorId: 'contact_2', vendorName: 'Lieferant GmbH', codes: [{ taxCode: 'VST-M', baseMinor: 400000, taxMinor: 32400 }], taxMinor: 32400 }],
      taxMinor: 32400,
    }),
    vendor_statement: ok({
      vendorId: 'contact_2',
      vendorName: 'Lieferant GmbH',
      asOf: '2026-06-30',
      items: [
        { kind: 'bill', id: 'vbill_2', date: '2026-05-01', dueDate: '2026-05-31', reference: 'LG-2026-0093', currency: 'CHF', grossMinor: 108100, openMinor: 108100 },
        { kind: 'credit', id: 'vcr_1', date: '2026-06-10', dueDate: null, reference: 'GS-0042', currency: 'CHF', grossMinor: -10810, openMinor: -10810 },
      ],
      balanceByCurrency: { CHF: 97290 },
    }),
  };

  it('Fälligkeit shows each supplier in the engine’s buckets, in words, with tabular money', async () => {
    renderBills(REPORTS, '/bills?tab=reports');
    const row = await screen.findByRole('row', { name: /Werkstoff AG/ });
    expect(row).toHaveTextContent(/2['’]?162\.00/);
    expect(screen.getByRole('columnheader', { name: /^Über 90 Tage/ })).toBeInTheDocument();
    expect(row.querySelector('.t-num')).not.toBeNull();
  });

  it('bills-3: the Fälligkeit columns are apart (nicht fällig, then from 1 day), empty where nothing stands, and each has its total', async () => {
    renderBills(REPORTS, '/bills?tab=reports');
    const row = await screen.findByRole('row', { name: /Papier Probe GmbH/ });
    const cells = (r: HTMLElement) => [...r.querySelectorAll('th:not(.data-table-end), td:not(.data-table-end)')].map((c) => (c.textContent ?? '').replace('’', "'"));
    expect([...document.querySelectorAll('th[data-col-key]')].map((h) => h.getAttribute('data-col-key'))).toEqual(['vendor', 'notDue', 'b:0-30', 'b:31-60', 'b:61-90', 'b:90+', 'total']);
    // One currency, so it stands once in each head and the figures leave it out.
    expect(screen.getByRole('columnheader', { name: /^Nicht fällig/ })).toHaveTextContent('CHF');
    expect(cells(row)).toEqual(['Papier Probe GmbH', '500.00', '108.10', '', '', '', '608.10']);
    expect(cells(screen.getByRole('row', { name: /^Total/ }))).toEqual(['Total', '500.00', '108.10', '', '', "2'162.00", "2'770.10"]);
  });

  it('D341: Fälligkeit asks for a past day, and names the way to account 2000 when credits or money on account lower it', async () => {
    const aging = (REPORTS.vendor_aging as { body: Record<string, unknown> }).body;
    const calls = renderBills({ ...REPORTS, vendor_aging: ok({ ...aging, openCreditMinor: 10810, notOnDayMinor: 7000, onAccountMinor: 0, payablesBalanceMinor: 259200 }) }, '/bills?tab=reports');
    const way = await screen.findByLabelText('Von den Rechnungen zu Konto 2000');
    expect(way).toHaveTextContent(/Offene Rechnungen.*Offene Gutschriften.*108\.10.*Später datiert oder storniert.*70\.00.*Konto 2000.*2.592\.00/);
    expect(within(way).queryByText('Auf Konto bezahlt')).toBeNull();
    expect(within(way).queryByText('Fremdwährungsbewertung')).toBeNull();
    expect(writesOf(calls, 'vendor_aging').at(-1)).not.toHaveProperty('asOf');
    const day = screen.getByLabelText('Stichtag');
    await userEvent.clear(day);
    await userEvent.type(day, '31.05.2026{Enter}');
    await waitFor(() => expect(writesOf(calls, 'vendor_aging').at(-1)).toMatchObject({ asOf: '2026-05-31' }));
  });

  it('D341: a year-end valuation and an exchange difference stand on that way, each with its sign', async () => {
    const aging = (REPORTS.vendor_aging as { body: Record<string, unknown> }).body;
    renderBills({ ...REPORTS, vendor_aging: ok({ ...aging, openCreditMinor: 0, notOnDayMinor: 0, onAccountMinor: 0, settlementDifferenceMinor: -2000, revaluationMinor: 6000, payablesBalanceMinor: 281010 }) }, '/bills?tab=reports');
    const way = await screen.findByLabelText('Von den Rechnungen zu Konto 2000');
    expect(way).toHaveTextContent(/Offene Rechnungen.*Kursdifferenz.*20\.00.*Fremdwährungsbewertung.*60\.00.*Konto 2000.*2.810\.10/);
  });

  it('Vorsteuer reads from and to, and Offene Posten the supplier and the Stichtag', async () => {
    const calls = renderBills(REPORTS, '/bills?tab=reports');
    await screen.findByRole('row', { name: /Werkstoff AG/ });
    await userEvent.click(screen.getByRole('radio', { name: 'Vorsteuer' }));
    const line = await screen.findByRole('row', { name: /Lieferant GmbH/ });
    expect(line).toHaveTextContent('VST-M');
    expect(line).toHaveTextContent(/324\.00/);
    const asked = writesOf(calls, 'vendor_vorsteuer')[0] ?? {};
    expect(typeof asked.from).toBe('string');
    expect(typeof asked.to).toBe('string');

    await userEvent.click(screen.getByRole('radio', { name: 'Offene Posten' }));
    expect((await screen.findAllByText('Lieferant wählen')).length).toBeGreaterThan(0);
    expect(writesOf(calls, 'vendor_statement')).toHaveLength(0);
    await pick(document.body, 'Lieferant', 'Lieferant GmbH');
    expect(await screen.findByRole('row', { name: /GS-0042/ })).toHaveTextContent('Gutschrift');
    expect(writesOf(calls, 'vendor_statement')[0]).toMatchObject({ vendorId: 'contact_2' });
    expect(screen.getByText(/Saldo CHF am/).parentElement).toHaveTextContent(/972\.90/);
  });
});
