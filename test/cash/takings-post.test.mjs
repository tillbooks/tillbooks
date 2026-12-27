// @ts-nocheck
// D243 R03 the Tagesumsatz: one entry per day, gross per VAT rate, net and tax by the VAT engine, the tenders on
// their accounts (ka-use-takings, ka-use-tender-split, ka-card-receivable, ka-use-saldo, ka-law-month-total,
// ka-use-fx-tender, ka-mcp-photo-z, ka-rep-day, ka-card-check, ka-rep-vat-recon).
// SYNTHETIC BY CONSTRUCTION: the bakery, every amount, voucher number and file is invented for this suite.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { makeContext } from '../../dist/core/context.js';
import { configureVat } from '../../dist/core/vat/index.js';
import { computeLineTax } from '../../dist/core/vat/applyVat.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const call = (deps, workspaceId, name, input = {}) => getAction(name).run(deps, { workspaceId, ...input });

function world({ vat = 'effektiv', activities, name = 'Bäckerei Musterlinde GmbH', key = 'ws' } = {}) {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, name, key);
  const h = { ...deps, actor: 'studio' };
  const ctx = makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
  if (vat !== 'none') {
    const cfg = configureVat(ctx, {
      method: vat,
      timing: 'soll',
      registered: true,
      idempotencyKey: 'vat',
      ...(vat === 'saldo' ? { asOf: '2037-01-01', saldoRates: [{ rateBp: 620 }, { rateBp: 370 }], ...(activities ? { saldoActivities: activities } : {}) } : {}),
    });
    assert.equal(cfg.ok, true, JSON.stringify(cfg));
  }
  const set = (key, value) => assert.equal(call(h, workspaceId, 'settings_set', { key, value, reason: 'test', idempotencyKey: `set-${key}-${value}` }).ok, true);
  const count = (table) => deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(workspaceId).n;
  const linesOf = (entryId) =>
    deps.store.db
      .prepare('SELECT a.number, l.debit_minor AS d, l.credit_minor AS c, l.tax_code AS code FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY l.rowid')
      .all(entryId);
  return { deps, h, ctx, workspaceId, accId, set, count, linesOf };
}

const DAY = {
  day: '2037-03-02',
  lines: [
    { rate: 8.1, grossMinor: 10810 },
    { rate: 2.6, grossMinor: 5130 },
  ],
  tenders: [
    { tender: 'cash', amountMinor: 8940 },
    { tender: 'card', amountMinor: 5000 },
    { tender: 'twint', amountMinor: 2000 },
  ],
};

