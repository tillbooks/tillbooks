// @ts-nocheck
/**
 * The line link critic, round 3, 22.12.2026 (head d3dce8c55, not the author): what a draft's lines bill after a save.
 * Every probe asserts the RIGHT result; findings 1 to 4 were `todo` there and are repaired. Synthetic data only.
 * Since the rebuild after round 3 a save only its caller can explain is refused (`line_ids_needed`); `save` of the support file
 * then proves that nothing was written and answers the refusal, so "billed once, or told" holds with the order still billed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { bare, full, hoursDraft, key, orderDraft } from './critic-line-links-support.mjs';
import { confirmedOrder } from './so-w0-support.mjs';
import { registerRebillSource, unregisterRebillSource } from '../../dist/core/billing/index.js';

const codes = (r) => (r.warnings ?? []).map((w) => w.code);
const check = (w) => {
  const r = w.call ? w.call('billing_link_check', {}) : w.run('billing_link_check', {});
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.findings;
};
const certain = (w) => check(w).filter((f) => f.certainty === 'certain').map((f) => f.kind);
const text = (description, quantityMilli = 1000, unitPriceMinor = 10000) => ({ itemId: undefined, description, quantityMilli, unitPriceMinor });
const rng = (seed) => () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = (r, list) => list[Math.floor(r() * list.length)];

/** The draft was saved; the order must offer nothing more, or the caller was told that it does. */
function onceOrTold(b, saved, what) {
  if (codes(saved).includes('order_released')) return;
  const again = b.invoice();
  if (typeof again !== 'string') return void assert.equal(again.error, 'nothing_to_invoice', what);
  const issue = (invoiceId) => b.w.run('issue_invoice', { invoiceId, overrideReason: 'Rabatt vereinbart', idempotencyKey: b.w.key('i') }).ok;
  assert.fail(`${what}: no warning, and the order bills again ${JSON.stringify(b.read(again).map((l) => [l.description, l.quantityMilli, l.unitPriceMinor]))}; issued: ${issue(b.invoiceId)}, ${issue(again)}`);
}

// ------------------------------------------------------------------ findings

test('P1a an order line and a hand-typed line of the same article, 10 % off both, no ids, nothing removed or moved', () => {
  const b = orderDraft([{ quantityMilli: 2000, unitPriceMinor: 10000 }], [{ quantityMilli: 1000, unitPriceMinor: 9000 }]);
  const [x, y] = b.read();
  onceOrTold(b, b.save([{ ...bare(x), unitPriceMinor: 9000 }, { ...bare(y), unitPriceMinor: 8100 }]), 'ordered 2, the draft bills 2 at 90.00 and 1 at 81.00');
});

test('P1b the hand-typed line dropped, the order line cut to its price; without any id, and beside another line with its id', () => {
  for (const send of [bare, full]) {
    const b = orderDraft([{ quantityMilli: 2000, unitPriceMinor: 10000 }, text('Planung')], [{ quantityMilli: 1000, unitPriceMinor: 9000 }]);
    const [x, planung] = b.read();
    onceOrTold(b, b.save([{ ...bare(x), unitPriceMinor: 9000 }, send(planung)]), 'ordered 2, the draft bills 2 at 90.00');
  }
});

test('P1c two order lines of one article, 10 % off both, no ids: the draft can be issued and the order offers nothing more', () => {
  const b = orderDraft([{ quantityMilli: 2000, unitPriceMinor: 10000 }, { quantityMilli: 1000, unitPriceMinor: 9000 }]);
  const [x, y] = b.read();
  b.save([{ ...bare(x), unitPriceMinor: 9000 }, { ...bare(y), unitPriceMinor: 8100 }]);
  assert.deepEqual(b.placed(), [[[1, 2000]], [[2, 1000]]]);
  assert.equal(b.w.run('issue_invoice', { invoiceId: b.invoiceId, overrideReason: 'Rabatt vereinbart', idempotencyKey: key('i') }).error, undefined);
});

test('P2 a hand-typed line above the order line dropped, the order line reworded, no ids: billed once, or the caller is told', () => {
  for (const [order, hand, words] of [
    [text('Montage'), text('Anfahrt'), 'Montage vor Ort'],
    [{ quantityMilli: 1000, unitPriceMinor: 10000 }, { quantityMilli: 1000, unitPriceMinor: 10000, description: 'Pflanzkübel klein' }, 'Pflanzkübel, anthrazit'],
  ]) {
    const b = orderDraft([order], [hand]);
    b.save([full(b.read()[1]), full(b.read()[0])]);
    assert.deepEqual(b.placed(), [[[2, 1000]]]);
    onceOrTold(b, b.save([{ ...bare(b.read()[1]), description: words }]), words);
  }
});

test('P3 two entries of one day, one line each: 90 minutes cut to 60 as goodwill, the other hour taken out, by id: nothing is certain', () => {
  const b = hoursDraft([['2026-06-10', 60], ['2026-06-10', 90]]);
  b.save([{ ...full(b.read()[1]), quantityMilli: 1000 }]);
  assert.deepEqual(b.placed(), [null, 1], 'the save itself is right');
  assert.deepEqual(certain(b.w), []);
});

test('P4 C2 beside an issued part: the draft for the rest raised on purpose, the issue still refuses it: nothing is certain', () => {
  const b = orderDraft([{ quantityMilli: 2000, unitPriceMinor: 10000 }]);
  b.save([{ ...full(b.read()[0]), quantityMilli: 1000 }]);
  b.w.must('issue_invoice', { invoiceId: b.invoiceId, idempotencyKey: key('i') });
  const rest = b.invoice();
  b.w.must('update_document', { documentId: rest, patch: { lines: [{ ...full(b.read(rest)[0]), quantityMilli: 2000 }] }, idempotencyKey: key('u') });
  assert.equal(b.w.run('issue_invoice', { invoiceId: rest, idempotencyKey: key('i') }).error, 'exceeds_order');
  assert.deepEqual(certain(b.w), []);
});

