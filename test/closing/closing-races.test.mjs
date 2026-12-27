/**
 * G22 §11.5/§11.6: Studio and an agent's server write to one book file (D12). Whatever a write of the closing judges
 * (the draft's status, who uses a rate, which rate a year misses) it judges under the write lock, so the other process's
 * act between the question and the write is seen. Each case lets the other process act at exactly that moment.
 * SYNTHETIC BY CONSTRUCTION: every company, amount and rate is invented.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { getAction } = await import('../../dist/api/registry.js');
const { SqliteStore } = await import('../../dist/core/store/sqlite-store.js');
const { fixedClock } = await import('../../dist/core/clock.js');
const { systemIdGen } = await import('../../dist/core/ids.js');

let seq = 0;
const must = (res) => {
  assert.equal(res.ok, true, JSON.stringify(res));
  return res;
};

/** One book of the file, made once: every case works on a copy of its own. */
const home = mkdtempSync(join(tmpdir(), 'till-closing-race-book-'));
test.after(() => rmSync(home, { recursive: true, force: true }));
const BOOK = join(home, 'book.db');
const WS = (() => {
  const clock = fixedClock('2026-01-02T09:00:00.000Z');
  const store = new SqliteStore({ location: BOOK, clock });
  const { workspaceId } = must(getAction('create_workspace').run({ store, clock, ids: systemIdGen, actor: 'studio' }, { name: 'Wettlauf Beispiel GmbH', idempotencyKey: 'ws' }));
  store.db.pragma('wal_checkpoint(TRUNCATE)');
  store.close();
  return workspaceId;
})();

function two(t, at = '2026-02-03T09:00:00.000Z') {
  const dir = mkdtempSync(join(tmpdir(), 'till-closing-race-'));
  copyFileSync(BOOK, join(dir, 'book.db'));
  const clock = fixedClock(at);
  const open = () => ({ store: new SqliteStore({ location: join(dir, 'book.db'), clock }), clock, ids: systemIdGen, actor: 'studio' });
  const [a, b] = [open(), open()];
  t.after(() => {
    a.store.close();
    b.store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const workspaceId = WS;
  const call = (deps) => (verb, input) => getAction(verb).run(deps, { workspaceId, idempotencyKey: `race-${(seq += 1)}`, ...input });
  const acc = (n) => a.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, n).id;
  /** The other process acts when this one asks for the write lock: after everything it read without it. */
  const between = (act) => {
    const tx = a.store.tx.bind(a.store);
    let done = false;
    a.store.tx = (fn) => {
      if (!done) {
        done = true;
        must(act());
      }
      return tx(fn);
    };
  };
  const count = (sql) => a.store.db.prepare(sql).get().n;
  return { mine: call(a), other: call(b), acc, between, count, db: a.store.db };
}

const DRAFTS = {
  accrual: { create: (w) => w.mine('accrual_create', { kind: 'accrued_expense', periodEnd: '2026-01-31', amountMinor: 80_000, contraAccount: w.acc('6500'), description: 'Beispielrechnung folgt' }).accrual.id, id: 'accrualId', sides: 2 },
  provision: { create: (w) => w.mine('provision_create', { reason: 'garantie', periodEnd: '2026-01-31', amountMinor: 80_000, provisionAccount: '2330', expenseAccount: '6800', description: 'Beispiel Garantie' }).provision.id, id: 'provisionId', sides: 1 },
};

for (const [kind, { create, id: field, sides }] of Object.entries(DRAFTS)) {
  test(`${kind}: a draft the other process posted meanwhile is neither changed, discarded nor posted twice`, async (t) => {
    for (const [verb, extra] of [[`${kind}_update`, { amountMinor: 90_000 }], [`${kind}_discard`, {}], [`${kind}_post`, {}]]) {
      const w = two(t);
      const id = create(w);
      w.between(() => w.other(`${kind}_post`, { [field]: id }));
      const res = w.mine(verb, { [field]: id, ...extra });
      assert.equal(res.error, 'already_posted', `${verb}: ${JSON.stringify(res)}`);
      assert.deepEqual({ ...w.db.prepare(`SELECT status, amount_minor FROM ${kind} WHERE id = ?`).get(id) }, { status: 'posted', amount_minor: 80_000 }, verb);
      assert.equal(w.count("SELECT COUNT(*) AS n FROM journal_entry WHERE status = 'posted'"), sides, verb);
    }
  });

  test(`${kind}: a draft the other process changed meanwhile posts as it stands, never as it was read`, (t) => {
    const w = two(t);
    const id = create(w);
    w.between(() => w.other(`${kind}_update`, { [field]: id, amountMinor: 90_000 }));
    must(w.mine(`${kind}_post`, { [field]: id }));
    assert.equal(w.db.prepare(`SELECT amount_minor AS n FROM ${kind} WHERE id = ?`).get(id).n, 90_000);
    assert.deepEqual(w.db.prepare('SELECT DISTINCT max(debit_minor, credit_minor) AS n FROM journal_line').all().map((r) => r.n), [90_000]);
  });
}

test('a rate the other process booked with meanwhile is in use', (t) => {
  const w = two(t);
  must(w.mine('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9300', asOf: '2026-01-31', source: 'manual' }));
  const { id } = w.db.prepare('SELECT id FROM exchange_rate').get();
  w.between(() => w.other('post_entry', { date: '2026-01-31', source: 'manual', description: 'Beispiel', currency: 'EUR', lines: [{ account: w.acc('1100'), debit: 100_000 }, { account: w.acc('3000'), credit: 100_000 }] }));
  const res = w.mine('exchange_rate_correct', { rateId: id, rate: '0.9400' });
  assert.deepEqual([res.error, res.usedBy], ['rate_in_use', 'journal_line']);
  assert.equal(w.count('SELECT COUNT(*) AS n FROM exchange_rate_change'), 0);
});

