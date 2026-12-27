// @ts-nocheck
/**
 * The line link critic, 22.12.2026 (head 47d4e92d2, not the author): what an invoice line bills after a draft was saved.
 * Every probe asserts the RIGHT result; the findings D1 to D6 were `todo` there and are repaired. Synthetic data only.
 * Since the rebuild after round 3 a save only its caller can explain is refused (`line_ids_needed`); `save` of the support file
 * then proves that nothing was written and answers the refusal, so "billed once, or told" holds with the order still billed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder } from './so-w0-support.mjs';
import { bare, full, good, hoursDraft, key, orderDraft } from './critic-line-links-support.mjs';

test('D1 hours, one line per entry: the first of three equal days leaves, no ids sent: the days that stay keep their hours', () => {
  const b = hoursDraft([['2026-06-10', 60], ['2026-06-11', 60], ['2026-06-12', 60]]);
  assert.deepEqual(b.placed(), [1, 2, 3]);
  b.save(b.read().slice(1).map(bare));
  assert.deepEqual(b.read().map((l) => l.supplyDate), ['2026-06-11', '2026-06-12']);
  assert.equal(b.bill([b.ids[2]]).ok, false, 'the 12.6. is on this invoice: it cannot be billed a second time');
  assert.deepEqual(b.placed(), [null, 1, 2]);
});

test('D1b the same with ids', () => {
  const b = hoursDraft([['2026-06-10', 60], ['2026-06-11', 60], ['2026-06-12', 60]]);
  b.save(b.read().slice(1).map(full));
  assert.deepEqual(b.placed(), [null, 1, 2]);
});

test('D2 hours beside a hand-typed line at the same rate: the hours line leaves, no ids sent: its hours are open again', () => {
  const b = hoursDraft([['2026-06-10', 60]], [{ description: 'Anfahrt pauschal', quantityMilli: 2000, unitPriceMinor: 16000 }], { 'billing.group_by': 'project' });
  b.save([bare(b.read()[1])]);
  assert.deepEqual(b.read().map((l) => [l.description, l.quantityMilli]), [['Anfahrt pauschal', 2000]]);
  assert.deepEqual(b.placed(), [null], 'nothing on this invoice bills the hour');
});

test('D2b the same with ids', () => {
  const b = hoursDraft([['2026-06-10', 60]], [{ description: 'Anfahrt pauschal', quantityMilli: 2000, unitPriceMinor: 16000 }]);
  b.save([full(b.read()[1])]);
  assert.deepEqual(b.placed(), [null]);
});

test('D6 every stored line sent with its id, the hours line taken out, a new line typed at the end: the hours are open again', () => {
  // Default settings: one hours line, one hand-typed line that stays.
  const b = hoursDraft([['2026-06-10', 60]], [{ description: 'Material', quantityMilli: 1000, unitPriceMinor: 5000 }], { 'billing.group_by': 'project' });
  const fee = { description: 'Anfahrt pauschal', quantityMilli: 1000, unitPriceMinor: 16000, taxCode: 'UST81' };
  assert.equal(b.save([full(b.read()[1]), fee]).error, 'line_ids_needed', 'without a word on the fee nobody can tell');
  const r = b.save([full(b.read()[1]), { ...fee, id: null }]); // as the Studio sends a new line
  assert.deepEqual([b.placed(), (r.warnings ?? []).map((x) => x.code)], [[null], ['time_released']], 'the hour was taken out; the new line is a flat fee');
});

test('D3 order line beside a hand-typed line of the same article: the order line leaves, no ids sent: the order can bill it', () => {
  const b = orderDraft([{ quantityMilli: 1000, unitPriceMinor: 10000 }], [{ quantityMilli: 3000, unitPriceMinor: 9000 }]);
  assert.deepEqual(b.placed(), [[[1, 1000]]]);
  b.save([bare(b.read()[1])]);
  assert.deepEqual(b.placed(), [[]], 'the line that stays was typed by hand and never billed the order');
});

test('D4 two order lines apart only in the VAT code: the first leaves, no ids sent: the one that stays keeps its link', () => {
  const b = orderDraft([{ quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }, { quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST26' }]);
  b.save([bare(b.read()[1])]);
  assert.deepEqual(b.placed(), [[], [[1, 1000]]]);
});

test('D5 an order line reworded and sent without its id is billed once, or the caller is told', () => {
  const b = orderDraft([{ quantityMilli: 1000, unitPriceMinor: 10000 }]);
  const [line] = b.read();
  const r = b.save([{ ...bare(line), description: 'Pflanzkübel, anthrazit' }]);
  const second = b.invoice();
  assert.ok(typeof second !== 'string' || (r.warnings ?? []).length > 0, 'the same article, quantity and price billed twice without a warning');
});

/** A repeatable random source. */
const rng = (seed) => () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const shuffled = (list, r) => list.map((x) => [r(), x]).sort((a, b) => a[0] - b[0]).map((x) => x[1]);