// ------------------------------------------------------------------ what held

test('Q1 lines only removed and moved, all with ids, none, or some: every link right, told only what left, never a finding', () => {
  const r = rng(31);
  for (let round = 0; round < 25; round += 1) {
    const b = orderDraft([{ quantityMilli: 1000, unitPriceMinor: 10000 }, { quantityMilli: 2000, unitPriceMinor: 9000 }, text('Montage'), text('Planung', 2000)], [{ quantityMilli: 3000, unitPriceMinor: 9000 }, text('Anfahrt')]);
    if (round % 2 === 1) b.w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: b.w.key('set') });
    for (let s = 0; s < 4; s += 1) {
      const lines = b.read();
      const before = b.placed().map((x) => x[0]?.[0] ?? null);
      const mode = pick(r, ['ids', 'none', 'mixed']);
      const plan = lines.filter(() => r() > 0.2).map((l) => [r(), l]).sort((x, y) => x[0] - y[0]).map((x) => x[1]);
      if (plan.length === 0) break;
      const saved = b.save(plan.map((l) => (mode === 'ids' || (mode === 'mixed' && r() < 0.5) ? full(l) : bare(l))));
      const want = before.map((p) => (p === null ? 0 : plan.findIndex((l) => l.position === p) + 1)).map((p) => (p === 0 ? [] : [[p, plan[p - 1].quantityMilli]]));
      const left = before.some((p, i) => p !== null && want[i].length === 0);
      assert.deepEqual([b.placed(), codes(saved)], [want, left ? ['order_released'] : []], `round ${round}, save ${s}, ${mode}`);
      assert.deepEqual(certain(b.w), []);
    }
  }
});

test('Q2 one draft with an order line, hours and an expense, grouped or lump: edits by id keep all three, lines without ids lose nothing silently', () => {
  const spent = { id: 'e1', line: null };
  registerRebillSource({
    name: 'critic-r3',
    list: () => [],
    claim: () => [],
    linked: (_ctx, ids) => (ids.includes(spent.line) ? [{ id: spent.id, invoiceLineId: spent.line }] : []),
    repoint: (_ctx, _id, line) => void (spent.line = line),
    release: (_ctx, ids) => ids.map((id) => ((spent.line = null), id)),
  });
  try {
    const r = rng(8);
    for (let round = 0; round < 24; round += 1) {
      const b = hoursDraft([['2026-06-10', 60], ['2026-06-11', 90]], [{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 16000 }, { description: 'Spesen', quantityMilli: 1000, unitPriceMinor: 4000 }], round % 2 === 0 ? { 'billing.group_by': 'project' } : { 'billing.group_by': 'project', 'billing.line_style': 'lump' });
      const { db } = b.w.store;
      // No verb puts an order link on an hours draft, so it is set in the store: the hooks must not disturb each other.
      const w = { ...b.w, key, run: (v, i) => b.w.call(v, i), must: (v, i) => { const x = b.w.call(v, i); assert.equal(x.ok, true, JSON.stringify(x)); return x; } };
      const orderId = confirmedOrder(w, [{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 16000, taxCode: 'UST81' }]);
      const so = db.prepare('SELECT id FROM so_line WHERE sales_order_id = ?').get(orderId).id;
      const [hours, montage, spesen] = b.read();
      db.prepare("INSERT INTO so_line_invoice (id, workspace_id, so_line_id, invoice_id, invoice_line_id, qty, idempotency_key, created_at) VALUES (?, ?, ?, ?, ?, 1000, ?, '2026-06-20T10:00:00.000Z')").run(key('l'), b.w.workspaceId, so, b.invoiceId, montage.id, key('lk'));
      spent.line = spesen.id;
      const where = () => {
        const l = b.read();
        const at = (id) => l.find((x) => x.id === id)?.position ?? null;
        return [b.placed()[0], b.placed()[1], at(db.prepare('SELECT invoice_line_id AS l FROM so_line_invoice WHERE so_line_id = ?').get(so)?.l), at(spent.line)];
      };
      assert.deepEqual(where(), [1, 1, 2, 3]);
      const gone = pick(r, [0, 1, 2, 3]);
      const plan = [hours, montage, spesen].filter((_l, i) => i !== gone).map((l) => [r(), l]).sort((x, y) => x[0] - y[0]).map((x) => x[1]);
      const ids = r() < 0.5;
      const edit = (l) => (ids ? { ...full(l), description: `${l.description} neu`, unitPriceMinor: 12000 } : r() < 0.5 ? { ...bare(l), unitPriceMinor: 12000 } : bare(l));
      const saved = b.save(plan.map(edit));
      if (saved.ok === false) {
        assert.deepEqual(where(), [1, 1, 2, 3], `round ${round}: refused, nothing moved`);
        assert.ok(!ids);
        continue;
      }
      const at = (l) => (plan.includes(l) ? plan.indexOf(l) + 1 : null);
      assert.deepEqual(where(), [at(hours), at(hours), at(montage), at(spesen)], `round ${round}`);
      assert.deepEqual(codes(saved), gone === 0 || gone === 2 ? ['time_released'] : gone === 1 ? ['order_released'] : [], `round ${round}`);
    }
  } finally {
    unregisterRebillSource('critic-r3');
  }
});
