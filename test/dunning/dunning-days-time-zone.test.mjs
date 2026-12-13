// A15 money path: every remaining dunning day follows the book's own `time.zone` (D172), the owner's answer after the
// D254 landing (08.12.2026, "Yes, same rule"). D254 already cut the forecast's day, the posting day and the
// changed-since-issue check in the book's zone; these are the rest:
//  - the "today" of `propose_dunning_run` (the run date, so the letter date) and its future-`asOf` clamp;
//  - the "today" of `issue_dunning_run` (the fee's posting date);
//  - the day a period-locked fee is recovered (its posting date) and the period check of an ambiguous issue replay;
//  - the day `dunning_fee_reverse` posts its mirror on (and its period check);
//  - the date of a letter re-dated under `dunning.letter_date = today` (D174, `letterDateOf`);
//  - the day the previous level was issued, the anchor of the K-60 minimum interval.
//
// Each case runs just after local midnight (23:30 UTC on 30.11 is 00:30 on 01.12 in Zurich, CET) under the default
// Europe/Zurich, where the day is the local one, and under `time.zone = UTC`, where the UTC day stands.
//
// SYNTHETIC BY CONSTRUCTION: invented names, addresses and amounts; a published-format test QR-IBAN.

import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';

import { getAction, wiredContext } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';
import { verbFeeMirrorDay } from '../../dist/core/dunning/feeChain.js';

const call = (deps, name, input) => getAction(name).run(deps, input);

