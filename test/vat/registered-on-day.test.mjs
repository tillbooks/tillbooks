// @ts-nocheck
/**
 * Whether a company was registered on a day is that day's fact. After it left the MWST, a bill and an invoice of the
 * time before still need their code, or the last return loses input tax or turnover. The book is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { world, must } from '../banking/bank-inbox-support.mjs';
import { addVendor, billInput } from '../purchase/support.mjs';
import { recordExpense } from '../../dist/core/purchase/index.js';
import { getAction } from '../../dist/api/registry.js';
import { configureVat } from '../../dist/core/vat/index.js';
import { computeVatReturn } from '../../dist/core/vat/abrechnung.js';
import { needsTaxCode, vatRegisteredOn } from '../../dist/core/vat/needsTaxCode.js';

let n = 0;
const key = (s) => `rd-${s}-${(n += 1)}`;
// These books hold a method without a registration, which only `accept` still lets anyone record (A05 US-A05.8).
const accept = (t) => must(getAction('settings_set').run({ store: t.store, ids: t.ids, clock: t.clock, actor: 'studio' }, { workspaceId: t.workspaceId, key: 'vat.method_without_registration', value: 'accept', idempotencyKey: key('set') }), 'accept');
const configure = (t, input) => must(configureVat(t.ctx, { timing: 'soll', idempotencyKey: key('vat'), ...input }), 'configure');
const leave = (t) => configure(t, { method: 'none', registered: false, methodChange: { validFrom: '2027-01-01' } });
const on = (t) => ['2026-12-31', '2027-01-01'].map((d) => vatRegisteredOn(t.ctx, d));
const bill = (t, date, taxCode) => {
  const input = billInput(t, addVendor(t.ctx, 'Papeterie Sonnenberg', key('v')), { billDate: date, dueDate: date, idempotencyKey: key('b'), taxCode });
  if (taxCode === undefined) delete input.taxCode;
  return recordExpense(t.ctx, input);
};

test('a company that left asks for the code of the time before, not after', () => {
  const t = world();
  assert.deepEqual(on(t), [true, true]);
  leave(t);
  assert.deepEqual(on(t), [true, false]);
  assert.equal(bill(t, '2026-12-10').error, 'needs_tax_code');
  assert.equal(bill(t, '2027-01-10').ok, true);
  assert.equal(needsTaxCode(t.ctx, [{ taxCode: null }], {}, '2026-12-10').error, 'needs_tax_code');
  assert.equal(needsTaxCode(t.ctx, [{ taxCode: null }], {}, '2027-01-10'), null);
  // With its code the bill reaches the last return.
  must(bill(t, '2026-12-10', 'VST-M'), 'bill');
  const r = must(computeVatReturn(t.ctx, { periodStart: '2026-10-01', periodEnd: '2026-12-31' }), 'return');
  assert.equal(r.method, 'effektiv');
  assert.ok(r.lines.some((l) => l.code === '400' && (l.taxMinor ?? l.amountMinor ?? 0) !== 0), JSON.stringify(r.lines.filter((l) => l.code === '400')));
});

test('the same under the Saldosteuersatz, and a time without MWST stays without it once the company registers', () => {
  const saldo = world();
  configure(saldo, { method: 'saldo', registered: true, saldoRates: [{ rateBp: 620 }] });
  leave(saldo);
  assert.deepEqual(on(saldo), [true, false]);
  const late = world();
  configure(late, { method: 'none', registered: false });
  assert.deepEqual(on(late), [false, false]);
  configure(late, { method: 'effektiv', registered: true, methodChange: { validFrom: '2027-01-01' } });
  assert.deepEqual(on(late), [false, true]);
});

test('without a dated change the flag alone answers, as before', () => {
  const t = world();
  accept(t);
  configure(t, { method: 'effektiv', registered: false });
  assert.deepEqual(on(t), [false, false]);
});

test('a closed time of effektiv without a registration stays unregistered, also after rejoining', () => {
  const t = world();
  accept(t);
  configure(t, { method: 'effektiv', registered: false, methodChange: { validFrom: '2027-01-01' } });
  configure(t, { method: 'none', registered: false, methodChange: { validFrom: '2028-01-01' } });
  const at = (w) => ['2026-06-10', '2027-03-10', '2028-03-10'].map((d) => vatRegisteredOn(w.ctx, d));
  assert.deepEqual(at(t), [true, false, false]);
  assert.equal(bill(t, '2027-03-10').ok, true);
  const back = world();
  accept(back);
  configure(back, { method: 'effektiv', registered: false, methodChange: { validFrom: '2027-01-01' } });
  configure(back, { method: 'effektiv', registered: true, methodChange: { validFrom: '2028-01-01' } });
  assert.deepEqual(at(back), [true, false, true]);
  assert.equal(bill(back, '2027-03-10').ok, true);
  assert.equal(bill(back, '2028-03-10').error, 'needs_tax_code');
});

test('an era closed before the book recorded the answer reads as registered, and the other company is not touched', () => {
  const t = world();
  leave(t);
  t.store.db.prepare('UPDATE vat_method_era SET registered = NULL WHERE workspace_id = ?').run(t.ctx.workspaceId);
  assert.deepEqual(on(t), [true, false]);
  // §H-TENANT: another company in the same file keeps its own answer.
  const second = getAction('create_workspace').run({ store: t.store, clock: t.ctx.clock, ids: t.ctx.ids, actor: 'studio' }, { name: 'Nachbar GmbH', idempotencyKey: key('ws') }).workspaceId;
  const there = { ...t, ctx: { ...t.ctx, workspaceId: second } };
  configure(there, { method: 'effektiv', registered: true });
  assert.deepEqual([on(there), on(t)], [[true, true], [true, false]]);
});