/**
 * One random save: each old line leaves, stays as it is without its id (its content is unlike every other), or stays
 * with its id and is edited freely; lines are reordered, copies and new lines come between.
 */
function randomSave(lines, r, edit) {
  const out = [];
  for (const l of lines) {
    const dice = r();
    if (dice < 0.25) continue;
    if (dice < 0.5) out.push({ from: l, sent: bare(l) });
    else {
      out.push({ from: l, sent: r() < 0.6 ? edit(full(l), r) : full(l) });
      if (r() < 0.2) out.push({ from: null, sent: { ...bare(edit(full(l), r)), description: `Kopie ${r()}`, unitPriceMinor: 7700 } }); // without an id: a used one is refused (A10 US-A10.31); another price: D6 is the same one
    }
  }
  const mixed = shuffled(out, r);
  // A copy stands after its original.
  const ids = new Set();
  const ordered = [...mixed.filter((x) => x.from !== null), ...mixed.filter((x) => x.from === null)].filter((x) => x.from !== null || !ids.has(x.sent.id));
  if (ordered.length === 0) ordered.push({ from: lines[0], sent: full(lines[0]) });
  return ordered;
}

test('F1 hours: 120 random saves, ids sent or the line unchanged: each hour stays with its line, else it is open', () => {
  const r = rng(7);
  let accepted = 0;
  for (let round = 0; round < 12; round += 1) {
    const b = hoursDraft([['2026-06-10', 60], ['2026-06-11', 90], ['2026-06-12', 120], ['2026-06-13', 150], ['2026-06-14', 180]], [{ description: 'Anfahrt', quantityMilli: 4000, unitPriceMinor: 16000 }]);
    let owner = b.placed().map((p) => p);
    for (let s = 0; s < 10; s += 1) {
      const lines = b.read();
      // A hand-typed line always keeps its id here: sent without one it is finding 2.
      const plan = randomSave(lines, r, (l, x) => ({ ...l, description: x() < 0.5 ? l.description : `Neu ${x()}`, quantityMilli: x() < 0.5 ? l.quantityMilli : 500 + Math.floor(x() * 30) * 100, unitPriceMinor: x() < 0.7 ? l.unitPriceMinor : 15000 })).map((x) => (x.from !== null && !owner.includes(x.from.position) ? { ...x, sent: { ...x.sent, id: x.from.id } } : x));
      const contents = plan.filter((x) => x.sent.id === undefined).map((x) => JSON.stringify([x.sent.description, x.sent.quantityMilli, x.sent.unitPriceMinor]));
      const all = lines.map((l) => JSON.stringify([l.description, l.quantityMilli, l.unitPriceMinor]));
      if (contents.some((c) => all.filter((a) => a === c).length > 1)) continue; // twins: not decidable here
      if (b.save(plan.map((x) => x.sent)).ok === false) continue; // refused: every hour and link is where it was
      accepted += 1;
      owner = owner.map((p) => {
        const at = p === null ? -1 : plan.findIndex((x) => x.from?.position === p);
        return at < 0 ? null : at + 1;
      });
      assert.deepEqual(b.placed(), owner, `round ${round}, save ${s}`);
    }
  }
  assert.ok(accepted >= 30, `${accepted} saves went through`);
});

test('F2 orders: 120 random saves, ids sent, unchanged or `soLineId` named: every link stays on its own line with its quantity', () => {
  const r = rng(11);
  let accepted = 0;
  for (let round = 0; round < 12; round += 1) {
    const b = orderDraft([1, 2, 3, 4, 5].map((q) => ({ quantityMilli: q * 1000, unitPriceMinor: 10000 - q * 100 })));
    let owner = b.placed().map((p) => p[0][0]);
    for (let s = 0; s < 10; s += 1) {
      const lines = b.read();
      const plan = randomSave(lines, r, (l, x) => ({ ...l, description: x() < 0.5 ? l.description : `Neu ${x()}`, quantityMilli: x() < 0.5 ? l.quantityMilli : 100 + Math.floor(x() * 9) * 100, unitPriceMinor: x() < 0.7 ? l.unitPriceMinor : 5000 })).map((x) => {
        const so = x.from === null ? -1 : owner.indexOf(x.from.position);
        if (x.from !== null && so < 0) return { ...x, sent: { ...x.sent, id: x.from.id } };
        return so >= 0 && r() < 0.4 ? { ...x, sent: { ...x.sent, soLineId: b.so[so] } } : x;
      });
      const all = lines.map((l) => JSON.stringify([l.description, l.quantityMilli, l.unitPriceMinor]));
      if (plan.some((x) => x.sent.id === undefined && all.filter((a) => a === JSON.stringify([x.sent.description, x.sent.quantityMilli, x.sent.unitPriceMinor])).length > 1)) continue;
      if (b.save(plan.map((x) => x.sent)).ok === false) continue; // refused: every hour and link is where it was
      accepted += 1;
      owner = owner.map((p) => {
        const at = p === null ? -1 : plan.findIndex((x) => x.from?.position === p);
        return at < 0 ? null : at + 1;
      });
      assert.deepEqual(b.placed(), owner.map((p) => (p === null ? [] : [[p, plan[p - 1].sent.quantityMilli]])), `round ${round}, save ${s}`);
    }
  }
  assert.ok(accepted >= 30, `${accepted} saves went through`);
});