test('a rate the other process took back meanwhile is missed by the year: the seal asks before it closes', (t) => {
  const w = two(t, '2026-02-03T09:00:00.000Z');
  must(w.mine('post_entry', { date: '2025-06-10', source: 'manual', description: 'Beispiel', currency: 'EUR', fxRate: '0.9500', lines: [{ account: w.acc('1100'), debit: 100_000 }, { account: w.acc('3000'), credit: 100_000 }] }));
  must(w.mine('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9300', asOf: '2025-12-31', source: 'manual' }));
  const { id } = w.db.prepare('SELECT id FROM exchange_rate').get();
  w.between(() => w.other('exchange_rate_correct', { rateId: id, rate: null }));
  assert.equal(w.mine('close_year', { year: '2025' }).error, 'year_rates_missing');
  assert.equal(w.count("SELECT COUNT(*) AS n FROM period_lock WHERE kind = 'hard'"), 0);
});

// --- a revaluation, its reversal and a provision's release (critic round 2, B2 and B3) ---------------

const JAN = '2026-01-31';
function euros(w) {
  must(w.mine('post_entry', { date: '2026-01-10', source: 'manual', description: 'Beispielrechnung', currency: 'EUR', fxRate: '0.9500', lines: [{ account: w.acc('1100'), debit: 100_000 }, { account: w.acc('3000'), credit: 100_000 }] }));
  must(w.mine('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9300', asOf: JAN, source: 'manual' }));
  return w.db.prepare('SELECT id FROM exchange_rate').get().id;
}
const net = (w, number, upTo) =>
  w.db.prepare('SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE a.number = ? AND e.date <= ?').get(number, upTo).n;

test('a revaluation posts at the rate that is stored when it is written, never at the one it read before', (t) => {
  const w = two(t);
  const rateId = euros(w);
  w.between(() => w.other('exchange_rate_correct', { rateId, rate: '0.9900' }));
  must(w.mine('post_fx_revaluation', { periodEnd: JAN }));
  assert.equal(net(w, '6949', JAN), -4_000, 'EUR 1000.00 from 0.95 to 0.99 is a gain of 40.00');
});

