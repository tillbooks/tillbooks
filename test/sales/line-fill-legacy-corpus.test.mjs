// @ts-nocheck
/**
 * D00 S1, R8-B1: AN OMITTED FLAG IS TODAY'S BEHAVIOUR, ON EVERY VERB. The corpus in
 * `fixtures/line-fill-corpus.mjs` (every line-writing verb and every copier, successes AND refusals, among
 * them an accepted quote whose item is archived before `sales_order_from_quote`, and a `quotes_update` on a
 * contact with a price list) was recorded against the engine BEFORE S1 (`eead40cf6`, the three pre-S1 line
 * writers) into `fixtures/line-fill-legacy-corpus.json`. Here the same cases run against the engine now and
 * must give the same answer, byte for byte (ids are deterministic), with the new `filledFromItemAt` read-model
 * key removed.
 *
 * THE RECORDED DIFFERENCE (spec D00, "S1 blockers decided"): a resolved price whose currency is not the
 * document's used to land as the document's currency; it is now refused (`currency_mismatch`). Those cases are
 * listed by name, and each must have been a success before and be exactly that refusal now. Nothing else may
 * differ.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { CASES, runCorpus } from './fixtures/line-fill-corpus.mjs';

const golden = JSON.parse(readFileSync(new URL('./fixtures/line-fill-legacy-corpus.json', import.meta.url), 'utf8'));
const RECORDED_DIFFERENCE = [
  'quotes_create: EUR item price on a CHF quote (the recorded difference)',
  'quotes_update: currency patched to EUR with a CHF base price (the recorded difference)',
  'sales_order_create: EUR item price on a CHF order (the recorded difference)',
];

// D232 S3a (A10 US-A10.7, decision 10): a sales line never carries an input-side code, flag or no flag. The
// pre-S1 engine kept one; S3a refuses it by name. Each case was a success before and is that refusal now.
const S3A_DIFFERENCE = ['quotes_create: input code on an item line is kept (no direction check without the flag)'];

// D235 W0 (US-D03.9): `invoiced` means an ISSUED invoice. The draft `sales_order_invoice` mints commits the
// quantity (invoicedQty) but leaves the order `delivered`, so its answer differs in the status and the event id
// only; every line figure is the legacy one.
const D235_INVOICED_DIFFERENCE = ['sales_order_invoice: order from that quote invoiced'];

const now = await runCorpus(new URL('../../dist/', import.meta.url).href);

test('the golden was recorded for every case of the corpus', () => {
  assert.deepEqual(Object.keys(golden.results).sort(), Object.keys(CASES).sort());
});

test('the corpus holds successes and refusals of every line-writing verb and every copier', () => {
  const verbs = (pred) => new Set(Object.entries(golden.results).filter(([, r]) => pred(r)).map(([n]) => n.split(':')[0]));
  const succeeded = verbs((r) => r.ok === true);
  const refused = verbs((r) => r.ok === false);
  for (const v of ['create_document', 'update_document', 'quotes_create', 'quotes_update', 'sales_order_create']) {
    assert.ok(succeeded.has(v), `${v} has a success`);
    assert.ok(refused.has(v), `${v} has a refusal`);
  }
  for (const v of ['sales_order_from_quote', 'sales_order_invoice', 'convert_document', 'quotes_revise', 'create_credit_note']) {
    assert.ok(succeeded.has(v), `the copier ${v} is in the corpus`);
  }
});

for (const name of Object.keys(CASES)) {
  test(`pre and post S1 agree: ${name}`, () => {
    const before = golden.results[name];
    const after = now[name];
    if (RECORDED_DIFFERENCE.includes(name)) {
      assert.equal(before.ok, true, 'before S1 the foreign-currency price was accepted (the defect)');
      assert.equal(after.ok, false, JSON.stringify(after));
      assert.equal(after.error, 'currency_mismatch');
      return;
    }
    if (S3A_DIFFERENCE.includes(name)) {
      assert.equal(before.ok, true, 'before S3a the input code on a sales line was kept (the defect)');
      assert.equal(after.ok, false, JSON.stringify(after));
      assert.equal(after.error, 'wrong_vat_direction');
      return;
    }
    if (D235_INVOICED_DIFFERENCE.includes(name)) {
      assert.equal(before.salesOrder.status, 'invoiced', 'before W0 a draft made the order invoiced (the defect)');
      assert.equal(after.salesOrder.status, 'delivered');
      assert.equal(after.invoicedOrderId, null);
      assert.deepEqual(
        { ...after, salesOrder: { ...after.salesOrder, status: 'invoiced' }, invoicedOrderId: before.invoicedOrderId },
        before,
      );
      return;
    }
    assert.deepEqual(after, before);
  });
}

test('the archived-item conversion and the price-list update are in the corpus with their legacy figures', () => {
  const sofq = golden.results['sales_order_from_quote: accepted quote whose item is archived before the conversion'];
  assert.equal(sofq.ok, true, 'a copy never re-checks the item');
  const update = golden.results['quotes_update: contact with a price list, contact not patched, prices at the base'];
  assert.equal(update.lines[0].unitPriceMinor, 12000, 'the legacy quirk: no contact, the item base');
});