function must(res, what) {
  assert.equal(res?.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

/** 00:30 on 01.12.2026 in Zurich (CET, UTC+1), still 30.11 in UTC. */
const AFTER_LOCAL_MIDNIGHT = '2026-11-30T23:30:00.000Z';
const NOV_30_MORNING = '2026-11-30T08:00:00.000Z';
const FEE = 2000;

/**
 * One book on a clock the test moves, one customer with one overdue invoice (due 01.10.2026), a reminder policy whose
 * first level books a Mahngebühr of 20.00. `zone` undefined keeps the default (Europe/Zurich).
 */
function world(name, { zone, fee = true, minInterval = 0, at = NOV_30_MORNING, shared } = {}) {
  let now = at;
  const clock = shared?.deps.clock ?? { now: () => now };
  const store = shared?.store ?? new SqliteStore({ clock });
  const deps = shared?.deps ?? { store, clock, ids: sequenceIdGen(), actor: 'studio' };
  const workspaceId = getAction('create_workspace').run(deps, { name, idempotencyKey: `${name}-ws` }).workspaceId;
  pinLegacyIssue(store.db, workspaceId);
  must(call(deps, 'vat_seed_defaults', { workspaceId }), 'vat_seed_defaults');
  must(call(deps, 'set_vat_method', { workspaceId, vatMethod: 'effektiv', vatAccounting: 'soll' }), 'set_vat_method');
  must(
    call(deps, 'set_creditor_profile', {
      workspaceId,
      creditorName: 'Beispiel Werkstatt GmbH',
      address: { street: 'Lindenweg', buildingNo: '4', zip: '8400', town: 'Winterthur', country: 'CH' },
      qrIban: 'CH4431999123000889012',
    }),
    'set_creditor_profile',
  );
  if (zone !== undefined) {
    must(call(deps, 'settings_set', { workspaceId, key: 'time.zone', value: zone, reason: 'Testfall', idempotencyKey: `${name}-tz` }), 'time.zone');
  }
  const customerId = must(
    call(deps, 'create_contact', {
      workspaceId,
      partyRole: 'customer',
      name: 'Fiktiv Kundin AG',
      address: { street: 'Feldstrasse', houseNo: '9', zip: '3000', city: 'Bern', country: 'CH' },
      email: 'buchhaltung@kundin.example',
      idempotencyKey: `${name}-contact`,
    }),
    'create_contact',
  ).contact.id;
  const feeAccount = store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '3600'").get(workspaceId).id;
  const base = { bookFee: false, feeMinor: 0, feeIncomeAccountId: null, interestBp: 500, deadlineDays: 10, showInterest: false };
  const level1 = fee ? { ...base, bookFee: true, feeMinor: FEE, feeIncomeAccountId: feeAccount } : base;
  must(
    call(deps, 'set_dunning_config', {
      workspaceId,
      levels: [
        { level: 1, daysOverdue: 10, ...level1 },
        { level: 2, daysOverdue: 20, minIntervalDays: minInterval, ...base },
        { level: 3, daysOverdue: 30, minIntervalDays: minInterval, ...base },
      ],
      idempotencyKey: `${name}-cfg`,
    }),
    'set_dunning_config',
  );
  const documentId = must(
    call(deps, 'create_document', {
      workspaceId,
      type: 'invoice',
      contactId: customerId,
      currency: 'CHF',
      dueDate: '2026-10-01',
      lines: [{ description: 'Reparatur', unitPriceMinor: 100000, taxCode: 'UST81' }],
      idempotencyKey: `${name}-doc`,
    }),
    'create_document',
  ).document.id;
  // The invoice issues on a fixed morning, whatever the case's own clock, so its date never depends on the zone.
  const setNow = shared?.setNow ?? ((iso) => (now = iso));
  setNow('2026-09-15T08:00:00.000Z');
  must(call(deps, 'issue_invoice', { workspaceId, invoiceId: documentId, idempotencyKey: `${name}-issue` }), 'issue_invoice');
  setNow(at);
  return { deps, store, workspaceId, customerId, documentId, setNow };
}

const propose = (w, key, extra = {}) => call(w.deps, 'propose_dunning_run', { workspaceId: w.workspaceId, idempotencyKey: key, ...extra });
const issue = (w, runId, key) => call(w.deps, 'issue_dunning_run', { workspaceId: w.workspaceId, runId, confirmed: true, idempotencyKey: key });
const reverse = (w, runId, key, extra = {}) =>
  call(w.deps, 'dunning_fee_reverse', { workspaceId: w.workspaceId, runId, reason: 'Gebühr erlassen', idempotencyKey: key, ...extra });
const view = (w, runId) => must(call(w.deps, 'get_dunning_run', { workspaceId: w.workspaceId, runId }), 'get_dunning_run');
const entryDate = (w, entryId) =>
  w.store.db.prepare('SELECT date FROM journal_entry WHERE workspace_id = ? AND id = ?').get(w.workspaceId, entryId).date;
const feeEntryOf = (w, runId) =>
  w.store.db.prepare('SELECT fee_entry_id AS id FROM dunning_run WHERE workspace_id = ? AND id = ?').get(w.workspaceId, runId).id;
const lockNovember = (w, k) => must(call(w.deps, 'lock_period', { workspaceId: w.workspaceId, period: '2026-11', kind: 'hard', idempotencyKey: k }), 'lock');

/** The letter's visible text: every content stream of the PDF, inflated when it is compressed. */
function pdfText(w, runId, debtorId) {
  const raw = Buffer.from(must(call(w.deps, 'get_dunning_pdf', { workspaceId: w.workspaceId, runId, debtorId }), 'pdf').pdf.base64, 'base64');
  let text = raw.toString('latin1');
  const re = /stream\r?\n/g;
  let m;
  while ((m = re.exec(raw.toString('latin1'))) !== null) {
    const start = m.index + m[0].length;
    const end = raw.indexOf('endstream', start);
    try {
      text += inflateSync(raw.subarray(start, end)).toString('latin1');
    } catch {
      /* an uncompressed or binary stream: already in `text` */
    }
  }
  return text;
}

// --- propose: the run date and the future-asOf clamp -------------------------------------------------------------

test('owner 08.12.2026: a run proposed just after local midnight carries the book\'s local day (Europe/Zurich, the default)', () => {
  const w = world('tz-propose-zh', { at: AFTER_LOCAL_MIDNIGHT });
  const res = must(propose(w, 'p'), 'propose');
  assert.equal(view(w, res.runId).runDate, '2026-12-01', 'the run date is 01.12, the local day, not the UTC 30.11');
  // The clamp reads the same day: the local today is not "in the future".
  const w2 = world('tz-propose-zh-asof', { at: AFTER_LOCAL_MIDNIGHT });
  const explicit = must(propose(w2, 'p', { asOf: '2026-12-01' }), 'propose asOf today');
  assert.equal(view(w2, explicit.runId).runDate, '2026-12-01');
  const tomorrow = propose(w2, 'p2', { asOf: '2026-12-02' });
  assert.equal(tomorrow.ok, false);
  assert.equal(tomorrow.reason, 'asOf_in_future', 'a day after the local today stays refused');
});

test('owner 08.12.2026: under time.zone = UTC the same instant proposes on the UTC day', () => {
  const w = world('tz-propose-utc', { zone: 'UTC', at: AFTER_LOCAL_MIDNIGHT });
  const res = must(propose(w, 'p'), 'propose');
  assert.equal(view(w, res.runId).runDate, '2026-11-30', 'the UTC day');
  const ahead = propose(w, 'p2', { asOf: '2026-12-01' });
  assert.equal(ahead.ok, false);
  assert.equal(ahead.reason, 'asOf_in_future', 'under UTC, 01.12 is still tomorrow');
});

// --- issue: the fee's posting date, on the first day of a month -------------------------------------------------

test('owner 08.12.2026: a fee issued just after local midnight on 01.12 posts in December under Europe/Zurich', () => {
  const w = world('tz-issue-zh');
  const runId = must(propose(w, 'p'), 'propose').runId;
  assert.equal(view(w, runId).runDate, '2026-11-30', 'premise: proposed on the morning of 30.11');
  w.setNow(AFTER_LOCAL_MIDNIGHT);
  const issued = must(issue(w, runId, 'i'), 'issue');
  assert.equal(issued.feeSkippedReason ?? null, null);
  assert.equal(entryDate(w, feeEntryOf(w, runId)), '2026-12-01', 'the Mahngebühr lands on 01.12, in the new month');
  // Idempotent: the replay answers the same run and books nothing more.
  const entries = w.store.db.prepare("SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND source = 'dunning'").get(w.workspaceId).n;
  must(issue(w, runId, 'i'), 'replay');
  assert.equal(
    w.store.db.prepare("SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND source = 'dunning'").get(w.workspaceId).n,
    entries,
    'a replay posts nothing',
  );
});

test('owner 08.12.2026: under time.zone = UTC the fee issued at the same instant keeps the UTC day (November)', () => {
  const w = world('tz-issue-utc', { zone: 'UTC' });
  const runId = must(propose(w, 'p'), 'propose').runId;
  w.setNow(AFTER_LOCAL_MIDNIGHT);
  must(issue(w, runId, 'i'), 'issue');
  assert.equal(entryDate(w, feeEntryOf(w, runId)), '2026-11-30');
});

// --- recovery of a period-locked fee, and the ambiguous replay's period check -----------------------------------

/** A run issued on 30.11 while November was locked: its fee is deferred (`period_locked`). */
function deferredFee(name, zone) {
  const w = world(name, { zone });
  lockNovember(w, `${name}-lock`);
  const runId = must(propose(w, 'p'), 'propose').runId;
  const issued = must(issue(w, runId, 'i'), 'issue');
  assert.equal(issued.feeSkippedReason, 'period_locked', 'premise: the fee was deferred by the lock');
  return { w, runId };
}

test('owner 08.12.2026: just after local midnight the deferred fee recovers into December while November stays locked (Europe/Zurich)', () => {
  const { w, runId } = deferredFee('tz-recover-zh');
  w.setNow(AFTER_LOCAL_MIDNIGHT);
  // The ambiguous replay (the issue's own key) reads the same day: December is open, so it refuses to guess.
  const ambiguous = issue(w, runId, 'i');
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.error, 'recovery_needs_its_own_key', 'the period check reads the local day (open December)');
  const recovered = must(issue(w, runId, 'recover'), 'recover');
  assert.equal(recovered.feeRecovered, true);
  assert.equal(entryDate(w, feeEntryOf(w, runId)), '2026-12-01', 'the recovered fee posts on 01.12');
});

test('owner 08.12.2026: under time.zone = UTC the same instant is still locked November, nothing recovers', () => {
  const { w, runId } = deferredFee('tz-recover-utc', 'UTC');
  w.setNow(AFTER_LOCAL_MIDNIGHT);
  const replay = must(issue(w, runId, 'i'), 'the issue memo replays while the period is locked');
  assert.equal(replay.feeSkippedReason, 'period_locked');
  const recovered = issue(w, runId, 'recover');
  assert.equal(recovered.ok, false);
  assert.equal(recovered.error, 'period_locked', 'the UTC day 30.11 is in the locked November');
  assert.equal(feeEntryOf(w, runId), null, 'nothing booked');
});

// --- the fee's reversal, and the re-dated letter (D174 `letterDateOf`) ------------------------------------------

test('owner 08.12.2026: a fee reversed just after local midnight posts its mirror on 01.12 and re-dates the letter 01.12 (Europe/Zurich)', () => {
  const w = world('tz-reverse-zh');
  must(call(w.deps, 'settings_set', { workspaceId: w.workspaceId, key: 'dunning.letter_date', value: 'today', reason: 'Testfall', idempotencyKey: 'ld' }), 'letter_date');
  const runId = must(propose(w, 'p'), 'propose').runId;
  must(issue(w, runId, 'i'), 'issue');
  assert.equal(entryDate(w, feeEntryOf(w, runId)), '2026-11-30', 'premise: the fee booked on 30.11');
  // November is closed after the fee booked: the mirror must find an open day, which under Zurich is 01.12.
  lockNovember(w, 'lock');
  w.setNow(AFTER_LOCAL_MIDNIGHT);
  const res = must(reverse(w, runId, 'r'), 'reverse');
  assert.equal(entryDate(w, res.reversalEntryId), '2026-12-01', 'the mirror posts on the local day, in December');
  assert.equal(entryDate(w, feeEntryOf(w, runId)), '2026-11-30', 'the original entry keeps its date');
  assert.equal(res.letterDate, 'today');
  assert.equal(view(w, runId).debtors[0].letterDate, '2026-12-01', 'the re-dated letter carries the local day');
  assert.match(pdfText(w, runId, w.customerId), /01\.12\.2026/, 'the letter prints 01.12.2026');
});

test('owner 08.12.2026: under time.zone = UTC the reversal at the same instant reads the UTC day', () => {
  const w = world('tz-reverse-utc', { zone: 'UTC' });
  must(call(w.deps, 'settings_set', { workspaceId: w.workspaceId, key: 'dunning.letter_date', value: 'today', reason: 'Testfall', idempotencyKey: 'ld' }), 'letter_date');
  const runId = must(propose(w, 'p'), 'propose').runId;
  must(issue(w, runId, 'i'), 'issue');
  w.setNow(AFTER_LOCAL_MIDNIGHT);
  const res = must(reverse(w, runId, 'r'), 'reverse');
  assert.equal(entryDate(w, res.reversalEntryId), '2026-11-30');
  assert.equal(view(w, runId).debtors[0].letterDate, '2026-11-30');
  // And the period check reads the same UTC day: with November locked the reversal is refused.
  const w2 = world('tz-reverse-utc-locked', { zone: 'UTC' });
  const run2 = must(propose(w2, 'p'), 'propose').runId;
  must(issue(w2, run2, 'i'), 'issue');
  lockNovember(w2, 'lock');
  w2.setNow(AFTER_LOCAL_MIDNIGHT);
  const refused = reverse(w2, run2, 'r');
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'period_locked');
});

