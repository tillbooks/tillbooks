// Critic r1 on offers slice 2: what the page says an accepted offer comes to is what its invoice books, and one offer
// becomes one thing, whatever is pressed second. Invented data only.
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { handleRest } from '../../dist/api/rest.js';

function book(registered = true) {
  const clock = fixedClock('2026-07-16T09:00:00.000Z');
  const deps = { store: new SqliteStore({ clock }), clock, ids: sequenceIdGen(), actor: 'user_1' };
  let n = 0;
  const raw = (verb, input) => handleRest(verb, { idempotencyKey: `k${++n}`, ...input }, deps).body;
  const workspaceId = raw('create_workspace', { name: 'Muster Haustechnik GmbH' }).workspaceId;
  const call = (verb, input = {}) => raw(verb, { workspaceId, ...input });
  const must = (verb, input) => {
    const body = call(verb, input);
    assert.equal(body.ok, true, `${verb}: ${JSON.stringify(body)}`);
    return body;
  };
  if (registered) must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true });
  must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' });
  const contactId = must('create_contact', { partyRole: 'customer', name: 'Muster AG' }).contact.id;
  const accepted = (lines, pickedOptions = [], currency = 'CHF') => {
    const id = must('quotes_create', { contactId, currency, lines, validUntil: '2026-12-31' }).document.id;
    must('quotes_send', { quoteId: id });
    return { id, figures: must('quotes_accept', { quoteId: id, pickedOptions }).figures };
  };
  /** The total as the paper states it, which is what the page reads. */
  const total = (documentId) => {
    const texts = must('document_sheet', { documentId }).pages.flatMap((p) => p.ops).filter((o) => o.op === 'text' && o.ref?.kind === 'totals' && o.ref.field === 'total');
    return Math.round(Number(texts.at(-1).text.replace(/['\u2019]/g, '')) * 100);
  };
  return { call, must, accepted, total };
}

for (const registered of [true, false]) {
  test(`held: the sums of 60 accepted offers are what the invoice says and books, VAT ${registered ? 'on' : 'off'}`, () => {
    const b = book(registered);
    let seed = 7;
    const r = (k) => (seed = (seed * 1103515245 + 12345) % 2147483648) % k;
    for (let i = 0; i < 60; i += 1) {
      const lines = Array.from({ length: 1 + r(6) }, (_, j) => ({
        description: `Position ${j + 1}`,
        quantityMilli: 1 + r(9000),
        unitPriceMinor: 1 + r(50000),
        ...(registered ? { taxCode: ['UST81', 'UST26', 'UST38'][r(3)] } : {}),
        ...(j > 0 && r(3) === 0 ? { optional: true } : {}),
      }));
      const currency = i % 5 === 0 ? 'EUR' : 'CHF';
      const picks = lines.flatMap((l, j) => (l.optional === true && r(2) === 1 ? [j + 1] : []));
      const { id, figures } = b.accepted(lines, picks, currency);
      assert.equal(b.total(id), figures.offeredGrossMinor);
      const made = b.must('quotes_convert', { quoteId: id, to: 'invoice' });
      assert.deepEqual(made.lines.map((l) => [l.description, l.quantityMilli]), lines.flatMap((l, j) => (l.optional !== true || picks.includes(j + 1) ? [[l.description, l.quantityMilli]] : [])));
      assert.equal(b.total(made.document.id), figures.accepted.grossMinor);
      if (currency !== 'CHF') continue;
      b.must('transition_document', { documentId: made.document.id, to: 'issued' });
      assert.equal(b.must('get_document', { documentId: made.document.id }).document.totalMinor, figures.accepted.grossMinor);
    }
  });
}

test('held: one offer becomes one thing, whole after part, invoice after order, the same again from a second tab', () => {
  const b = book();
  const lines = [1, 2, 3].map((n) => ({ description: `Position ${n}`, unitPriceMinor: n * 1000, taxCode: 'UST81', ...(n === 3 ? { optional: true } : {}) }));
  const part = b.accepted(lines, [3]).id;
  const made = b.must('quotes_convert', { quoteId: part, to: 'invoice', positions: [1, 3] });
  assert.deepEqual(made.lines.map((l) => l.unitPriceMinor), [1000, 3000]);
  assert.equal(b.must('quotes_convert', { quoteId: part, to: 'invoice', positions: [1, 3] }).document.id, made.document.id);
  assert.equal(b.call('quotes_convert', { quoteId: part, to: 'invoice' }).error, 'already_converted');
  assert.equal(b.call('sales_order_from_quote', { quoteId: part }).error, 'already_converted');
  const ordered = b.accepted(lines, [3]).id;
  b.must('sales_order_from_quote', { quoteId: ordered, positions: [2, 3] });
  assert.equal(b.call('quotes_convert', { quoteId: ordered, to: 'invoice' }).error, 'already_converted');
  assert.equal(b.call('quotes_convert', { quoteId: ordered, to: 'order', positions: [2, 3] }).error, 'already_converted');
  assert.deepEqual(b.must('quotes_get', { quoteId: ordered }).targets.map((t) => [t.kind, t.positions]), [['sales_order', [2, 3]]]);
  assert.equal(b.call('quotes_convert', { quoteId: b.accepted(lines).id, to: 'invoice', positions: [3] }).error, 'option_not_picked');
});
