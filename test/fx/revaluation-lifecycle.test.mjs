/**
 * D330 (A22 §4a.2 to §4a.6): what a person decides per account, what a run books once, how it is taken back, and what
 * the closing says while an account waits for an answer. Every figure is invented.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { handleRest } from '../../dist/api/rest.js';
import { registerAccessGate } from '../../dist/core/access/accessGate.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { c, DAY, eurBook, leftOut, lines, named } from '../support/fx-year-end.mjs';

const fxStep = (b, period = '2026-12') => b.must('closing_get', { period }).steps.find((s) => s.stepId === 'fx');
const checklistLine = (b) => b.must('month_end_checklist', { period: '2026-12' }).items.find((i) => i.kind === 'fx_revaluation');

/** EUR 1'000 on the bank at 0.96, and CHF 50 booked onto it by hand: nobody can say how many euros that is. */
function unknownBank(options) {
  const b = eurBook(options);
  b.rate('0.9000', DAY);
  b.post('2026-03-01', '1025', '2800', 1000, { currency: 'EUR', fxRate: '0.9600' });
  b.post('2026-04-01', '1025', '1000', 50);
  return b;
}

// --- the setting on the account ----------------------------------------------------------------------

test('an account nobody can be sure of is named, `always` values what is on file, `never` leaves it out', () => {
  const b = unknownBank();
  let view = b.reval();
  assert.deepEqual([lines(view), named(view)], [[], ['1025 EUR foreign_balance_unknown']]);
  assert.equal(view.unvaluedPositions[0].unknownChfMinor, c(50));
  assert.equal(view.openCount, 1);

  b.mode('1025', 'always');
  view = b.reval();
  // EUR 1'000: 960 to 900. The CHF 50 stay as they are and are named.
  assert.deepEqual([lines(view), named(view)], [['1025 EUR 100000 96000 90000'], []]);
  assert.equal(view.positions[0].unknownChfMinor, c(50));

  b.mode('1025', 'never');
  view = b.reval();
  assert.deepEqual([lines(view), named(view), leftOut(view), view.openCount], [[], [], ['1025 account_setting'], 0]);

  b.mode('1025', 'auto');
  b.mode('1025', 'auto');
  assert.deepEqual(named(b.reval()), ['1025 EUR foreign_balance_unknown']);
  assert.deepEqual(
    b.db.prepare("SELECT action FROM audit_log WHERE workspace_id = ? AND entity_kind = 'account' ORDER BY rowid").all(b.workspaceId).map((r) => r.action),
    ['fx_revaluation_always', 'fx_revaluation_never', 'fx_revaluation_auto'],
  );
  assert.equal(b.must('list_accounts').accounts.find((a) => a.number === '1025').fxRevaluation, undefined);
});

test('`always` reaches an account the rules leave out, and 1100 whose items do not match', () => {
  const b = eurBook();
  b.rate('0.9000', DAY);
  b.post('2026-03-01', '1060', '1000', 2000, { currency: 'EUR', fxRate: '0.9600' });
  b.mode('1000', 'never');
  b.mode('1060', 'always');
  b.bill('2026-03-01', 1000, '0.9600');
  b.post('2026-04-01', '2000', '1000', 100);
  assert.deepEqual(named(b.reval()), ['2000 EUR items_do_not_match']);
  b.mode('2000', 'always');
  assert.deepEqual(lines(b.reval()), ['1060 EUR 200000 192000 180000', '2000 EUR -100000 -96000 -90000']);
  b.mode('2000', 'never');
  assert.deepEqual(leftOut(b.reval()), ['1000 account_setting', '2000 account_setting']);
});

