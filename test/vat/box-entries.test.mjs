/**
 * A07 US-A07.17 (`vat-box`): figures a person enters into the boxes no booking reaches. What must hold: with the setting
 * off nothing changes; each box moves exactly the totals the form gives it; the file cross-foots with the form's own
 * formulas; a filed return never moves; a figure of another book, another period or a removed one never counts.
 *
 * The expected figures are written out by hand from the form's rules (spec A07 §13), never read back off the engine.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { mapReturnToEch0217 } from '../../dist/core/vat/ech0217.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

let seq = 0;
const key = () => `box-${(seq += 1)}`;
const Q2 = { periodStart: '2026-04-01', periodEnd: '2026-06-30' };
const H1 = { periodStart: '2026-01-01', periodEnd: '2026-06-30' };

/** effektiv: CHF 1'000.00 sold at 8.1 % (81.00) and CHF 200.00 bought at 8.1 % (16.20) in Q2. Saldo: CHF 1'081.00 at 6.2 %. */
/** A figure entered by hand is VAT booked, so an undated change says why the method on record was wrong (A05 US-A05.9). */
const WRONG = { methodCorrection: { reason: 'war nie bewilligt' } };
function world({ method = 'effektiv', on = true, deps = freshDeps(), name = 'Ziffer GmbH' } = {}) {
  deps.actor = 'studio';
  const { workspaceId, accId } = mintWorkspace(deps, name, key());
  const call = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, idempotencyKey: key(), ...input });
  const must = (verb, input) => {
    const r = call(verb, input);
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  must('vat_seed_defaults');
  if (method === 'saldo') must('vat_configure', { registered: true, method, timing: 'soll', saldoRates: [{ rateBp: 620 }], saldoActivities: [{ activityId: 'beratung', name: 'Beratung', activityCode: '00123', rateBp: 620, accounts: ['3200'] }] });
  else must('set_vat_method', { vatMethod: method, vatAccounting: 'soll' });
  must('update_company_profile', { name, uid: 'CHE-116.281.271' });
  must('post_entry', {
    date: '2026-05-10',
    source: 'manual',
    lines: [
      { account: accId('1100'), debit: 108100 },
      { account: accId('3200'), credit: 100000, taxCode: 'UST81' },
      { account: accId('2200'), credit: 8100 },
    ],
  });
  if (method === 'effektiv') {
    must('post_entry', {
      date: '2026-05-12',
      source: 'manual',
      lines: [
        { account: accId('4000'), debit: 20000, taxCode: 'VST-M' },
        { account: accId('1170'), debit: 1620 },
        { account: accId('1020'), credit: 21620 },
      ],
    });
  }
  if (on) must('settings_set', { key: 'vat.entered_boxes', value: true });
  const period = method === 'saldo' ? '2026-H1' : '2026-Q2';
  const range = method === 'saldo' ? H1 : Q2;
  const add = (code, amountMinor, note = `Notiz ${code}`, more = {}) => call('vat_box_add', { period, code, amountMinor, note, ...more });
  const ret = (r = range) => must('vat_return', r);
  const line = (code, r) => ret(r).lines.find((l) => l.code === code);
  const rows = () => deps.store.db.prepare('SELECT COUNT(*) AS n FROM vat_box_entry WHERE workspace_id = ?').get(workspaceId).n;
  return { deps, workspaceId, accId, call, must, add, ret, line, rows, range, period };
}
/** What the file says, as Rappen. */
const inFile = (w, element) => {
  const { xml } = w.must('vat_export_ech0217', w.range);
  const m = xml.match(new RegExp(`<(?:[\\w-]+:)?${element}>(-?[\\d.]+)</`));
  return m === null ? null : Math.round(Number(m[1]) * 100);
};
const strip = ({ generatedAt, ...r }) => r;

