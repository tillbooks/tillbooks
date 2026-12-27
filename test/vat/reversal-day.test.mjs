/**
 * A07 §3.1b, the day a reversal reports on (`src/core/vat/reversalDay.ts`): across a change of the statutory rates an
 * undated line stands on the Ziffer of the booking it undoes; between two methods nothing moves until a person says so.
 * The case numbers are those of the design. All amounts invented, every figure through the public verbs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { reversedDayFor } from '../../dist/core/vat/reversalDay.js';

let companies = 0;
function book(vat, shared) {
  const clock = fixedClock('2026-10-14T00:00:00.000Z');
  const deps = shared ?? { store: new SqliteStore({ clock }), clock, ids: sequenceIdGen(), actor: 'studio' };
  const { workspaceId } = getAction('create_workspace').run(deps, { name: 'Wechsel AG', idempotencyKey: `ws${(companies += 1)}` });
  let n = 0;
  const call = (name, input) => {
    const r = getAction(name).run(deps, { workspaceId, idempotencyKey: `k${(n += 1)}`, ...input });
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  call('vat_configure', { timing: 'soll', registered: true, ...vat });
  const acc = (number) => deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number).id;
  const sale = (date, net, rateBp, supplyDate) =>
    call('post_entry', {
      source: 'manual', date,
      lines: [
        { account: acc('1100'), debit: net + (net * rateBp) / 10000 },
        { account: acc('3200'), credit: net, taxCode: 'UST81', ...(supplyDate ? { supplyDate } : {}) },
        { account: acc('2200'), credit: (net * rateBp) / 10000 },
      ],
    }).entryId;
  const undo = (entryId, date, idempotencyKey) => call('reverse_entry', { entryId, date, ...(idempotencyKey ? { idempotencyKey } : {}) }).reversalId;
  const day = (entryId) => deps.store.db.prepare('SELECT reversed_day AS d FROM journal_entry WHERE id = ?').get(entryId).d;
  const back = (periodStart, periodEnd) => {
    const r = call('vat_return', { periodStart, periodEnd });
    assert.equal(r.reconciled, true, JSON.stringify(r.reconciliation));
    // Rows that carry something, without the sums of the form.
    return { due: r.totalTaxDueMinor, rows: Object.fromEntries(r.lines.filter((l) => l.rateBp !== null).map((l) => [l.code, [l.baseMinor, l.taxMinor, l.rateBp]])) };
  };
  return { deps, workspaceId, call, acc, sale, undo, day, back };
}

const SALDO = { method: 'saldo', timing: 'soll', registered: true, saldoRates: [{ rateBp: 620 }] };
const EFFEKTIV = { method: 'effektiv', timing: 'soll', registered: true };

/** The same facts, the methods recorded before the reversal or after it: `undo` runs before the step of that number. */
function inEveryOrder(steps, run) {
  return steps.map((_, i) => i).concat(steps.length).map((at) => run((undo, b) => steps.forEach((step, i) => {
    if (i === at) undo();
    b.call('vat_configure', step);
    if (i === steps.length - 1 && at === steps.length) undo();
  })));
}

const Q1 = ['2024-01-01', '2024-03-31'];

test('1, 2: a sale of the old rate goes back on its own Ziffer, and so does every reversal of a reversal', () => {
  const b = book(EFFEKTIV);
  const s = b.sale('2023-12-20', 100000, 770);
  const r1 = b.undo(s, '2024-02-01', 'once');
  b.sale('2024-02-15', 1000000, 810);
  assert.deepEqual(b.back(...Q1), { due: 73300, rows: { 302: [-100000, -7700, 770], 303: [1000000, 81000, 810] } });
  const r2 = b.undo(r1, '2024-05-01');
  assert.deepEqual(b.back('2024-04-01', '2024-06-30'), { due: 7700, rows: { 302: [100000, 7700, 770] } });
  const r3 = b.undo(r2, '2024-08-01');
  assert.deepEqual(b.back('2024-07-01', '2024-09-30'), { due: -7700, rows: { 302: [-100000, -7700, 770] } });
  assert.deepEqual([s, r1, r2, r3].map(b.day), [null, '2023-12-20', '2023-12-20', '2023-12-20']);
  // 14: the same key is the same reversal.
  assert.equal(b.undo(s, '2024-02-01', 'once'), r1);
  assert.equal(b.deps.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n, 5);
  assert.deepEqual([b.call('get_entry', { entryId: r1 }).entry.reversedDay, 'reversedDay' in b.call('get_entry', { entryId: s }).entry], ['2023-12-20', false]);
});

