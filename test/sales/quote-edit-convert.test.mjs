/**
 * C02 US-C02.6 (slice S5a, D232): a draft quote is edited through `quotes_update` with every field the
 * full editor sends, and what is accepted is exactly what the invoice holds. Plus S5.13: an unknown
 * contact answers ONE code, `invalid_reference`, whatever the kind of line. Fixtures are synthetic.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { seedTaxCodes } from '../../dist/core/vat/index.js';
import { getAction } from '../../dist/api/registry.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

const AT = '2026-07-16T00:00:00.000Z';

/** A workspace; pass a previous one's `{ store, ids }` to add a SECOND workspace to the same store. */
function setup(shared, name = 'A') {
  const clock = fixedClock(AT);
  const store = shared?.store ?? new SqliteStore({ clock });
  const ids = shared?.ids ?? sequenceIdGen();
  const workspaceId = createWorkspace({ store, clock, ids }, { name }).workspaceId;
  pinLegacyIssue(store.db, workspaceId); // Verkauf S1a (D232): an existing book (U3), this suite is not about the preflight
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids });
  seedTaxCodes(ctx);
  store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll' WHERE id = ?").run(workspaceId);
  const contactId = name === 'A' ? 'ct_af' : `ct_af_${name}`;
  store.db
    .prepare(
      `INSERT INTO contact (id, workspace_id, party_role, name, default_currency, payment_terms_days, created_at)
       VALUES (?, ?, 'customer', 'Atelier Feldmann GmbH', 'CHF', 30, ?)`,
    )
    .run(contactId, workspaceId, AT);
  const run = (verb, input) => getAction(verb).run(ctx, { workspaceId, ...input });
  return { store, ids, run, contactId };
}

test('§H-TENANT: another workspace in the same store can neither read nor edit nor convert the draft', () => {
  const a = setup();
  const q = a.run('quotes_create', { contactId: a.contactId, validUntil: '2026-09-30', lines: [{ description: 'Konzept', unitPriceMinor: 100000 }] });
  assert.ok(q.ok, JSON.stringify(q));
  const b = setup(a, 'B');
  assert.equal(b.run('quotes_get', { quoteId: q.document.id }).ok, false);
  assert.equal(b.run('quotes_update', { quoteId: q.document.id, patch: { intro: 'fremd' } }).ok, false);
  assert.equal(b.run('quotes_convert', { quoteId: q.document.id, to: 'invoice' }).ok, false);
  // B's own contact id does not reach A's quote either.
  assert.equal(a.run('quotes_update', { quoteId: q.document.id, patch: { contactId: b.contactId } }).error, 'invalid_reference');
  assert.equal(a.run('quotes_get', { quoteId: q.document.id }).document.intro, null);
});

test('US-C02.6: a draft quote edited through quotes_update converts into an invoice with equal lines', () => {
  const { run, contactId } = setup();
  const item = run('create_item', { name: 'Beratungsstunde', defaultUnitPriceMinor: 16000, defaultTaxCode: 'UST81', idempotencyKey: 'it' });
  assert.ok(item.ok, JSON.stringify(item));
  const itemId = item.item?.id ?? item.id;
  const created = run('quotes_create', { contactId, validUntil: '2026-09-30', lines: [{ description: 'Entwurf', unitPriceMinor: 100 }], idempotencyKey: 'c' });
  assert.ok(created.ok, JSON.stringify(created));
  const id = created.document.id;
  const edited = run('quotes_update', {
    quoteId: id,
    patch: {
      currency: 'CHF',
      intro: 'Gerne offerieren wir',
      outro: 'Freundliche Grüsse',
      validUntil: '2026-10-31',
      lines: [
        { itemId, quantityMilli: 2500, taxCode: 'UST81', supplyDate: '2026-08-01' },
        { description: 'Spesen', quantityMilli: 1000, unitPriceMinor: 4500, taxCode: 'UST81' },
        { description: 'Option: Schulung', unitPriceMinor: 30000, taxCode: 'UST81', optional: true },
      ],
    },
    idempotencyKey: 'u',
  });
  assert.ok(edited.ok, JSON.stringify(edited));
  assert.equal(edited.document.validUntil, '2026-10-31');
  assert.equal(edited.document.intro, 'Gerne offerieren wir');
  assert.equal(edited.lines[0].unitPriceMinor, 16000, 'the item line is priced through D00');
  assert.equal(edited.document.totalMinor, 40000 + 4500);
  assert.ok(run('quotes_send', { quoteId: id, idempotencyKey: 's' }).ok);
  assert.ok(run('quotes_accept', { quoteId: id, actor: 'user_1', pickedOptions: [3], idempotencyKey: 'a' }).ok);
  const quote = run('quotes_get', { quoteId: id });
  const inv = run('quotes_convert', { quoteId: id, to: 'invoice', idempotencyKey: 'cv' });
  assert.ok(inv.ok, JSON.stringify(inv));
  const pick = (l) => [l.itemId, l.description, l.quantityMilli, l.unitPriceMinor, l.taxCode, l.supplyDate, l.lineTotalMinor];
  assert.deepEqual(inv.lines.map(pick), quote.lines.map(pick));
  assert.equal(inv.document.totalMinor, quote.figures.accepted.totalMinor);
});