test('one revaluation is reversed once, whichever process asks', (t) => {
  const w = two(t);
  euros(w);
  const { runId } = must(w.mine('post_fx_revaluation', { periodEnd: JAN }));
  w.between(() => w.other('fx_revaluation_reverse', { runId }));
  assert.equal(w.mine('fx_revaluation_reverse', { runId }).error, 'already_reversed');
  assert.deepEqual([net(w, '6949', JAN), net(w, '6949', '2026-02-01')], [0, 0]);
  assert.equal(w.count('SELECT COUNT(*) AS n FROM journal_entry'), 5);
});

test('a corrected revaluation beside another one: the loser hears already_posted, and a reversed one is never a standing run', (t) => {
  for (const alsoReversed of [false, true]) {
    const w = two(t);
    euros(w);
    must(w.mine('fx_revaluation_reverse', { runId: must(w.mine('post_fx_revaluation', { periodEnd: JAN })).runId }));
    w.between(() => {
      const again = must(w.other('post_fx_revaluation', { periodEnd: JAN }));
      return alsoReversed ? w.other('fx_revaluation_reverse', { runId: again.runId }) : again;
    });
    const res = w.mine('post_fx_revaluation', { periodEnd: JAN });
    if (alsoReversed) must(res);
    else assert.equal(res.error, 'already_posted');
    assert.equal(net(w, '6949', JAN), 2_000, 'the one standing revaluation is in the books');
    assert.equal(w.count('SELECT COUNT(DISTINCT entry_id) - COUNT(*) AS n FROM fx_revaluation'), 0, 'each run has an entry of its own');
    assert.equal(w.count('SELECT COUNT(*) AS n FROM fx_revaluation WHERE storno_entry_id IS NULL'), 1);
  }
});

test('a provision is released or reversed once, whichever process asks', (t) => {
  for (const mine of ['provision_release', 'provision_reverse']) {
    for (const other of ['provision_release', 'provision_reverse']) {
      const w = two(t);
      const provisionId = DRAFTS.provision.create(w);
      must(w.mine('provision_post', { provisionId }));
      const input = (verb) => (verb === 'provision_release' ? { provisionId, amountMinor: 80_000, date: '2026-02-02', targetAccount: '6800' } : { provisionId });
      w.between(() => w.other(other, input(other)));
      const res = w.mine(mine, input(mine));
      const said = { provision_release: { provision_release: 'release_exceeds_balance', provision_reverse: 'already_reversed' }, provision_reverse: { provision_release: 'release_blocked', provision_reverse: 'already_reversed' } };
      assert.equal(res.error, said[mine][other], `${mine} after ${other}: ${JSON.stringify(res)}`);
      assert.equal(net(w, '2330', '2026-12-31'), 0, `${mine} after ${other}`);
    }
  }
});

test('a posted accrual is reversed once, whichever process asks', (t) => {
  const w = two(t);
  const accrualId = DRAFTS.accrual.create(w);
  must(w.mine('accrual_post', { accrualId }));
  w.between(() => w.other('accrual_reverse', { accrualId }));
  assert.equal(w.mine('accrual_reverse', { accrualId }).error, 'already_reversed');
  assert.equal(w.count('SELECT COUNT(*) AS n FROM journal_entry'), 4);
});

// --- what the person saw is what is booked (B4) ------------------------------------------------------

/** Every field the other process can change on a draft, each with another value. */
const CHANGES = {
  accrual: [{ amountMinor: 8_000_000 }, { periodEnd: '2026-02-28' }, { description: 'Etwas anderes' }, { contraAccount: '6000' }, { balanceAccount: '2330' }, { kind: 'prepaid_expense' }, { sourceRef: 'BELEG-9' }, { costCenterId: 'their' }],
  provision: [{ amountMinor: 8_000_000 }, { periodEnd: '2026-02-28' }, { description: 'Etwas anderes' }, { reason: 'sonstige' }, { expenseAccount: '6500' }, { provisionAccount: '2600' }],
};

