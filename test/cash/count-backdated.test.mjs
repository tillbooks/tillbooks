// @ts-nocheck
// D248, a count dated BEFORE a later count of the same Kasse (`cash.backdated_count`): the guard in the one write
// path every count verb shares (`writeCashCount`), its per-call override, the remedy, the damage check on
// `cash_differences`, and §H-TENANT. SYNTHETIC DATA ONLY: every name and figure is invented for this suite.
//
// The defect it pins (UI pass 26.11.2026, money finding d): `record_cash_count` for a day, then `close_cash_day`
// for the day BEFORE it with the same counted amount, booked the whole Kassenfehlbetrag twice. The back-dated
// count's Soll is the posted balance up to its own day, which never holds the later count's difference, so the
// same shortage was corrected once by each count. The seed's dates (24.11. and 23.11.) sit after this suite's
// pinned clock (16.07.2026), so the sequence runs on 14.07. and 13.07.: the same two calls, the same order, the
// same amounts.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { reverseOwnedEntry } from '../../dist/core/ledger/reverseEntry.js';

const call = (deps, workspaceId, name, input = {}) => getAction(name).run(deps, { workspaceId, ...input });
const n = (db, sql, ...a) => db.prepare(sql).get(...a).n;
const LATER = '2026-07-14';
const EARLIER = '2026-07-13';
// The seed's figures: a Soll of CHF 1'313'533.00, counted CHF 12'345.00, a shortfall of CHF 1'301'188.00.
const SOLL = 131_353_300;
const COUNTED = 1_234_500;
const SHORTFALL = COUNTED - SOLL;