test('one entry: gross per rate split by the engine, tenders on the Kasse, 1045 and 1046 (created on first use)', () => {
  const t = world();
  const r = call(t.h, t.workspaceId, 'post_cash_takings', { ...DAY, idempotencyKey: 'd1' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.takings.lines.map((l) => [l.taxCode, l.rateBp, l.grossMinor, l.netMinor, l.taxMinor]), [
    ['UST81', 810, 10810, 10000, 810],
    ['UST26', 260, 5130, 5000, 130],
  ]);
  assert.deepEqual(t.linesOf(r.entryId), [
    { number: '1000', d: 8940, c: 0, code: null },
    { number: '1045', d: 5000, c: 0, code: null },
    { number: '1046', d: 2000, c: 0, code: null },
    { number: '3200', d: 0, c: 10000, code: 'UST81' },
    { number: '2200', d: 0, c: 810, code: null },
    { number: '3200', d: 0, c: 5000, code: 'UST26' },
    { number: '2200', d: 0, c: 130, code: null },
  ]);
  const card = t.deps.store.db.prepare("SELECT name, type FROM account WHERE workspace_id = ? AND number = '1045'").get(t.workspaceId);
  assert.deepEqual(card, { name: 'Kreditkarten / Debitkarten', type: 'asset' });
});

test('the rounding is the VAT engine’s one gross split, whatever the amount', () => {
  const t = world();
  for (const [i, gross] of [1, 99, 1000, 4567, 123457].entries()) {
    const r = call(t.h, t.workspaceId, 'preview_cash_takings', { day: '2037-03-02', lines: [{ rate: 8.1, grossMinor: gross }], tenders: [{ tender: 'cash', amountMinor: gross }] });
    const e = computeLineTax(t.ctx, { amountMinor: gross, amountIsGross: true, taxCode: 'UST81', supplyDate: '2037-03-02' });
    assert.equal(r.ok, true, `${i}`);
    assert.deepEqual([r.lines[0].netMinor, r.lines[0].taxMinor], [e.netMinor, e.taxMinor]);
    assert.equal(r.lines[0].netMinor + r.lines[0].taxMinor, gross);
  }
});

test('the tenders must equal the gross; a preview writes nothing', () => {
  const t = world();
  const bad = call(t.h, t.workspaceId, 'post_cash_takings', { ...DAY, tenders: [{ tender: 'cash', amountMinor: 100 }], idempotencyKey: 'bad' });
  assert.equal(bad.error, 'tenders_do_not_match');
  assert.equal(bad.differenceMinor, 100 - 15940);
  const before = t.count('account');
  const p = call(t.h, t.workspaceId, 'preview_cash_takings', DAY);
  assert.equal(p.ok, true);
  assert.equal(p.tenders[1].willCreate, true);
  assert.equal(t.count('cash_takings'), 0);
  assert.equal(t.count('account'), before, 'a preview creates no account');
  assert.equal(t.count('cash_register'), 0);
});

test('idempotent: a replay answers the first result and writes no second row or entry', () => {
  const t = world();
  const a = call(t.h, t.workspaceId, 'post_cash_takings', { ...DAY, idempotencyKey: 'same' });
  const b = call(t.h, t.workspaceId, 'post_cash_takings', { ...DAY, idempotencyKey: 'same' });
  assert.equal(a.ok, true);
  assert.deepEqual(b, a);
  assert.equal(t.count('cash_takings'), 1);
  assert.equal(t.count('cash_takings_line'), 2);
  assert.equal(t.count('cash_takings_tender'), 3);
  assert.equal(t.deps.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(t.workspaceId).n, 1);
});

test('append-only: an update or delete of a takings row aborts', () => {
  const t = world();
  call(t.h, t.workspaceId, 'post_cash_takings', { ...DAY, idempotencyKey: 'ao' });
  assert.throws(() => t.deps.store.db.prepare("UPDATE cash_takings SET gross_minor = 1").run(), /append-only/);
  assert.throws(() => t.deps.store.db.prepare('DELETE FROM cash_takings_tender').run(), /append-only/);
  assert.throws(() => t.deps.store.db.prepare("UPDATE cash_takings_line SET tax_minor = 0").run(), /append-only/);
});

test('§H-TENANT: another workspace sees no takings', () => {
  const t = world();
  call(t.h, t.workspaceId, 'post_cash_takings', { ...DAY, idempotencyKey: 'mine' });
  const { workspaceId: other } = mintWorkspace(t.deps, 'Andere Laden AG', 'ws-2');
  const listed = call(t.h, other, 'list_cash_takings', {});
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.takings, []);
  const report = call(t.h, other, 'cash_takings_day_report', { day: '2037-03-02' });
  assert.equal(report.days, 0);
});

test('a reversed day is listed apart and leaves the day report', () => {
  const t = world();
  const r = call(t.h, t.workspaceId, 'post_cash_takings', { ...DAY, idempotencyKey: 'rev' });
  const rev = call(t.h, t.workspaceId, 'reverse_entry', { entryId: r.entryId, idempotencyKey: 'rev-1' });
  assert.equal(rev.ok, true, JSON.stringify(rev));
  const report = call(t.h, t.workspaceId, 'cash_takings_day_report', { day: '2037-03-02' });
  assert.equal(report.days, 0);
  assert.equal(report.reversed.length, 1);
  assert.equal(call(t.h, t.workspaceId, 'list_cash_takings', {}).takings[0].entryStatus, 'reversed');
});