// --- the K-60 interval anchor: the day the previous level was issued --------------------------------------------

/**
 * Level 1 issued at 22:30 UTC on 14.10 (00:30 on 15.10 in Zurich, CEST); level 2 needs 10 days since. On the morning
 * of 24.10 that is 10 days from the UTC day and 9 from the local one.
 */
function level2After(name, zone) {
  const w = world(name, { zone, fee: false, minInterval: 10, at: '2026-10-14T22:30:00.000Z' });
  const first = must(propose(w, 'p1'), 'propose level 1').runId;
  must(issue(w, first, 'i1'), 'issue level 1');
  w.setNow('2026-10-24T08:00:00.000Z');
  return { w, res: must(propose(w, 'p2'), 'propose on 24.10') };
}

test('owner 08.12.2026: the K-60 interval counts from the local day the previous letter was issued (Europe/Zurich)', () => {
  const { w, res } = level2After('tz-k60-zh');
  assert.equal(res.runId, null, 'issued on 15.10 local: on 24.10 only 9 of the 10 days have passed');
  w.setNow('2026-10-25T08:00:00.000Z');
  const next = must(propose(w, 'p3'), 'propose on 25.10');
  assert.equal(view(w, next.runId).items[0].level, 2, 'a day later the second level is due');
});

test('owner 08.12.2026: under time.zone = UTC the interval counts from the UTC day of the issue', () => {
  const { w, res } = level2After('tz-k60-utc', 'UTC');
  assert.notEqual(res.runId, null, 'issued on 14.10 UTC: on 24.10 the 10 days have passed');
  assert.equal(view(w, res.runId).items[0].level, 2);
});