test('the setting is refused where nothing can be valued, and the REST twin answers the same', () => {
  const b = eurBook();
  for (const number of ['1170', '1171', '2200', '2201', '6500', '3200']) {
    const res = b.call('update_account', { accountId: b.acc(number), fxRevaluation: 'always' });
    assert.equal(res.error, 'invalid_input', number);
    assert.equal(res.field, 'fxRevaluation', number);
  }
  assert.equal(b.call('update_account', { accountId: b.acc('1025'), fxRevaluation: 'sometimes' }).error, 'invalid_input');
  const rest = handleRest('update_account', { workspaceId: b.workspaceId, accountId: b.acc('1025'), fxRevaluation: 'never' }, b.deps);
  assert.equal(rest.body.ok, true, JSON.stringify(rest));
  assert.equal(b.must('list_accounts').accounts.find((a) => a.number === '1025').fxRevaluation, 'never');
});

test('an advance taken in EUR is named while its rate is fixed, and valued when the setting says so', () => {
  const b = eurBook();
  b.rate('0.9000', DAY);
  b.must('create_account', { number: '2030', name: 'Erhaltene Anzahlungen', type: 'liability' });
  b.post('2026-03-01', '1025', '2030', 1000, { currency: 'EUR', fxRate: '0.9600' });
  assert.deepEqual(named(b.reval()), ['2030 EUR advance_rate_fixed']);
  b.must('settings_set', { key: 'bank.anzahlung_fx_mode', value: 'foreign', reason: 'Test' });
  assert.deepEqual(lines(b.reval()), ['1025 EUR 100000 96000 90000', '2030 EUR -100000 -96000 -90000']);
});

test('a CHF bank that pays EUR bills holds no euros', () => {
  const b = eurBook();
  b.must('create_bank_account', { name: 'CHF-Konto', iban: 'CH9300762011623852957', currency: 'CHF', ledgerAccountId: b.acc('1020') });
  const id = b.bill('2026-03-01', 1000, '0.9600');
  b.payOut('2026-04-01', 1000, [{ vendorBillId: id, amountMinor: c(1000) }], { bankAccountId: b.acc('1020'), fxRate: '0.9500' });
  const view = b.reval();
  assert.equal(view.openCount, 0, JSON.stringify(view));
});

// --- one run --------------------------------------------------------------------------------------------

test('a second run books nothing, a run of a residual only can be reversed and booked again', () => {
  const b = eurBook();
  b.post('2026-03-01', '1025', '2800', 1000, { currency: 'EUR', fxRate: '0.9600' });
  b.post('2026-10-01', '1000', '1025', 1000, { currency: 'EUR', fxRate: '0.9000' });
  b.mode('1000', 'never');
  const input = { periodEnd: DAY, idempotencyKey: 'einmal' };
  const run = b.must('post_fx_revaluation', input);
  const stood = b.journal();
  assert.deepEqual(b.must('post_fx_revaluation', input), run, 'the same key answers the same');
  assert.equal(b.call('post_fx_revaluation', { periodEnd: DAY }).error, 'already_posted');
  assert.equal(b.journal(), stood);
  assert.equal(b.call('reverse_entry', { entryId: run.residualEntryId, date: DAY }).ok, false, 'the run owns its entry');

  const undone = b.must('fx_revaluation_reverse', { runId: run.runId, idempotencyKey: 'zuback' });
  assert.equal(undone.stornoEntryId, null);
  assert.equal(b.net('1025', DAY), c(60));
  assert.equal(b.net('6949'), 0);
  assert.deepEqual(b.must('fx_revaluation_reverse', { runId: run.runId, idempotencyKey: 'zuback' }), undone);
  assert.equal(b.call('fx_revaluation_reverse', { runId: run.runId }).error, 'already_reversed');

  const again = b.book();
  assert.notEqual(again.runId, run.runId);
  assert.equal(b.net('1025'), 0);
  assert.equal(b.net('6949'), c(60));
  assert.ok(b.journal().startsWith(stood.slice(0, -1)), 'nothing that stood was changed');
});

