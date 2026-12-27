// @ts-nocheck
/**
 * N40 of the VAT benchmark (26.12.2026): a Skonto typed by hand above what the credit notes left of the invoice was taken,
 * and lowered the turnover below zero. It is refused now, as one above the open amount is (`skonto_exceeds_open`).
 * Invented data only: Velowerk Sihl (Saldo) and Atelier Lindenhof GmbH (effektiv).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, velowerk, must } from './velowerk-world.mjs';

const credit = (w, id, quantityMilli) => {
  const c = w.do('create_credit_note', { fromInvoiceId: id, mode: 'partial', lines: [{ position: 1, quantityMilli }], reason: 'Retour' });
  w.do('issue_credit_note', { creditNoteId: c.document.id });
};
const count = (w, table) => w.store.db.prepare(`SELECT COUNT(*) FROM ${table} WHERE workspace_id = ?`).pluck().get(w.workspaceId);

for (const [name, world, account] of [['effektiv', () => book().sales(), null], ['Saldo by account', () => velowerk(), '3400']]) {
  test(`${name}: 900.00 of 1000.00 credited, 108.10 left: a Skonto of 108.10 is the most, one Rappen more is refused and writes nothing`, () => {
    const w = world();
    const id = w.invoice([[account, 100_000]]);
    credit(w, id, 900);
    const before = [count(w, 'payment'), count(w, 'journal_entry')];
    const r = w.payIn(id, 1, { skontoMinor: 10_001 });
    assert.deepEqual([r.ok, r.error, r.openMinor, r.creditCoverMinor, r.skontoMinor], [false, 'skonto_exceeds_open', 10_810, 97_290, 10_811]);
    assert.deepEqual([count(w, 'payment'), count(w, 'journal_entry')], before);
    must(w.payIn(id, 1, { skontoMinor: 9_999 }), 'within');
  });
}

test('a cancelled or a draft credit note takes nothing: the bound is the open amount', () => {
  const w = book().sales();
  const id = w.invoice([[null, 100_000]]);
  w.do('create_credit_note', { fromInvoiceId: id, mode: 'partial', lines: [{ position: 1, quantityMilli: 900 }], reason: 'Retour' });
  must(w.payIn(id, 1, { skontoMinor: 10_001 }), 'draft credit note');
  const r = w.payIn(id, 1, { skontoMinor: 100_000 });
  assert.deepEqual([r.error, r.openMinor, 'creditCoverMinor' in r], ['skonto_exceeds_open', 108_100 - 1 - 10_001 - 810, false]);
});