function world(name = 'Beispiel Laden GmbH', key = 'ws', shared) {
  const deps = shared ?? freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, name, key);
  const h = { ...deps, actor: 'studio' };
  const run = (verb, input = {}) => call(h, workspaceId, verb, input);
  const set = (k, value) => {
    const r = run('settings_set', { key: k, value, idempotencyKey: `set-${k}-${String(value)}` });
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  const fund = (minor, date = '2026-07-10', k = `fund-${minor}-${date}`) => {
    const r = run('post_entry', {
      date,
      source: 'manual',
      description: 'Bargeld vom Bankkonto',
      lines: [
        { account: accId('1000'), debit: minor },
        { account: accId('1020'), credit: minor },
      ],
      idempotencyKey: k,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r;
  };
  const kasse = () =>
    n(
      deps.store.db,
      `SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ?`,
      workspaceId,
      accId('1000'),
    );
  const fehlbetraege = () =>
    n(
      deps.store.db,
      "SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND status = 'posted' AND ref = 'Kassensturz' AND description LIKE 'Kassenfehlbetrag%'",
      workspaceId,
    );
  return { deps, workspaceId, accId, h, run, set, fund, kasse, fehlbetraege };
}

/** The seed's two calls: count the later day, then close the day before it with the same counted amount. */
function seedSequence(t, closeExtra = {}) {
  t.fund(SOLL);
  const first = t.run('record_cash_count', { day: LATER, countedMinor: COUNTED, reason: 'Wechselgeld nachgezählt', idempotencyKey: 'cap-count-1' });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.count.differenceMinor, SHORTFALL);
  const second = t.run('close_cash_day', { day: EARLIER, countedMinor: COUNTED, reason: 'Tagesabschluss', idempotencyKey: 'cap-close-1', ...closeExtra });
  return { first, second };
}

test('D248 refuse (default): the seed sequence is refused with later_count_exists, one Fehlbetrag, the Kasse at CHF 12\'345.00', () => {
  const t = world();
  const { first, second } = seedSequence(t);
  assert.equal(second.ok, false, JSON.stringify(second));
  assert.equal(second.error, 'later_count_exists');
  assert.equal(second.laterCountId, first.count.id);
  assert.equal(second.laterDay, LATER);
  assert.equal(second.setting, 'cash.backdated_count');
  assert.match(second.reason, /reverse the later count with reverse_cash_count/);
  assert.equal(t.fehlbetraege(), 1, 'exactly ONE Kassenfehlbetrag');
  assert.equal(t.kasse(), COUNTED, "the Kasse reads CHF 12'345.00");
  assert.equal(n(t.deps.store.db, 'SELECT COUNT(*) AS n FROM cash_count WHERE workspace_id = ?', t.workspaceId), 1, 'the refused count stored nothing');
  assert.equal(n(t.deps.store.db, "SELECT COUNT(*) AS n FROM cash_day_event WHERE workspace_id = ? AND action = 'close'", t.workspaceId), 0, 'the close was refused as a whole');
  // record_cash_count takes the same path: the chokepoint covers every count verb.
  const viaRecord = t.run('record_cash_count', { day: EARLIER, countedMinor: COUNTED, idempotencyKey: 'rec-earlier' });
  assert.equal(viaRecord.error, 'later_count_exists');
  // Under refuse a reason does not open it: the setting decides, the reason only serves allow_with_reason.
  const withReason = t.run('record_cash_count', { day: EARLIER, countedMinor: COUNTED, overrideReason: 'nachgetragen', idempotencyKey: 'rec-earlier-r' });
  assert.equal(withReason.error, 'later_count_exists');
  assert.equal(t.fehlbetraege(), 1);
  // The REST twin answers the same refusal.
  const rest = handleRest('record_cash_count', { workspaceId: t.workspaceId, day: EARLIER, countedMinor: COUNTED, idempotencyKey: 'rest-earlier' }, t.h);
  assert.equal(rest.body.error, 'later_count_exists');
  assert.equal(rest.body.laterCountId, first.count.id);
});

test('D248 allow_with_reason: refused without a reason; with one it is audited and books no second difference', () => {
  const t = world();
  t.set('cash.backdated_count', 'allow_with_reason');
  const { first, second } = seedSequence(t);
  assert.equal(second.ok, false);
  assert.equal(second.error, 'override_reason_required');
  assert.equal(second.field, 'overrideReason');
  assert.equal(second.laterCountId, first.count.id);
  assert.equal(t.fehlbetraege(), 1);

  // Round 4: the close does not freeze this evidence into a Z report (count_required, the inline count rolled back);
  // the count itself is stored through record_cash_count.
  const close = t.run('close_cash_day', { day: EARLIER, countedMinor: COUNTED, reason: 'Tagesabschluss', overrideReason: 'Abschluss nachgetragen', idempotencyKey: 'cap-close-2' });
  assert.equal(close.error, 'count_required', JSON.stringify(close));
  const closed = t.run('record_cash_count', { day: EARLIER, countedMinor: COUNTED, reason: 'Tagesabschluss', overrideReason: 'Abschluss nachgetragen', idempotencyKey: 'cap-count-2' });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  const closeAfter = t.run('close_cash_day', { day: EARLIER, idempotencyKey: 'cap-close-3' });
  assert.equal(closeAfter.error, 'count_required');
  assert.deepEqual(closeAfter.unbookedCountIds, [closed.count.id]);
  assert.equal(closed.count.differenceEntryId, null, 'the back-dated count posts no difference entry');
  assert.equal(closed.count.differenceMinor, SHORTFALL, 'the measured difference stays on the count as evidence');
  assert.equal(closed.count.expectedMinor, SOLL);
  assert.match(closed.count.reason, /Abschluss nachgetragen/, 'the override reason is stored on the count');
  assert.equal(t.fehlbetraege(), 1, 'still exactly ONE Kassenfehlbetrag');
  assert.equal(t.kasse(), COUNTED);
  const audited = t.deps.store.db
    .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_kind = 'cash_count' AND entity_id = ? AND action = 'cash.backdated_count_override'")
    .get(t.workspaceId, closed.count.id);
  assert.equal(audited.n, 1, 'the override is its own audit event');
  // The year's totals hold only what was booked.
  const diffs = t.run('cash_differences', { year: '2026' });
  assert.equal(diffs.shortfallMinor, SHORTFALL, 'the shortfall is counted once');
  assert.deepEqual(diffs.overlaps, [], 'nothing was booked twice');
});

test('D248 remedy: reverse_cash_count reverses the later count on ITS day; the back-dated count then books normally', () => {
  const t = world();
  const { first, second } = seedSequence(t);
  assert.equal(second.error, 'later_count_exists');
  const rev = t.run('reverse_cash_count', { countId: first.count.id, reason: 'Kassensturz falsch datiert', idempotencyKey: 'rev-later' });
  assert.equal(rev.ok, true, JSON.stringify(rev));
  assert.equal(rev.reversal.countId, first.count.id);
  const revDates = t.deps.store.db
    .prepare('SELECT date FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = ?')
    .all(t.workspaceId, first.count.differenceEntryId)
    .map((r) => r.date);
  assert.deepEqual(revDates, [LATER], "the difference is reversed on the count's own day");
  assert.equal(t.run('list_cash_counts').counts.find((c) => c.id === first.count.id).reversed, true, 'the count reads reversed');
  assert.equal(t.run('reverse_cash_count', { countId: first.count.id, reason: 'nochmals', idempotencyKey: 'rev-later-2' }).error, 'already_reversed');
  const again = t.run('close_cash_day', { day: EARLIER, countedMinor: COUNTED, reason: 'Tagesabschluss', idempotencyKey: 'cap-close-3' });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.count.differenceMinor, SHORTFALL);
  assert.notEqual(again.count.differenceEntryId, null, 'it books its difference as any count does');
  // The later day re-measured from a clean state: no second correction.
  const recount = t.run('record_cash_count', { day: LATER, countedMinor: COUNTED, idempotencyKey: 'recount-later' });
  assert.equal(recount.ok, true, JSON.stringify(recount));
  assert.equal(recount.count.differenceMinor, 0);
  assert.equal(t.kasse(), COUNTED, 'the shortage is booked once net');
  assert.deepEqual(t.run('cash_differences', { year: '2026' }).overlaps, []);
});

