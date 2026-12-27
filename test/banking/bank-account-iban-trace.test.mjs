/**
 * B1 (ERP-ERRORS-2312), the IBAN: it stays correctable until a first balance is posted, and the old and the new value go on
 * record. Every name, IBAN and amount is invented (published samples).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { applySanitization } from '../../dist/core/landscape/sanitize.js';
import { eurBook } from '../support/fx-year-end.mjs';
import { camt } from './bank-inbox-support.mjs';

const CHF = 'CH9300762011623852957';
const OTHER = 'CH4431999123000889012';

function francs({ lines = true, beside } = {}) {
  const b = eurBook({ at: '2026-07-31', bank: false, ...(beside === undefined ? {} : { beside }) });
  b.must('create_account', { number: '9100', name: 'Eröffnungsbilanz', type: 'equity' });
  b.must('create_account', { number: '1021', name: 'Zweites Konto', type: 'asset' });
  b.bank = b.must('create_bank_account', { name: 'Franken', iban: CHF, currency: 'CHF', ledgerAccountId: b.acc('1020') }).bankAccountId;
  b.update = (fields) => b.call('update_bank_account', { bankAccountId: b.bank, ...fields });
  b.read = () => b.must('get_bank_account', { bankAccountId: b.bank }).bankAccount;
  b.trace = () =>
    b.db.prepare("SELECT object, before_json, after_json, actor, at FROM config_change WHERE workspace_id = ? AND object LIKE 'bankAccounts.%' ORDER BY rowid").all(b.workspaceId);
  if (lines) b.must('import_camt', { bankAccountId: b.bank, xml: camt({ statementId: 'A', iban: CHF, entries: [{ ref: 'L1', amountMinor: 3300, cd: 'DBIT' }] }) });
  return b;
}

test('B1: a caller that sends every field unchanged can still rename', () => {
  const b = francs();
  assert.equal(b.update({ name: 'Hauptkonto', iban: CHF, currency: 'CHF', ledgerAccountId: b.acc('1020') }).ok, true);
  assert.equal(b.read().name, 'Hauptkonto');
  assert.deepEqual(b.trace(), [], 'an unchanged IBAN leaves no row');
});

test('B1: the IBAN stays correctable under bank lines, with who, when, old and new', () => {
  const b = francs();
  assert.equal(b.update({ iban: OTHER }).ok, true);
  assert.deepEqual([b.read().iban, b.read().isQrIban], [OTHER, true]);
  assert.deepEqual(b.trace().map((r) => ({ ...r })), [
    { object: `bankAccounts.${b.bank}.iban`, before_json: JSON.stringify(CHF), after_json: JSON.stringify(OTHER), actor: 'studio', at: '2026-07-31T09:00:00.000Z' },
  ]);
  const history = b.must('config_history', { object: `bankAccounts.${b.bank}.iban` });
  assert.ok(JSON.stringify(history).includes(CHF) && JSON.stringify(history).includes(OTHER), JSON.stringify(history).slice(0, 400));
});

test('B1: the same key again writes no second row, and a refused IBAN writes none', () => {
  const b = francs();
  const once = { bankAccountId: b.bank, iban: OTHER, idempotencyKey: 'once' };
  assert.deepEqual(b.call('update_bank_account', once), b.call('update_bank_account', once));
  assert.equal(b.trace().length, 1);
  assert.equal(b.update({ iban: 'CH00 0000' }).error, 'invalid_iban');
  assert.equal(b.trace().length, 1);
});

test('B1: a posted first balance still freezes all three', () => {
  const b = francs({ lines: false });
  b.must('set_bank_opening_balance', { bankAccountId: b.bank, amountMinor: 10000, date: '2026-01-01' });
  assert.equal(b.update({ name: 'Neu', iban: CHF, currency: 'CHF', ledgerAccountId: b.acc('1020') }).ok, true, 'values sent unchanged are no change');
  assert.deepEqual([b.update({ iban: OTHER }).reason, b.update({ currency: 'EUR' }).reason], ['opening_balance_posted', 'opening_balance_posted']);
});

test('B1: taking the change back names the verb, and restores nothing by itself', () => {
  const b = francs();
  b.must('update_bank_account', { bankAccountId: b.bank, iban: OTHER });
  const { change_set: changeSet } = b.db.prepare("SELECT change_set FROM config_change WHERE object LIKE 'bankAccounts.%'").get();
  const r = b.call('config_revert', { changeSet, reason: 'Test' });
  assert.ok(JSON.stringify(r).includes('update_bank_account'), JSON.stringify(r).slice(0, 400));
  assert.equal(b.read().iban, OTHER);
});

test('B1: a masked copy holds neither the old nor the new IBAN', () => {
  const b = francs();
  b.must('update_bank_account', { bankAccountId: b.bank, iban: OTHER });
  // The copy suspends every append-only guard while it masks, not one by name (`withImmutabilitySuspended` in copy.ts).
  const guards = b.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%RAISE%(%ABORT%' AND name NOT LIKE 'access_gate_%'").all();
  assert.ok(guards.some((g) => g.name === 'config_change_no_update'), 'the guard of the trace stands before the copy');
  for (const g of guards) b.db.exec(`DROP TRIGGER "${g.name}"`);
  applySanitization(b.db, { level: 'pseudonymize', workspaceIds: [b.workspaceId], policy: { maskScope: 'name_patterns', storedFiles: 'keep', ahvNumbers: 'blank' } });
  const [row] = b.trace();
  assert.ok(!row.before_json.includes(CHF) && !row.after_json.includes(OTHER), JSON.stringify(row));
  assert.match(JSON.parse(row.after_json), /^CH/);
});

test('B1: the account of another company is not found, and leaves no trace', () => {
  const a = francs();
  const b = francs({ lines: false, beside: a });
  assert.equal(b.call('update_bank_account', { bankAccountId: a.bank, iban: OTHER }).error, 'bank_account_not_found');
  assert.deepEqual(a.trace(), []);
});

for (const key of [{}, { idempotencyKey: 'einmal' }]) {
  test(`B1: an IBAN change without its trace is no change ${JSON.stringify(key)}`, () => {
    const b = francs();
    b.db.exec("CREATE TRIGGER probe BEFORE INSERT ON config_change BEGIN SELECT RAISE(ABORT, 'probe'); END");
    let r;
    try { r = b.update({ iban: OTHER, ...key }); } catch { r = { ok: false }; }
    assert.equal(r.ok, false);
    assert.equal(b.read().iban, CHF);
  });
}