for (const [kind, { create, id: field }] of Object.entries(DRAFTS)) {
  test(`${kind}: whoever says what was shown neither books nor discards a draft that differs in anything by now`, (t) => {
    const w = two(t);
    const id = create(w);
    const now = () => must(w.mine(`${kind}_get`, { [field]: id }))[kind];
    for (const change of CHANGES[kind]) {
      const costCenterId = change.costCenterId === undefined ? undefined : must(w.other('create_cost_center', { code: 'K1', name: 'Stelle Eins' })).costCenterId;
      const seen = now().fingerprint;
      assert.match(seen, /^[0-9a-f]{32}$/);
      const answer = must(w.other(`${kind}_update`, { [field]: id, ...change, ...(costCenterId === undefined ? {} : { costCenterId }) }));
      assert.equal(answer.changedFrom, seen, 'the change says which draft it changed');
      assert.notEqual(now().fingerprint, seen, `${Object.keys(change)[0]} is part of what is seen`);
      for (const act of ['post', 'discard']) assert.equal(w.mine(`${kind}_${act}`, { [field]: id, seen }).error, 'draft_changed', `${act} after ${Object.keys(change)[0]}`);
    }
    assert.equal(w.count('SELECT COUNT(*) AS n FROM journal_entry'), 0);
    assert.equal(now().status, 'draft');
    assert.equal(w.mine(`${kind}_post`, { [field]: id, seen: '' }).error, 'draft_changed', 'an empty word matches nothing');
    for (const act of ['post', 'discard']) for (const bad of [{ amountMinor: 1 }, [], 5, null]) assert.equal(w.mine(`${kind}_${act}`, { [field]: id, seen: bad }).error, 'invalid_input');
    const call = { [field]: id, seen: now().fingerprint, idempotencyKey: `seen-${kind}` };
    const done = must(w.mine(`${kind}_post`, call));
    assert.equal(must(w.mine(`${kind}_post`, call)).entryId, done.entryId, 'the same call again is the same booking');
    assert.equal(now().fingerprint, null, 'what is booked is no draft');
  });
}

test('§H-TENANT: a draft takes no cost centre and no account of another book', (t) => {
  const w = two(t);
  const accrualId = DRAFTS.accrual.create(w);
  const their = must(w.other('create_workspace', { workspaceId: undefined, name: 'Anderes Beispiel AG' })).workspaceId;
  const costCenterId = must(w.other('create_cost_center', { workspaceId: their, code: 'K9', name: 'Fremde Stelle' })).costCenterId;
  const theirAccount = w.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(their, '6500').id;
  assert.equal(w.mine('accrual_update', { accrualId, costCenterId }).error, 'not_found');
  assert.equal(w.mine('accrual_update', { accrualId, contraAccount: theirAccount }).error, 'invalid_account');
  assert.equal(w.mine('accrual_create', { kind: 'accrued_expense', periodEnd: JAN, amountMinor: 1_000, contraAccount: '6500', description: 'Beispiel', costCenterId }).error, 'not_found');
});

