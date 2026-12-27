// N04: a bank line the autopilot refused because its month was closed is proposed again once the month is open.
// Every other refusal stays final, nothing is booked twice, and nothing leaves its workspace.
//
// SYNTHETIC DATA ONLY: invented counterparties on invented IBANs, every amount invented.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { getAction, wiredContext } from '../../dist/api/registry.js';
import { registerAccessGate } from '../../dist/core/access/accessGate.js';
import { bookBankLine, reopenBankLine } from '../../dist/core/banking/bankBooking.js';
import { autobookDigest, grantRuleAutobook, revokeRuleAutobook, runAutobookStep, unseenDigestDays } from '../../dist/core/banking/autobook.js';
import { setBankStandard } from '../../dist/core/banking/bankStandards.js';
import { makeContext } from '../../dist/core/context.js';
import { postEntry, reopenMonth, reverseEntry, softCloseMonth, unlockPeriod } from '../../dist/core/ledger/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { must, assertClaimInvariantHolds, secondWorkspace } from './bank-inbox-support.mjs';
import { ruleWorld, debits, bookAsProposed, autopilot, runs, decisionOf, at, entryCount, proposalOf } from './n04-autobook-support.mjs';

afterEach(assertClaimInvariantHolds);

const DAY1 = '2026-07-20T08:00:00.000Z';
const DAY2 = '2026-07-21T08:00:00.000Z';
let n = 0;
const key = () => `k-${(n += 1)}`;
const close = (t, period = '2026-02', ctx = t.ctx) => must(softCloseMonth(ctx, { period, idempotencyKey: key() }));
const open = (t, period = '2026-02', ctx = t.ctx) => must(reopenMonth(ctx, { period, idempotencyKey: key() }));
const rowsOf = (t, line) => runs(t).filter((r) => r.bank_txn_id === line).map((r) => [r.outcome, r.reason, r.detail]);
const LOCK = ['not_booked', 'period_locked', '2026-02-10'];
const BOOKED = ['booked', null, null];

/** A world with a granted rule, one line of the closed February, and the tick that refused it. */
function lockedLine({ taxCode = null, amount = 1500 } = {}) {
  const t = ruleWorld({ taxCode });
  for (const id of debits(t, [1100, 1200, 1300])) bookAsProposed(t, id);
  const grantId = must(grantRuleAutobook(t.ctx, { standardId: t.ruleId, idempotencyKey: 'g' })).grant.grantId;
  at(t, DAY1);
  close(t);
  const [line] = debits(t, [amount], { from: '2026-02-10' });
  const w = { ...t, grantId, line, ap: autopilot(t) };
  w.ap.tick();
  assert.deepEqual(rowsOf(w, line), [LOCK]);
  assert.equal(decisionOf(w, line), undefined);
  return w;
}

test('the line is booked once the month is open again: once, as the granter, however many ticks follow', () => {
  const t = lockedLine();
  const before = entryCount(t);
  for (let i = 0; i < 3; i += 1) t.ap.tick();
  assert.deepEqual(rowsOf(t, t.line), [LOCK], 'one note however long the lock stands');
  assert.equal(entryCount(t), before);

  open(t);
  at(t, DAY2);
  t.ap.tick();
  autopilot(t).tick();
  t.ap.tick();
  assert.deepEqual(rowsOf(t, t.line), [LOCK, BOOKED]);
  assert.equal(entryCount(t), before + 1, 'one posting');
  assert.equal(decisionOf(t, t.line).channel, `autobook:${t.ruleId}`);
  assert.equal(decisionOf(t, t.line).created_by, 'user_1');
  assert.deepEqual(must(autobookDigest(t.ctx, { date: '2026-07-20' })).notBooked.map((l) => l.reason), ['period_locked'], 'the first day stays as it was');
  assert.deepEqual(must(autobookDigest(t.ctx, { date: '2026-07-21' })).booked.map((l) => l.bankTxnId), [t.line]);

  // Closed and opened again after the booking: nothing more.
  close(t);
  t.ap.tick();
  open(t);
  t.ap.tick();
  assert.equal(entryCount(t), before + 1);
  assert.deepEqual(rowsOf(t, t.line), [LOCK, BOOKED]);
});