// --- §H-TENANT: the zone is the book's own, read per workspace --------------------------------------------------

test('owner 08.12.2026, §H-TENANT: two books in one store, one on Europe/Zurich and one on UTC, each cut by its own zone', () => {
  const zh = world('tz-tenant-zh', { at: AFTER_LOCAL_MIDNIGHT });
  const utc = world('tz-tenant-utc', { zone: 'UTC', at: AFTER_LOCAL_MIDNIGHT, shared: zh });
  assert.equal(utc.store, zh.store, 'premise: one store, two workspaces');
  const a = must(propose(zh, 'p'), 'propose Zurich book');
  const b = must(propose(utc, 'p'), 'propose UTC book');
  assert.equal(view(zh, a.runId).runDate, '2026-12-01', 'the Zurich book proposes on its local day');
  assert.equal(view(utc, b.runId).runDate, '2026-11-30', 'the UTC book on the UTC day, not its neighbour\'s zone');
  must(issue(zh, a.runId, 'i'), 'issue Zurich');
  must(issue(utc, b.runId, 'i'), 'issue UTC');
  assert.equal(entryDate(zh, feeEntryOf(zh, a.runId)), '2026-12-01');
  assert.equal(entryDate(utc, feeEntryOf(utc, b.runId)), '2026-11-30');
  // Each book sees only its own run (the workspace filter on the run read).
  const cross = call(zh.deps, 'get_dunning_run', { workspaceId: zh.workspaceId, runId: b.runId });
  assert.equal(cross.ok, false, 'another book\'s run is not readable');
});

