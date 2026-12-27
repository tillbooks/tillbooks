/**
 * G22 §11.6, the owner's three answers of 22.12.2026 as settings: the words of a lock (words only), a year sealed while
 * a closing rate is missing (warn, refuse, off), and a corrected revaluation after a reversal (allowed, blocked).
 * What must bite: a day carries one standing revaluation, one key books once, nothing posted or reversed changes, a
 * refused seal writes nothing, and no other workspace is read or written.
 * SYNTHETIC BY CONSTRUCTION: every company, amount and rate is invented.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

const { getAction } = await import('../../dist/api/registry.js');
const { runGoverned } = await import('../../dist/api/agent-gate.js');
const { handleRest } = await import('../../dist/api/rest.js');
const { registerAccessGate } = await import('../../dist/core/access/accessGate.js');
const { closeYearGuarded } = await import('../../dist/core/checklists/index.js');
const { DATA_MIGRATIONS } = await import('../../dist/core/store/migrations.js');
const { SCHEMA_GENERATION } = await import('../../dist/core/store/schema.js');
const { SqliteStore } = await import('../../dist/core/store/sqlite-store.js');
const { makeContext } = await import('../../dist/core/context.js');
const { ledgerPorts } = await import('../../dist/core/ledger/index.js');
const { sequenceIdGen } = await import('../../dist/core/ids.js');

const must = (res, what = '') => {
  assert.equal(res.ok, true, `${what}: ${JSON.stringify(res)}`);
  return res;
};
let seq = 0;
const key = (tag) => `cs-${tag}-${(seq += 1)}`;

function world({ location } = {}) {
  let now = '2026-01-05T09:00:00.000Z';
  const clock = { now: () => now };
  const deps = { store: new SqliteStore({ clock, ...(location === undefined ? {} : { location }) }), clock, ids: sequenceIdGen(), actor: 'studio' };
  const bookOf = (name) => {
    const wid = must(getAction('create_workspace').run(deps, { name, idempotencyKey: key('ws') })).workspaceId;
    const w = { deps, wid, db: deps.store.db, at: (t) => (now = t) };
    w.call = (verb, input = {}) => getAction(verb).run(deps, { workspaceId: wid, ...input });
    w.refuse = (verb, input) => w.call(verb, { ...input, idempotencyKey: key(verb) });
    w.write = (verb, input) => must(w.refuse(verb, input), verb);
    w.set = (k, value) => w.write('settings_set', { key: k, value });
    w.acc = (number) => w.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(wid, number).id;
    w.euros = () => w.write('post_entry', { date: '2026-01-10', source: 'manual', description: 'Beispielrechnung', currency: 'EUR', fxRate: '0.9400', lines: [{ account: w.acc('1100'), debit: 100_000 }, { account: w.acc('3000'), credit: 100_000 }] });
    w.rate = (rate, asOf) => w.write('record_exchange_rate', { baseCurrency: 'EUR', rate, asOf, source: 'manual' }).rateId;
    w.runs = () => w.db.prepare('SELECT * FROM fx_revaluation WHERE workspace_id = ? ORDER BY rowid').all(wid);
    w.entries = () => w.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(wid).n;
    w.net = (number, upTo) =>
      w.db.prepare("SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? AND a.number = ? AND e.status = 'posted' AND e.date <= ?").get(wid, number, upTo).n;
    return w;
  };
  return { ...bookOf('Tannhof Beispiel GmbH'), second: () => bookOf('Zweitbuch Beispiel AG') };
}
const all = (w, table) => w.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();

// --- a corrected revaluation after a reversal ----------------------------------------------------

const DAY = '2026-01-31';
function revalued(w) {
  w.euros();
  w.at('2026-02-03T09:00:00.000Z');
  const rateId = w.rate('0.9300', DAY);
  const run = must(w.call('post_fx_revaluation', { periodEnd: DAY, idempotencyKey: 'first' }));
  return { rateId, run };
}

test('allowed (default): the reversal frees the day, the correction is a new entry at the new rate, and nothing old changes', () => {
  const w = world();
  const { rateId, run } = revalued(w);
  assert.equal(w.net('6949', DAY), 1_000);
  w.write('fx_revaluation_reverse', { runId: run.runId });
  const before = { entries: all(w, 'journal_entry'), lines: all(w, 'journal_line'), run: w.runs()[0] };
  w.write('exchange_rate_correct', { rateId, rate: '0.9500' });
  const second = must(w.call('post_fx_revaluation', { periodEnd: DAY, idempotencyKey: 'second' }));
  assert.notEqual(second.runId, run.runId);
  assert.notEqual(second.entryId, run.entryId);
  assert.equal(second.totalUnrealisedMinor, 1_000);
  assert.equal(w.net('6949', DAY), -1_000, 'the day carries the correction alone');
  assert.equal(w.net('6949', '2026-02-01'), 0, 'and the next day nothing of any of them');
  assert.deepEqual(all(w, 'journal_entry').slice(0, before.entries.length), before.entries);
  assert.deepEqual(all(w, 'journal_line').slice(0, before.lines.length), before.lines);
  assert.deepEqual(w.runs()[0], before.run);
});

test('one day carries one standing revaluation: every other key is refused, and every known key books nothing again', () => {
  const w = world();
  const { run } = revalued(w);
  const post = (idempotencyKey) => w.call('post_fx_revaluation', { periodEnd: DAY, idempotencyKey });
  assert.equal(post('other').error, 'already_posted');
  w.write('fx_revaluation_reverse', { runId: run.runId });
  const atReversal = w.entries();
  // A late retry of the first call is its own answer, never a new revaluation.
  assert.equal(must(post('first')).runId, run.runId);
  assert.equal(w.entries(), atReversal);
  const second = must(post('second'));
  const booked = w.entries();
  assert.equal(must(post('second')).runId, second.runId);
  assert.equal(must(post('first')).runId, run.runId);
  assert.deepEqual([post('third').error, post('third').runId, post('third').reversed], ['already_posted', second.runId, undefined]);
  assert.deepEqual([w.entries(), w.runs().length], [booked, 2]);
  // The table itself holds one standing run per day, whatever a caller does.
  assert.throws(() => w.db.prepare("INSERT INTO fx_revaluation (id, workspace_id, period_end, total_unrealised_minor, idempotency_key, posted_at) SELECT 'twin', workspace_id, period_end, 0, 'twin', posted_at FROM fx_revaluation WHERE id = ?").run(second.runId), /UNIQUE constraint failed/);
  // And the round again: reversed, corrected a second time, each once.
  w.write('fx_revaluation_reverse', { runId: second.runId });
  assert.equal(w.net('6949', DAY), 0);
  const third = must(post('third'));
  assert.equal(new Set([run.entryId, second.entryId, third.entryId]).size, 3);
  assert.equal(w.runs().filter((r) => r.storno_entry_id === null).length, 1);
});

test('the step, the guided year and the month-end list read the standing run, not the reversed one', () => {
  const w = world();
  const { run } = revalued(w);
  const step = () => must(w.call('closing_get', { period: '2026-01' })).steps.find((s) => s.stepId === 'fx').code;
  assert.equal(step(), 'booked');
  w.write('fx_revaluation_reverse', { runId: run.runId });
  assert.equal(step(), 'to_book');
  must(w.call('post_fx_revaluation', { periodEnd: DAY, idempotencyKey: 'second' }));
  assert.equal(step(), 'booked');
});

test('a locked day takes no correction, and another book is untouched', () => {
  const w = world();
  const { run } = revalued(w);
  const other = w.second();
  other.euros();
  other.rate('0.9300', DAY);
  w.write('fx_revaluation_reverse', { runId: run.runId });
  w.write('close_month', { period: '2026-01' });
  const before = [w.entries(), w.runs().length];
  assert.equal(w.call('post_fx_revaluation', { periodEnd: DAY, idempotencyKey: 'second' }).error, 'period_locked');
  assert.deepEqual([w.entries(), w.runs().length], before);
  // Same day, same key, other book: its own first revaluation.
  const theirs = must(other.call('post_fx_revaluation', { periodEnd: DAY, idempotencyKey: 'first' }));
  assert.notEqual(theirs.runId, run.runId);
  assert.equal(other.runs().length, 1);
});

test('§H-TENANT: another book\'s revaluation is neither this day\'s run nor in the way of a reversal here', () => {
  const w = world();
  const other = w.second();
  const { run } = revalued(w);
  other.euros();
  other.rate('0.9200', DAY);
  other.rate('0.9100', '2026-02-28');
  other.write('post_fx_revaluation', { periodEnd: DAY });
  other.at('2026-03-03T09:00:00.000Z');
  other.write('post_fx_revaluation', { periodEnd: '2026-02-28' });
  assert.equal(must(w.call('closing_get', { period: '2026-01' })).steps.find((s) => s.stepId === 'fx').code, 'booked', 'our own run speaks for the day');
  w.write('fx_revaluation_reverse', { runId: run.runId });
  assert.equal(must(w.call('closing_get', { period: '2026-01' })).steps.find((s) => s.stepId === 'fx').code, 'to_book', 'their standing run is not ours');
});

test('gen 36: an old book keeps every run, loses the one-row-per-day constraint and takes a correction', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-reval-g36-'));
  const location = join(dir, 'till.db');
  try {
    const w = world({ location });
    const { run } = revalued(w);
    w.write('fx_revaluation_reverse', { runId: run.runId });
    w.deps.store.close();

    const raw = new Database(location);
    registerAccessGate(raw);
    const now = raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'fx_revaluation'").get().sql;
    const old = now.replace(/CREATE TABLE "?fx_revaluation"?/, 'CREATE TABLE fx_old').replace(/\n\s*\)\s*$/, ',\n  UNIQUE (workspace_id, period_end)\n)');
    raw.exec('DROP INDEX fx_revaluation_one_unreversed');
    raw.exec(old);
    raw.exec('INSERT INTO fx_old SELECT * FROM fx_revaluation');
    raw.exec('DROP TABLE fx_revaluation');
    raw.exec('ALTER TABLE fx_old RENAME TO fx_revaluation');
    raw.pragma('user_version = 35');
    const before = JSON.stringify(raw.prepare('SELECT rowid, * FROM fx_revaluation').all());
    assert.throws(() => raw.exec("INSERT INTO fx_revaluation (id, workspace_id, period_end, total_unrealised_minor, idempotency_key, posted_at) SELECT 'x', workspace_id, period_end, 0, 'x', posted_at FROM fx_revaluation"), /UNIQUE/, 'the fixture is the old shape');
    raw.close();

    const store = new SqliteStore({ location, clock: w.deps.clock });
    assert.equal(store.db.pragma('user_version', { simple: true }), SCHEMA_GENERATION);
    assert.ok(SCHEMA_GENERATION >= 36);
    assert.equal(JSON.stringify(store.db.prepare('SELECT rowid, * FROM fx_revaluation').all()), before, 'no row is rewritten');
    DATA_MIGRATIONS.find((m) => m.generation === 36).apply(store.db);
    assert.equal(JSON.stringify(store.db.prepare('SELECT rowid, * FROM fx_revaluation').all()), before, 'a second run changes nothing');
    const deps = { ...w.deps, store };
    const again = must(getAction('post_fx_revaluation').run(deps, { workspaceId: w.wid, periodEnd: DAY, idempotencyKey: 'second' }));
    assert.notEqual(again.runId, run.runId);
    assert.deepEqual(store.db.pragma('foreign_key_check'), []);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- a year sealed while a rate is missing -------------------------------------------------------

const MISSING = 'closing.year_missing_rates';
/** A book with EUR 1'000.00 open at the year end and no rate near it. */
function yearEnd(w) {
  w.euros();
  w.at('2027-01-20T09:00:00.000Z');
}
const seal = (w, extra = {}, idempotencyKey = key('seal')) => w.call('close_year', { year: '2026', idempotencyKey, ...extra });
const sealed = (w) => w.db.prepare("SELECT COUNT(*) AS n FROM period_lock WHERE workspace_id = ? AND kind = 'hard'").get(w.wid).n;

