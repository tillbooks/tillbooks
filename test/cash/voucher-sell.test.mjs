// @ts-nocheck
// D243 R05 Gutscheine: a value voucher sold without VAT onto 2030 (ka-vou-sell), redeemed as the voucher tender of
// the takings with turnover and VAT then (ka-vou-redeem), a service voucher taxed at sale (ka-vou-service).
// SYNTHETIC BY CONSTRUCTION: every voucher number and amount is invented for this suite.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { makeContext } from '../../dist/core/context.js';
import { configureVat } from '../../dist/core/vat/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const call = (deps, workspaceId, name, input = {}) => getAction(name).run(deps, { workspaceId, ...input });

function world() {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, 'Blumen Musterhof GmbH');
  const h = { ...deps, actor: 'studio' };
  const ctx = makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
  assert.equal(configureVat(ctx, { method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: 'vat' }).ok, true);
  const on = () => assert.equal(call(h, workspaceId, 'settings_set', { key: 'vouchers.enabled', value: 'on', reason: 'test', idempotencyKey: 'vou-on' }).ok, true);
  const linesOf = (entryId) =>
    deps.store.db
      .prepare('SELECT a.number, l.debit_minor AS d, l.credit_minor AS c, l.tax_code AS code FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY l.rowid')
      .all(entryId);
  const balance = (number) =>
    deps.store.db
      .prepare('SELECT COALESCE(SUM(l.credit_minor - l.debit_minor), 0) AS b FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? AND a.number = ?')
      .get(workspaceId, number).b;
  return { deps, h, workspaceId, accId, on, linesOf, balance };
}

test('vouchers.enabled off refuses the sale', () => {
  const t = world();
  const r = call(t.h, t.workspaceId, 'sell_voucher', { day: '2026-03-02', number: 'G-1', amountMinor: 5000, tender: 'cash', idempotencyKey: 'v0' });
  assert.equal(r.error, 'vouchers_off');
});

test('a value voucher: Kasse to 2030 Anzahlungen von Dritten, no VAT; redeemed in the takings, turnover and VAT book then', () => {
  const t = world();
  t.on();
  const sold = call(t.h, t.workspaceId, 'sell_voucher', { day: '2026-03-02', number: 'G-0042', amountMinor: 5000, tender: 'cash', idempotencyKey: 'v1' });
  assert.equal(sold.ok, true, JSON.stringify(sold));
  assert.deepEqual(t.linesOf(sold.entryId), [
    { number: '1000', d: 5000, c: 0, code: null },
    { number: '2030', d: 0, c: 5000, code: null },
  ]);
  assert.equal(t.balance('2030'), 5000, 'the liability stands');
  const redeemed = call(t.h, t.workspaceId, 'post_cash_takings', {
    day: '2026-03-09',
    lines: [{ rate: 8.1, grossMinor: 5405 }],
    tenders: [{ tender: 'voucher', amountMinor: 5000, voucherNumber: 'G-0042' }, { tender: 'cash', amountMinor: 405 }],
    idempotencyKey: 'redeem',
  });
  assert.equal(redeemed.ok, true, JSON.stringify(redeemed));
  assert.equal(redeemed.takings.tenders[0].voucherNumber, 'G-0042');
  assert.deepEqual(t.linesOf(redeemed.entryId), [
    { number: '2030', d: 5000, c: 0, code: null },
    { number: '1000', d: 405, c: 0, code: null },
    { number: '3200', d: 0, c: 5000, code: 'UST81' },
    { number: '2200', d: 0, c: 405, code: null },
  ]);
  assert.equal(t.balance('2030'), 0, 'redeemed: the liability is gone');
});

test('a service voucher is taxed at sale (MWSTG Art. 40 Abs. 1 Bst. c), paid by card', () => {
  const t = world();
  t.on();
  const sold = call(t.h, t.workspaceId, 'sell_voucher', { day: '2026-03-02', number: 'L-7', amountMinor: 10810, kind: 'service', tender: 'card', idempotencyKey: 'vs' });
  assert.equal(sold.ok, true, JSON.stringify(sold));
  assert.deepEqual(t.linesOf(sold.entryId), [
    { number: '1045', d: 10810, c: 0, code: null },
    { number: '3200', d: 0, c: 10000, code: 'UST81' },
    { number: '2200', d: 0, c: 810, code: null },
  ]);
  assert.equal(sold.voucher.taxMinor, 810);
});

test('vouchers.default_kind service makes service the default kind', () => {
  const t = world();
  t.on();
  assert.equal(call(t.h, t.workspaceId, 'settings_set', { key: 'vouchers.default_kind', value: 'service', reason: 'test', idempotencyKey: 'dk' }).ok, true);
  const sold = call(t.h, t.workspaceId, 'sell_voucher', { day: '2026-03-02', number: 'L-8', amountMinor: 1081, tender: 'cash', idempotencyKey: 'vd' });
  assert.equal(sold.voucher.kind, 'service');
});

test('idempotent, append-only, tenant-scoped; a voucher is not paid with a voucher; REST twin', () => {
  const t = world();
  t.on();
  const input = { day: '2026-03-02', number: 'G-9', amountMinor: 2000, tender: 'twint', idempotencyKey: 'vi' };
  const a = call(t.h, t.workspaceId, 'sell_voucher', input);
  const b = call(t.h, t.workspaceId, 'sell_voucher', input);
  assert.deepEqual(b, a);
  assert.equal(t.deps.store.db.prepare('SELECT COUNT(*) AS n FROM cash_voucher_sale WHERE workspace_id = ?').get(t.workspaceId).n, 1);
  assert.throws(() => t.deps.store.db.prepare('UPDATE cash_voucher_sale SET amount_minor = 1').run(), /append-only/);
  assert.equal(call(t.h, t.workspaceId, 'sell_voucher', { ...input, tender: 'voucher', idempotencyKey: 'vv' }).error, 'invalid_input');
  const { workspaceId: other } = mintWorkspace(t.deps, 'Andere Blumen AG', 'ws-2');
  assert.deepEqual(call(t.h, other, 'list_voucher_sales', {}).vouchers, []);
  assert.equal(call(t.h, t.workspaceId, 'list_voucher_sales', { number: 'G-9' }).vouchers.length, 1);
  const rest = handleRest('sell_voucher', { workspaceId: t.workspaceId, day: '2026-03-03', number: 'G-10', amountMinor: 1000, tender: 'cash', idempotencyKey: 'vr' }, t.h);
  assert.equal(rest.body.ok, true, JSON.stringify(rest.body));
});