test('3, 4, 5: undone inside the old rate first; dated before its booking; and nothing to say within one rate', () => {
  const b = book(EFFEKTIV);
  const r = b.undo(b.sale('2023-12-20', 100000, 770), '2023-12-28');
  assert.equal(b.day(r), null);
  assert.equal(b.day(b.undo(r, '2024-02-01')), '2023-12-28');
  assert.deepEqual(b.back(...Q1), { due: 7700, rows: { 302: [100000, 7700, 770] } });
  const c = book(EFFEKTIV);
  // The Journal refuses a day before the entry unless the company allows it (`ledger.reverse_before_entry`).
  c.call('settings_set', { key: 'ledger.reverse_before_entry', value: 'allow' });
  c.undo(c.sale('2024-01-10', 100000, 810), '2023-12-30');
  assert.deepEqual(c.back('2023-10-01', '2023-12-31').rows, { 303: [-100000, -8100, 810] });
  assert.equal(c.day(c.undo(c.sale('2024-01-15', 100000, 810), '2026-02-01')), null);
});

test('6: after a change from Saldo to effektiv no Ziffer of the old method reaches the return, in whatever order it was recorded', () => {
  for (const rates of [[{ rateBp: 620 }], [{ rateBp: 620 }, { rateBp: 130 }]]) {
    const steps = [{ ...SALDO, saldoRates: rates, methodCorrection: { reason: 'Saldo von Anfang an' } }, { ...EFFEKTIV, methodChange: { validFrom: '2024-01-01' } }];
    for (const q of inEveryOrder(steps, (play) => {
      const b = book({ method: 'effektiv' });
      const s = b.sale('2023-12-20', 100000, 770);
      b.sale('2024-02-15', 1000000, 810);
      play(() => b.undo(s, '2024-02-01'), b);
      return b.back('2024-01-01', '2024-03-31');
    })) assert.deepEqual(q, { due: 73300, rows: { 303: [900000, 73300, 810] } });
  }
});

test('7: after a change from effektiv to Saldo a reversal of an old sale never shuts the period, in whatever order it was recorded', () => {
  for (const year of [2025, 2026]) {
    const dues = inEveryOrder([{ ...SALDO, methodChange: { validFrom: `${year}-01-01` } }], (play) => {
      const b = book({ method: 'effektiv' });
      const s = b.sale('2023-12-20', 100000, 770);
      b.sale(`${year}-02-15`, 1000000, 810);
      let r;
      play(() => { r = b.undo(s, `${year}-01-20`); }, b);
      const first = b.call('vat_return', { periodStart: `${year}-01-01`, periodEnd: `${year}-06-30` }).totalTaxDueMinor;
      // And undone again: the day travels on, the period stays open.
      b.undo(r, `${year}-03-01`);
      return [first, b.call('vat_return', { periodStart: `${year}-01-01`, periodEnd: `${year}-06-30` }).totalTaxDueMinor];
    });
    // 6.2 % of 1'081'000 less 107'700, then of all of it.
    assert.deepEqual(dues, [[60345, 67022], [60345, 67022]]);
  }
});

test('8: under the Saldosteuersatz on both days a reversal of an old sale never shuts the period', () => {
  const b = book({ method: 'saldo', saldoRates: [{ rateBp: 620 }], saldoGrant: { validFrom: '2023-01-01' } });
  b.undo(b.sale('2023-12-20', 100000, 770), '2025-02-01');
  b.sale('2025-02-15', 1000000, 810);
  assert.equal(b.call('vat_return', { periodStart: '2025-01-01', periodEnd: '2025-06-30' }).totalTaxDueMinor, 60345);
});