test('warn (default): the seal names the currencies and writes nothing; seen, it closes once and stays on record', () => {
  const w = world();
  yearEnd(w);
  assert.deepEqual(must(w.call('closing_get', { period: '2026' })).missingRates, { mode: 'warn', periodEnd: '2026-12-31', currencies: ['EUR'] });
  const before = [w.entries(), sealed(w), all(w, 'audit_log').length];
  const no = seal(w);
  assert.deepEqual([no.error, no.currencies, no.periodEnd, no.confirm], ['year_rates_missing', ['EUR'], '2026-12-31', 'missingRatesSeen']);
  assert.equal(seal(w, { missingRatesSeen: [] }).error, 'year_rates_missing');
  assert.equal(seal(w, { overrideMissingRates: ['EUR'] }).error, 'year_rates_missing', 'the other answer is not this one');
  assert.deepEqual([w.entries(), sealed(w), all(w, 'audit_log').length], before);
  const k = key('seen');
  const done = must(seal(w, { missingRatesSeen: ['EUR'] }, k));
  const [row, ...more] = all(w, 'year_close_exception');
  assert.deepEqual([more.length, row.workspace_id, row.year, row.mode, row.currencies, row.reason, row.created_by], [0, w.wid, '2026', 'warn', '["EUR"]', null, 'studio']);
  assert.ok(all(w, 'audit_log').some((a) => a.entity_kind === 'year_close_exception' && a.entity_id === row.id));
  // One key closes once.
  const entries = w.entries();
  assert.equal(must(seal(w, { missingRatesSeen: ['EUR'] }, k)).carryEntryId, done.carryEntryId);
  assert.deepEqual([w.entries(), all(w, 'year_close_exception').length], [entries, 1]);
  assert.throws(() => w.db.prepare("UPDATE year_close_exception SET reason = 'x'").run(), /append_only/);
  assert.throws(() => w.db.prepare('DELETE FROM year_close_exception').run(), /append_only/);
  assert.equal(must(w.call('closing_get', { period: '2026' })).missingRates, null);
});