// --- the READERS of the moved dates (critic r1 on this unit, coordinator calls 08.12.2026) -----------------------
//
// The writers above moved the fee entry, the mirror and the letter to the book's day; every reader that compares them
// against "today" moved with them: a fee's liveness for a payment (`payment.ts` readTarget), the matching candidates
// (`matching.ts`), and A16's default as-of day (`openItems.ts` defaultAsOf).

const bankOf = (w) => w.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1020'").get(w.workspaceId).id;
const feeItemOf = (w, runId) =>
  w.store.db.prepare('SELECT id FROM dunning_item WHERE workspace_id = ? AND run_id = ? AND fee_booked = 1').get(w.workspaceId, runId).id;
const payFee = (w, itemId, key) =>
  call(w.deps, 'record_payment', {
    workspaceId: w.workspaceId,
    direction: 'incoming',
    date: '2026-12-01',
    amountMinor: FEE,
    bankAccountId: bankOf(w),
    counterpartyKind: 'customer',
    counterpartyId: w.customerId,
    allocations: [{ dunningItemId: itemId, amountMinor: FEE }],
    intent: 'post_payment',
    idempotencyKey: key,
  });
const feeCandidates = (w) =>
  must(
    call(w.deps, 'suggest_payment_matches', { workspaceId: w.workspaceId, direction: 'incoming', amountMinor: FEE, counterpartyId: w.customerId }),
    'suggest_payment_matches',
  ).candidates.filter((c) => c.targetKind === 'dunning_fee');
/** The Mahngebühr the OP-Liste (no `asOf`: its default day) carries on the invoice's row. */
const openFeeMinor = (w) =>
  must(call(w.deps, 'list_open_items', { workspaceId: w.workspaceId }), 'list_open_items').items.find((i) => i.documentId === w.documentId).dunningFeeMinor;
