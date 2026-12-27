/** D341 (bills-credit): a credit on a bill with several lines, one on several accounts without a bill, and one in euro. */
import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { BASE, listFixture, ok, pick, reject, renderBills, writesOf, type Handler } from './testKit';

const POSTED = listFixture.bills.find((b) => b.id === 'vbill_2');
if (POSTED === undefined) throw new Error('the recording has no vbill_2');

const LINES = [
  { id: 'l1', position: 1, kind: 'normal', text: 'Seil', accountId: 'acc_56', taxCode: 'VST-M', grossMinor: 108100 },
  { id: 'l2', position: 2, kind: 'normal', text: null, accountId: 'acc_56', taxCode: 'VST-M26', grossMinor: 20520 },
  { id: 'l3', position: 3, kind: 'discount', text: 'Rabatt', accountId: 'acc_56', taxCode: 'VST-M', grossMinor: -1081 },
];
const DONE: Record<string, Handler> = {
  ...BASE,
  list_vendor_credits: ok({ credits: [], total: 0 }),
  create_vendor_credit: ok({ vendorCreditId: 'vcr_2' }),
  post_vendor_credit: ok({ vendorCreditId: 'vcr_2', entryId: 'je_10' }),
};
const form = () => screen.findByRole('dialog', { name: 'Gutschrift erfassen' });