/**
 * The OLD state, built by writing the rows the old `writeCashCount` wrote for the back-dated call (the guard now
 * refuses it in both modes, so no verb can produce it): a posted Kassenfehlbetrag dated the earlier day and a
 * `cash_count` row pointing at it, inserted AFTER the later count.
 */
function oldDoubleBooking(t) {
  t.fund(SOLL);
  const first = t.run('record_cash_count', { day: LATER, countedMinor: COUNTED, reason: 'Wechselgeld nachgezählt', idempotencyKey: 'cap-count-1' });
  assert.equal(first.ok, true, JSON.stringify(first));
  const entry = t.run('post_entry', {
    date: EARLIER,
    ref: 'Kassensturz',
    source: 'manual',
    description: 'Kassenfehlbetrag Kasse 13.07.2026: Tagesabschluss',
    lines: [
      { account: t.accId('6700'), debit: -SHORTFALL },
      { account: t.accId('1000'), credit: -SHORTFALL },
    ],
    idempotencyKey: 'old-cashcount-diff',
  });
  assert.equal(entry.ok, true, JSON.stringify(entry));
  t.deps.store.db
    .prepare(
      `INSERT INTO cash_count (id, workspace_id, register_id, business_day, counted_at, counted_minor, expected_minor, difference_minor,
                               reason, difference_entry_id, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Tagesabschluss', ?, 'studio')`,
    )
    .run(`old-count-${t.workspaceId}`, t.workspaceId, first.count.registerId, EARLIER, '2026-07-16T00:00:00.000Z', COUNTED, SOLL, SHORTFALL, entry.entryId);
  return { first, entryId: entry.entryId };
}