test('US-A07.17: off is the default, refuses by name and leaves the return as it was', () => {
  const w = world({ on: false });
  const before = JSON.stringify(w.ret());
  const r = w.add('900', 1500000);
  assert.equal(r.error, 'vat_boxes_off');
  assert.equal(r.setting, 'vat.entered_boxes');
  assert.equal(w.rows(), 0);
  assert.equal(JSON.stringify(w.ret()), before);
  assert.ok(!('entered' in w.ret()));
  w.must('settings_set', { key: 'vat.entered_boxes', value: true });
  assert.equal(JSON.stringify(w.ret()), before, 'switching it on alone moves nothing');
});

test('US-A07.17: under effektiv every box moves exactly its own totals', () => {
  // [code, base on its line, tax on its line, 200, 289, tax owed, input tax, payable], all by hand from 100000 / 8100 / 1620.
  const cases = [
    ['205', 50000, 0, 100000, 0, 8100, 1620, 6480],
    ['225', 50000, 0, 150000, 50000, 8100, 1620, 6480],
    ['280', 50000, 0, 150000, 50000, 8100, 1620, 6480],
    ['410', 0, 50000, 100000, 0, 8100, 51620, -43520],
    ['415', 0, -1000, 100000, 0, 8100, 620, 7480],
    ['420', 0, -1000, 100000, 0, 8100, 620, 7480],
    ['900', 50000, 0, 100000, 0, 8100, 1620, 6480],
    ['910', 50000, 0, 100000, 0, 8100, 1620, 6480],
  ];
  for (const [code, base, tax, z200, z289, owed, input, payable] of cases) {
    const w = world();
    assert.equal(w.add(code, ['415', '420'].includes(code) ? 1000 : 50000).ok, true, code);
    const r = w.ret();
    const at = (c) => r.lines.find((l) => l.code === c);
    assert.deepEqual([at(code).baseMinor, at(code).taxMinor, at(code).entryIds], [base, tax, []], code);
    assert.equal(at('200').baseMinor, z200, `${code} on 200`);
    assert.equal(at('289')?.baseMinor ?? 0, z289, `${code} on 289`);
    assert.equal(at('299').baseMinor, 100000, `${code} leaves 299`);
    assert.deepEqual([r.totalTaxDueMinor, r.totalInputTaxMinor, r.payableMinor - r.creditMinor], [owed, input, payable], code);
    assert.equal(r.entered.length, 1);
  }
});

test('US-A07.17: the file carries 415 and 420 as plain amounts and foots by the formula of eCH-0217 Kap. 6.2.3', () => {
  const w = world();
  for (const [code, n] of [['410', 3000], ['415', 1000], ['420', 500], ['900', 700000], ['910', 90000], ['225', 45000]]) assert.equal(w.add(code, n).ok, true, code);
  assert.equal(w.add('280', 60000, 'Wert des Bodens').ok, true);
  assert.deepEqual(['subsequentInputTaxDeduction', 'inputTaxCorrections', 'inputTaxReductions', 'subsidies', 'donations'].map((e) => inFile(w, e)), [3000, 1000, 500, 700000, 90000]);
  // 81.00 - 16.20 - 30.00 + 10.00 + 5.00 = 49.80
  assert.equal(inFile(w, 'payableTax'), 4980);
  assert.equal(inFile(w, 'payableTax'), inFile(w, 'inputTaxCorrections') + inFile(w, 'inputTaxReductions') + 8100 - 1620 - inFile(w, 'subsequentInputTaxDeduction'));
  assert.equal(inFile(w, 'totalConsideration'), 100000 + 45000 + 60000);
  assert.equal(inFile(w, 'amountVariousDeduction'), 60000);
  assert.match(w.must('vat_export_ech0217', w.range).xml, /descriptionVariousDeduction>Wert des Bodens</);
});