const ledger1100 = (w) =>
  w.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS n FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id
         JOIN account a ON a.id = l.account_id AND a.workspace_id = e.workspace_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND a.number = '1100'`,
    )
    .get(w.workspaceId).n;

/** A fee booked on the morning of 30.11 and reversed at 23:30 UTC (00:30 on 01.12 in Zurich). */
function reversedAfterLocalMidnight(name, zone) {
  const w = world(name, { zone });
  const runId = must(propose(w, 'p'), 'propose').runId;
  must(issue(w, runId, 'i'), 'issue');
  const itemId = feeItemOf(w, runId);
  w.setNow(AFTER_LOCAL_MIDNIGHT);
  const res = must(reverse(w, runId, 'r'), 'reverse');
  w.setNow('2026-11-30T23:40:00.000Z');
  return { w, runId, itemId, mirrorDate: entryDate(w, res.reversalEntryId) };
}

for (const [zone, label, mirror] of [
  [undefined, 'Europe/Zurich', '2026-12-01'],
  ['UTC', 'UTC', '2026-11-30'],
]) {
  test(`critic r1 probe: a fee reversed just after local midnight cannot be paid ten minutes later (${label})`, () => {
    const { w, itemId, mirrorDate } = reversedAfterLocalMidnight(`tz-pay-reversed-${label}`, zone);
    assert.equal(mirrorDate, mirror, 'premise: the mirror is dated the book\'s day');
    const before = ledger1100(w);
    const paid = payFee(w, itemId, 'pay');
    assert.equal(paid.ok, false, `a reversed fee is not settleable: ${JSON.stringify(paid)}`);
    assert.equal(paid.error, 'dunning_fee_not_settleable');
    assert.equal(ledger1100(w), before, '1100 is untouched: no credit nothing backs');
  });

  test(`critic r1: a reversed fee is no payment candidate and no open item ten minutes later (${label})`, () => {
    const { w } = reversedAfterLocalMidnight(`tz-cand-reversed-${label}`, zone);
    assert.deepEqual(feeCandidates(w), [], 'the matcher offers no reversed fee');
    assert.equal(openFeeMinor(w), 0, 'the OP-Liste (default as-of day) carries no reversed fee');
  });
}

test('critic r1: a fee issued just after local midnight is live, payable and offered at once (Europe/Zurich)', () => {
  const w = world('tz-pay-fresh-zh');
  const runId = must(propose(w, 'p'), 'propose').runId;
  w.setNow(AFTER_LOCAL_MIDNIGHT);
  must(issue(w, runId, 'i'), 'issue');
  assert.equal(entryDate(w, feeEntryOf(w, runId)), '2026-12-01', 'premise: the fee is dated the local 01.12');
  w.setNow('2026-11-30T23:40:00.000Z');
  assert.equal(feeCandidates(w).length, 1, 'the fresh fee is a candidate on the local day');
  assert.equal(openFeeMinor(w), FEE, 'and the OP-Liste carries it on the invoice');
  must(payFee(w, feeItemOf(w, runId), 'pay'), 'the fee is settleable, not read as reversed');
});

// --- critic r1 minor 2: December locked, issue at 00:30 local ----------------------------------------------------

test('critic r1 minor 2: with December locked, a fee issued at 00:30 local is deferred (Europe/Zurich), booked in November under UTC', () => {
  for (const [zone, expected] of [
    [undefined, { skipped: 'period_locked', date: null }],
    ['UTC', { skipped: null, date: '2026-11-30' }],
  ]) {
    const w = world(`tz-dec-locked-${zone ?? 'zh'}`, { zone });
    const runId = must(propose(w, 'p'), 'propose').runId;
    must(call(w.deps, 'lock_period', { workspaceId: w.workspaceId, period: '2026-12', kind: 'hard', idempotencyKey: 'lock-dec' }), 'lock December');
    w.setNow(AFTER_LOCAL_MIDNIGHT);
    const issued = must(issue(w, runId, 'i'), 'issue');
    assert.equal(issued.feeSkippedReason ?? null, expected.skipped);
    const fee = feeEntryOf(w, runId);
    assert.equal(fee === null ? null : entryDate(w, fee), expected.date);
  }
});

// --- coordinator call 3: a letter re-dated under the old code keeps its printed date ------------------------------

test('coordinator call 3: a letter re-dated at 23:30 UTC by the old code keeps its printed date and "zahlbar bis" after the zone changes', () => {
  // The old code dated the mirror (and the audit row) on the UTC day. A book on time.zone = UTC writes exactly that
  // today; switching it to Europe/Zurich afterwards is the upgrade from the old code to this one.
  const w = world('tz-letter-old', { zone: 'UTC' });
  must(call(w.deps, 'settings_set', { workspaceId: w.workspaceId, key: 'dunning.letter_date', value: 'today', reason: 'Testfall', idempotencyKey: 'ld' }), 'letter_date');
  const runId = must(propose(w, 'p'), 'propose').runId;
  must(issue(w, runId, 'i'), 'issue');
  w.setNow(AFTER_LOCAL_MIDNIGHT);
  const res = must(reverse(w, runId, 'r'), 'reverse');
  assert.equal(entryDate(w, res.reversalEntryId), '2026-11-30', 'premise: the mirror is dated the UTC day, as the old code did');
  const printed = view(w, runId);
  assert.equal(printed.debtors[0].letterDate, '2026-11-30');
  assert.equal(printed.items[0].payByDate, '2026-12-10', 'premise: zahlbar bis 10.12 (30.11 plus 10 days)');
  const textBefore = pdfText(w, runId, w.customerId);
  assert.match(textBefore, /30\.11\.2026/);

  must(call(w.deps, 'settings_set', { workspaceId: w.workspaceId, key: 'time.zone', value: 'Europe/Zurich', reason: 'Testfall', idempotencyKey: 'tz-back' }), 'time.zone');
  w.setNow('2026-12-02T09:00:00.000Z');
  const after = view(w, runId);
  assert.equal(after.debtors[0].letterDate, '2026-11-30', 'the letter keeps the date the debtor holds (the mirror\'s date), never the 23:30 UTC instant cut in Zurich');
  assert.equal(after.items[0].payByDate, '2026-12-10', 'and its "zahlbar bis"');
  const textAfter = pdfText(w, runId, w.customerId);
  assert.match(textAfter, /30\.11\.2026/);
  assert.match(textAfter, /10\.12\.2026/);
  assert.doesNotMatch(textAfter, /01\.12\.2026|11\.12\.2026/, 'no shifted date anywhere on the letter');
  // The posting check reads the same day (owner's answer 2): the re-issued letter posted on its own date, 30.11, is
  // on the re-freeze day, not before it, so it needs no reason.
  const posted = call(w.deps, 'mark_dunning_letter_posted', { workspaceId: w.workspaceId, runId, debtorId: w.customerId, postedOn: '2026-11-30', idempotencyKey: 'post' });
  assert.equal(posted.ok, true, `posted on the letter's own date: ${JSON.stringify(posted)}`);
});