test('a revaluation books the figures that were shown, or nothing', (t) => {
  const w = two(t);
  const rate = must(w.mine('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9500', asOf: JAN, source: 'manual' }));
  must(w.mine('post_entry', { date: '2026-01-10', source: 'manual', description: 'Beispielrechnung', currency: 'EUR', fxRate: '0.9000', lines: [{ account: w.acc('1100'), debit: 100_000 }, { account: w.acc('3000'), credit: 100_000 }] }));
  const seen = must(w.mine('fx_revaluation', { periodEnd: JAN })).fingerprint;
  const before = w.count('SELECT COUNT(*) AS n FROM journal_entry');
  assert.equal(w.mine('post_fx_revaluation', { periodEnd: JAN, seen: 5 }).error, 'invalid_input');
  w.between(() => w.other('exchange_rate_correct', { rateId: rate.rateId ?? rate.rate?.id ?? rate.id, rate: '0.9700' }));
  assert.equal(w.mine('post_fx_revaluation', { periodEnd: JAN, seen }).error, 'figures_changed');
  assert.equal(w.count('SELECT COUNT(*) AS n FROM journal_entry'), before);
  assert.equal(w.count('SELECT COUNT(*) AS n FROM fx_revaluation'), 0);
  const call = { periodEnd: JAN, seen: must(w.mine('fx_revaluation', { periodEnd: JAN })).fingerprint, idempotencyKey: 'seen-fx' };
  const done = must(w.mine('post_fx_revaluation', call));
  assert.equal(must(w.mine('post_fx_revaluation', call)).entryId, done.entryId);
});

// --- the locks, the filed period's settlement, a recorded rate and a planned step ---------------------

test('a month filed meanwhile gives up only the own lock a person had on it, never the filing', (t) => {
  for (const verb of ['reopen_month', 'unlock_period']) {
    const w = two(t, '2026-04-10T09:00:00.000Z');
    must(w.mine('close_month', { period: '2026-01' }));
    w.between(() => w.other('vat_mark_filed', { period: '2026-Q1' }));
    const res = w.mine(verb, { period: '2026-01' });
    assert.deepEqual(res.stillLocked, { kind: 'hard', reason: 'vat_filed' }, `${verb}: ${JSON.stringify(res)}`);
    assert.equal(w.mine(verb, { period: '2026-01' }).error, 'hard_lock_sealed', verb);
    assert.equal(w.db.prepare("SELECT kind FROM period_lock WHERE period = '2026-01'").get().kind, 'hard', verb);
  }
});

test('a filed period is settled once and its settlement reversed once, whichever process asks', (t) => {
  const w = two(t, '2026-04-10T09:00:00.000Z');
  must(w.mine('vat_seed_defaults', {}));
  must(w.mine('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' }));
  must(w.mine('post_entry', { date: '2026-01-10', source: 'manual', description: 'Beispielverkauf', lines: [{ account: w.acc('1100'), debit: 108_100 }, { account: w.acc('3200'), credit: 100_000, taxCode: 'UST81' }, { account: w.acc('2200'), credit: 8_100 }] }));
  must(w.mine('vat_mark_filed', { period: '2026-Q1' }));
  let theirs;
  w.between(() => (theirs = w.other('vat_settlement_post', { period: '2026-Q1' })));
  assert.equal(w.mine('vat_settlement_post', { period: '2026-Q1' }).error, 'already_posted');
  assert.equal(net(w, '2200', '2026-12-31'), 0);
  w.between(() => w.other('vat_settlement_reverse', { settlementId: theirs.settlementId }));
  assert.equal(w.mine('vat_settlement_reverse', { settlementId: theirs.settlementId }).error, 'already_reversed');
  assert.equal(net(w, '2200', '2026-12-31'), -8_100);
});

test('a rate the other process recorded for the day meanwhile is a conflict, never answered as ours', (t) => {
  const w = two(t);
  const rate = (text) => ({ baseCurrency: 'EUR', rate: text, asOf: JAN, source: 'manual' });
  w.between(() => w.other('record_exchange_rate', rate('0.9900')));
  const res = w.mine('record_exchange_rate', rate('0.9300'));
  assert.deepEqual([res.error, Number(res.storedRate)], ['rate_conflict', 0.99]);
});

test('a step of a month closed meanwhile takes no person and no date', (t) => {
  const w = two(t);
  w.between(() => w.other('close_month', { period: '2026-01' }));
  assert.equal(w.mine('closing_assign', { period: '2026-01', stepId: 'bank', dueAt: '2026-02-09' }).error, 'period_locked');
  assert.equal(w.count('SELECT COUNT(*) AS n FROM closing_assignment'), 0);
});