test('US-A07.17: under Saldo 415 raises the tax due, and its settlement carries it', () => {
  const w = world({ method: 'saldo' });
  const before = w.ret();
  assert.equal(before.payableMinor, 6702); // 1'081.00 at 6.2 %
  assert.equal(w.add('415', 12300, 'Meldeverfahren, Art. 83 MWSTV').ok, true);
  const r = w.ret();
  assert.deepEqual([r.payableMinor, r.totalTaxDueMinor, r.totalInputTaxMinor, r.saldoCorrectionMinor], [19002, 6702, 0, 12300]);
  assert.deepEqual([inFile(w, 'inputTaxCorrections'), inFile(w, 'payableTax')], [12300, 19002]);
  assert.equal(w.must('vat_settlement_preview', { period: '2026-H1' }).netMinor, 19002);
  for (const code of ['205', '410', '420']) assert.equal(w.add(code, 100).error, 'box_not_on_form', code);
  assert.deepEqual(w.add('205', 100).boxes, ['225', '280', '415', '900', '910']);
});

test('US-A07.17: several figures in a box add up, and a negative one takes back an earlier one', () => {
  const w = world();
  w.must('vat_box_add', { period: '2026-Q2', code: '900', amountMinor: 30000, note: 'Gemeinde' });
  w.must('vat_box_add', { period: '2026-Q2', code: '900', amountMinor: 20000, note: 'Kanton' });
  w.must('vat_box_add', { period: '2026-Q2', code: '900', amountMinor: -5000, note: 'Kürzung Kanton' });
  assert.equal(w.line('900').baseMinor, 45000);
  assert.deepEqual(w.ret().entered.map((e) => e.note), ['Gemeinde', 'Kanton', 'Kürzung Kanton']);
});

test('US-A07.17: a removed figure is out of the return, its row stays, and it goes once', () => {
  const w = world();
  const before = JSON.stringify(strip(w.ret()));
  const { id } = w.must('vat_box_add', { period: '2026-Q2', code: '415', amountMinor: 1000, note: 'Eigenverbrauch' });
  w.must('settings_set', { key: 'vat.entered_boxes', value: false });
  assert.equal(w.line('415').taxMinor, -1000, 'the setting never takes a figure out of a return');
  const k = key();
  const gone = w.must('vat_box_remove', { id, idempotencyKey: k });
  assert.deepEqual(w.must('vat_box_remove', { id, idempotencyKey: k }), gone, 'a replay answers the same');
  assert.equal(w.call('vat_box_remove', { id }).error, 'not_found');
  assert.equal(JSON.stringify(strip(w.ret())), before);
  assert.equal(w.rows(), 2);
  assert.throws(() => w.deps.store.db.prepare(`INSERT INTO vat_box_entry SELECT 'vatbox_zwei', workspace_id, action, period_label, period_start, code, amount_minor, note, removes_id, 'anderer', actor, recorded_at FROM vat_box_entry WHERE action = 'remove'`).run(), /UNIQUE constraint failed: vat_box_entry.removes_id/, 'a figure goes once, in the table too');
  assert.throws(() => w.deps.store.db.prepare("UPDATE vat_box_entry SET amount_minor = 1").run(), /append_only/);
  assert.throws(() => w.deps.store.db.prepare('DELETE FROM vat_box_entry').run(), /append_only/);
  const audit = w.deps.store.db.prepare("SELECT action FROM audit_log WHERE workspace_id = ? AND entity_kind = 'vat_box_entry' ORDER BY rowid").all(w.workspaceId);
  assert.deepEqual(audit.map((a) => a.action), ['create', 'archive']);
});

test('§H-IDEMPOTENT: one key is one row, and one figure in the return', () => {
  const w = world();
  const k = key();
  const first = w.must('vat_box_add', { period: '2026-Q2', code: '900', amountMinor: 1000, note: 'Kanton', idempotencyKey: k });
  assert.deepEqual(w.must('vat_box_add', { period: '2026-Q2', code: '900', amountMinor: 1000, note: 'Kanton', idempotencyKey: k }), first);
  assert.equal(w.rows(), 1);
  const other = w.call('vat_box_add', { period: '2026-Q2', code: '900', amountMinor: 9999, note: 'Kanton', idempotencyKey: k });
  assert.throws(() => w.deps.store.db.prepare(`INSERT INTO vat_box_entry SELECT 'vatbox_zwei', workspace_id, action, period_label, period_start, code, amount_minor, note, removes_id, idempotency_key, actor, recorded_at FROM vat_box_entry`).run(), /UNIQUE/, 'the row itself carries the key');
  assert.equal(other.error, 'idempotency_key_conflict', 'the same key for another figure is never answered as done');
  assert.equal(w.line('900').baseMinor, 1000);
});