test('8a: a stated Leistungsdatum is never set aside: a Saldo return still refuses the turnover of another rate era', () => {
  const b = book({ method: 'saldo', saldoRates: [{ rateBp: 620 }], saldoGrant: { validFrom: '2023-01-01' } });
  // Stated as the very day of the booking: stated all the same.
  b.undo(b.sale('2023-12-20', 100000, 770, '2023-12-20'), '2025-02-01');
  const r = getAction('vat_return').run(b.deps, { workspaceId: b.workspaceId, periodStart: '2025-01-01', periodEnd: '2025-06-30' });
  assert.equal(r.error, 'saldo_turnover_spans_rate_eras');
});

test('9: a dated and an undated line on one account keep their own days', () => {
  const b = book(EFFEKTIV);
  const mixed = b.call('post_entry', {
    source: 'manual', date: '2023-12-20',
    lines: [
      { account: b.acc('1100'), debit: 215800 },
      { account: b.acc('3200'), credit: 100000, taxCode: 'UST81' },
      { account: b.acc('3200'), credit: 100000, taxCode: 'UST81', supplyDate: '2024-01-05' },
      { account: b.acc('2200'), credit: 15800 },
    ],
  }).entryId;
  b.undo(mixed, '2024-02-01');
  assert.deepEqual(b.back(...Q1).rows, { 302: [-100000, -7700, 770], 303: [-100000, -8100, 810] });
});

test('10, 11, 15: a reversal from before the column reports as it did, and so does the one that undoes it', () => {
  const b = book(EFFEKTIV);
  const r = b.undo(b.sale('2023-12-20', 100000, 770), '2024-02-01');
  // What the build before wrote: no day.
  const immutable = b.deps.store.db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'journal_entry' AND sql LIKE '%BEFORE UPDATE%'").all();
  for (const t of immutable) b.deps.store.db.exec(`DROP TRIGGER ${t.name}`);
  b.deps.store.db.prepare('UPDATE journal_entry SET reversed_day = NULL').run();
  for (const t of immutable) b.deps.store.db.exec(t.sql);
  assert.deepEqual(b.back(...Q1).rows, { 303: [-100000, -7700, 810] });
  assert.equal(b.day(b.undo(r, '2024-05-01')), null);
  assert.deepEqual(b.back('2024-04-01', '2024-06-30').rows, { 303: [100000, 7700, 810] });
});

test('12: Bezugsteuer and Vorsteuer follow the same rule, the Bezugsteuer under the Saldosteuersatz too', () => {
  const buy = (b, date) => {
    const code = (kind) => b.deps.store.db.prepare('SELECT code FROM tax_code WHERE workspace_id = ? AND kind = ? AND rate_bp IN (0, 810) ORDER BY rate_bp DESC').get(b.workspaceId, kind).code;
    return b.call('compose_entry', { mode: 'expand', date, lines: [{ account: b.acc('6500'), side: 'debit', amount: 100000, gross: false, taxCode: code('reverse_charge') }, { account: b.acc('1020'), side: 'credit', amount: 100000, gross: false }] });
  };
  for (const vat of [EFFEKTIV, { ...SALDO, saldoGrant: { validFrom: '2023-01-01' } }]) {
    const b = book(vat);
    const plan = buy(b, '2023-12-20');
    const bought = b.call('post_entry', { source: 'manual', date: '2023-12-20', lines: plan.lines }).entryId;
    const half = vat.method === 'saldo';
    b.undo(bought, '2025-02-01');
    const lines = b.call('vat_return', { periodStart: '2025-01-01', periodEnd: half ? '2025-06-30' : '2025-03-31' }).lines;
    const at = (code) => lines.find((l) => l.code === code);
    assert.deepEqual([at('382')?.baseMinor, at('382')?.taxMinor, at('382')?.rateBp, at('383')?.baseMinor ?? 0], [-100000, -7700, 770, 0], vat.method);
  }
});

test('14, 16, 17: nobody passes the day in; the target is read inside the company; a copy does not carry it', () => {
  const b = book(EFFEKTIV);
  const s = b.sale('2024-02-01', 100000, 810);
  const got = getAction('reverse_entry').run(b.deps, { workspaceId: b.workspaceId, entryId: s, date: '2024-03-01', reversedDay: '2023-12-20', idempotencyKey: 'x' });
  if (got.ok) assert.equal(b.day(got.reversalId), null);
  const other = book(EFFEKTIV, b.deps);
  const old = b.sale('2023-12-20', 100000, 770);
  assert.equal(getAction('reverse_entry').run(b.deps, { workspaceId: other.workspaceId, entryId: old, date: '2024-02-01', idempotencyKey: 'y' }).ok, false);
});