test('H1 lump line, group by project, a replay, an unknown id and `refuse`: hours follow the line, written once', () => {
  const lump = hoursDraft([['2026-06-10', 60], ['2026-06-11', 60]], [{ description: 'Material', quantityMilli: 1000, unitPriceMinor: 5000 }], { 'billing.line_style': 'lump', 'billing.group_by': 'project' });
  assert.deepEqual(lump.placed(), [1, 1]);
  const lines = lump.read();
  const input = { documentId: lump.invoiceId, patch: { lines: [full(lines[1]), { ...full(lines[0]), description: 'Arbeit im Juni', unitPriceMinor: 30000 }] }, idempotencyKey: key('same') };
  good(lump.w.call('update_document', input));
  assert.deepEqual(lump.placed(), [2, 2]);
  const before = JSON.stringify(lump.w.store.db.prepare('SELECT * FROM time_entry').all());
  good(lump.w.call('update_document', input));
  assert.equal(JSON.stringify(lump.w.store.db.prepare('SELECT * FROM time_entry').all()), before);
  // A10 US-A10.31 (merged 22.12.2026): an unknown id is refused, whatever the units; without one the content decides.
  const unknown = lump.w.call('update_document', { documentId: lump.invoiceId, patch: { lines: [{ ...full(lump.read()[1]), id: 'line-unbekannt' }] }, idempotencyKey: key('unknown') });
  assert.equal(unknown.error, 'line_id_unknown');
  assert.deepEqual(lump.placed(), [2, 2]);
  lump.save([bare(lump.read()[1])]);
  assert.deepEqual(lump.placed(), [1, 1], 'a line without an id is matched by its content');
  const no = hoursDraft([['2026-06-10', 60], ['2026-06-11', 90]], [], { 'billing.release_on_draft_change': 'refuse' });
  const r = no.w.call('update_document', { documentId: no.invoiceId, patch: { lines: no.read().slice(1).map(full) }, idempotencyKey: key('r') });
  assert.equal(r.error, 'time_backed_lines');
  assert.deepEqual(no.placed(), [1, 2]);
});

test('H2 a charge split over two VAT codes: a part removed or swapped keeps the links apart, the unique index never trips', () => {
  for (const named of [false, true]) {
    for (const ids of [true, false]) {
      const w = book();
      const orderId = confirmedOrder(w, [
        { description: 'Werkzeug', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' },
        { description: 'Buch', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST26' },
        { description: 'Versand', quantityMilli: 1000, unitPriceMinor: 2000, ancillary: true },
      ]);
      const invoiceId = w.must('sales_order_invoice', { salesOrderId: orderId, idempotencyKey: w.key('soi') }).invoiceId;
      const read = () => w.must('get_document', { documentId: invoiceId }).lines;
      const links = () => w.store.db.prepare('SELECT so_line_id AS so, invoice_line_id AS line, qty FROM so_line_invoice WHERE workspace_id = ? AND invoice_id = ?').all(w.workspaceId, invoiceId);
      const soOf = (l) => links().find((x) => x.line === l.id)?.so;
      assert.equal(read().length, 4);
      const sent = (l) => ({ ...(ids ? full(l) : bare(l)), ...(named ? { soLineId: soOf(l) } : {}) });
      const want = (list) => list.map((l) => [soOf(l), l.taxCode, l.quantityMilli]);
      for (const pick of [(l) => [...l].reverse(), (l) => [l[1], l[0], l[3], l[2]], (l) => [l[0], l[1], l[3]]]) {
        const chosen = pick(read());
        const expected = want(chosen);
        w.must('update_document', { documentId: invoiceId, patch: { lines: chosen.map(sent) }, idempotencyKey: w.key('u') });
        assert.deepEqual(want(read()), expected, `named ${named}, ids ${ids}`);
        assert.equal(links().length, chosen.length);
      }
    }
  }
});
