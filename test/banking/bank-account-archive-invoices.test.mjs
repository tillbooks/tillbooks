/**
 * B5 (ERP-ERRORS-2312): archiving a Bankkonto says what happens to the invoices that were paid into it. Every name and
 * amount is invented; the IBANs are published samples.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { getAction } from '../../dist/api/registry.js';
import { mintWorkspace } from '../api/support.mjs';
import { unpinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

const QR = 'CH4431999123000889012';
const PLAIN = 'CH5800791123000889012';
const THIRD = 'CH9300762011623852957';
const AT = '2026-11-20T09:00:00.000Z'; // after the day a QR-IBAN carries CHF only

function book({ profile = PLAIN, store = new SqliteStore({ clock: fixedClock(AT) }), name = 'Muster Werkstatt GmbH', key = 'ws', ids = sequenceIdGen() } = {}) {
  const deps = { store, clock: fixedClock(AT), ids, actor: 'studio' };
  const { workspaceId, accId } = mintWorkspace(deps, name, key);
  unpinLegacyIssue(store.db, workspaceId);
  const call = (action, input = {}) => getAction(action).run(deps, { workspaceId, ...input });
  const must = (action, input) => {
    const r = call(action, input);
    assert.notEqual(r.ok, false, `${action}: ${JSON.stringify(r)}`);
    return r;
  };
  must('vat_seed_defaults');
  must('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  must('set_creditor_profile', { creditorName: name, address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' }, qrIban: profile });
  must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9412', asOf: '2026-11-20', source: 'manual', method: 'daily', idempotencyKey: 'fx' });
  const contactId = must('create_contact', { partyRole: 'customer', name: 'Beispiel Handel GmbH', address: { street: 'Hauptstrasse', houseNo: '7', zip: '10115', city: 'Berlin', country: 'DE' }, idempotencyKey: 'c' }).contact.id;
  let n = 0;
  return {
    store, ids, call, must,
    account: (iban, currency) => must('create_bank_account', { name: `Konto ${currency}`, iban, currency, ledgerAccountId: accId('1020') }).bankAccountId,
    archive: (bankAccountId, extra = {}) => must('archive_bank_account', { bankAccountId, ...extra }),
    /** What an invoice in this currency really does: the IBAN on its QR-bill, or the refusal. */
    invoice(currency) {
      const id = must('create_document', { type: 'invoice', contactId, currency, lines: [{ description: 'Kommode', unitPriceMinor: 120000, taxCode: 'UST81' }], idempotencyKey: `d${(n += 1)}` }).document.id;
      const r = call('issue_invoice', { invoiceId: id, idempotencyKey: `i${n}` });
      return r.ok === false ? r.error : (r.qr?.swissQrPayload?.split('\r\n')[3] ?? 'no payment part');
    },
  };
}

test('B5: the profile IBAN stays on new QR-bills, and the answer says it for both currencies', () => {
  const b = book();
  const id = b.account(PLAIN, 'CHF');
  const r = b.archive(id);
  assert.deepEqual(r.invoices, [
    { currency: 'CHF', source: 'workspace', outcome: 'still_named' },
    { currency: 'EUR', source: 'workspace', outcome: 'still_named' },
  ]);
  assert.equal(b.invoice('CHF'), PLAIN, 'the answer tells the truth');
  assert.deepEqual(b.archive(id).invoices, r.invoices, 'archived once more: still true');
});

test('B5: an account that no invoice names is archived without a word', () => {
  const b = book();
  assert.equal('invoices' in b.archive(b.account(THIRD, 'CHF')), false);
});

test('B5: the account chosen for a currency: no invoice in it is issued until another is chosen', () => {
  const b = book();
  const eur = b.account(THIRD, 'EUR');
  b.must('settings_set', { key: 'invoices.bank_account_by_currency', value: `EUR=${eur}`, reason: 'EUR auf Konto B', idempotencyKey: 'map' });
  assert.equal(b.invoice('EUR'), THIRD);
  assert.deepEqual(b.archive(eur).invoices, [{ currency: 'EUR', source: 'mapping', outcome: 'refused' }]);
  assert.equal(b.archive(eur).invoices[0].outcome, 'refused', 'archived once more: still true');
  assert.equal(b.invoice('EUR'), 'bank_account_not_found');
  assert.equal(b.invoice('CHF'), PLAIN);
});

for (const [value, outcome, really] of [['refuse', 'refused', 'qr_iban_chf_only'], ['allow', 'without_payment_part', 'no payment part']]) {
  test(`B5: the one EUR account beside a QR-IBAN profile, invoices without a payment part: ${value}`, () => {
    const b = book({ profile: QR });
    const eur = b.account(PLAIN, 'EUR');
    b.must('settings_set', { key: 'invoices.issue_without_payment_part', value, reason: 'Probe', idempotencyKey: 'part' });
    assert.equal(b.invoice('EUR'), PLAIN);
    assert.deepEqual(b.archive(eur).invoices, [{ currency: 'EUR', source: 'currency_account', outcome }]);
    assert.equal(b.invoice('EUR'), really);
  });
}

test('B5: another company that uses the same IBAN is not read, and a replay answers the same', () => {
  const other = book({ key: 'a', profile: PLAIN });
  const b = book({ key: 'b', name: 'Zweite Muster GmbH', store: other.store, ids: other.ids, profile: THIRD });
  const id = b.account(PLAIN, 'CHF');
  const first = b.archive(id, { idempotencyKey: 'once' });
  assert.equal('invoices' in first, false);
  assert.deepEqual(b.archive(id, { idempotencyKey: 'once' }), first);
});