test('§H-TENANT: a figure of one company is not in the return of another, and cannot be removed from there', () => {
  const a = world();
  const b = world({ deps: a.deps, name: 'Andere GmbH' });
  const { id } = a.must('vat_box_add', { period: '2026-Q2', code: '900', amountMinor: 1000, note: 'Kanton' });
  assert.ok(!('entered' in b.ret()));
  assert.equal(b.call('vat_box_remove', { id }).error, 'not_found');
  assert.equal(a.line('900').baseMinor, 1000);
});

test('US-A07.17: a filed return keeps its figures, a ready one follows vat.ready_period_booking', () => {
  const w = world();
  const { id } = w.must('vat_box_add', { period: '2026-Q2', code: '900', amountMinor: 1000, note: 'Kanton' });
  w.must('settings_set', { key: 'vat.ready_period_booking', value: 'refuse' });
  const { runId } = w.must('checklist_start', { templateId: 'vat_period', period: '2026-Q2' });
  for (const itemId of ['vat_return_computed', 'abstimmung_reviewed', 'ech0217_exported']) w.must('checklist_item_complete', { runId, itemId });
  assert.equal(w.add('910', 500).error, 'vat_return_ready');
  assert.equal(w.call('vat_box_remove', { id }).error, 'vat_return_ready');
  assert.equal(w.call('vat_box_add', { period: '2026-Q3', code: '910', amountMinor: 500, note: 'Verein' }).ok, true, 'another period is open');
  w.must('settings_set', { key: 'vat.ready_period_booking', value: 'off' });
  w.must('vat_mark_filed', { period: '2026-Q2' });
  assert.equal(w.add('910', 500).error, 'period_filed');
  assert.equal(w.call('vat_box_remove', { id }).error, 'period_filed');
  assert.equal(w.line('900').baseMinor, 1000);
});

test('US-A07.17: what is not a figure for a box of that period is refused, and writes nothing', () => {
  const w = world();
  const bad = [
    [{ code: '200' }, 'box_not_on_form'],
    [{ code: '230' }, 'box_not_on_form'],
    [{ code: '235' }, 'box_not_on_form'], // a discount is booked with its code, or is off the turnover already
    [{ code: '400' }, 'box_not_on_form'],
    [{ period: '2026-H1' }, 'not_a_filing_period'],
    [{ period: 'Q2' }, 'invalid_period'],
    [{ amountMinor: 0 }, 'invalid_input'],
    [{ amountMinor: 10.5 }, 'invalid_input'],
    [{ amountMinor: Number.MAX_SAFE_INTEGER }, 'invalid_input'],
    [{ note: '  ' }, 'invalid_input'],
    [{ note: 'x'.repeat(201) }, 'invalid_input'],
    [{ code: '280', note: 'x'.repeat(51) }, 'invalid_input'],
  ];
  for (const [over, error] of bad) {
    const r = w.call('vat_box_add', { period: '2026-Q2', code: '900', amountMinor: 1000, note: 'Kanton', ...over });
    assert.equal(r.error, error, JSON.stringify([over, r]));
  }
  assert.equal(w.rows(), 0);
  w.must('vat_box_add', { period: '2026-Q2', code: '280', amountMinor: 1000, note: 'Wert des Bodens Musterweg 1, Bern' });
  assert.equal(w.add('280', 1000, 'Wert des Bodens Musterweg 2, Bern').reason, 'box_280_description', 'the file has 50 characters for all of 280');
});