test('the review reads the rate that was charged; the journal file names the day only where there is one', () => {
  const b = book(EFFEKTIV);
  const file = (period) => Buffer.from(b.call('export_journal', { period, format: 'csv' }).artifact.base64, 'base64').toString();
  const r = b.undo(b.sale('2023-12-20', 100000, 770), '2024-02-01');
  const row = b.call('review_checks', { period: '2024-02' }).entries.find((e) => e.entryId === r);
  assert.deepEqual(row.taxCodes.map((c) => c.rateBp), [770]);
  assert.ok(!file('2023-12').includes('reversed_day'));
  const [head, ...rest] = file('2024-02').trimEnd().split('\n');
  assert.ok(head.endsWith(',reversed_day'));
  for (const l of rest) assert.equal(l.split(',').length, head.split(',').length);
});

// --- Between two methods: named, stated, taken back -------------------------------------------------------------------

/** Effektiv in 2023, the Saldosteuersatz from 2025; a sale with a stated Leistungsdatum of 2023, reversed in 2025. */
const shut = (shared) => {
  const b = book(EFFEKTIV, shared);
  const r = b.undo(b.sale('2023-12-20', 100000, 770, '2023-12-20'), '2025-02-01');
  b.sale('2025-02-15', 1000000, 810);
  b.call('vat_configure', { ...SALDO, methodChange: { validFrom: '2025-01-01' } });
  const run = (verb, input) => getAction(verb).run(b.deps, { workspaceId: b.workspaceId, ...input });
  const half = () => run('vat_return', { periodStart: '2025-01-01', periodEnd: '2025-06-30' });
  const found = () => run('vat_period_checks', { periodStart: '2025-01-01', periodEnd: '2025-06-30' });
  let n = 0;
  const state = (input) => run('state_reversal_method', { entryId: r, idempotencyKey: `st${(n += 1)}`, ...input });
  return { ...b, r, run, half, found, state };
};

test('18: a Saldo half-year the reversal shuts is named with its entry, opens on a statement, and shuts again when it is taken back', () => {
  const b = shut();
  const refused = b.half();
  assert.equal(refused.error, 'saldo_turnover_spans_rate_eras');
  assert.deepEqual(refused.reversals.map(({ entryId, date, supplyDay, supplyMethod, method, sales, purchases, supplyDayComputable, statement }) => ({ entryId, date, supplyDay, supplyMethod, method, sales, purchases, supplyDayComputable, statement })), [
    { entryId: b.r, date: '2025-02-01', supplyDay: '2023-12-20', supplyMethod: 'effektiv', method: 'saldo', sales: { baseMinor: -100000, taxMinor: -7700 }, purchases: null, supplyDayComputable: false, statement: null },
  ]);
  assert.equal(b.state({ answer: 'supply_day' }).error, 'supply_day_not_computable', 'the form has no place for the day of the Leistung');
  const said = b.state({ answer: 'reversal_day', reason: 'Mit dem Treuhänder geklärt' });
  assert.deepEqual([said.statement.answer, said.statement.reason], ['reversal_day', 'Mit dem Treuhänder geklärt']);
  // 6.2 % of 1'081'000 less 107'700.
  assert.equal(b.half().totalTaxDueMinor, 60345);
  assert.equal(b.found().reversalMethods[0].statement.answer, 'reversal_day');
  assert.equal(b.state({ withdraw: true }).statement, null);
  assert.equal(b.half().error, 'saldo_turnover_spans_rate_eras');
  assert.equal(b.state({ withdraw: true }).error, 'no_statement');
  assert.throws(() => b.deps.store.db.prepare("UPDATE vat_reversal_statement SET answer = 'supply_day'").run(), /append_only/);
  assert.throws(() => b.deps.store.db.prepare('DELETE FROM vat_reversal_statement').run(), /append_only/);
});

