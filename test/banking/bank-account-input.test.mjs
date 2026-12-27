/**
 * Errors 5 and 8 of ERP-ERRORS-2312: a Bankkonto is held in a currency that exists and carries a name one can see. Every
 * name is invented; the IBANs are published samples.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { eurBook } from '../support/fx-year-end.mjs';

const IBAN = 'CH9300762011623852957';
const NONE = [' ', '   ', '\t\n', '\u00a0\u00a0', '\u200b', '\u2060\ufeff', '\u00ad', '\u3164', '\uffa0', '\u2800'];

function book() {
  const b = eurBook({ at: '2026-07-31', bank: false });
  b.create = (fields) => b.call('create_bank_account', { name: 'Konto', iban: IBAN, currency: 'CHF', ledgerAccountId: b.acc('1020'), ...fields });
  b.rows = () => b.db.prepare('SELECT name, currency FROM bank_account WHERE workspace_id = ?').all(b.workspaceId).map((r) => ({ ...r }));
  return b;
}

test('5: no account is opened in a currency that does not exist', () => {
  const b = book();
  for (const currency of ['XYZ', 'EUX', 'XXX', 'XTS', 'ZUG']) {
    const r = b.create({ currency });
    assert.deepEqual([r.ok, r.error, r.field, r.reason, r.currency], [false, 'invalid_input', 'currency', 'unknown_currency', currency]);
  }
  for (const currency of ['chf', 'EU', '', 7]) assert.equal(b.create({ currency }).error, 'invalid_input');
  assert.deepEqual(b.rows(), []);
});

for (const currency of ['CHF', 'EUR', 'USD', 'JPY', 'KWD', 'VED', 'XCG', 'CHW', 'XAU', 'HRK']) {
  test(`5: ${currency} opens an account: circulating, WIR, metal and lately withdrawn`, () => {
    const b = book();
    assert.equal(b.create({ currency }).ok, true);
    assert.deepEqual(b.rows(), [{ name: 'Konto', currency }]);
  });
}

test('5: an update refuses it too, and an account from before the check can still be renamed', () => {
  const b = book();
  const { bankAccountId } = b.create({});
  assert.equal(b.call('update_bank_account', { bankAccountId, currency: 'EUX' }).reason, 'unknown_currency');
  b.db.prepare("UPDATE bank_account SET currency = 'EUX' WHERE id = ?").run(bankAccountId);
  assert.equal(b.call('update_bank_account', { bankAccountId, name: 'Altkonto', currency: 'EUX' }).ok, true);
  assert.equal(b.call('update_bank_account', { bankAccountId, currency: 'EUR' }).ok, true, 'and be corrected');
});

test('8: a name of spaces or invisible characters is none, on opening and on renaming', () => {
  const b = book();
  for (const name of NONE) {
    const r = b.create({ name });
    assert.deepEqual([r.ok, r.error, r.field], [false, 'invalid_input', 'name'], JSON.stringify(name));
  }
  const { bankAccountId } = b.create({ name: '7' });
  for (const name of ['', ...NONE]) assert.equal(b.call('update_bank_account', { bankAccountId, name }).field, 'name', JSON.stringify(name));
  assert.deepEqual(b.rows(), [{ name: '7', currency: 'CHF' }]);
  for (const name of ['Löhne', '工資', '★', 'Konto 2 ']) assert.equal(b.call('update_bank_account', { bankAccountId, name }).ok, true, name);
});