test('US-A07.17: a figure whose box the method no longer has stops the return by name instead of dropping out', () => {
  const w = world();
  const { id } = w.must('vat_box_add', { period: '2026-Q2', code: '205', amountMinor: 1000, note: 'Option Miete' });
  w.must('vat_configure', { ...WRONG, registered: true, method: 'saldo', timing: 'soll', saldoRates: [{ rateBp: 620 }] });
  const r = w.call('vat_return', H1);
  assert.equal(r.error, 'box_not_on_form');
  assert.deepEqual(r.entries.map((e) => [e.id, e.code]), [[id, '205']]);
  w.must('vat_box_remove', { id });
  assert.equal(w.call('vat_return', H1).ok, true);
});

test('US-A07.17: the table of bookings, the year and a running quarter carry the figure once', () => {
  const w = world();
  w.must('vat_box_add', { period: '2026-Q2', code: '280', amountMinor: 5000, note: 'Skonto; Kunde "A"' });
  w.must('vat_box_add', { period: '2026-Q2', code: '415', amountMinor: 1000, note: 'Eigenverbrauch' });
  const t = w.must('vat_bookings_export', Q2);
  const r = w.ret();
  for (const s of t.sums) {
    const l = r.lines.find((x) => x.code === s.code);
    assert.deepEqual([s.baseMinor, s.taxMinor ?? 0], [l.baseMinor, l.taxMinor], s.code);
  }
  assert.deepEqual(t.sums.map((s) => s.code), ['200', '280', '303', '400', '415']);
  assert.match(t.csv, /"Skonto; Kunde ""A"""/);
  assert.equal(w.must('vat_bookings_export', { ...Q2, code: '415' }).rows, 1);
  assert.equal(w.line('280', { periodStart: '2026-01-01', periodEnd: '2026-12-31' }).baseMinor, 5000);
  assert.equal(w.line('280', { periodStart: '2026-04-01', periodEnd: '2026-05-31' }).baseMinor, 5000);
  assert.equal(w.line('280', { periodStart: '2026-07-01', periodEnd: '2026-09-30' }), undefined);
});

test('US-A07.17: a period with only an entered figure is not an empty return', () => {
  const w = world();
  assert.equal(w.ret({ periodStart: '2026-07-01', periodEnd: '2026-09-30' }).empty, true);
  w.must('vat_box_add', { period: '2026-Q3', code: '900', amountMinor: 1000, note: 'Kanton' });
  assert.equal(w.ret({ periodStart: '2026-07-01', periodEnd: '2026-09-30' }).empty, false);
});

test('US-A07.17: the yearly reconciliation names what was entered', () => {
  const w = world();
  w.must('vat_box_add', { period: '2026-Q2', code: '225', amountMinor: 5000, note: 'Meldung' });
  w.must('vat_box_add', { period: '2026-Q2', code: '280', amountMinor: 7000, note: 'Boden' });
  const { umsatz: u } = w.must('vat_annual_reconciliation', { year: '2026' });
  assert.deepEqual(u.adjustments.filter((a) => a.kind === 'vat_box'), [
    { kind: 'vat_box', accountNumber: '225', amountMinor: 0 },
    { kind: 'vat_box', accountNumber: '280', amountMinor: 0 },
  ]);
  assert.equal(u.differenceMinor, -12000, 'the land and the goods are not in the turnover of this book, and the difference says so');
});

test('US-A07.17: the settlement shows a correction no booking on 1170 or 1171 stands behind', () => {
  const w = world();
  const clean = w.must('vat_settlement_preview', { period: '2026-Q2' });
  w.must('vat_box_add', { period: '2026-Q2', code: '415', amountMinor: 1000, note: 'Eigenverbrauch' });
  const open = w.must('vat_settlement_preview', { period: '2026-Q2' });
  assert.notDeepEqual([open.netMinor, open.differenceMinor ?? null], [clean.netMinor + 1000, clean.differenceMinor ?? null], 'never settled as if it were booked');
});

