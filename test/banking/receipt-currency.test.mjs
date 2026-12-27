/**
 * A receipt's currency is read as written (`eur` is EUR) or not at all, never as the book's own: 50 euros were matched to
 * a bank line of 50 francs. Every name, IBAN and amount is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { captureCommit, captureExtract } from '../../dist/core/purchase/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { receiptFigures } from '../../dist/core/banking/belegFigures.js';
import { must, world } from './bank-inbox-support.mjs';
import { lines, receipt, verb } from './a41-beleg-support.mjs';

const figures = (fields, base = 'CHF') => receiptFigures(new Map(Object.entries(fields)), base);
const candidates = (t, line) => verb(t, 'list_bank_inbox', { status: 'all' }).lines.find((l) => l.bankTxnId === line).belegCandidates;
const live = (t, captureId, key) =>
  JSON.parse(t.store.db.prepare('SELECT value FROM capture_fields WHERE workspace_id = ? AND capture_id = ? AND key = ? AND superseded = 0').get(t.workspaceId, captureId, key).value);
/** A row as it was stored before the rule. */
const old = (t, captureId, own, currency = own) => {
  const set = t.store.db.prepare('UPDATE capture_fields SET value = ? WHERE workspace_id = ? AND capture_id = ? AND key = ?');
  set.run(JSON.stringify({ minor: 5000, currency: own }), t.workspaceId, captureId, 'amount');
  set.run(JSON.stringify(currency ?? ''), t.workspaceId, captureId, 'currency');
};

test('a receipt over 50 «eur» is no candidate for a line of 50 francs, one over 50 «chf» is', () => {
  for (const [currency, n] of [['CHF', 1], [' chf', 1], ['EUR', 0], ['eur', 0]]) {
    const t = world();
    const [line] = lines(t, [{ amount: 5000 }]);
    const r = receipt(t, { amount: 5000, currency });
    assert.equal(candidates(t, line)?.length ?? 0, n, currency);
    assert.deepEqual([live(t, r.captureId, 'currency'), live(t, r.captureId, 'amount').currency], Array(2).fill(currency.trim().toUpperCase()));
  }
});

test('a row from before the rule is read the same way, and one nobody can read is no candidate', () => {
  for (const [currency, n] of [['chf', 1], ['eur', 0], ['Euro', 0], ['Fr.', 0]]) {
    const t = world();
    const [line] = lines(t, [{ amount: 5000 }]);
    old(t, receipt(t, { amount: 5000 }).captureId, currency);
    assert.equal(candidates(t, line)?.length ?? 0, n, currency);
  }
});

test('a currency that does not exist is refused and nothing is written; an empty one clears it', () => {
  const t = world();
  const { captureId } = receipt(t, { amount: 5000 });
  const state = () => t.store.db.prepare('SELECT * FROM capture_fields WHERE workspace_id = ? ORDER BY rowid').all(t.workspaceId);
  const before = state();
  for (const source of ['agent', 'operator'])
    for (const [key, value] of [['currency', 'Euro'], ['currency', 'XYZ'], ['currency', 7], ['amount', { minor: 100, currency: 'Fr.' }], ['vat_amount', { minor: 7, currency: 'XYZ' }], ['net_amount', { minor: 7, currency: 'XYZ' }]]) {
      const r = captureExtract(t.ctx, { captureId, source, fields: [{ key: 'vendor_name', value: 'Neu AG', confidence: 'high' }, { key, value, confidence: 'high' }] });
      assert.deepEqual([r.error, r.key], ['invalid_currency', key], JSON.stringify(value));
    }
  assert.deepEqual(state(), before);
  assert.equal(captureExtract(t.ctx, { captureId, source: 'operator', fields: [{ key: 'currency', value: '' }] }).ok, true);
});

test('the book’s own currency is taken only when the receipt states none', () => {
  assert.equal(figures({ amount: { minor: 1 } }).currency, 'CHF');
  assert.equal(figures({ amount: { minor: 1 }, currency: '' }).currency, 'CHF');
  assert.equal(figures({ amount: { minor: 1, currency: null }, currency: 'eur' }).currency, 'EUR');
  assert.equal(figures({ amount: { minor: 1 }, currency: 'Euro' }).currency, 'Euro');
  assert.equal(figures({ amount: { minor: 1, currency: 'Euro' }, currency: 'EUR' }).currency, 'Euro', 'the amount’s own statement comes first');
  assert.equal(figures({ amount: { minor: 100, currency: 'eur' }, vat_amount: { minor: 8, currency: 'EUR' } }).vatMinor, 8);
  assert.equal(figures({ amount: { minor: 100, currency: 'CHF' }, vat_amount: { minor: 8, currency: 'Euro' } }).vatMinor, null);
});

test('the printed VAT of an old «chf» row is still checked when its bill is made', () => {
  for (const currency of ['CHF', 'chf']) {
    const t = world();
    const vendorId = verb(t, 'create_contact', { partyRole: 'vendor', name: 'Druckerei Muster AG' }).contact.id;
    const { captureId } = receipt(t, { amount: 10810, vat: 5000 });
    for (const [key, minor] of [['amount', 10810], ['vat_amount', 5000]]) {
      t.store.db.prepare('UPDATE capture_fields SET value = ? WHERE workspace_id = ? AND capture_id = ? AND key = ?').run(JSON.stringify({ minor, currency }), t.workspaceId, captureId, key);
    }
    const expenseAccountId = t.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '6500'").get(t.workspaceId).id;
    const r = captureCommit(t.ctx, { captureId, target: { kind: 'vendor_bill', vendorId, expenseAccountId, taxCode: 'VST-M' }, idempotencyKey: `c-${currency}` });
    assert.equal(r.error, 'figures_disagree', `${currency} ${JSON.stringify(r)}`);
  }
});

test('the cash draft of a receipt says when its currency is not the Kasse’s, wherever the receipt states it', () => {
  const t = world();
  must(settingsSet(t.ctx, { key: 'cash.beleg_to_draft', value: true, reason: 'Test', idempotencyKey: 'an' }));
  for (const [amount, currency, warned] of [['CHF', 'CHF', false], [undefined, 'chf', false], [undefined, 'eur', true], ['Euro', 'CHF', true], [undefined, undefined, false]]) {
    const r = receipt(t, { amount: 5000 });
    old(t, r.captureId, amount, currency);
    const res = must(verb(t, 'cash_entry_from_beleg', { fileId: r.fileId }));
    assert.deepEqual(res.warnings, warned ? ['currency_differs_from_kasse'] : [], `${amount} ${currency}`);
  }
});