test('a residual is refused while a run of a later day stands', () => {
  const b = eurBook();
  b.rate('0.9000', DAY);
  b.post('2026-03-01', '1025', '2800', 1000, { currency: 'EUR', fxRate: '0.9600' });
  b.post('2026-10-01', '1000', '1025', 1000, { currency: 'EUR', fxRate: '0.9000' });
  b.mode('1000', 'never');
  const later = b.book();
  assert.equal(b.call('post_fx_revaluation', { periodEnd: '2026-11-30' }).error, 'later_run_exists');
  b.must('fx_revaluation_reverse', { runId: later.runId });
  assert.equal(b.must('post_fx_revaluation', { periodEnd: '2026-11-30' }).posted, true);
  assert.equal(b.reval().openCount, 0);
});

test('two workspaces in one store see their own euros and their own setting', () => {
  const a = eurBook();
  a.rate('0.9000', DAY);
  a.bill('2026-03-01', 1000, '0.9600');
  const b = eurBook({ beside: a });
  b.rate('0.8000', DAY);
  b.bill('2026-03-01', 77, '0.9600');
  a.mode('2000', 'never');
  assert.deepEqual([lines(a.reval()), lines(b.reval())], [[], ['2000 EUR -7700 -7392 -6160']]);
  const run = b.book();
  assert.equal(a.net('6949'), 0);
  assert.equal(a.call('fx_revaluation_reverse', { runId: run.runId }).error, 'not_found');
  assert.equal(a.call('update_account', { accountId: b.acc('2000'), fxRevaluation: 'never' }).error, 'not_found');
});

test('a filed VAT return is the same before and after, and a closed year takes no revaluation', () => {
  // On `ist` the return itself is refused today; the lock and the pass of the revaluation are the same question.
  for (const vatAccounting of ['soll', 'ist']) {
    const b = eurBook();
    b.must('set_vat_method', { vatMethod: 'effektiv', vatAccounting });
    b.rate('0.9600', '2026-11-10');
    b.rate('0.9000', DAY);
    b.invoice('2026-11-10', 1000);
    b.bill('2026-11-10', 1000, '0.9600');
    b.post('2026-11-10', '1025', '2800', 1000, { currency: 'EUR', fxRate: '0.9600' });
    b.goTo('2027-02-15');
    const vat = () => JSON.stringify(b.call('vat_return', { periodStart: '2026-10-01', periodEnd: DAY }));
    b.must('vat_mark_filed', { period: '2026-Q4' });
    const before = vat();
    const run = b.book();
    assert.equal(run.posted, true, vatAccounting);
    assert.equal(vat(), before, vatAccounting);
    b.must('fx_revaluation_reverse', { runId: run.runId });
    assert.equal(vat(), before, vatAccounting);

    for (const q of ['Q1', 'Q2', 'Q3']) b.must('vat_mark_filed', { period: `2026-${q}` });
    b.must('close_year', { year: '2026' });
    const stood = b.journal();
    assert.equal(b.call('post_fx_revaluation', { periodEnd: DAY }).error, 'period_locked');
    assert.equal(b.journal(), stood);
  }
});

// --- H8: the closing ----------------------------------------------------------------------------------