test('ka-rep-day: by VAT rate and by tender', () => {
  const t = world();
  call(t.h, t.workspaceId, 'post_cash_takings', { ...DAY, idempotencyKey: 'r1' });
  const r = call(t.h, t.workspaceId, 'cash_takings_day_report', { day: '2037-03-02' });
  assert.deepEqual(r.byRate.map((x) => [x.taxCode, x.grossMinor, x.netMinor, x.taxMinor]), [
    ['UST81', 10810, 10000, 810],
    ['UST26', 5130, 5000, 130],
  ]);
  assert.deepEqual(r.byTender.map((x) => [x.tender, x.amountMinor]), [['cash', 8940], ['card', 5000], ['twint', 2000]]);
  assert.equal(r.grossMinor, 15940);
});

test('ka-law-month-total: several days warn, a month is refused without a reason, never refuses any span', () => {
  const t = world();
  const three = call(t.h, t.workspaceId, 'post_cash_takings', { ...DAY, day: '2037-03-02', dayTo: '2037-03-04', idempotencyKey: 's3' });
  assert.equal(three.ok, true);
  assert.ok(three.warnings.some((w) => w.startsWith('takings_span_several_days')));
  const month = call(t.h, t.workspaceId, 'post_cash_takings', { ...DAY, day: '2037-04-01', dayTo: '2037-04-30', idempotencyKey: 'sm' });
  assert.equal(month.error, 'takings_span_month');
  const forced = call(t.h, t.workspaceId, 'post_cash_takings', { ...DAY, day: '2037-04-01', dayTo: '2037-04-30', spanReason: 'Ferienvertretung, Kassenrollen nur als Monat', idempotencyKey: 'sm2' });
  assert.equal(forced.ok, true, JSON.stringify(forced));
  assert.equal(forced.takings.spanReason, 'Ferienvertretung, Kassenrollen nur als Monat');
  assert.ok(forced.warnings.some((w) => w.startsWith('takings_span_month')));
  t.set('cash.takings_span', 'never');
  assert.equal(call(t.h, t.workspaceId, 'post_cash_takings', { ...DAY, day: '2037-05-01', dayTo: '2037-05-02', idempotencyKey: 'sn' }).error, 'takings_span_refused');
  t.set('cash.takings_span', 'free');
  const free = call(t.h, t.workspaceId, 'post_cash_takings', { ...DAY, day: '2037-05-01', dayTo: '2037-05-31', idempotencyKey: 'sf' });
  assert.equal(free.ok, true);
  assert.deepEqual(free.warnings, []);
});

test('cash.takings_same_day (critic 2511-13 G): the same day twice warns by default, refuse turns it away, a reversal frees the day', () => {
  const t = world();
  const first = call(t.h, t.workspaceId, 'post_cash_takings', { ...DAY, idempotencyKey: 'g1' });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.ok(!first.warnings.some((w) => w.startsWith('takings_same_day')));
  const replay = call(t.h, t.workspaceId, 'post_cash_takings', { ...DAY, idempotencyKey: 'g1' });
  assert.equal(replay.entryId, first.entryId, 'a replay answers the first result');
  const second = call(t.h, t.workspaceId, 'post_cash_takings', { ...DAY, idempotencyKey: 'g2' });
  assert.equal(second.ok, true, 'warn (default) books');
  assert.ok(second.warnings.some((w) => w.startsWith('takings_same_day') && w.includes(first.takings.id)), JSON.stringify(second.warnings));
  const overlap = call(t.h, t.workspaceId, 'preview_cash_takings', { ...DAY, day: '2037-03-01', dayTo: '2037-03-03' });
  assert.ok(JSON.stringify(overlap).includes('takings_same_day'), 'an overlapping span is flagged in the preview too');
  t.set('cash.takings_same_day', 'refuse');
  const before = t.count('cash_takings');
  const third = call(t.h, t.workspaceId, 'post_cash_takings', { ...DAY, idempotencyKey: 'g3' });
  assert.equal(third.error, 'takings_same_day', JSON.stringify(third));
  assert.equal(third.setting, 'cash.takings_same_day');
  assert.equal(t.count('cash_takings'), before, 'nothing written');
  for (const r of [first, second]) assert.equal(call(t.h, t.workspaceId, 'reverse_entry', { entryId: r.entryId, idempotencyKey: `rev-${r.entryId}` }).ok, true);
  const again = call(t.h, t.workspaceId, 'post_cash_takings', { ...DAY, idempotencyKey: 'g4' });
  assert.equal(again.ok, true, 'reversed takings no longer hold the day');
  assert.equal(call(t.h, t.workspaceId, 'post_cash_takings', { ...DAY, day: '2037-03-03', idempotencyKey: 'g5' }).ok, true, 'another day books');
});