test('refuse: the year stays open for everybody; one year closes by a person\'s override, with the reason they gave', () => {
  const w = world();
  yearEnd(w);
  w.set(MISSING, 'refuse');
  assert.deepEqual([seal(w).error, seal(w).confirm], ['year_rates_missing', 'overrideMissingRates']);
  assert.equal(seal(w, { missingRatesSeen: ['EUR'] }).error, 'year_rates_missing', 'having seen it is no override');
  const ctx = makeContext(w.deps.store, { workspaceId: w.wid, actor: 'agent', clock: w.deps.clock, ids: w.deps.ids, ...ledgerPorts({ store: w.deps.store, workspaceId: w.wid, ids: w.deps.ids }), capabilities: { assert: () => ({ ok: true }) } });
  assert.equal(closeYearGuarded(ctx, { year: '2026', idempotencyKey: key('agent'), overrideMissingRates: ['EUR'] }).error, 'human_only');
  assert.notEqual(runGoverned({ ...w.deps, actor: 'agent' }, getAction('settings_set'), { workspaceId: w.wid, key: MISSING, value: 'off', idempotencyKey: key('agent') }).value, 'off');
  assert.equal(must(w.call('settings_get', { key: MISSING })).setting.value, 'refuse', 'nor does the agent switch the refusal off');
  assert.equal(sealed(w), 0);
  assert.equal(seal(w, { overrideMissingRates: 'yes' }).error, 'invalid_input');
  must(seal(w, { overrideMissingRates: ['EUR'], overrideReason: '  Konto ist saldiert, Beispiel  ' }));
  const [row] = all(w, 'year_close_exception');
  assert.deepEqual([row.mode, row.reason], ['refuse', 'Konto ist saldiert, Beispiel']);
  assert.equal(sealed(w) > 0, true);
});