test('S5.13: an unknown contact answers invalid_reference, also when an item line is priced through D00', () => {
  const { run } = setup();
  const item = run('create_item', { name: 'Stunde', defaultUnitPriceMinor: 10000, idempotencyKey: 'it' });
  const itemId = item.item?.id ?? item.id;
  for (const lines of [[{ description: 'frei', unitPriceMinor: 100 }], [{ itemId }]]) {
    const r = run('quotes_create', { contactId: 'ct_nope', validUntil: '2026-09-30', lines });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'invalid_reference', JSON.stringify(r));
    assert.equal(r.field, 'contactId');
  }
  const q = run('quotes_create', { contactId: 'ct_af', validUntil: '2026-09-30', lines: [{ unitPriceMinor: 100 }] });
  const r = run('quotes_update', { quoteId: q.document.id, patch: { contactId: 'ct_nope', lines: [{ itemId }] } });
  assert.equal(r.error, 'invalid_reference');
});

test('D232 S3a x S5a: a line service period end survives revise, convert and the sales order path', () => {
  const { store, run, contactId } = setup();
  const period = { description: 'Wartung Juli', unitPriceMinor: 50000, taxCode: 'UST81', supplyDate: '2026-07-01', supplyPeriodEnd: '2026-07-31' };
  const single = { description: 'Spesen', unitPriceMinor: 4500, taxCode: 'UST81' };
  const endsOf = (lines) => lines.map((l) => l.supplyPeriodEnd ?? null);
  const storedEnds = (table, fk, id, order) =>
    store.db.prepare(`SELECT supply_period_end FROM ${table} WHERE ${fk} = ? ORDER BY ${order}`).all(id).map((l) => l.supply_period_end);

  // Revise clones the frozen lines byte for byte, the service period end included.
  const q1 = run('quotes_create', { contactId, validUntil: '2026-10-31', lines: [period, single] });
  assert.ok(q1.ok, JSON.stringify(q1));
  assert.deepEqual(endsOf(q1.lines), ['2026-07-31', null]);
  assert.ok(run('quotes_send', { quoteId: q1.document.id, idempotencyKey: 's1' }).ok);
  const revised = run('quotes_revise', { quoteId: q1.document.id, idempotencyKey: 'r1' });
  assert.ok(revised.ok, JSON.stringify(revised));
  const revisedId = revised.document?.id ?? revised.quote?.id;
  assert.deepEqual(storedEnds('document_line', 'document_id', revisedId, 'position'), ['2026-07-31', null], 'revise keeps the end');

  // Convert to an invoice keeps it.
  assert.ok(run('quotes_send', { quoteId: revisedId, idempotencyKey: 's2' }).ok);
  assert.ok(run('quotes_accept', { quoteId: revisedId, actor: 'user_1', idempotencyKey: 'a2' }).ok);
  const inv = run('quotes_convert', { quoteId: revisedId, to: 'invoice', idempotencyKey: 'cv' });
  assert.ok(inv.ok, JSON.stringify(inv));
  assert.deepEqual(endsOf(inv.lines), ['2026-07-31', null], 'convert keeps the end');

  // Quote -> sales order -> invoice keeps it on the order line and the invoice line.
  const q2 = run('quotes_create', { contactId, validUntil: '2026-10-31', lines: [period, single] });
  assert.ok(run('quotes_send', { quoteId: q2.document.id, idempotencyKey: 's3' }).ok);
  assert.ok(run('quotes_accept', { quoteId: q2.document.id, actor: 'user_1', idempotencyKey: 'a3' }).ok);
  const order = run('sales_order_from_quote', { quoteId: q2.document.id, idempotencyKey: 'so' });
  assert.ok(order.ok, JSON.stringify(order));
  assert.deepEqual(storedEnds('so_line', 'sales_order_id', order.salesOrder.id, 'sort'), ['2026-07-31', null], 'the order line keeps the end');
  assert.ok(run('sales_order_confirm', { salesOrderId: order.salesOrder.id, idempotencyKey: 'soc' }).ok);
  const soInv = run('sales_order_invoice', { salesOrderId: order.salesOrder.id, idempotencyKey: 'soi' });
  assert.ok(soInv.ok, JSON.stringify(soInv));
  const invoiceId = soInv.document?.id ?? soInv.invoice?.id ?? soInv.invoiceId;
  assert.deepEqual(storedEnds('document_line', 'document_id', invoiceId, 'position'), ['2026-07-31', null], 'the order invoice keeps the end');
});