test('18: on an effektive return the statement picks 302 or 303, and without one nothing moves', () => {
  const b = book(EFFEKTIV);
  b.call('vat_configure', { ...SALDO, saldoGrant: { validFrom: '2023-01-01' } });
  const r = b.undo(b.sale('2023-12-20', 100000, 770), '2024-02-01');
  b.call('vat_configure', { ...EFFEKTIV, methodChange: { validFrom: '2024-01-01' } });
  const rows = () => b.back(...Q1).rows;
  const before = rows();
  assert.deepEqual(before, { 303: [-100000, -7700, 810] });
  assert.equal(b.call('vat_period_checks', { periodStart: Q1[0], periodEnd: Q1[1] }).reversalMethods.length, 1);
  b.call('state_reversal_method', { entryId: r, answer: 'supply_day' });
  assert.deepEqual(rows(), { 302: [-100000, -7700, 770] });
  b.call('state_reversal_method', { entryId: r, answer: 'reversal_day' });
  assert.deepEqual(rows(), before);
});

test('18, 19: one key one effect; another company, an ordinary entry and a filed period are refused', () => {
  const b = shut();
  const rows = () => b.deps.store.db.prepare('SELECT COUNT(*) AS n FROM vat_reversal_statement').get().n;
  const once = { answer: 'reversal_day', idempotencyKey: 'one' };
  assert.deepEqual(b.state(once), b.state(once));
  assert.equal(rows(), 1);
  assert.equal(b.state({ ...once, answer: 'supply_day' }).error, 'idempotency_key_conflict');
  const other = shut(b.deps);
  assert.equal(other.state({ entryId: b.r, answer: 'reversal_day' }).error, 'not_found');
  assert.equal(other.half().error, 'saldo_turnover_spans_rate_eras', 'the statement of one company says nothing in the other');
  assert.equal(b.state({ entryId: b.sale('2025-03-01', 5000, 810), answer: 'reversal_day' }).error, 'nothing_to_state');
  assert.equal(b.state({}).error, 'invalid_input');
  assert.equal(b.state({ answer: 'reversal_day', withdraw: true }).error, 'invalid_input');
  const due = b.half().totalTaxDueMinor;
  b.call('vat_mark_filed', { period: '2025-H1' });
  const n = rows();
  assert.equal(b.state({ answer: 'supply_day' }).error, 'period_filed');
  assert.equal(b.state({ withdraw: true }).error, 'period_filed');
  assert.deepEqual([rows(), b.half().totalTaxDueMinor], [n, due]);
});

test('one set of rates: a dated sale between two methods is named too, and an answer brings it onto a Ziffer of the return', () => {
  for (const [rates, unanswered] of [
    // One Saldo rate: its own Ziffer on an effektive return. Two: no Ziffer at all.
    [[{ rateBp: 620 }], { reconciled: true, due: 72900, codes: ['303', '323'] }],
    [[{ rateBp: 620 }, { rateBp: 130 }], { reconciled: false, due: 81000, codes: ['303'] }],
  ]) {
    const b = book({ ...SALDO, saldoRates: rates, saldoGrant: { validFrom: '2024-01-01' } });
    const s = b.sale('2024-12-20', 100000, 810, '2024-12-20');
    b.call('vat_configure', { ...EFFEKTIV, methodChange: { validFrom: '2025-01-01' } });
    const r = b.undo(s, '2025-02-01');
    b.sale('2025-02-15', 1000000, 810);
    const q = ['2025-01-01', '2025-03-31'];
    const open = b.call('vat_return', { periodStart: q[0], periodEnd: q[1] });
    assert.deepEqual({ reconciled: open.reconciled, due: open.totalTaxDueMinor, codes: open.lines.filter((l) => l.rateBp !== null && l.taxMinor !== 0).map((l) => l.code) }, unanswered);
    const named = b.call('vat_period_checks', { periodStart: q[0], periodEnd: q[1] }).reversalMethods;
    assert.deepEqual(named.map((f) => [f.entryId, f.supplyDay, f.supplyDayComputable]), [[r, '2024-12-20', true]]);
    for (const answer of ['supply_day', 'reversal_day']) {
      b.call('state_reversal_method', { entryId: r, answer });
      assert.deepEqual(b.back(...q), { due: 72900, rows: { 303: [900000, 72900, 810] } }, answer);
    }
  }
});