test('US-A07.17: vat_periods names the boxes of an open period, only while the setting is on', () => {
  const w = world({ on: false });
  const of = (label) => w.must('vat_periods', { year: '2026' }).periods.find((p) => p.label === label);
  assert.ok(!('boxes' in of('2026-Q2')));
  w.must('settings_set', { key: 'vat.entered_boxes', value: true });
  assert.deepEqual(of('2026-Q2').boxes, ['205', '225', '280', '410', '415', '420', '900', '910']);
  w.must('vat_mark_filed', { period: '2026-Q2' });
  assert.ok(!('boxes' in of('2026-Q2')));
});

test('US-A07.17: REST answers what the registry answers', () => {
  const w = world();
  const res = handleRest('vat_box_add', { workspaceId: w.workspaceId, period: '2026-Q2', code: '900', amountMinor: 1000, note: 'Kanton', idempotencyKey: key() }, w.deps);
  assert.equal(res.status, 200, JSON.stringify(res));
  assert.equal(w.line('900').baseMinor, 1000);
});

const toSaldo = (w) => w.must('vat_configure', { ...WRONG, registered: true, method: 'saldo', timing: 'soll', saldoRates: [{ rateBp: 620 }] });

test('US-A07.17: a filed return keeps its figure after a change of method, in both directions (critic HIGH 2)', () => {
  const a = world();
  const { id } = a.must('vat_box_add', { period: '2026-Q2', code: '415', amountMinor: 12300, note: 'Eigenverbrauch' });
  toSaldo(a);
  const h1 = strip(a.ret(H1));
  a.must('vat_mark_filed', { period: '2026-H1' });
  assert.equal(a.call('vat_box_remove', { id }).error, 'period_filed');
  // The filed return is the kept one: it says so (`basis`, `kept`) beside the same answer.
  const filed = a.ret(H1);
  assert.equal(filed.basis, 'kept');
  assert.deepEqual(Object.fromEntries(Object.keys(h1).map((k) => [k, k === 'basis' ? h1.basis : filed[k]])), h1);

  const b = world({ method: 'saldo' });
  const mine = b.must('vat_box_add', { period: '2026-H1', code: '415', amountMinor: 12300, note: 'Meldeverfahren' }).id;
  b.must('vat_configure', { ...WRONG, registered: true, method: 'effektiv', timing: 'soll' });
  b.must('vat_mark_filed', { period: '2026-Q1' });
  assert.equal(b.call('vat_box_remove', { id: mine }).error, 'period_filed');
});

test('US-A07.17: notes that outgrow the file after a change of method stop the export by name (critic MEDIUM 3)', () => {
  const w = world();
  const [one] = [['2026-Q1', 'Wert des Bodens Seestrasse 2, Zürich'], ['2026-Q2', 'Wert des Bodens Musterweg 1, Bern']].map(([period, note]) => w.must('vat_box_add', { period, code: '280', amountMinor: 1000, note }).id);
  w.must('vat_configure', { ...WRONG, registered: true, method: 'saldo', timing: 'soll', saldoRates: [{ rateBp: 620 }], saldoActivities: [{ activityId: 'beratung', name: 'Beratung', activityCode: '00123', rateBp: 620, accounts: ['3200'] }] });
  const r = w.call('vat_export_ech0217', H1);
  assert.deepEqual([r.error, r.maxLength, r.entries.length], ['box_280_description', 50, 2]);
  w.must('vat_box_remove', { id: one });
  assert.match(w.must('vat_export_ech0217', H1).xml, /descriptionVariousDeduction>Wert des Bodens Musterweg 1, Bern</);
});