// --- critic r2: §H-TENANT on the verb mirror's day (`feeChain.ts` verbFeeMirrorDay) -----------------------------

test('critic r2, §H-TENANT: the verb mirror\'s day is read in the asking book only (`verbFeeMirrorDay`)', () => {
  // The coordinator's forged-row probe (a row in ANOTHER workspace reversing this fee under the verb's key, before the
  // real mirror) cannot coexist with the real mirror: `journal_entry_one_reversal` is a UNIQUE index on
  // `reverses_entry_id` across every book, so the real reversal would be refused. What a foreign book CAN do is ask
  // about this book's run by its id; both reads of `verbFeeMirrorDay` (the run, then the chain) must answer nothing.
  const w = world('tz-mirror-tenant');
  must(call(w.deps, 'settings_set', { workspaceId: w.workspaceId, key: 'dunning.letter_date', value: 'today', reason: 'Testfall', idempotencyKey: 'ld' }), 'letter_date');
  const runId = must(propose(w, 'p'), 'propose').runId;
  must(issue(w, runId, 'i'), 'issue');
  w.setNow(AFTER_LOCAL_MIDNIGHT);
  const res = must(reverse(w, runId, 'r'), 'reverse');
  assert.equal(entryDate(w, res.reversalEntryId), '2026-12-01');
  assert.equal(verbFeeMirrorDay(wiredContext(w.deps, w.workspaceId), runId), '2026-12-01', 'premise: the own book reads its mirror');
  const other = must(call(w.deps, 'create_workspace', { name: 'Fremde Treuhand AG', idempotencyKey: 'tz-mirror-tenant-other' }), 'other').workspaceId;
  assert.equal(verbFeeMirrorDay(wiredContext(w.deps, other), runId), null, 'another book never reads this run\'s mirror day');
  assert.equal(view(w, runId).debtors[0].letterDate, '2026-12-01', 'and the own letter is untouched');
});