test('off asks nothing; a rate or no foreign balance asks nothing either, and then no flag leaves a record', () => {
  const off = world();
  yearEnd(off);
  off.set(MISSING, 'off');
  assert.equal(must(off.call('closing_get', { period: '2026' })).missingRates, null);
  must(seal(off));
  const rated = world();
  yearEnd(rated);
  rated.rate('0.9300', '2026-12-31');
  must(seal(rated, { missingRatesSeen: ['EUR'] }));
  const plain = world();
  plain.at('2027-01-20T09:00:00.000Z');
  must(seal(plain));
  for (const w of [off, rated, plain]) assert.equal(all(w, 'year_close_exception').length, 0);
});

test('§H-TENANT: the missing rate of one book asks nothing of the other, and REST answers like MCP', () => {
  const w = world();
  yearEnd(w);
  const other = w.second();
  must(seal(other));
  const rest = handleRest('close_year', { workspaceId: w.wid, year: '2026', idempotencyKey: key('rest') }, w.deps);
  assert.equal(rest.body.error, 'year_rates_missing');
  assert.equal(all(w, 'year_close_exception').length, 0);
});

test('a refused seal inside the confirmation writes no record of it', () => {
  const w = world();
  yearEnd(w);
  must(seal(w, { missingRatesSeen: ['EUR'] }));
  assert.equal(seal(w, { missingRatesSeen: ['EUR'] }).error, 'year_already_closed');
  assert.equal(all(w, 'year_close_exception').length, 1);
});