test('closed, opened and closed again before a tick looked: still one note, then one booking', () => {
  const t = lockedLine();
  open(t);
  close(t);
  t.ap.tick();
  assert.deepEqual(rowsOf(t, t.line), [LOCK]);
  open(t);
  t.ap.tick();
  assert.deepEqual(rowsOf(t, t.line), [LOCK, BOOKED]);
  const digest = must(autobookDigest(t.ctx, { date: '2026-07-20' }));
  assert.deepEqual([digest.booked.length, digest.notBooked.length], [1, 0], 'the day shows the line once, as it ended');
  assert.deepEqual(unseenDigestDays(t.ctx), [{ day: '2026-07-20', booked: 1, notBooked: 0 }]);
});

test('a filed VAT return is such a lock: it asks the rule\'s own legs, and a day it lets go again is booked once', () => {
  const setting = (t, value) => must(settingsSet(t.ctx, { key: 'periods.vat_filed_lock', value, reason: 'test', idempotencyKey: key() }));
  // [the rule's tax code, what locks the month, what lets it go (null: nothing, a rule with VAT stays shut out)]
  for (const [taxCode, lock, release] of [
    ['VST-M', () => {}, null],
    [null, (t) => setting(t, 'all'), (t) => setting(t, 'closing_entries')],
    [null, (t) => close(t), (t) => must(unlockPeriod(t.ctx, { period: '2026-02', idempotencyKey: key() }))],
  ]) {
    const t = ruleWorld({ taxCode });
    for (const id of debits(t, [1100, 1200, 1300])) bookAsProposed(t, id);
    must(grantRuleAutobook(t.ctx, { standardId: t.ruleId, idempotencyKey: 'g' }));
    at(t, DAY1);
    lock(t);
    must(getAction('vat_mark_filed').run({ ...t.deps, actor: 'studio' }, { workspaceId: t.workspaceId, period: '2026-Q1', idempotencyKey: 'filed' }));
    const [line] = debits(t, [1150], { from: '2026-02-10' });
    const before = entryCount(t);
    const ctx = wiredContext({ ...t.deps, actor: 'system' }, t.workspaceId);
    let tries = 0;
    const step = () => runAutobookStep(ctx, { holdsPost: () => true, book: (actor, input) => ((tries += 1), getAction('book_bank_line').run({ ...t.deps, actor }, input)) });
    step();
    assert.deepEqual(rowsOf(t, line), [LOCK]);
    tries = 0;
    step();
    step();
    assert.equal(tries, 0, 'a standing lock is asked, the booking is not tried again on every tick');
    assert.deepEqual(rowsOf(t, line), [LOCK]);
    assert.equal(entryCount(t), before);
    if (release === null) continue;
    release(t);
    step();
    step();
    assert.equal(tries, 1);
    assert.deepEqual(rowsOf(t, line), [LOCK, BOOKED]);
    assert.equal(entryCount(t), before + 1);
  }
});

test('the other refusals stay final: over the ceiling in the closed month, outranked once it is open', () => {
  const t = lockedLine();
  const [big] = debits(t, [9999], { from: '2026-02-16' });
  t.ap.tick();
  assert.deepEqual(rowsOf(t, big), [['not_booked', 'over_ceiling', '9999']]);
  open(t);
  // While the month was closed nothing could be typed; now somebody books the payment by hand before the tick.
  const manual = must(postEntry(t.ctx, { date: '2026-02-10', source: 'manual', description: 'von Hand', idempotencyKey: 'manual', lines: [{ account: t.acc('6570'), debit: 1500 }, { account: t.acc('1020'), credit: 1500 }] }));
  const said = proposalOf(t, t.line).reasonCode;
  assert.match(said, /^existing_entry/);
  const before = entryCount(t);
  t.ap.tick();
  assert.deepEqual(rowsOf(t, t.line), [LOCK, ['not_booked', 'outranked', said]], 'judged by the ladder of today, never booked from memory');
  must(reverseEntry(t.ctx, { entryId: manual.entryId, date: '2026-02-10', idempotencyKey: 'rev' }));
  close(t);
  t.ap.tick();
  open(t);
  t.ap.tick();
  assert.equal(rowsOf(t, t.line).length, 2, 'outranked is an answer, not a wait');
  assert.equal(rowsOf(t, big).length, 1);
  assert.equal(entryCount(t), before + 1, 'only the reversal of the person');
});