test('a Saldo return up to 2024 takes no supply_day it cannot compute; one stated before a later change of method counts for nothing', () => {
  const b = book({ method: 'effektiv' });
  const r = b.undo(b.sale('2023-12-20', 100000, 770), '2024-02-01');
  const state = (answer) => getAction('state_reversal_method').run(b.deps, { workspaceId: b.workspaceId, entryId: r, answer, idempotencyKey: `s-${answer}` });
  assert.equal(state('supply_day').error, 'nothing_to_state');
  b.call('vat_configure', { ...SALDO, methodChange: { validFrom: '2024-01-01' } });
  assert.equal(state('supply_day').error, 'supply_day_not_computable');
  // The one taken back in 2025 too: there the day of the Leistung would shut the half-year.
  const late = b.undo(b.sale('2023-12-21', 100000, 770), '2025-02-01');
  const half = () => [2024, 2025].map((y) => b.call('vat_return', { periodStart: `${y}-01-01`, periodEnd: `${y}-06-30` }).totalTaxDueMinor);
  const before = half();
  // The row an effektive return took, before the change of method was entered.
  const old = b.deps.store.db.prepare("INSERT INTO vat_reversal_statement (id, workspace_id, entry_id, answer, reason, idempotency_key, actor, recorded_at) VALUES (?, ?, ?, 'supply_day', NULL, ?, 'studio', '2026-01-01T00:00:00.000Z')");
  for (const [id, entry] of [['old', r], ['old2', late]]) old.run(id, b.workspaceId, entry, id);
  assert.deepEqual(half(), before);
  assert.equal(b.call('vat_period_checks', { periodStart: '2024-01-01', periodEnd: '2024-06-30' }).reversalMethods[0].statement, null);
  assert.equal(state('reversal_day').ok, true);
});

test('named only where the day moves a figure, sales and purchases apart, and by the oldest day the entry takes back', () => {
  const b = book({ ...SALDO, saldoGrant: { validFrom: '2023-01-01' } });
  b.call('vat_configure', { ...EFFEKTIV, methodChange: { validFrom: '2024-01-01' } });
  const kind = (k, rate) => b.deps.store.db.prepare('SELECT code FROM tax_code WHERE workspace_id = ? AND kind = ? AND rate_bp = ? ORDER BY code').get(b.workspaceId, k, rate).code;
  const entry = (lines) => b.undo(b.call('post_entry', { source: 'manual', date: '2023-12-28', lines }).entryId, '2024-02-01');
  entry([{ account: b.acc('1020'), debit: 50000 }, { account: b.acc('3200'), credit: 50000, taxCode: kind('exempt', 0), supplyDate: '2023-12-20' }]);
  const mixed = entry([
    { account: b.acc('1100'), debit: 215400 },
    { account: b.acc('3200'), credit: 100000, taxCode: 'UST81', supplyDate: '2023-12-20' },
    { account: b.acc('3200'), credit: 100000, taxCode: 'UST81', supplyDate: '2023-11-05' },
    { account: b.acc('2200'), credit: 15400 },
  ]);
  const found = b.call('vat_period_checks', { periodStart: Q1[0], periodEnd: Q1[1] }).reversalMethods;
  assert.deepEqual(found.map((f) => [f.entryId, f.supplyDay, f.sales, f.purchases]), [[mixed, '2023-11-05', { baseMinor: -200000, taxMinor: -15400 }, null]]);
  const n = () => b.deps.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE entity_kind = 'vat_reversal_statement' AND entity_id = ?").get(mixed).n;
  b.call('state_reversal_method', { entryId: mixed, answer: 'reversal_day' });
  assert.equal(n(), 1);
});

test('the day is read inside the company', () => {
  const b = book(EFFEKTIV);
  const other = book(EFFEKTIV, b.deps);
  const old = b.sale('2023-12-20', 100000, 770);
  const at = (workspaceId) => reversedDayFor({ store: b.deps.store, workspaceId }, old, '2024-02-01');
  assert.deepEqual([at(b.workspaceId), at(other.workspaceId)], ['2023-12-20', null]);
});