/** The other currency, held at the year end without a rate too. */
const dollars = (w) =>
  w.write('post_entry', { date: '2026-02-10', source: 'manual', description: 'Zweite Beispielrechnung', currency: 'USD', fxRate: '0.8500', lines: [{ account: w.acc('1100'), debit: 90_000 }, { account: w.acc('3000'), credit: 90_000 }] });

test('the confirmation names what was seen: a currency missing since is asked again, warn and refuse alike', () => {
  for (const [mode, field] of [['warn', 'missingRatesSeen'], ['refuse', 'overrideMissingRates']]) {
    const w = world();
    yearEnd(w);
    w.set(MISSING, mode);
    dollars(w);
    const no = seal(w, { [field]: ['EUR'] });
    assert.deepEqual([no.error, no.currencies], ['year_rates_missing', ['EUR', 'USD']], mode);
    for (const bad of [true, [1], 'EUR']) assert.equal(seal(w, { [field]: bad }).error, 'invalid_input', mode);
    assert.deepEqual([sealed(w), all(w, 'year_close_exception').length], [0, 0]);
    must(seal(w, { [field]: ['EUR', 'USD'] }));
    assert.equal(all(w, 'year_close_exception')[0].currencies, '["EUR","USD"]');
  }
});

const agent = (w, verb, input) => runGoverned({ ...w.deps, actor: 'agent' }, getAction(verb), { workspaceId: w.wid, idempotencyKey: key('agent'), ...input });
const approve = (w, res) => getAction('approve_drafted_action').run(w.deps, { workspaceId: w.wid, actionId: w.db.prepare("SELECT id FROM agent_action WHERE status = 'pending'").get().id, idempotencyKey: key('approve') });

test('an agent proposes the seal only with the currencies on its card, and an approval confirms no other one', () => {
  const w = world();
  yearEnd(w);
  assert.equal(agent(w, 'close_year', { year: '2026' }).error, 'year_rates_missing');
  assert.equal(agent(w, 'close_year', { year: '2026', missingRatesSeen: ['EUR'] }).drafted, true);
  dollars(w);
  assert.equal(approve(w).ok, false, 'USD was on no card');
  assert.deepEqual([sealed(w), all(w, 'year_close_exception').length], [0, 0]);

  const x = world();
  yearEnd(x);
  x.set(MISSING, 'refuse');
  assert.equal(agent(x, 'close_year', { year: '2026', overrideMissingRates: ['EUR'] }).error, 'human_only');
  assert.equal(x.db.prepare('SELECT COUNT(*) AS n FROM agent_action').get().n, 0, 'nothing waits for a plain approval');
});

test('the guided year asks for the missing rates too, on its own way to the seal', () => {
  const w = world();
  yearEnd(w);
  const run = w.write('checklist_start', { templateId: 'year_close', period: '2026' });
  w.db.prepare("UPDATE checklist_run_item SET status = 'skipped' WHERE run_id = ?").run(run.runId);
  assert.equal(seal(w, { runId: run.runId }).error, 'year_rates_missing');
  assert.equal(sealed(w), 0);
  must(seal(w, { runId: run.runId, missingRatesSeen: ['EUR'] }));
  assert.equal(all(w, 'year_close_exception').length, 1);
});

test('a seal the ledger refuses leaves no record that it was confirmed', () => {
  const w = world();
  yearEnd(w);
  w.db.prepare("UPDATE account SET number = 'x' || number WHERE workspace_id = ? AND number IN ('2970', '2979')").run(w.wid);
  const res = seal(w, { missingRatesSeen: ['EUR'] });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.notEqual(res.error, 'year_rates_missing');
  assert.equal(all(w, 'year_close_exception').length, 0);
});

// --- the words -----------------------------------------------------------------------------------

test('the words of a lock change no lock: every value answers the same codes', () => {
  const w = world();
  w.at('2026-02-03T09:00:00.000Z');
  w.write('close_month', { period: '2026-01' });
  const read = () => must(w.call('closing_get', { period: '2026-01' })).lock.kind;
  for (const value of ['soft_hard', 'closed_firm', 'closed_final']) {
    w.set('closing.lock_words', value);
    assert.equal(read(), 'soft');
  }
  assert.equal(w.refuse('settings_set', { key: 'closing.lock_words', value: 'other' }).ok, false);
});