// --- critic r2: the recurring unpaid check reads A16 on the book's day ----------------------------------------

/**
 * A Serie whose own invoice (due 01.10) was dunned on the morning of 30.11 with a 20.00 Mahngebühr and then paid in
 * full: the only open amount is the fee. With `reverseFee` it is reversed at 23:30 UTC (00:30 on 01.12 in Zurich); the
 * tick runs at 23:40 UTC with `recurring.unpaid_policy = pause` and `recurring.unpaid_days = 30`.
 */
function serieWithFee(name, zone, reverseFee) {
  const w = world(name, { zone });
  const runId = must(propose(w, 'p'), 'propose').runId;
  must(issue(w, runId, 'i'), 'issue');
  const total = w.store.db.prepare('SELECT total_minor AS n FROM document WHERE workspace_id = ? AND id = ?').get(w.workspaceId, w.documentId).n;
  must(
    call(w.deps, 'record_payment', {
      workspaceId: w.workspaceId,
      direction: 'incoming',
      date: '2026-11-30',
      amountMinor: total,
      bankAccountId: bankOf(w),
      counterpartyKind: 'customer',
      counterpartyId: w.customerId,
      allocations: [{ documentId: w.documentId, amountMinor: total }],
      intent: 'post_payment',
      idempotencyKey: 'pay-invoice',
    }),
    'the invoice itself is paid',
  );
  const serieId = must(
    call(w.deps, 'create_recurring_schedule', {
      workspaceId: w.workspaceId,
      contactId: w.customerId,
      lines: [{ description: 'Wartung', unitPriceMinor: 30000, taxCode: 'UST81' }],
      interval: 'monthly',
      anchorDate: '2026-11-30',
      idempotencyKey: 'serie',
    }),
    'serie',
  ).schedule.id;
  // The dunned invoice is the Serie's own (linked as the W2 suites link it).
  w.store.db
    .prepare("INSERT INTO recurring_run_log (id, workspace_id, schedule_id, period_key, document_id, outcome, error, due_stamped, ran_at) VALUES ('rrun_tz', ?, ?, '2026-09-15', ?, 'issued', NULL, NULL, '2026-09-15T08:00:00.000Z')")
    .run(w.workspaceId, serieId, w.documentId);
  for (const [key, value] of [['recurring.unpaid_policy', 'pause'], ['recurring.unpaid_days', 30]]) {
    must(call(w.deps, 'settings_set', { workspaceId: w.workspaceId, key, value, reason: 'Testfall', idempotencyKey: key }), key);
  }
  if (reverseFee) {
    w.setNow(AFTER_LOCAL_MIDNIGHT);
    must(reverse(w, runId, 'r'), 'reverse');
  }
  w.setNow('2026-11-30T23:40:00.000Z');
  const ticked = must(call(w.deps, 'run_due_recurring', { workspaceId: w.workspaceId }), 'run_due_recurring');
  const status = w.store.db.prepare('SELECT status FROM recurring_schedule WHERE workspace_id = ? AND id = ?').get(w.workspaceId, serieId).status;
  return { outcome: ticked.results[0]?.outcome, status };
}

test('critic r2: a Serie whose only open amount is a fee reversed at 00:30 local is not paused (Europe/Zurich)', () => {
  const control = serieWithFee('tz-serie-fee-stands', undefined, false);
  assert.equal(control.outcome, 'paused_unpaid', 'premise: while the fee stands the Serie pauses');
  assert.equal(control.status, 'paused');
  const reversed = serieWithFee('tz-serie-fee-reversed-zh', undefined, true);
  assert.notEqual(reversed.outcome, 'paused_unpaid', `the reversed fee no longer counts: ${JSON.stringify(reversed)}`);
  assert.equal(reversed.status, 'active');
});

test('critic r2: under time.zone = UTC the same Serie is unchanged (the mirror is dated the UTC day, nothing pauses)', () => {
  const reversed = serieWithFee('tz-serie-fee-reversed-utc', 'UTC', true);
  assert.notEqual(reversed.outcome, 'paused_unpaid', JSON.stringify(reversed));
  assert.equal(reversed.status, 'active');
  const control = serieWithFee('tz-serie-fee-stands-utc', 'UTC', false);
  assert.equal(control.outcome, 'paused_unpaid');
});