test('takings somebody else booked after the look are said at the moment of booking: sameDaySeen refuses what it does not name, and nothing is booked', () => {
  const t = world();
  const post = (key, more = {}) => call(t.h, t.workspaceId, 'post_cash_takings', { ...DAY, ...more, idempotencyKey: key });
  const look = () => call(t.h, t.workspaceId, 'preview_cash_takings', DAY).sameDayTakings;
  const rows = () => [t.count('cash_takings'), t.count('journal_entry')];
  assert.deepEqual(look(), []);
  const first = post('s1', { sameDaySeen: [] });
  assert.equal(first.ok, true, JSON.stringify(first));
  // A second till with the same look as the first: refused, naming what stands.
  const before = rows();
  const late = post('s2', { sameDaySeen: [] });
  assert.equal(late.error, 'takings_same_day_new', JSON.stringify(late));
  assert.deepEqual(late.takings, [{ takingsId: first.takings.id, entryId: first.entryId, day: DAY.day, dayTo: DAY.day }]);
  assert.deepEqual(rows(), before, 'nothing written');
  assert.equal(post('s1', { sameDaySeen: [] }).entryId, first.entryId, 'the first act sent again is the first act');
  // Told of it, the person books the second shift; a third one is then new to them again.
  assert.deepEqual(look(), [first.takings.id]);
  const second = post('s3', { sameDaySeen: look() });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.deepEqual(post('s4', { sameDaySeen: [first.takings.id] }).takings.map((x) => x.takingsId), [second.takings.id]);
  // A reversed one is no longer news; left out, the write warns as ever; the setting refuses all the same.
  assert.equal(call(t.h, t.workspaceId, 'reverse_entry', { entryId: second.entryId, idempotencyKey: 'rev' }).ok, true);
  assert.equal(post('s5', { sameDaySeen: [first.takings.id] }).ok, true);
  assert.ok(post('s6').warnings.some((w) => w.startsWith('takings_same_day')));
  assert.equal(post('s7', { sameDaySeen: 'x' }).error, 'invalid_input');
  t.set('cash.takings_same_day', 'refuse');
  assert.equal(post('s8', { sameDaySeen: look() ?? [] }).error, 'takings_same_day');
});

test('the check of the day runs under the write lock: takings another process books just before it are seen', () => {
  const t = world();
  const { store } = t.deps;
  const real = store.rememberIdempotent.bind(store);
  let other;
  // The other till commits after this act began and before it holds the lock.
  store.rememberIdempotent = (...args) => {
    delete store.rememberIdempotent;
    other = call(t.h, t.workspaceId, 'post_cash_takings', { ...DAY, idempotencyKey: 'other' });
    return real(...args);
  };
  const mine = call(t.h, t.workspaceId, 'post_cash_takings', { ...DAY, sameDaySeen: [], idempotencyKey: 'mine' });
  assert.equal(other.ok, true, JSON.stringify(other));
  assert.equal(mine.error, 'takings_same_day_new', JSON.stringify(mine));
  assert.equal(t.count('cash_takings'), 1);
});