describe('A49 / D341: credits with several lines and in another currency', () => {
  it('a bill with several lines lists them, and sends only the lines that come back', async () => {
    const calls = renderBills({ ...DONE, get_vendor_bill: ok({ vendorBill: { ...POSTED, grossMinor: 127539, lineCount: 3 }, lines: LINES }) }, '/bills?tab=credits&creditFor=vbill_2');
    const dialog = await form();
    const rope = await within(dialog).findByRole('textbox', { name: 'Gutgeschrieben: Seil' });
    const post = within(dialog).getByRole('button', { name: 'Buchen' });
    expect(dialog.querySelector('#credit-amount')).toBeNull();
    expect(post).toBeDisabled();
    await userEvent.type(rope, '108.10');
    expect(dialog.querySelector('.credit-total')).toHaveTextContent(/^Total.*108\.10/);
    await userEvent.click(post);
    await waitFor(() => expect(writesOf(calls, 'post_vendor_credit')).toHaveLength(1));
    const sent = writesOf(calls, 'create_vendor_credit')[0] ?? {};
    expect(sent).toMatchObject({ correctsBillId: 'vbill_2', lines: [{ billLine: 1, amountMinor: 10810 }] });
    expect(sent).not.toHaveProperty('amountMinor');
  });

  it('"Ganze Rechnung" credits all of it as one amount', async () => {
    const calls = renderBills({ ...DONE, get_vendor_bill: ok({ vendorBill: { ...POSTED, grossMinor: 127539, lineCount: 3 }, lines: LINES }) }, '/bills?tab=credits&creditFor=vbill_2');
    const dialog = await form();
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Ganze Rechnung' }));
    expect(within(dialog).getByRole('textbox', { name: 'Gutgeschrieben: Rabatt' })).toHaveValue('10.81');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writesOf(calls, 'create_vendor_credit')).toHaveLength(1));
    const sent = writesOf(calls, 'create_vendor_credit')[0] ?? {};
    expect(sent).toMatchObject({ correctsBillId: 'vbill_2', amountMinor: 127539 });
    expect(sent).not.toHaveProperty('lines');
  });

  it('a corrected bill does not say where its lines sit: the one amount is asked, as before', async () => {
    renderBills({ ...DONE, get_vendor_bill: ok({ vendorBill: { ...POSTED, corrected: true, lineCount: 3 }, lines: LINES }) }, '/bills?tab=credits&creditFor=vbill_2');
    const dialog = await form();
    await within(dialog).findByText(/Korrigiert LG-2026-0093/);
    expect(dialog.querySelector('#credit-amount')).not.toBeNull();
    expect(within(dialog).queryByText('Gutgeschrieben')).not.toBeInTheDocument();
  });

  it('without a bill a second account is a second row; a refused code reads in words', async () => {
    const calls = renderBills({ ...DONE, create_vendor_credit: reject({ error: 'over_credit', taxCode: 'VST-M26', availableMinor: 0 }) }, '/bills?tab=credits');
    await userEvent.click((await screen.findAllByRole('button', { name: 'Gutschrift erfassen' }))[0] as HTMLElement);
    const dialog = await form();
    // A book that only knows its own currency is asked for none.
    expect(within(dialog).queryByLabelText('Währung')).not.toBeInTheDocument();
    await pick(dialog, 'Lieferant', 'Werkstoff AG');
    await userEvent.type(dialog.querySelector('#credit-amount') as HTMLElement, '20');
    await pick(dialog, 'Aufwand- oder Aktivkonto', '6500 Verwaltungs- und Bürokosten');
    await pick(dialog, 'Vorsteuer', 'Vorsteuer Material');
    const post = within(dialog).getByRole('button', { name: 'Buchen' });
    expect(post).toBeEnabled();
    expect(dialog.querySelector('.credit-total')).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Zeile hinzufügen' }));
    expect(post).toBeDisabled();
    // The first amount is row 1 of the grid now, and the note says what it comes to.
    expect(within(dialog).getByRole('textbox', { name: 'Betrag Zeile 1' })).toHaveValue('20');
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Betrag Zeile 2' }), '5');
    expect(dialog.querySelector('.credit-total')).toHaveTextContent(/^Total.*25\.00/);
    await pick(dialog, 'Konto Zeile 2', '6500 Verwaltungs- und Bürokosten');
    await pick(dialog, 'Vorsteuer Zeile 2', 'Keine MWST');
    await userEvent.click(post);
    await waitFor(() => expect(writesOf(calls, 'create_vendor_credit')).toHaveLength(1));
    const sent = writesOf(calls, 'create_vendor_credit')[0] ?? {};
    expect(sent).toMatchObject({ vendorId: 'contact_3', lines: [{ amountMinor: 2000, accountId: 'acc_56', taxCode: 'VST-M' }, { amountMinor: 500, accountId: 'acc_56', taxCode: 'none' }] });
    expect(sent).not.toHaveProperty('currency');
    expect(await within(dialog).findByText('Mehr als die Rechnung mit VST-M26 noch trägt.')).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Zeile 1 entfernen' }));
    expect(within(dialog).queryByRole('textbox', { name: 'Betrag Zeile 2' })).not.toBeInTheDocument();
    expect(dialog.querySelector('#credit-amount')).toHaveValue('5');
  });

  it('a company with a euro account picks the currency, and types a rate only when it wants to', async () => {
    const calls = renderBills({ ...DONE, list_bank_accounts: ok({ bankAccounts: [{ id: 'b1', currency: 'EUR' }, { id: 'b2', currency: 'CHF' }] }), get_exchange_rate: ok({ rate: '0.94', rateAsOf: '2026-07-19' }) }, '/bills?tab=credits');
    await userEvent.click((await screen.findAllByRole('button', { name: 'Gutschrift erfassen' }))[0] as HTMLElement);
    const dialog = await form();
    await pick(dialog, 'Lieferant', 'Werkstoff AG');
    expect(dialog.querySelector('#credit-rate')).toBeNull();
    await pick(dialog, 'Währung', 'EUR');
    await userEvent.type(dialog.querySelector('#credit-amount') as HTMLElement, '20');
    const rate = dialog.querySelector('#credit-rate') as HTMLInputElement;
    await waitFor(() => expect(rate).toHaveValue('0.94'));
    fireEvent.change(rate, { target: { value: '0.95' } });
    await pick(dialog, 'Aufwand- oder Aktivkonto', '6500 Verwaltungs- und Bürokosten');
    await pick(dialog, 'Vorsteuer', 'Keine MWST');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(writesOf(calls, 'create_vendor_credit')).toHaveLength(1));
    expect(writesOf(calls, 'create_vendor_credit')[0]).toMatchObject({ currency: 'EUR', fxRate: '0.95', amountMinor: 2000, taxCode: 'none' });
  });

  it('an opened euro credit shows its lines and francs, and a refund takes what reached the account', async () => {
    const credit = {
      id: 'vcr_1', vendorId: 'contact_3', vendorName: 'Werkstoff AG', creditDate: '2026-06-10', vendorReference: 'GS-0042', correctsBillId: null, currency: 'EUR', netMinor: 11000, taxCode: 'mixed', taxAmountMinor: 836,
      grossMinor: 11836, status: 'posted', appliedMinor: 0, refundedMinor: 0, openMinor: 11836, text: null, applications: [], fxRate: '0.95', baseGrossMinor: 11244,
      lines: [{ text: 'Seil zurück', taxCode: 'VST-M', accountId: 'acc_56', grossMinor: 10810 }, { text: null, taxCode: 'none', accountId: 'acc_56', grossMinor: 1026 }],
    };
    const calls = renderBills({ ...DONE, list_vendor_credits: ok({ credits: [credit], total: 1 }), refund_vendor_credit: ok({ vendorCreditId: 'vcr_1' }) }, '/bills?tab=credits');
    await userEvent.click(await screen.findByRole('button', { name: /^Gutschrift GS-0042 öffnen/ }));
    const lines = await screen.findByRole('list', { name: 'Zeilen der Gutschrift' });
    expect(within(lines).getAllByRole('listitem').map((li) => li.textContent)).toEqual([expect.stringContaining('Seil zurück'), expect.stringContaining('Keine MWST')]);
    expect(screen.getByText(/zu 0\.95 = /)).toHaveTextContent('112.44');
    await userEvent.click(screen.getByRole('button', { name: 'Rückzahlung' }));
    await userEvent.type(screen.getByLabelText('Eingegangen in CHF'), '111.90');
    await userEvent.click(screen.getByRole('button', { name: 'Rückzahlung buchen' }));
    await waitFor(() => expect(writesOf(calls, 'refund_vendor_credit')).toHaveLength(1));
    expect(writesOf(calls, 'refund_vendor_credit')[0]).toMatchObject({ amountMinor: 11836, arrivedBaseMinor: 11190 });
  });
});