test('US-A07.17: what reads the tax owed elsewhere carries the Saldo 415 too (critic MEDIUM 4)', () => {
  const w = world({ method: 'saldo' });
  w.must('vat_box_add', { period: '2026-H1', code: '415', amountMinor: 12300, note: 'Meldeverfahren' });
  const chart = w.must('insights_chart_data', { chart: { measure: 'vat_due', groupBy: 'none' } });
  // Q1 and Q2 of the half-year: the figure counts with its first day.
  assert.match(JSON.stringify(chart), /"values":\[19002\]/);
  // The preview is one month: the figure stands in the first one of its period, and no turnover does.
  const vat = w.must('prepare_period', { period: '2026-01' }).packet.vatPreview;
  assert.deepEqual([vat.totalTaxDueMinor, vat.saldoCorrectionMinor, vat.payableMinor], [0, 12300, 12300]);
});

test('US-A07.17: one key for an entry and for a removal are two acts, and a refused entry leaves its key free (critic LOW 7)', () => {
  const w = world();
  const k = key();
  assert.equal(w.call('vat_box_add', { period: '2026-Q2', code: '900', amountMinor: 0, note: 'Kanton', idempotencyKey: k }).error, 'invalid_input');
  const { id } = w.must('vat_box_add', { period: '2026-Q2', code: '900', amountMinor: 1000, note: 'Kanton', idempotencyKey: k });
  w.must('vat_box_remove', { id, idempotencyKey: k });
  assert.ok(!('entered' in w.ret()));
});

test('US-A07.17: the bookings of Ziffer 200 say what was entered beside them (critic LOW 8)', () => {
  const w = world();
  w.must('vat_box_add', { period: '2026-Q2', code: '225', amountMinor: 50000, note: 'Meldung' });
  const { drill } = w.must('vat_period_checks', { ...Q2, code: '200' });
  assert.deepEqual([drill.sum.baseMinor, drill.entered], [100000, { baseMinor: 50000, taxMinor: 0 }]);
  assert.equal('entered' in w.must('vat_period_checks', { ...Q2, code: '303' }).drill, false);
});

test('US-A07.17: the room for 280 is counted over the whole period, wherever a figure in it was entered (critic, second round)', () => {
  const w = world();
  w.must('vat_box_add', { period: '2026-Q2', code: '280', amountMinor: 1000, note: 'Wert des Bodens Musterweg 1, Bern' });
  toSaldo(w);
  // The figure of Q2 starts on 1 April, inside the half-year that now begins on 1 January.
  const r = w.call('vat_box_add', { period: '2026-H1', code: '280', amountMinor: 1000, note: 'Wert des Bodens Seestrasse 2, Zürich' });
  assert.equal(r.reason, 'box_280_description');
});

test('US-A07.17: a Ziffer that is booked and entered is one line, and return, file, drill and bookings say its whole figure', () => {
  // [Ziffer, sign of its Steuer on the form, element of eCH-0217, tax owed or claimed by 50.00 booked and 10.00 entered].
  // Without either: 81.00 - 16.20 = 64.80.
  for (const [code, sign, element, payableMinor] of [['410', 1, 'subsequentInputTaxDeduction', 480], ['415', -1, 'inputTaxCorrections', 12480], ['420', -1, 'inputTaxReductions', 12480]]) {
    const w = world();
    w.must('vat_configure', { registered: true, method: 'effektiv', timing: 'soll' });
    w.must('vat_code_upsert', { code: 'VSTX', kind: 'input', rateBp: 10_000, formLine: code, label: 'Korrektur Muster' });
    const [tax, other] = sign === 1 ? ['debit', 'credit'] : ['credit', 'debit'];
    w.must('post_entry', { date: '2026-05-20', source: 'manual', lines: [{ account: w.accId('1170'), [tax]: 5000, taxCode: 'VSTX' }, { account: w.accId('1500'), [other]: 5000 }] });
    const booked = w.ret();
    assert.deepEqual(booked.lines.filter((l) => l.code === code).map((l) => l.taxMinor), [sign * 5000], `${code}: control, booked alone`);
    assert.equal(w.add(code, 1000).ok, true, code);

    const r = w.ret();
    const lines = r.lines.filter((l) => l.code === code);
    assert.deepEqual(lines.map((l) => l.taxMinor), [sign * 6000], code);
    assert.deepEqual(lines[0].entryIds, booked.lines.find((l) => l.code === code).entryIds, `${code}: its booking is still behind it`);
    assert.equal(r.payableMinor, payableMinor, code);
    assert.equal(new Set(r.lines.map((l) => l.code)).size, r.lines.length, `${code}: no Ziffer stands twice`);

    assert.equal(inFile(w, element), 6000, code);
    assert.equal(inFile(w, 'payableTax'), payableMinor, code);
    const part = (e) => inFile(w, e) ?? 0;
    assert.equal(
      part('payableTax'),
      8100 - 1620 - part('subsequentInputTaxDeduction') + part('inputTaxCorrections') + part('inputTaxReductions'),
      `${code}: the file foots (eCH-0217 Kap. 6.2.3)`,
    );

    const { drill } = w.must('vat_period_checks', { ...Q2, code });
    assert.deepEqual([drill.sum.taxMinor, drill.entered], [sign * 5000, { baseMinor: 0, taxMinor: sign * 1000 }], code);
    assert.equal(w.must('vat_bookings_export', { ...Q2, code }).sums.find((s) => s.code === code).taxMinor, sign * 6000, code);
  }
});