test('cash.takings_mode off refuses; a voucher tender needs vouchers.enabled', () => {
  const t = world();
  const v = call(t.h, t.workspaceId, 'post_cash_takings', { day: '2037-03-02', lines: [{ rate: 8.1, grossMinor: 5000 }], tenders: [{ tender: 'voucher', amountMinor: 5000, voucherNumber: 'G-7' }], idempotencyKey: 'v0' });
  assert.equal(v.error, 'vouchers_off');
  t.set('cash.takings_mode', 'off');
  assert.equal(call(t.h, t.workspaceId, 'post_cash_takings', { ...DAY, idempotencyKey: 'off' }).error, 'takings_off');
});

test('a book not registered for VAT books the gross without a code', () => {
  const t = world({ vat: 'none' });
  const r = call(t.h, t.workspaceId, 'post_cash_takings', { ...DAY, idempotencyKey: 'nv' });
  assert.equal(r.ok, true);
  assert.equal(r.takings.taxMinor, 0);
  assert.ok(r.warnings.some((w) => w.startsWith('not_vat_registered')));
});

test('ka-use-saldo: the takings book like every Saldo sale, and a revenue account outside every Tätigkeit is refused', () => {
  const t = world({ vat: 'saldo', activities: [{ activityId: 'laden', name: 'Bäckerei', rateBp: 370, accounts: ['3200'] }, { activityId: 'cafe', name: 'Café', rateBp: 620, accounts: ['3400'] }] });
  const r = call(t.h, t.workspaceId, 'post_cash_takings', { ...DAY, idempotencyKey: 'sa' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.takings.lines[0].taxCode, 'UST81');
  const out = call(t.h, t.workspaceId, 'post_cash_takings', { day: '2037-03-03', lines: [{ rate: 8.1, grossMinor: 1000, revenueAccountId: '3000' }], tenders: [{ tender: 'cash', amountMinor: 1000 }], idempotencyKey: 'sb' });
  assert.equal(out.error, 'saldo_activity_unknown');
});

test('ka-use-fx-tender: off refuses euro; eur converts at the shop rate onto the Kasse with a warning when no EUR Kasse exists', () => {
  const t = world();
  const eur = { day: '2037-03-02', lines: [{ rate: 8.1, grossMinor: 10810 }], tenders: [{ tender: 'cash', currency: 'EUR', foreignMinor: 5000 }, { tender: 'cash', amountMinor: 10810 - 4750 }], fxRate: '0.95' };
  assert.equal(call(t.h, t.workspaceId, 'post_cash_takings', { ...eur, idempotencyKey: 'fx0' }).error, 'foreign_tender_off');
  t.set('cash.foreign_tender', 'eur');
  const r = call(t.h, t.workspaceId, 'post_cash_takings', { ...eur, idempotencyKey: 'fx1' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([r.takings.tenders[0].currency, r.takings.tenders[0].foreignMinor, r.takings.tenders[0].amountMinor], ['EUR', 5000, 4750]);
  assert.equal(r.takings.fxRate, '0.95');
  assert.ok(r.warnings.some((w) => w.startsWith('no_eur_register')));
  const mismatch = call(t.h, t.workspaceId, 'post_cash_takings', { ...eur, tenders: [{ ...eur.tenders[0], amountMinor: 4800 }, eur.tenders[1]], idempotencyKey: 'fx2' });
  assert.equal(mismatch.error, 'fx_amount_mismatch');
});

test('ka-card-check: off refuses; on lists a day whose card takings differ from the provider', () => {
  const t = world();
  call(t.h, t.workspaceId, 'post_cash_takings', { ...DAY, idempotencyKey: 'cc' });
  assert.equal(call(t.h, t.workspaceId, 'cash_card_check', { from: '2037-03-01', to: '2037-03-31' }).error, 'card_check_off');
  t.set('cash.card_check', 'on');
  // The provider's file: a template clearing on 1045, its sale of the day 49.00 (the takings say 50.00).
  const tpl = call(t.h, t.workspaceId, 'set_settlement_template', {
    system: 'Kartenterminal',
    processor: 'Zahlhaus',
    clearingAccountId: t.accId('1045'),
    kinds: { sale: { action: 'book', accountId: t.accId('3200'), taxCode: null }, processing_fee: { action: 'book', accountId: t.accId('6900'), taxCode: null } },
    idempotencyKey: 'cc-tpl',
  });
  assert.equal(tpl.ok, true, JSON.stringify(tpl));
  assert.equal(call(t.h, t.workspaceId, 'settings_set', { key: 'settlement.book_with_bank_line', value: 'transfer_only', reason: 'test', idempotencyKey: 'cc-pin' }).ok, true);
  const imp = call(t.h, t.workspaceId, 'import_settlement', {
    settlement: { schema: 'till-settlement/v1', source: { system: 'Kartenterminal', processor: 'Zahlhaus' }, events: [{ id: 'z-1', kind: 'sale', day: '2037-03-02', currency: 'CHF', amount: '49.00', net: '49.00', vat: null }] },
    idempotencyKey: 'cc-imp',
  });
  assert.equal(imp.ok, true, JSON.stringify(imp));
  const r = call(t.h, t.workspaceId, 'cash_card_check', { from: '2037-03-01', to: '2037-03-31' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.findings, [{ day: '2037-03-02', tender: 'card', bookedMinor: 5000, providerMinor: 4900, differenceMinor: 100, code: 'differs' }]);
});

test('ka-card-check: a provider counts on the days it clears on the account of the tender, and gives way to the next one (A42 §18)', () => {
  const t = world();
  t.set('cash.card_check', 'on');
  t.set('settlement.book_with_bank_line', 'transfer_only');
  for (const [i, day] of ['2026-03-02', '2026-03-20'].entries()) assert.equal(call(t.h, t.workspaceId, 'post_cash_takings', { ...DAY, day, idempotencyKey: `cd-${i}` }).ok, true);
  const source = (system, first, last, amount) => {
    const tpl = call(t.h, t.workspaceId, 'set_settlement_template', {
      system,
      processor: 'Zahlhaus',
      clearingAccountId: t.accId(last),
      clearingDays: [{ accountId: t.accId(first) }, { accountId: t.accId(last), from: '2026-03-15' }],
      kinds: { sale: { action: 'book', accountId: t.accId('3200'), taxCode: null } },
      idempotencyKey: `tpl-${system}`,
    });
    assert.equal(tpl.ok, true, JSON.stringify(tpl));
    const events = ['2026-03-02', '2026-03-20'].map((day) => ({ id: `${system}-${day}`, kind: 'sale', day, currency: 'CHF', amount, net: amount, vat: null }));
    assert.equal(call(t.h, t.workspaceId, 'import_settlement', { settlement: { schema: 'till-settlement/v1', source: { system, processor: 'Zahlhaus' }, events }, idempotencyKey: `imp-${system}` }).ok, true);
  };
  const found = () => call(t.h, t.workspaceId, 'cash_card_check', { from: '2026-03-01', to: '2026-03-31' }).findings.map((f) => [f.day, f.tender, f.providerMinor, f.code]);
  source('Kartenterminal', '1045', '1000', '49.00');
  assert.deepEqual(found(), [['2026-03-02', 'card', 4900, 'differs']], 'on the 20th nobody clears there: nothing to compare');
  t.set('settlement.same_event_again', 'book');
  source('Neuterminal', '1000', '1045', '48.00');
  assert.deepEqual(found(), [['2026-03-02', 'card', 4900, 'differs'], ['2026-03-20', 'card', 4800, 'differs']]);
});

test('ka-rep-vat-recon: off refuses; on lists the turnover booked beside the takings as a finding', () => {
  const t = world();
  call(t.h, t.workspaceId, 'post_cash_takings', { ...DAY, lines: [{ rate: 8.1, grossMinor: 21620 }], tenders: [{ tender: 'cash', amountMinor: 21620 }], idempotencyKey: 'vr' });
  assert.equal(call(t.h, t.workspaceId, 'cash_takings_vat_recon', { from: '2037-03-01', to: '2037-03-31' }).error, 'vat_recon_off');
  t.set('cash.vat_recon', 'on');
  const clean = call(t.h, t.workspaceId, 'cash_takings_vat_recon', { from: '2037-03-01', to: '2037-03-31' });
  assert.deepEqual(clean.findings, []);
  assert.equal(clean.accounts[0].takingsNetMinor, 20000);
  // A sale booked by hand on 3200 outside the takings.
  const manual = call(t.h, t.workspaceId, 'post_entry', { date: '2037-03-10', source: 'manual', lines: [{ account: t.accId('1000'), debit: 2000 }, { account: t.accId('3200'), credit: 2000 }], idempotencyKey: 'vr-m' });
  assert.equal(manual.ok, true, JSON.stringify(manual));
  const r = call(t.h, t.workspaceId, 'cash_takings_vat_recon', { from: '2037-03-01', to: '2037-03-31' });
  assert.deepEqual(r.findings.map((f) => [f.code, f.accountNumber, f.bookedNetMinor, f.takingsNetMinor, f.differenceMinor]), [['turnover_differs', '3200', 22000, 20000, 2000]]);
});

test('ka-mcp-photo-z: off refuses; on drafts a payload; the agent posting it is drafted as a Vorschlag, a person approves', () => {
  const t = world();
  const up = call(t.h, t.workspaceId, 'files_upload', { filename: 'z-bon-2037-03-02.jpg', mime: 'image/jpeg', contentBase64: Buffer.from('erfundener Z-Bon').toString('base64'), idempotencyKey: 'zf' });
  assert.equal(up.ok, true, JSON.stringify(up));
  const fileId = up.fileId ?? up.file?.id;
  const z = { fileId, day: '2037-03-02', rates: [{ rate: 8.1, grossMinor: 10810 }, { rate: 2.6, grossMinor: 5130 }], tenders: DAY.tenders };
  assert.equal(call(t.h, t.workspaceId, 'cash_takings_from_z_report', z).error, 'agent_drafts_takings_off');
  t.set('cash.agent_drafts_takings', 'on');
  const drafted = call(t.h, t.workspaceId, 'cash_takings_from_z_report', z);
  assert.equal(drafted.ok, true, JSON.stringify(drafted));
  assert.equal(drafted.preview.ok, true);
  assert.equal(drafted.payload.zReportFileId, fileId);
  // The agent, directly (no dial): refused, it never posts a Z report's takings itself.
  const direct = call(t.deps, t.workspaceId, 'post_cash_takings', { ...drafted.payload, idempotencyKey: 'z-direct' });
  assert.equal(direct.error, 'agent_never_posts_takings');
  // Through the transport seam: a Vorschlag; the person approves it and the day is booked with the Z report linked.
  const proposal = handleRest('post_cash_takings', { workspaceId: t.workspaceId, ...drafted.payload, idempotencyKey: 'z-1' }, t.deps).body;
  assert.equal(proposal.drafted, true, JSON.stringify(proposal));
  assert.equal(t.count('cash_takings'), 0);
  const approved = call(t.h, t.workspaceId, 'approve_drafted_action', { actionId: proposal.actionId });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  assert.equal(t.count('cash_takings'), 1);
  const linked = call(t.h, t.workspaceId, 'files_list_linked', { entityKind: 'journal_entry', entityId: t.deps.store.db.prepare('SELECT entry_id FROM cash_takings').get().entry_id });
  assert.equal(linked.ok, true, JSON.stringify(linked));
  assert.equal(JSON.stringify(linked).includes(fileId), true);
});

test('REST twin: a person posts the day through handleRest', () => {
  const t = world();
  const res = handleRest('post_cash_takings', { workspaceId: t.workspaceId, ...DAY, idempotencyKey: 'rest-1' }, t.h);
  assert.equal(res.body.ok, true, JSON.stringify(res.body));
  assert.equal(t.count('cash_takings'), 1);
});