test('a payer in the text of the booking never reaches a seat that may not see payers: not named, not replayed after an approval', () => {
  const b = shut();
  const text = 'Kauf - Lena Beispiel';
  const s = b.call('post_entry', {
    source: 'manual', date: '2023-12-20', description: text,
    lines: [
      { account: b.acc('1100'), debit: 107700 },
      { account: b.acc('3200'), credit: 100000, taxCode: 'UST81', supplyDate: '2023-12-20' },
      { account: b.acc('2200'), credit: 7700 },
    ],
  }).entryId;
  const r = b.undo(s, '2025-02-02');
  const agent = (verb, input) => handleRest(verb, { workspaceId: b.workspaceId, ...input }, { ...b.deps, actor: 'agent' }).body;
  const ask = { entryId: r, answer: 'reversal_day', idempotencyKey: 'K9' };
  const drafted = agent('state_reversal_method', ask);
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  assert.equal(b.call('approve_drafted_action', { actionId: drafted.actionId ?? drafted.action?.id }).ok, true);
  const again = agent('state_reversal_method', ask);
  assert.ok(!JSON.stringify(again).includes('Lena'), JSON.stringify(again));
  assert.ok(!JSON.stringify(b.deps.store.db.prepare('SELECT * FROM agent_action').all().map((a) => a.result_json)).includes('Lena'));
});

test('a refused Saldo half-year names only the reversals that shut it, and none that was answered', () => {
  const b = book(EFFEKTIV);
  // Taken back in 2025 too, but of the rate era of 2025: it does not shut anything.
  b.undo(b.sale('2024-12-19', 100000, 810, '2024-12-19'), '2025-02-01');
  const old = b.undo(b.sale('2023-12-20', 100000, 770, '2023-12-20'), '2025-02-02');
  b.sale('2025-03-01', 100000, 770, '2023-12-21');
  b.call('vat_configure', { ...SALDO, methodChange: { validFrom: '2025-01-01' } });
  const half = () => getAction('vat_return').run(b.deps, { workspaceId: b.workspaceId, periodStart: '2025-01-01', periodEnd: '2025-06-30' });
  assert.deepEqual(half().reversals.map((r) => r.entryId), [old]);
  b.call('state_reversal_method', { entryId: old, answer: 'reversal_day' });
  // The sale of March still shuts it, and no answer for a reversal can open it.
  assert.deepEqual([half().error, half().reversals], ['saldo_turnover_spans_rate_eras', undefined]);
});

test('named in francs, without the text for a seat that may not see payers, and open in a month closed for another reason', () => {
  const b = book({ ...SALDO, saldoGrant: { validFrom: '2023-01-01' } });
  const s = b.call('post_entry', {
    source: 'manual', date: '2023-12-20', currency: 'EUR', fxRate: '0.5', description: 'Kauf - Lena Beispiel',
    lines: [
      { account: b.acc('1100'), debit: 107700 },
      { account: b.acc('3200'), credit: 100000, taxCode: 'UST81' },
      { account: b.acc('2200'), credit: 7700 },
    ],
  }).entryId;
  const r = b.undo(s, '2024-02-01');
  b.call('vat_configure', { ...EFFEKTIV, methodChange: { validFrom: '2024-01-01' } });
  // The text of a booking a settlement import made is the producer's, and can name the payer.
  b.deps.store.db
    .prepare("INSERT INTO settlement_event (id, workspace_id, source_system, source_processor, event_id, kind, day, currency, amount_minor, net_minor, vat_minor, entry_id, created_by, created_at) VALUES ('ev', ?, 'Musterplattform', 'Beispielzahl', 'e1', 'sale', '2023-12-20', 'CHF', 53850, 50000, 3850, ?, 'studio', '2026-01-01T00:00:00.000Z')")
    .run(b.workspaceId, s);
  const seen = (actor) => handleRest('vat_period_checks', { workspaceId: b.workspaceId, periodStart: Q1[0], periodEnd: Q1[1] }, { ...b.deps, actor }).body.reversalMethods[0];
  assert.deepEqual(seen('studio').sales, { baseMinor: -50000, taxMinor: -3850 });
  assert.ok(seen('studio').description.includes('Lena'));
  assert.ok(!JSON.stringify(seen('agent')).includes('Lena'));
  b.deps.store.db.prepare("INSERT INTO period_lock (workspace_id, period, kind, locked_at, locked_by, reason) VALUES (?, '2024-02', 'hard', '2026-01-01T00:00:00.000Z', 'studio', 'closed')").run(b.workspaceId);
  b.call('state_reversal_method', { entryId: r, answer: 'reversal_day' });
});