test('US-A07.17: several figures entered into one Ziffer stand in the file as one sum, under both methods', () => {
  const w = world();
  for (const n of [3000, 1000, -500]) assert.equal(w.add('415', n).ok, true);
  assert.equal(inFile(w, 'inputTaxCorrections'), 3500);
  const s = world({ method: 'saldo' });
  for (const n of [3000, 1000]) assert.equal(s.add('415', n).ok, true);
  assert.equal(s.ret().lines.filter((l) => l.code === '415').length, 1);
  // 1081.00 at 6.2 % = 67.02, and the correction raises what is owed.
  assert.equal(inFile(s, 'payableTax'), 6702 + 4000);
});

test('US-A07.17: a return where booked and entered do not meet keeps its lines in their order, so its hash stands', () => {
  const w = world();
  w.must('vat_configure', { registered: true, method: 'effektiv', timing: 'soll' });
  w.must('vat_code_upsert', { code: 'VSTX', kind: 'input', rateBp: 10_000, formLine: '420', label: 'Kürzung Muster' });
  w.must('post_entry', { date: '2026-05-20', source: 'manual', lines: [{ account: w.accId('1170'), credit: 5000, taxCode: 'VSTX' }, { account: w.accId('1500'), debit: 5000 }] });
  assert.equal(w.add('410', 1000).ok, true);
  assert.deepEqual(w.ret().lines.map((l) => l.code).filter((c) => c.startsWith('4')), ['400', '420', '410']);
});

test('US-A07.17: the file adds two lines of one Ziffer by itself, also where the return handed it two (critic, file repair)', () => {
  const w = world();
  assert.equal(w.add('415', 1000).ok, true);
  assert.equal(w.add('280', 300, 'Wert des Bodens').ok, true);
  const r = w.ret();
  const own = (code) => r.lines.find((l) => l.code === code);
  // 280 is off the turnover: the second 100.00 on it is matched by 100.00 more on 200.
  const lines = r.lines.map((l) => (l.code === '200' ? { ...l, baseMinor: l.baseMinor + 10_000 } : l));
  const twice = { ...r, lines: [...lines, { ...own('415'), taxMinor: -5000 }, { ...own('280'), baseMinor: 10_000 }], payableMinor: r.payableMinor + 5000 };
  const f = mapReturnToEch0217(twice, { uid: 'CHE116281271', organisationName: 'Ziffer GmbH', generationTime: '2026-07-01T00:00:00Z' });
  assert.equal(f.ok, true, JSON.stringify(f));
  assert.match(f.xml, /inputTaxCorrections>60\.00</);
  assert.match(f.xml, /amountVariousDeduction>103\.00</);
});