test('D248 damage check: cash_differences.overlaps finds the old double booking and nothing on a clean Kasse', () => {
  const t = world();
  const { first, entryId } = oldDoubleBooking(t);
  assert.equal(t.kasse(), COUNTED + SHORTFALL, 'the old state: the shortage booked twice');
  const before = n(t.deps.store.db, 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?', t.workspaceId);
  const diffs = t.run('cash_differences', { year: '2026' });
  assert.equal(diffs.ok, true, JSON.stringify(diffs));
  assert.deepEqual(diffs.overlaps, [
    {
      registerId: first.count.registerId,
      earlierCountId: `old-count-${t.workspaceId}`,
      earlierDay: EARLIER,
      earlierDifferenceMinor: SHORTFALL,
      earlierEntryId: entryId,
      laterCountId: first.count.id,
      laterDay: LATER,
      laterDifferenceMinor: SHORTFALL,
      laterEntryId: first.count.differenceEntryId,
    },
  ]);
  assert.equal(n(t.deps.store.db, 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?', t.workspaceId), before, 'the check writes nothing');
  const rest = handleRest('cash_differences', { workspaceId: t.workspaceId, year: '2026' }, t.h);
  assert.deepEqual(rest.body.overlaps, diffs.overlaps, 'the REST twin answers the same');
  // Round 3: a count's entry moves only through the count verbs, so reverse_entry refuses it (owned_by).
  const raw = t.run('reverse_entry', { entryId, date: '2026-07-16', reason: 'doppelt gebucht', idempotencyKey: 'rev-old' });
  assert.equal(raw.error, 'owned_by', JSON.stringify(raw));
  assert.equal(raw.verb, 'reverse_cash_count');
  // The remedy, newest first: reversing the later count ends the overlap and the shortage stands once.
  assert.equal(t.run('reverse_cash_count', { countId: first.count.id, reason: 'doppelt gebucht', idempotencyKey: 'rev-old-2' }).ok, true);
  assert.deepEqual(t.run('cash_differences', { year: '2026' }).overlaps, []);
  assert.equal(t.kasse(), COUNTED, 'the shortage is booked once');

  // A clean Kasse: two counts in date order, each with its own difference, is no overlap.
  const c = world('Saubere Kasse AG', 'ws-clean');
  c.fund(50_000);
  assert.equal(c.run('record_cash_count', { day: EARLIER, countedMinor: 49_000, idempotencyKey: 'c1' }).ok, true);
  assert.equal(c.run('record_cash_count', { day: LATER, countedMinor: 48_500, idempotencyKey: 'c2' }).ok, true);
  const clean = c.run('cash_differences', { year: '2026' });
  assert.equal(clean.differences.length, 2);
  assert.deepEqual(clean.overlaps, []);
});

test('D248 §H-TENANT: another workspace\'s later count never blocks and is never reported', () => {
  const t = world();
  const o = world('Andere Firma AG', 'ws-2', t.deps);
  // The other workspace: its own seed sequence, the later count and the old double booking.
  oldDoubleBooking(o);
  assert.equal(o.run('cash_differences', { year: '2026' }).overlaps.length, 1);
  // This workspace counts the earlier day first: nothing of the other workspace is a later count here.
  t.fund(SOLL);
  const own = t.run('record_cash_count', { day: LATER, countedMinor: COUNTED, idempotencyKey: 'own-later' });
  assert.equal(own.ok, true, JSON.stringify(own));
  // A foreign row naming THIS workspace's Kasse and a live entry of it, dated later than any of this workspace's
  // counts: an unfenced query would take it for a later count of this Kasse.
  t.deps.store.db
    .prepare(
      `INSERT INTO cash_count (id, workspace_id, register_id, business_day, counted_at, counted_minor, expected_minor, difference_minor,
                               difference_entry_id, created_by)
       VALUES ('foreign-count', ?, ?, '2026-07-15', '2026-07-16T00:00:00.000Z', 1, 2, -1, ?, 'studio')`,
    )
    .run(o.workspaceId, own.count.registerId, own.count.differenceEntryId);
  // Day 14.07. has this workspace's own later count; 15.07. only the foreign row. A count on 14.07. itself is not
  // back-dated against its own Kasse, and the foreign 15.07. row must not refuse it.
  const sameDay = t.run('record_cash_count', { day: LATER, countedMinor: COUNTED, idempotencyKey: 'own-same-day' });
  assert.equal(sameDay.ok, true, JSON.stringify(sameDay));
  assert.equal(sameDay.count.differenceMinor, 0);
  assert.deepEqual(t.run('cash_differences', { year: '2026' }).overlaps, [], 'the other workspace\'s overlap is never reported here');
  assert.equal(o.run('cash_differences', { year: '2026' }).overlaps.length, 1, 'and stays the other workspace\'s own');
});

// --- round 2 (critic FAIL on 426ea36e0): a later count is one that EXISTS, not one that booked an entry ------------

/**
 * The LEGACY state of a count whose difference entry was reversed raw by `reverse_entry` before round 3 locked it:
 * built through the owned door, which posts exactly the mirror the old raw path posted.
 */
function legacyRawStorno(t, entryId, date) {
  const { store, clock, ids } = t.deps;
  const ctx = makeContext(store, { workspaceId: t.workspaceId, actor: 'studio', clock, ids, ...ledgerPorts({ store, workspaceId: t.workspaceId, ids }) });
  return reverseOwnedEntry(ctx, { entryId, date, idempotencyKey: `legacy-${entryId}` }, 'reverse_cash_count');
}

const kasseThrough = (t, day) =>
  n(
    t.deps.store.db,
    `SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
      WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ? AND e.date <= ?`,
    t.workspaceId,
    t.accId('1000'),
    day,
  );

test('D248 repro (a): a later count with NO difference blocks a back-dated count; the stored later count stays true', () => {
  const t = world();
  t.fund(SOLL);
  const later = t.run('record_cash_count', { day: LATER, countedMinor: SOLL, idempotencyKey: 'zero-later' });
  assert.equal(later.ok, true, JSON.stringify(later));
  assert.equal(later.count.differenceEntryId, null);
  const back = t.run('record_cash_count', { day: EARLIER, countedMinor: COUNTED, idempotencyKey: 'zero-back' });
  assert.equal(back.error, 'later_count_exists', JSON.stringify(back));
  assert.equal(back.laterCountId, later.count.id);
  assert.equal(back.laterEntryId, null);
  assert.equal(t.fehlbetraege(), 0, 'nothing booked');
  assert.equal(t.kasse(), SOLL, 'the 14.07. count of SOLL still matches the books');
  // allow_with_reason: stored as evidence, posts nothing.
  t.set('cash.backdated_count', 'allow_with_reason');
  const allowed = t.run('record_cash_count', { day: EARLIER, countedMinor: COUNTED, overrideReason: 'nachgetragen', idempotencyKey: 'zero-back-2' });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.count.differenceEntryId, null);
  assert.equal(t.kasse(), SOLL);
});

test('D248 repro (a), damage: overlaps reports a booked earlier difference under a later count without one', () => {
  const t = world();
  t.fund(SOLL);
  const later = t.run('record_cash_count', { day: LATER, countedMinor: SOLL, idempotencyKey: 'zero-later' });
  const entry = t.run('post_entry', {
    date: EARLIER,
    source: 'manual',
    description: 'Kassenfehlbetrag Kasse 13.07.2026',
    lines: [
      { account: t.accId('6700'), debit: -SHORTFALL },
      { account: t.accId('1000'), credit: -SHORTFALL },
    ],
    idempotencyKey: 'old-zero-diff',
  });
  assert.equal(entry.ok, true, JSON.stringify(entry));
  t.deps.store.db
    .prepare(
      `INSERT INTO cash_count (id, workspace_id, register_id, business_day, counted_at, counted_minor, expected_minor, difference_minor,
                               difference_entry_id, created_by)
       VALUES ('old-zero', ?, ?, ?, '2026-07-16T00:00:00.000Z', ?, ?, ?, ?, 'studio')`,
    )
    .run(t.workspaceId, later.count.registerId, EARLIER, COUNTED, SOLL, SHORTFALL, entry.entryId);
  const o = t.run('cash_differences', { year: '2026' }).overlaps;
  assert.equal(o.length, 1, JSON.stringify(o));
  assert.equal(o[0].earlierCountId, 'old-zero');
  assert.equal(o[0].laterCountId, later.count.id);
  assert.equal(o[0].laterDifferenceMinor, 0);
  assert.equal(o[0].laterEntryId, null);
});

test('D248 repro (b): a reversal of the later difference dated AFTER its day does not unblock; reverse_cash_count re-measures cleanly', () => {
  const t = world();
  const { first } = seedSequence(t);
  // Round 3: reverse_entry refuses a count's entry (owned_by). A storno booked raw BEFORE that lock existed is the
  // legacy state this test keeps covering, so it is built through the owned door the old raw path was.
  const raw = t.run('reverse_entry', { entryId: first.count.differenceEntryId, date: '2026-07-16', idempotencyKey: 'rev-late-raw' });
  assert.equal(raw.error, 'owned_by', JSON.stringify(raw));
  const late = legacyRawStorno(t, first.count.differenceEntryId, '2026-07-16');
  assert.equal(late.ok, true, JSON.stringify(late));
  const back = t.run('record_cash_count', { day: EARLIER, countedMinor: COUNTED, idempotencyKey: 'b-back' });
  assert.equal(back.error, 'later_count_exists', 'the 14.07. count still stands: its entry was reversed, the count was not');
  // The count's own reversal cancels the late storno and reverses the difference on 14.07.
  const rev = t.run('reverse_cash_count', { countId: first.count.id, reason: 'falsch datiert', idempotencyKey: 'b-rev' });
  assert.equal(rev.ok, true, JSON.stringify(rev));
  assert.equal(kasseThrough(t, LATER), SOLL, 'on 14.07. the Kasse is back at its Soll: nothing of the count remains on that day');
  assert.equal(t.kasse(), SOLL, 'and nothing remains later either');
  const booked = t.run('record_cash_count', { day: EARLIER, countedMinor: COUNTED, idempotencyKey: 'b-back-2' });
  assert.equal(booked.ok, true, JSON.stringify(booked));
  assert.equal(booked.count.differenceMinor, SHORTFALL);
  const recount = t.run('record_cash_count', { day: LATER, countedMinor: COUNTED, idempotencyKey: 'b-recount' });
  assert.equal(recount.ok, true, JSON.stringify(recount));
  assert.equal(recount.count.differenceMinor, 0, 'the re-count finds no second difference');
  assert.equal(t.kasse(), COUNTED, 'the shortage is corrected exactly once');
});

test('D248 repro (c): under allow_with_reason a count across the fiscal year end is refused with later_count_other_period', () => {
  const t = world();
  t.set('cash.backdated_count', 'allow_with_reason');
  t.fund(SOLL, '2025-12-20');
  const later = t.run('record_cash_count', { day: '2026-01-05', countedMinor: COUNTED, idempotencyKey: 'c-later' });
  assert.equal(later.ok, true, JSON.stringify(later));
  const back = t.run('record_cash_count', { day: '2025-12-31', countedMinor: COUNTED, overrideReason: 'Jahresende nachgetragen', idempotencyKey: 'c-back' });
  assert.equal(back.error, 'later_count_other_period', JSON.stringify(back));
  assert.equal(back.laterCountId, later.count.id);
  assert.equal(back.laterDay, '2026-01-05');
  assert.equal(n(t.deps.store.db, 'SELECT COUNT(*) AS n FROM cash_count WHERE workspace_id = ?', t.workspaceId), 1, 'nothing stored');
  assert.equal(t.kasse(), COUNTED);
});

test('D248 repro (c): under allow_with_reason a count whose day lies in a closed period is refused with later_count_other_period', () => {
  const t = world();
  t.set('cash.backdated_count', 'allow_with_reason');
  t.fund(SOLL, '2026-06-20');
  const later = t.run('record_cash_count', { day: LATER, countedMinor: COUNTED, idempotencyKey: 'p-later' });
  assert.equal(later.ok, true, JSON.stringify(later));
  const lock = t.run('lock_period', { period: '2026-06', kind: 'hard', reason: 'Monatsabschluss', idempotencyKey: 'p-lock' });
  assert.equal(lock.ok, true, JSON.stringify(lock));
  const back = t.run('record_cash_count', { day: '2026-06-30', countedMinor: COUNTED, overrideReason: 'nachgetragen', idempotencyKey: 'p-back' });
  assert.equal(back.error, 'later_count_other_period', JSON.stringify(back));
});

test('D248 closed later day: the refusal names reopening it before the reversal', () => {
  const t = world();
  t.fund(SOLL);
  const close = t.run('close_cash_day', { day: LATER, countedMinor: COUNTED, idempotencyKey: 'cl-later' });
  assert.equal(close.ok, true, JSON.stringify(close));
  const back = t.run('record_cash_count', { day: EARLIER, countedMinor: COUNTED, idempotencyKey: 'cl-back' });
  assert.equal(back.error, 'later_count_exists');
  assert.deepEqual(back.reopenDays, [LATER]);
  assert.match(back.reason, /reopen/);
  assert.equal(t.run('reverse_cash_count', { countId: close.count.id, reason: 'x', idempotencyKey: 'cl-rev' }).error, 'cash_day_closed');
});

test('D248 holds: a second count on the same day is no back-dated count', () => {
  const t = world();
  t.fund(SOLL);
  assert.equal(t.run('record_cash_count', { day: LATER, countedMinor: COUNTED, idempotencyKey: 's1' }).ok, true);
  const second = t.run('record_cash_count', { day: LATER, countedMinor: COUNTED, idempotencyKey: 's2' });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.count.differenceMinor, 0);
  assert.equal(t.kasse(), COUNTED);
});

test('D248 holds: with two later counts the newest is named and reversed first', () => {
  const t = world();
  t.fund(SOLL);
  const mid = t.run('record_cash_count', { day: LATER, countedMinor: COUNTED, idempotencyKey: 'm1' });
  const last = t.run('record_cash_count', { day: '2026-07-15', countedMinor: COUNTED, idempotencyKey: 'm2' });
  const back = t.run('record_cash_count', { day: EARLIER, countedMinor: COUNTED, idempotencyKey: 'm3' });
  assert.equal(back.error, 'later_count_exists');
  assert.equal(back.laterCountId, last.count.id, 'the newest later count is the one to reverse first');
  assert.deepEqual(back.laterCountIds, [last.count.id, mid.count.id]);
  const outOfOrder = t.run('reverse_cash_count', { countId: mid.count.id, reason: 'x', idempotencyKey: 'm-rev-mid' });
  assert.equal(outOfOrder.error, 'later_count_exists', 'a count under a later count is not reversed out of order');
  assert.equal(t.run('reverse_cash_count', { countId: last.count.id, reason: 'x', idempotencyKey: 'm-rev-last' }).ok, true);
  assert.equal(t.run('reverse_cash_count', { countId: mid.count.id, reason: 'x', idempotencyKey: 'm-rev-mid-2' }).ok, true);
  const now = t.run('record_cash_count', { day: EARLIER, countedMinor: COUNTED, idempotencyKey: 'm4' });
  assert.equal(now.ok, true, JSON.stringify(now));
  assert.equal(t.kasse(), COUNTED);
});

test('D248 holds: idempotent replays in both modes, exactly one audit row, surplusAsSale refused', () => {
  const t = world();
  const { first } = seedSequence(t);
  const r1 = t.run('record_cash_count', { day: EARLIER, countedMinor: COUNTED, idempotencyKey: 'idem-1' });
  const r2 = t.run('record_cash_count', { day: EARLIER, countedMinor: COUNTED, idempotencyKey: 'idem-1' });
  assert.equal(r1.error, 'later_count_exists');
  assert.equal(r2.error, 'later_count_exists', 'a refusal is not memoised and stays a refusal');
  const replayFirst = t.run('record_cash_count', { day: LATER, countedMinor: COUNTED, reason: 'Wechselgeld nachgezählt', idempotencyKey: 'cap-count-1' });
  assert.equal(replayFirst.count.id, first.count.id, 'the stored count replays');
  t.set('cash.backdated_count', 'allow_with_reason');
  const sale = t.run('record_cash_count', { day: EARLIER, countedMinor: SOLL * 2, surplusAsSale: { reason: 'Verkauf' }, overrideReason: 'x', idempotencyKey: 'idem-sale' });
  assert.equal(sale.error, 'invalid_input');
  assert.equal(sale.field, 'surplusAsSale');
  const a1 = t.run('record_cash_count', { day: EARLIER, countedMinor: COUNTED, overrideReason: 'nachgetragen', idempotencyKey: 'idem-2' });
  const a2 = t.run('record_cash_count', { day: EARLIER, countedMinor: COUNTED, overrideReason: 'nachgetragen', idempotencyKey: 'idem-2' });
  assert.equal(a1.ok, true, JSON.stringify(a1));
  assert.equal(a2.count.id, a1.count.id, 'the allowed count replays');
  assert.equal(n(t.deps.store.db, 'SELECT COUNT(*) AS n FROM cash_count WHERE workspace_id = ? AND business_day = ?', t.workspaceId, EARLIER), 1);
  assert.equal(
    n(t.deps.store.db, "SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND action = 'cash.backdated_count_override'", t.workspaceId),
    1,
    'exactly one audit row',
  );
  assert.equal(t.fehlbetraege(), 1);
});

test('D248 security: reversing a count on a closed day is refused before any write, whatever its difference', () => {
  const t = world();
  t.fund(SOLL);
  // A zero-difference count posts nothing, so only the verb's own seal check can stop its reversal.
  const close = t.run('close_cash_day', { day: LATER, countedMinor: SOLL, idempotencyKey: 'sec-close' });
  assert.equal(close.ok, true, JSON.stringify(close));
  assert.equal(close.count.differenceEntryId, null);
  const rows = () => n(t.deps.store.db, 'SELECT COUNT(*) AS n FROM cash_count_reversal WHERE workspace_id = ?', t.workspaceId);
  const entries = () => n(t.deps.store.db, 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?', t.workspaceId);
  const before = entries();
  const zero = t.run('reverse_cash_count', { countId: close.count.id, reason: 'falsch', idempotencyKey: 'sec-rev' });
  assert.equal(zero.error, 'cash_day_closed', JSON.stringify(zero));
  assert.deepEqual(zero.reopenDays, [LATER]);
  assert.match(zero.reason, /reopen/);
  assert.equal(rows(), 0, 'no reversal row');
  assert.equal(entries(), before, 'no entry');
  // A count under a LATER closed day: its reversal on its own day would move the frozen Z balance.
  const t2 = world('Zweite Kasse AG', 'ws-sec2');
  t2.fund(SOLL);
  const early = t2.run('record_cash_count', { day: EARLIER, countedMinor: COUNTED, idempotencyKey: 'sec2-count' });
  assert.equal(early.ok, true, JSON.stringify(early));
  assert.equal(t2.run('close_cash_day', { day: LATER, idempotencyKey: 'sec2-close', countedMinor: COUNTED }).ok, true);
  const laterCount = t2.run('list_cash_counts').counts.find((c) => c.businessDay === LATER);
  const entries2 = n(t2.deps.store.db, 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?', t2.workspaceId);
  const refused = t2.run('reverse_cash_count', { countId: laterCount.id, reason: 'x', idempotencyKey: 'sec2-rev-later' });
  assert.equal(refused.error, 'cash_day_closed', JSON.stringify(refused));
  assert.equal(n(t2.deps.store.db, 'SELECT COUNT(*) AS n FROM cash_count_reversal WHERE workspace_id = ?', t2.workspaceId), 0);
  assert.equal(n(t2.deps.store.db, 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?', t2.workspaceId), entries2);
});

test('D248 security: reversing a count in a closed period is refused before any write', () => {
  const t = world();
  t.fund(SOLL, '2026-06-20');
  const c = t.run('record_cash_count', { day: '2026-06-30', countedMinor: SOLL, idempotencyKey: 'per-count' });
  assert.equal(c.ok, true, JSON.stringify(c));
  assert.equal(t.run('lock_period', { period: '2026-06', kind: 'hard', reason: 'Monatsabschluss', idempotencyKey: 'per-lock' }).ok, true);
  const r = t.run('reverse_cash_count', { countId: c.count.id, reason: 'x', idempotencyKey: 'per-rev' });
  assert.equal(r.error, 'period_locked', JSON.stringify(r));
  assert.equal(n(t.deps.store.db, 'SELECT COUNT(*) AS n FROM cash_count_reversal WHERE workspace_id = ?', t.workspaceId), 0);
});