test('H8: the closing step stays open while an account waits for an answer, before the booking and after it', () => {
  const b = unknownBank();
  const { runId } = b.must('checklist_start', { templateId: 'year_close', period: '2026' });
  const row = (id) => b.must('checklist_get', { runId }).items.find((i) => i.itemId === id);
  assert.deepEqual([fxStep(b).state, fxStep(b).code, fxStep(b).count], ['open', 'not_valued', 1]);
  assert.equal(row('has_fc_positions').choice.optionId, 'yes');
  assert.equal(row('fx_posted').status, 'open');
  assert.equal(checklistLine(b).status, 'attention');
  assert.match(checklistLine(b).note, /1025 \(foreign_balance_unknown\)/);

  // A bill beside it can be valued and booked: the bank still waits.
  b.bill('2026-03-01', 1000, '0.9600');
  b.goTo('2027-02-15');
  assert.equal(fxStep(b).code, 'to_book');
  const run = b.book();
  assert.deepEqual(run.notValued.map((p) => p.accountNumber), ['1025']);
  assert.deepEqual([fxStep(b).state, fxStep(b).code], ['open', 'not_valued']);
  assert.equal(row('fx_posted').status, 'open');
  assert.equal(checklistLine(b).status, 'attention');

  // «Always» is an answer the booked run does not hold: reversed and booked again, it does.
  b.mode('1025', 'always');
  assert.deepEqual([fxStep(b).state, fxStep(b).code], ['open', 'not_valued']);
  assert.match(checklistLine(b).note, /1025 \(not_in_run\)/);
  b.must('fx_revaluation_reverse', { runId: run.runId });
  b.book();
  assert.deepEqual([fxStep(b).state, fxStep(b).code], ['done', 'booked']);
  assert.equal(b.net('1025', DAY), c(950));

  // «Never» is an answer too, and the step is done.
  b.mode('1025', 'never');
  assert.deepEqual([fxStep(b).state, fxStep(b).code], ['done', 'booked']);
  assert.equal(row('fx_posted').status, 'done');
  assert.equal(checklistLine(b).status, 'ok');
});

test('H8: francs left on an emptied account are something to book', () => {
  const b = eurBook();
  b.post('2026-03-01', '1025', '2800', 1000, { currency: 'EUR', fxRate: '0.9600' });
  b.post('2026-10-01', '1000', '1025', 1000, { currency: 'EUR', fxRate: '0.9000' });
  b.mode('1000', 'never');
  assert.equal(fxStep(b).code, 'to_book');
  assert.equal(checklistLine(b).status, 'attention');
  const run = b.book();
  assert.deepEqual([fxStep(b).state, fxStep(b).code], ['done', 'booked']);
  assert.deepEqual(checklistLine(b).drillIds, [run.residualEntryId]);
  b.must('fx_revaluation_reverse', { runId: run.runId });
  assert.equal(fxStep(b).code, 'to_book');
});

// --- an older book ---------------------------------------------------------------------------------------

for (const from of [38, 39, 41]) test(`generation 42: a book of generation ${from} keeps its runs and counts them by \`reversed_at\``, () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-gen42-'));
  try {
    const location = join(dir, 'old.db');
    new SqliteStore({ location }).close();
    const raw = new Database(location);
    registerAccessGate(raw);
    raw.pragma('foreign_keys = OFF');
    raw.exec('DROP INDEX fx_revaluation_one_unreversed');
    for (const column of ['residual_entry_id', 'residual_storno_entry_id', 'total_residual_minor', 'not_valued_json']) raw.exec(`ALTER TABLE fx_revaluation DROP COLUMN ${column}`);
    raw.exec('ALTER TABLE account DROP COLUMN fx_revaluation');
    raw.exec('CREATE UNIQUE INDEX fx_revaluation_one_standing ON fx_revaluation (workspace_id, period_end) WHERE storno_entry_id IS NULL');
    const put = raw.prepare("INSERT INTO fx_revaluation (id, workspace_id, period_end, total_unrealised_minor, idempotency_key, posted_at, posted_by, storno_entry_id, reversed_at) VALUES (?, 'w', '2026-12-31', 5, ?, 't', 'x', ?, ?)");
    put.run('r1', 'k1', 'e9', 't2');
    put.run('r2', 'k2', null, null);
    raw.pragma(`user_version = ${from}`);
    raw.close();

    const store = new SqliteStore({ location });
    assert.equal(store.db.pragma('user_version', { simple: true }), SCHEMA_GENERATION);
    const names = store.db.pragma('index_list(fx_revaluation)').map((i) => i.name);
    assert.ok(names.includes('fx_revaluation_one_unreversed') && !names.includes('fx_revaluation_one_standing'), names.join());
    assert.deepEqual(store.db.prepare('SELECT id, total_residual_minor AS n FROM fx_revaluation ORDER BY id').all(), [{ id: 'r1', n: 0 }, { id: 'r2', n: 0 }]);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