test('what a person did meanwhile stands: a line booked or reopened by hand is never touched', () => {
  for (const undo of [false, true]) {
    const t = lockedLine();
    open(t);
    must(bookBankLine(t.ctx, { bankTxnId: t.line, target: proposalOf(t, t.line).target, idempotencyKey: 'hand' }));
    if (undo) must(reopenBankLine(t.ctx, { bankTxnId: t.line, reason: 'falsch', idempotencyKey: 'undo' }));
    const before = entryCount(t);
    t.ap.tick();
    assert.equal(entryCount(t), before);
    assert.deepEqual(rowsOf(t, t.line), [LOCK]);
  }
});

test('an autopilot booking after the lock that a person undoes stays undone, under a new grant too', () => {
  const t = lockedLine();
  open(t);
  t.ap.tick();
  must(reopenBankLine(t.ctx, { bankTxnId: t.line, reason: 'falsch', idempotencyKey: 'undo' }));
  const before = entryCount(t);
  t.ap.tick();
  assert.equal(entryCount(t), before);
  assert.deepEqual(rowsOf(t, t.line), [LOCK, BOOKED]);
});

test('a grant that ended books nothing when the month opens', () => {
  const t = lockedLine();
  must(revokeRuleAutobook(t.ctx, { standardId: t.ruleId, idempotencyKey: 'off' }));
  open(t);
  t.ap.tick();
  assert.deepEqual(rowsOf(t, t.line), [LOCK]);
  assert.equal(decisionOf(t, t.line), undefined);
});

test('a second process that books the line between the look and the lock wins: one posting', () => {
  const t = lockedLine();
  open(t);
  const before = entryCount(t);
  const ctx = wiredContext({ ...t.deps, actor: 'system' }, t.workspaceId);
  const report = runAutobookStep(ctx, {
    holdsPost: () => true,
    book: (actor, input) => getAction('book_bank_line').run({ ...t.deps, actor }, input),
    beforeBooking: () => t.ap.tick(),
  });
  assert.deepEqual(report.booked, []);
  assert.equal(entryCount(t), before + 1);
  assert.deepEqual(rowsOf(t, t.line), [LOCK, BOOKED]);
});

test('tenant: another workspace opening its own month changes nothing here', () => {
  const t = lockedLine();
  const b = secondWorkspace(t);
  close(t, '2026-02', b.ctx);
  open(t, '2026-02', b.ctx);
  t.ap.tick();
  assert.deepEqual(rowsOf(t, t.line), [LOCK]);
  assert.deepEqual(must(autobookDigest(b.ctx, { date: '2026-07-20' })).notBooked, []);
  assert.deepEqual(unseenDigestDays(b.ctx), []);
});

test('a filed VAT return is asked with the bank\'s own account too, as the booking is: no try on every tick', () => {
  // 3805 against 1109 alone is the allowance a filed return lets through; the booking also moves the bank, so it is not one.
  const t = ruleWorld();
  must(settingsSet(t.ctx, { key: 'bank.buchungsregel_computed_mode', value: 'bulk', reason: 'test', idempotencyKey: key() }));
  const cp = { name: 'Inkasso Beispiel AG', iban: 'CH4431999123000889012' };
  const [first] = debits(t, [900], cp);
  const legs = [
    { accountId: t.acc('3805'), taxCode: null, amount: { kind: 'factor', label: 'Drittel', num: 1, den: 3 } },
    { accountId: t.acc('1109'), taxCode: null, amount: { kind: 'rest' } },
  ];
  const ruleId = must(setBankStandard(t.ctx, { bankTxnId: first, legs, idempotencyKey: key() })).standard.id;
  for (const id of debits(t, [300, 600, 1200], cp)) bookAsProposed(t, id);
  must(grantRuleAutobook(t.ctx, { standardId: ruleId, idempotencyKey: 'g' }));
  at(t, DAY1);
  must(getAction('vat_mark_filed').run({ ...t.deps, actor: 'studio' }, { workspaceId: t.workspaceId, period: '2026-Q1', idempotencyKey: 'filed' }));
  const [line] = debits(t, [1500], { ...cp, from: '2026-02-10' });
  const ctx = wiredContext({ ...t.deps, actor: 'system' }, t.workspaceId);
  let tries = 0;
  const step = () => runAutobookStep(ctx, { holdsPost: () => true, book: (actor, input) => ((tries += 1), getAction('book_bank_line').run({ ...t.deps, actor }, input)) });
  step();
  assert.deepEqual(rowsOf(t, line), [LOCK]);
  tries = 0;
  step();
  step();
  assert.equal(tries, 0);
  assert.deepEqual(rowsOf(t, line), [LOCK]);
});

