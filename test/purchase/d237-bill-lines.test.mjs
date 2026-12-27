// @ts-nocheck
/**
 * D237 / A45 (area 07 Kreditoren und Zahlungen): the bill with lines, rows kr-line-lines, kr-line-mixed-rate,
 * kr-line-qty, kr-line-discount and the Einkauf seam kr-line-match. Money path: a two-rate bill posts ONE balanced
 * entry whose Vorsteuer equals the per-line sum, each line stamping its own trace; 2000 ties to the open list; a
 * replay adds no rows; a posted bill's lines are frozen. Fixtures are synthetic by construction.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { setup, addVendor, billCounts, accountBalance, payablesBalance } from './support.mjs';
import { createVendorBill, recordExpense, postVendorBill, getVendorBill, listVendorBills, updateVendorBillDraft, voidVendorBill, reclassifyVendorBill } from '../../dist/core/purchase/index.js';

const world = () => {
  const t = setup();
  const vendor = addVendor(t.ctx, 'Synthetica Hotel und Büro AG', 'v-lines');
  return { t, vendor };
};

// 1'081.00 at 8.1 % on 6500 (net 1'000.00, tax 81.00) and 307.80 at 2.6 % on 6000 (net 300.00, tax 7.80).
const TWO_RATES = (t) => [
  { text: 'Büromaterial', amountMinor: 108100, taxCode: 'VST-M', accountId: t.acc('6500') },
  { text: 'Zeitschriften', amountMinor: 30780, taxCode: 'VST-M26', accountId: t.acc('6000') },
];

test('kr-line-lines + kr-line-mixed-rate: one bill, two rates, one balanced entry, the Vorsteuer per line, each line its own trace', () => {
  const { t, vendor } = world();
  const input = { vendorId: vendor, billDate: '2026-07-01', dueDate: '2026-07-31', vendorReference: 'MIX-1', lines: TWO_RATES(t), idempotencyKey: 'mix-1' };
  const res = recordExpense(t.ctx, input);
  assert.equal(res.ok, true, JSON.stringify(res));
  const read = getVendorBill(t.ctx, { vendorBillId: res.vendorBillId });
  assert.equal(read.vendorBill.grossMinor, 138880);
  assert.equal(read.vendorBill.netMinor, 130000);
  assert.equal(read.vendorBill.taxAmountMinor, 8880);
  assert.equal(read.vendorBill.taxCode, 'mixed');
  assert.deepEqual(read.lines.map((l) => [l.position, l.taxCode, l.netMinor, l.taxMinor]), [[1, 'VST-M', 100000, 8100], [2, 'VST-M26', 30000, 780]]);
  assert.equal(accountBalance(t.store, t.workspaceId, '1170'), 8880);
  assert.equal(accountBalance(t.store, t.workspaceId, '6500'), 100000);
  assert.equal(accountBalance(t.store, t.workspaceId, '6000'), 30000);
  assert.equal(payablesBalance(t.store, t.workspaceId), 138880);
  const traced = t.store.db
    .prepare('SELECT tax_code, tax_base_minor AS b, tax_amount_minor AS x FROM journal_line WHERE entry_id = ? AND tax_code IS NOT NULL ORDER BY tax_code')
    .all(res.entryId);
  assert.deepEqual(traced.map((r) => [r.tax_code, r.b, r.x]), [['VST-M', 100000, 8100], ['VST-M26', 30000, 780]]);
  assert.equal(listVendorBills(t.ctx, {}).reconciled, true);
  const counts = billCounts(t.store, t.workspaceId);
  assert.deepEqual(recordExpense(t.ctx, input), res);
  assert.deepEqual(billCounts(t.store, t.workspaceId), counts, 'a replay adds no row');
  const lineRows = t.store.db.prepare('SELECT COUNT(*) AS n FROM vendor_bill_line WHERE vendor_bill_id = ?').get(res.vendorBillId).n;
  assert.equal(lineRows, 2);
  assert.throws(() => t.store.db.prepare('UPDATE vendor_bill_line SET amount_minor = 1 WHERE vendor_bill_id = ?').run(res.vendorBillId), /vendor_bill_line_posted_immutable/);
});

test('kr-line-qty + kr-line-discount: quantity times price rounded once; a discount reduces its own code; a void returns every account to zero', () => {
  const { t, vendor } = world();
  const draft = createVendorBill(t.ctx, {
    vendorId: vendor,
    billDate: '2026-07-01',
    amountIsGross: false,
    lines: [
      { text: 'Toner', quantity: 3, unitPriceMinor: 3333, taxCode: 'VST-M', accountId: t.acc('6500') },
      { text: 'Rabatt', kind: 'discount', amountMinor: 999, taxCode: 'VST-M', accountId: t.acc('6500') },
    ],
    idempotencyKey: 'qty-1',
  });
  assert.equal(draft.ok, true, JSON.stringify(draft));
  const lines = getVendorBill(t.ctx, { vendorBillId: draft.vendorBillId }).lines;
  assert.equal(lines[0].amountMinor, 9999, '3 x 33.33 = 99.99, once');
  const posted = postVendorBill(t.ctx, { vendorBillId: draft.vendorBillId, idempotencyKey: 'qty-p' });
  assert.equal(posted.ok, true, JSON.stringify(posted));
  // Net 99.99 - 9.99 = 90.00 at 8.1 %: 8.10 less 0.81 = 7.29 Vorsteuer, one rounding per line.
  const bill = getVendorBill(t.ctx, { vendorBillId: draft.vendorBillId }).vendorBill;
  assert.equal(bill.netMinor, 9000);
  assert.equal(bill.taxAmountMinor, 810 - 81);
  assert.equal(accountBalance(t.store, t.workspaceId, '1170'), 729);
  assert.equal(listVendorBills(t.ctx, {}).reconciled, true);
  // D285 ko-bill: a bill with lines is reclassified like a head-only one; the expense moves, the payable and the Vorsteuer stay.
  const moved = reclassifyVendorBill(t.ctx, { vendorBillId: draft.vendorBillId, expenseAccountId: t.acc('6000'), idempotencyKey: 'qty-rc' });
  assert.equal(moved.ok, true, JSON.stringify(moved));
  assert.equal(accountBalance(t.store, t.workspaceId, '6500'), 0);
  assert.equal(accountBalance(t.store, t.workspaceId, '6000'), 9000);
  assert.equal(accountBalance(t.store, t.workspaceId, '1170'), 729);
  assert.equal(voidVendorBill(t.ctx, { vendorBillId: draft.vendorBillId, idempotencyKey: 'qty-v' }).ok, true);
  for (const n of ['1170', '6500', '6000', '2000']) assert.equal(accountBalance(t.store, t.workspaceId, n), 0, n);
});

test('kr-line-lines: a line without a code, a sales code, a discount larger than its code and an empty list are refused; a draft keeps or replaces its lines', () => {
  const { t, vendor } = world();
  const base = { vendorId: vendor, billDate: '2026-07-01' };
  assert.equal(createVendorBill(t.ctx, { ...base, lines: [{ amountMinor: 100, taxCode: '', accountId: t.acc('6500') }], idempotencyKey: 'e1' }).error, 'needs_tax_code');
  assert.equal(createVendorBill(t.ctx, { ...base, lines: [{ amountMinor: 100, taxCode: 'UST81', accountId: t.acc('6500') }], idempotencyKey: 'e2' }).error, 'needs_input_tax_code');
  assert.equal(createVendorBill(t.ctx, { ...base, lines: [{ amountMinor: 100, taxCode: 'none', accountId: t.acc('6500') }, { kind: 'discount', amountMinor: 200, taxCode: 'none', accountId: t.acc('6500') }], idempotencyKey: 'e3' }).error, 'invalid_input');
  assert.equal(createVendorBill(t.ctx, { ...base, lines: [], idempotencyKey: 'e4' }).error, 'invalid_input');
  assert.equal(createVendorBill(t.ctx, { ...base, lines: [{ amountMinor: 100, taxCode: 'none', accountId: t.acc('2000') }], idempotencyKey: 'e5' }).error, 'needs_account');

  const draft = createVendorBill(t.ctx, { ...base, lines: TWO_RATES(t), idempotencyKey: 'd1' });
  const kept = updateVendorBillDraft(t.ctx, { vendorBillId: draft.vendorBillId, dueDate: '2026-08-15', idempotencyKey: 'd2' });
  assert.equal(kept.ok, true, JSON.stringify(kept));
  assert.equal(getVendorBill(t.ctx, { vendorBillId: draft.vendorBillId }).lines.length, 2, 'a head edit keeps the lines');
  const replaced = updateVendorBillDraft(t.ctx, { vendorBillId: draft.vendorBillId, lines: [TWO_RATES(t)[0]], idempotencyKey: 'd3' });
  assert.equal(replaced.ok, true, JSON.stringify(replaced));
  const after = getVendorBill(t.ctx, { vendorBillId: draft.vendorBillId });
  assert.equal(after.lines.length, 1);
  assert.equal(after.vendorBill.grossMinor, 108100);
  assert.equal(after.vendorBill.taxCode, 'VST-M');
});

test('kr-line-split: off by default it is refused; on, a line splits by percent over two cost centres and the parts sum to the line', async () => {
  const { settingsSet } = await import('../../dist/core/settings/settings.js');
  const { t, vendor } = world();
  const cc = (code) => t.store.db.prepare('INSERT INTO cost_center (id, workspace_id, code, name, archived) VALUES (?, ?, ?, ?, 0)').run(`cc-${code}`, t.workspaceId, code, `Kostenstelle ${code}`) && `cc-${code}`;
  const a = cc('A');
  const b = cc('B');
  const line = { text: 'Reinigung', amountMinor: 100000, taxCode: 'none', accountId: t.acc('6500'), splits: [{ costCenterId: a, percent: 66.6 }, { costCenterId: b, percent: 33.4 }] };
  assert.equal(createVendorBill(t.ctx, { vendorId: vendor, billDate: '2026-07-01', lines: [line], idempotencyKey: 'sp-off' }).reason, 'bills.line_split is off');
  assert.equal(settingsSet(t.ctx, { key: 'bills.line_split', value: 'on', idempotencyKey: 'sp-on' }).ok, true);
  const posted = recordExpense(t.ctx, { vendorId: vendor, billDate: '2026-07-01', lines: [line], idempotencyKey: 'sp-1' });
  assert.equal(posted.ok, true, JSON.stringify(posted));
  // D285 sp-rappen: the line is priced once on the largest part's cost centre and the rest moves by transfer lines,
  // so the invariant is the NET per cost centre on the expense account, not the shape of the debit legs.
  const legs = t.store.db
    .prepare('SELECT cost_center_id AS cc, SUM(debit_minor - credit_minor) AS d FROM journal_line WHERE entry_id = ? AND account_id = ? GROUP BY cost_center_id ORDER BY cost_center_id')
    .all(posted.entryId, t.acc('6500'));
  assert.deepEqual(legs.map((l) => [l.cc, l.d]), [[a, 66600], [b, 33400]]);
  assert.equal(createVendorBill(t.ctx, { vendorId: vendor, billDate: '2026-07-01', lines: [{ ...line, splits: [{ costCenterId: a, amountMinor: 50000 }, { costCenterId: b, amountMinor: 40000 }] }], idempotencyKey: 'sp-bad' }).error, 'invalid_input');
});

test('US-D00.14a: the head account, amount and code of a draft with lines are its lines\': a head value that differs is refused and points to `lines`', () => {
  const { t, vendor } = world();
  const draft = createVendorBill(t.ctx, { vendorId: vendor, billDate: '2026-07-01', lines: TWO_RATES(t), idempotencyKey: 'h1' });
  const read = () => getVendorBill(t.ctx, { vendorBillId: draft.vendorBillId });
  const before = read();
  assert.equal(before.vendorBill.lineCount, TWO_RATES(t).length);
  const head = before.vendorBill;
  const edit = (fields, key) => updateVendorBillDraft(t.ctx, { vendorBillId: draft.vendorBillId, ...fields, idempotencyKey: key });
  for (const [fields, field] of [
    [{ expenseAccountId: t.acc('4400') }, 'expenseAccountId'],
    [{ amountMinor: head.grossMinor + 100 }, 'amountMinor'],
    [{ amountIsGross: false, amountMinor: head.grossMinor }, 'amountIsGross'],
    [{ taxCode: 'none' }, 'taxCode'],
    [{ title: 'Neu', amountMinor: 1, note: 'x' }, 'amountMinor'],
  ]) {
    const r = edit(fields, `h-${JSON.stringify(fields)}`);
    assert.deepEqual([r.error, r.field, r.reason, r.lineCount], ['invalid_input', field, 'bill_has_lines', head.lineCount], JSON.stringify(r));
    assert.match(r.hint, /lines/);
  }
  assert.deepEqual(read(), before, 'nothing was stored');
  // The stored values named again ask nothing; the head fields that are the bill's own are edited as ever.
  const same = edit({ expenseAccountId: head.expenseAccountId, amountMinor: head.grossMinor, amountIsGross: true, taxCode: head.taxCode, title: 'Leim Juli' }, 'h-same');
  assert.equal(same.ok, true, JSON.stringify(same));
  assert.equal(same.vendorBill.title, 'Leim Juli');
  const bare = (lines) => lines.map(({ id: _id, ...l }) => l);
  assert.deepEqual(bare(read().lines), bare(before.lines));
  // Net or gross ALONE says how the lines' own amounts are read, as it always did: 1'081.00 net at 8.1 % is 1'168.56 gross.
  const net = edit({ amountIsGross: false }, 'h-net');
  assert.equal(net.ok, true, JSON.stringify(net));
  assert.deepEqual(read().lines.map((l) => [l.netMinor, l.taxMinor]), [[108100, 8756], [30780, 800]]);
  assert.equal(edit({ amountIsGross: true }, 'h-gross').ok, true);
  assert.deepEqual(bare(read().lines), bare(before.lines));
  // With `lines` in the call the head follows them, as on a new bill; without lines on the draft, nothing changed.
  assert.equal(edit({ lines: [TWO_RATES(t)[0]], amountMinor: 1 }, 'h-lines').ok, true);
  const untaxed = createVendorBill(t.ctx, { vendorId: vendor, billDate: '2026-07-01', lines: [{ amountMinor: 500, taxCode: 'none', accountId: t.acc('6500') }], idempotencyKey: 'h-none' });
  for (const taxCode of ['none', null]) assert.equal(updateVendorBillDraft(t.ctx, { vendorBillId: untaxed.vendorBillId, taxCode, idempotencyKey: `h-none-${taxCode}` }).ok, true, `no MWST is the same as ${taxCode}`);
  const plain = createVendorBill(t.ctx, { vendorId: vendor, billDate: '2026-07-01', amountMinor: 10810, taxCode: 'VST-M', expenseAccountId: t.acc('6500'), idempotencyKey: 'h-plain' });
  assert.equal(plain.vendorBill.lineCount, 0);
  assert.equal(updateVendorBillDraft(t.ctx, { vendorBillId: plain.vendorBillId, amountMinor: 21620, expenseAccountId: t.acc('4400'), idempotencyKey: 'h-p1' }).vendorBill.grossMinor, 21620);
});
