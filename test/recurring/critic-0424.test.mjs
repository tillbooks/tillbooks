// @ts-nocheck
/**
 * Critic 0424 (24.11.2026), probe P4 (finding 4): the year-end Abgrenzung defers a bill-ahead invoice PER LINE,
 * each line by its own period. A Serie billing Nov, Dec and Jan on one invoice issued in November defers the
 * January line in full at 31.12. (the Nov and Dec periods are this year's revenue). Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { call, world, on, serie, tick, setSetting, settled, linesOf } from './w2-support.mjs';

/** A registered book whose customer is a business abroad (Kontakte's C00 field, simulated as its column). */
function abroad(seed) {
  const w = world(seed, { registered: true });
  w.deps.store.db.exec('ALTER TABLE contact ADD COLUMN vat_treatment TEXT');
  w.deps.store.db.prepare("UPDATE contact SET vat_treatment = 'foreign_business' WHERE id = ?").run(w.contactId);
  const item = (kind, n) => {
    const r = call(w.deps, 'create_item', { workspaceId: w.workspaceId, name: `Artikel ${n}`, kind, defaultUnitPriceMinor: 5000, idempotencyKey: `${seed}-i${n}` });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.item.id;
  };
  return { w, item };
}

test('round 2 m2: a product line to a customer abroad prefills EXPORT0 (Ziffer 220); a service line AUSLAND0 (221)', () => {
  const { w, item } = abroad('c0424m2');
  const goods = item('product', 1);
  const service = item('service', 2);
  const s = serie(w, {
    lines: [
      { itemId: goods, description: 'Pflanzkübel', unitPriceMinor: 5000 },
      { itemId: service, description: 'Beratung', unitPriceMinor: 5000 },
      { description: 'Pauschale', unitPriceMinor: 5000 },
    ],
  });
  assert.deepEqual(s.lines.map((l) => l.taxCode), ['EXPORT0', 'AUSLAND0', 'AUSLAND0']);
});

test('round 2 m2: without EXPORT0 in the book a product line is not prefilled, so the save asks for a code', () => {
  const { w, item } = abroad('c0424m2b');
  w.deps.store.db.prepare("DELETE FROM tax_code WHERE workspace_id = ? AND code = 'EXPORT0'").run(w.workspaceId);
  const goods = item('product', 1);
  const res = call(w.deps, 'create_recurring_schedule', {
    workspaceId: w.workspaceId,
    contactId: w.contactId,
    interval: 'monthly',
    anchorDate: '2026-07-01',
    lines: [{ itemId: goods, description: 'Pflanzkübel', unitPriceMinor: 5000 }],
    idempotencyKey: 'c0424m2b-s',
  });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.field, 'lines[1].taxCode');
});

test('P4: a prebilled invoice (Nov, Dec, Jan) defers the January line at the year end', () => {
  const w = world('c0424p4');
  setSetting(w, 'recurring.prebill', 'on');
  setSetting(w, 'recurring.year_end_accrual', 'propose');
  const s = serie(w, { anchorDate: '2026-11-01', prebillPeriods: 3, lines: [{ description: 'Hosting', unitPriceMinor: 100000 }] });
  tick(w, '2026-11-02');
  const rows = settled(w, s.id);
  assert.deepEqual(rows.map((r) => r.period_key), ['2026-11-01', '2026-12-01', '2027-01-01']);
  const doc = rows[0].document_id;
  assert.ok(rows.every((r) => r.document_id === doc), 'one invoice carries the three periods');
  const issued = call(on(w, '2026-11-02'), 'issue_invoice', { workspaceId: w.workspaceId, invoiceId: doc, idempotencyKey: 'c0424p4-iss' });
  assert.equal(issued.ok, true, JSON.stringify(issued));
  assert.deepEqual(linesOf(w, doc).map((l) => l.supply_date), ['2026-11-01', '2026-12-01', '2027-01-01']);

  const res = call(on(w, '2027-01-05'), 'recurring_year_end_accruals', { workspaceId: w.workspaceId, closingDate: '2026-12-31' });
  assert.equal(res.ok, true, JSON.stringify(res));
  const deferred = res.proposals.filter((p) => p.kind === 'deferred_income' && p.documentId === doc);
  assert.equal(deferred.length, 1, JSON.stringify(res.proposals));
  assert.equal(deferred[0].periodKey, '2027-01-01');
  assert.equal(deferred[0].amountMinor, 100000, 'the January line in full, Rappen');
  assert.equal(deferred[0].balanceAccount, '2300');
  assert.equal(res.totalMinor, 100000);
  // The A38 key names the period, so the three lines of one invoice never collide.
  assert.match(deferred[0].accrualCreate.idempotencyKey, /2027-01-01$/);

  // Read-only and repeatable: a second read proposes the same.
  const again = call(on(w, '2027-01-05'), 'recurring_year_end_accruals', { workspaceId: w.workspaceId, closingDate: '2026-12-31' });
  assert.deepEqual(again.proposals, res.proposals);
});