test('the lock is remembered per booking day and per bank account: one line that waits holds up no other', () => {
  const t = lockedLine();
  close(t, '2026-03');
  const [march] = debits(t, [1600], { from: '2026-03-10' });
  t.ap.tick();
  open(t, '2026-03');
  t.ap.tick();
  assert.deepEqual(rowsOf(t, t.line), [LOCK], 'February is still closed');
  assert.deepEqual(rowsOf(t, march), [['not_booked', 'period_locked', '2026-03-10'], BOOKED]);

  // One rule on 3805 and one day under a filed return: refused against the bank, let through as an allowance against 1109.
  const w = ruleWorld({ account: '3805' });
  for (const id of debits(w, [1100, 1200, 1300])) bookAsProposed(w, id);
  must(grantRuleAutobook(w.ctx, { standardId: w.ruleId, idempotencyKey: 'g' }));
  at(w, DAY1);
  close(w);
  const [bank, other] = debits(w, [1400, 1500], { from: '2026-02-10' });
  const old = w.store.db.prepare('SELECT * FROM bank_account WHERE id = ?').get(w.bankAccountId);
  const row = { ...old, id: 'bank_old', iban: 'CH5604835012345678009', ledger_account_id: w.acc('1109') };
  w.store.db.prepare(`INSERT INTO bank_account (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row));
  w.store.db.prepare("UPDATE bank_txn SET bank_account_id = 'bank_old', booking_date = '2026-02-10' WHERE id = ?").run(other);
  w.store.db.prepare("UPDATE bank_txn SET booking_date = '2026-02-10' WHERE id = ?").run(bank);
  const ctx = wiredContext({ ...w.deps, actor: 'system' }, w.workspaceId);
  const step = () => runAutobookStep(ctx, { holdsPost: () => true, book: (actor, input) => getAction('book_bank_line').run({ ...w.deps, actor }, input) });
  step();
  assert.deepEqual([rowsOf(w, bank), rowsOf(w, other)], [[LOCK], [LOCK]]);
  must(getAction('vat_mark_filed').run({ ...w.deps, actor: 'studio' }, { workspaceId: w.workspaceId, period: '2026-Q1', idempotencyKey: 'filed' }));
  open(w);
  step();
  step();
  assert.deepEqual([rowsOf(w, bank), rowsOf(w, other)], [[LOCK], [LOCK, BOOKED]]);
});

/** One tick in which `meanwhile` happens after the step chose to book the line and before the booking. */
function interrupted(t, meanwhile) {
  let ran = 0;
  const ctx = wiredContext({ ...t.deps, actor: 'system' }, t.workspaceId);
  runAutobookStep(ctx, {
    holdsPost: () => true,
    beforeBooking: () => ((ran += 1), meanwhile()),
    book: (actor, input) => getAction('book_bank_line').run({ ...t.deps, actor }, input),
  });
  assert.equal(ran, 1, 'the step was about to book');
}

test('the month closes again in the middle of a tick: the note that stands is enough, and the line still waits', () => {
  const t = lockedLine();
  open(t);
  const before = entryCount(t);
  interrupted(t, () => close(t));
  assert.deepEqual(rowsOf(t, t.line), [LOCK]);
  assert.equal(entryCount(t), before);
  open(t);
  t.ap.tick();
  assert.deepEqual(rowsOf(t, t.line), [LOCK, BOOKED]);
});

test('another tick decided the line for good meanwhile: a lock met afterwards records nothing on top', () => {
  const t = lockedLine();
  open(t);
  t.ap.tick();
  const [fresh] = debits(t, [1450], { from: '2026-02-12' });
  interrupted(t, () => {
    t.store.db.prepare("INSERT INTO autobook_run (id, workspace_id, run_at, day, bank_txn_id, grant_id, outcome, reason) VALUES ('other', ?, ?, '2026-07-20', ?, ?, 'not_booked', 'over_ceiling')").run(t.workspaceId, DAY1, fresh, t.grantId);
    close(t);
  });
  assert.deepEqual(rowsOf(t, fresh), [['not_booked', 'over_ceiling', null]]);
});

test('the record: append-only, one decision and one note per grant and line, refused by the table itself', () => {
  const t = lockedLine();
  open(t);
  t.ap.tick();
  const db = t.store.db;
  const add = (id, outcome, reason) =>
    db.prepare("INSERT INTO autobook_run (id, workspace_id, run_at, day, bank_txn_id, grant_id, outcome, reason) VALUES (?, ?, ?, '2026-07-20', ?, ?, ?, ?)").run(id, t.workspaceId, DAY1, t.line, t.grantId, outcome, reason);
  assert.throws(() => add('a', 'not_booked', 'period_locked'), /UNIQUE/);
  assert.throws(() => add('b', 'booked', null), /UNIQUE/);
  assert.throws(() => add('c', 'not_booked', 'over_ceiling'), /UNIQUE/);
  assert.throws(() => db.prepare('UPDATE autobook_run SET detail = NULL').run(), /append-only/);
  assert.throws(() => db.prepare('DELETE FROM autobook_run').run(), /append-only/);
});

test('a book from before: its old locks are taken up again, no row is rewritten, an older build stays out', () => {
  const OLD_INDEX = 'CREATE UNIQUE INDEX autobook_run_once_per_grant_line ON autobook_run (workspace_id, grant_id, bank_txn_id)';
  const step = DATA_MIGRATIONS.find((m) => m.name.startsWith('n04-lock-note'));
  // `stored`: how the refusal of a filed return stood in the table before it had its own reason.
  for (const stored of [['period_locked', '2026-02-10'], ['refused', 'period_locked']]) {
    const t = lockedLine();
    const dir = mkdtempSync(join(tmpdir(), 'till-lock-note-'));
    const file = join(dir, 'till.db');
    try {
      writeFileSync(file, t.store.db.serialize());
      const raw = new Database(file);
      registerAccessGate(raw);
      raw.exec('DROP TRIGGER autobook_run_no_update; DROP INDEX autobook_run_decided_once; DROP INDEX autobook_run_lock_noted_once; DROP INDEX autobook_run_by_line');
      raw.prepare("UPDATE autobook_run SET reason = ?, detail = ? WHERE outcome = 'not_booked'").run(...stored);
      raw.exec(OLD_INDEX);
      raw.pragma(`user_version = ${step.generation - 1}`);
      const before = JSON.stringify(raw.prepare('SELECT * FROM autobook_run').all());
      raw.close();

      const store = new SqliteStore({ location: file, clock: t.clock });
      assert.equal(store.db.pragma('user_version', { simple: true }), SCHEMA_GENERATION);
      assert.ok(!store.db.pragma('index_list(autobook_run)').some((i) => i.name === 'autobook_run_once_per_grant_line'));
      assert.equal(JSON.stringify(store.db.prepare('SELECT * FROM autobook_run').all()), before);
      step.apply(store.db);

      const deps = { ...t.deps, store };
      const w = { ...t, store, deps, ctx: makeContext(store, { workspaceId: t.workspaceId, actor: 'user_1', clock: t.clock, ids: t.ids }) };
      const entries = entryCount(w);
      autopilot(w).tick();
      assert.equal(entryCount(w), entries, 'still closed');
      open(w);
      autopilot(w).tick();
      autopilot(w).tick();
      assert.deepEqual(rowsOf(w, t.line), [['not_booked', ...stored], BOOKED]);
      assert.equal(entryCount(w), entries + 1);
      assert.throws(() => store.db.exec(OLD_INDEX), /UNIQUE/, 'an older build would crash here: the generation keeps it out');
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
