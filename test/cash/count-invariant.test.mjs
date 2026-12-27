// @ts-nocheck
// D248: the invariant of a Kasse's counts (docs/specs/notes/d248-cash-count-invariant.md), proven by the critic's
// three repros of round 2 and by ONE property test over random sequences of every verb that touches a count.
// SYNTHETIC DATA ONLY: every name and figure is invented for this suite.
//
// (i)   one total order of a Kasse's counts: (business_day, cash_count.rowid);
// (ii)  a count stands iff it has no cash_count_reversal row; its entries move only through the count verbs;
// (iii) for every day, the Kasse's balance = the counted amount of the last standing BOOKED count on or before that
//       day plus the movements after it (a standing count is booked when it posted a difference entry; every other
//       standing count, a zero difference included, is evidence);
// (iv)  an evidence count with a difference rests on its carrier, the nearest standing count after it that leaves
//       nothing unbooked (a zero count or a booked one); a booked carrier is not reversed while the evidence stands;
// (v)   every closed day's Z report carries the day's LAST standing count, which leaves nothing unbooked (round 5);
// (vi)  cash_differences and the year dossier total exactly the differences the ledger carries (round 5).
//
// The oracle below is written from those statements alone, with its own SQL, never with the engine's helper.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { lastBookedCountUpTo } from '../../dist/core/cash/count/standing.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const call = (deps, workspaceId, name, input = {}) => getAction(name).run(deps, { workspaceId, ...input });
const AT = '2037-07-16T00:00:00.000Z'; // today, for the engine's clock
const DAYS = Array.from({ length: 16 }, (_, i) => `2037-07-${String(i + 1).padStart(2, '0')}`); // today is 16.07.

function world(shared, key = 'ws') {
  const deps = shared ?? freshDeps(AT);
  const { workspaceId, accId } = mintWorkspace(deps, `Beispiel Kiosk ${key}`, key);
  const h = { ...deps, actor: 'studio' };
  const run = (verb, input = {}) => call(h, workspaceId, verb, input);
  const db = deps.store.db;
  const kasseId = accId('1000');
  const set = (k, value) => {
    const r = run('settings_set', { key: k, value, idempotencyKey: `set-${k}-${String(value)}` });
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  const post = (minor, date, k, account = kasseId) => {
    const lines = minor >= 0 ? [{ account, debit: minor }, { account: accId('1020'), credit: minor }] : [{ account, credit: -minor }, { account: accId('1020'), debit: -minor }];
    return run('post_entry', { date, source: 'manual', description: 'Bargeld', lines, idempotencyKey: k });
  };
  const move = (minor, date, k, account = kasseId) => {
    const r = post(minor, date, k, account);
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  const balanceThrough = (day, account = kasseId) =>
    db
      .prepare(
        `SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
          WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ? AND e.date <= ?`,
      )
      .get(workspaceId, account, day).n;
  return { deps, db, workspaceId, accId, kasseId, run, set, post, move, balanceThrough, days: DAYS };
}

/** The oracle's own reads: every count of the workspace in (business_day, rowid) order with its Kasse and reversal flag. */
function oracleCounts(t) {
  return t.db
    .prepare(
      `SELECT c.id, c.rowid AS seq, c.register_id AS reg, c.business_day AS day, c.counted_minor AS counted, c.difference_minor AS diff,
              c.difference_entry_id AS entry,
              (SELECT COUNT(*) FROM cash_count_reversal v WHERE v.workspace_id = c.workspace_id AND v.count_id = c.id) AS reversed
         FROM cash_count c WHERE c.workspace_id = ? ORDER BY c.business_day, c.rowid`,
    )
    .all(t.workspaceId);
}

/** Every Kasse of the workspace with its ledger account. */
function oracleRegisters(t) {
  return t.db.prepare('SELECT id, ledger_account_id AS account FROM cash_register WHERE workspace_id = ?').all(t.workspaceId);
}

/** The root of an entry's reversal chain. */
function rootOf(t, entryId) {
  let id = entryId;
  for (let i = 0; i < 20; i += 1) {
    const r = t.db.prepare('SELECT reverses_entry_id AS p FROM journal_entry WHERE workspace_id = ? AND id = ?').get(t.workspaceId, id);
    if (r === undefined || r.p === null) return id;
    id = r.p;
  }
  throw new Error(`chain too long at ${entryId}`);
}

/** Every posted entry on one Kasse account, with its date and its net on that account. */
function kasseEntries(t, account = t.kasseId) {
  return t.db
    .prepare(
      `SELECT e.id, e.date, SUM(l.debit_minor - l.credit_minor) AS net FROM journal_entry e JOIN journal_line l ON l.entry_id = e.id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ? GROUP BY e.id`,
    )
    .all(t.workspaceId, account);
}

/** (iii) by the oracle: a standing count is booked when it posted a difference entry. */
const bookedByOracle = (c) => !c.reversed && c.entry !== null;

/** The oracle's anchor of (iii) for one Kasse and day: the last standing booked count dated on or before it. */
function oracleAnchor(counts, day) {
  return counts.filter((c) => bookedByOracle(c) && c.day <= day).at(-1);
}

/** By the oracle: a standing count with a difference and no entry of its own. */
const unbookedByOracle = (c) => !c.reversed && c.entry === null && c.diff !== 0;

/**
 * (iv) by the oracle: the evidence that rests on a BOOKED standing count, the counts directly before it (in its Kasse's
 * order) that leave a difference unbooked, back to the nearest standing count that leaves nothing unbooked.
 */
function oracleDependents(t, countId) {
  const all = oracleCounts(t);
  const target = all.find((c) => c.id === countId);
  if (target === undefined || !bookedByOracle(target)) return [];
  const standing = all.filter((c) => c.reg === target.reg && !c.reversed);
  const out = [];
  for (let i = standing.findIndex((c) => c.id === countId) - 1; i >= 0 && unbookedByOracle(standing[i]); i -= 1) out.unshift(standing[i].id);
  return out;
}

/** (v) by the oracle: every day whose latest event is a close, with its frozen Z report. */
function oracleClosedDays(t) {
  const latest = new Map();
  for (const e of t.db
    .prepare('SELECT register_id AS reg, business_day AS day, action, z_json FROM cash_day_event WHERE workspace_id = ? ORDER BY rowid')
    .all(t.workspaceId)) {
    latest.set(`${e.reg}|${e.day}`, e);
  }
  return [...latest.values()].filter((e) => e.action === 'close').map((e) => ({ ...e, z: JSON.parse(e.z_json) }));
}

/**
 * Asserts (iii) for every day and every Kasse, that no difference is booked twice, (v) for every closed day and (vi)
 * for `cash_differences`; returns the first breach.
 */
function invariantBreach(t) {
  const all = oracleCounts(t);
  const registers = oracleRegisters(t);
  for (const day of oracleClosedDays(t)) {
    const last = all.filter((c) => c.reg === day.reg && c.day === day.day && !c.reversed).at(-1);
    if (day.z.countedMinor - day.z.expectedMinor !== day.z.differenceMinor) {
      return `closed day ${day.day} of ${day.reg}: the Z report says expected ${day.z.expectedMinor}, counted ${day.z.countedMinor}, difference ${day.z.differenceMinor}`;
    }
    if (last === undefined || day.z.countId !== last.id || day.z.countedMinor !== last.counted || day.z.differenceMinor !== last.diff) {
      return `closed day ${day.day} of ${day.reg}: the Z report carries ${day.z.countId} (counted ${day.z.countedMinor}, diff ${day.z.differenceMinor}), the day's last standing count is ${last === undefined ? 'none' : `${last.id} (counted ${last.counted}, diff ${last.diff})`}`;
    }
    if (unbookedByOracle(last)) return `closed day ${day.day} of ${day.reg}: its Z report froze the unbooked difference of ${last.id}`;
  }
  // Kassen that never had a register row (the implicit default before its first count) are covered below as well.
  const accounts = new Map(registers.map((r) => [r.account, r.id]));
  if (!accounts.has(t.kasseId)) accounts.set(t.kasseId, null);
  for (const [account, reg] of accounts) {
    const counts = all.filter((c) => c.reg === reg);
    const diffEntryOwner = new Map(counts.filter((c) => c.entry !== null).map((c) => [c.entry, c]));
    const chainNet = new Map();
    const movements = [];
    for (const e of kasseEntries(t, account)) {
      const owner = diffEntryOwner.get(rootOf(t, e.id));
      if (owner === undefined) movements.push(e);
      else chainNet.set(owner.id, (chainNet.get(owner.id) ?? 0) + e.net);
    }
    // No difference booked twice: a standing count's chain nets to its difference, a reversed count's to zero.
    for (const c of counts) {
      if (c.entry === null) continue;
      const want = c.reversed ? 0 : c.diff;
      const got = chainNet.get(c.id) ?? 0;
      if (got !== want) return `count ${c.id} (${c.day}, diff ${c.diff}, reversed ${c.reversed}) nets ${got} on the Kasse, want ${want}`;
    }
    // (vi) The year's booked differences as the reports total them equal what the ledger carries for the counts.
    if (reg !== null) {
      const ledger = { shortfall: 0, surplus: 0 };
      for (const c of counts) {
        const net = chainNet.get(c.id) ?? 0;
        if (c.diff < 0) ledger.shortfall += net;
        else ledger.surplus += net;
      }
      const d = t.run('cash_differences', { year: '2037', registerId: reg });
      if (d.shortfallMinor !== ledger.shortfall || d.surplusMinor !== ledger.surplus) {
        return `Kasse ${reg}: cash_differences totals ${d.shortfallMinor} / ${d.surplusMinor}, the ledger carries ${ledger.shortfall} / ${ledger.surplus}`;
      }
      t.ledgerDifferences?.set(reg, ledger);
    }
    const movedIn = (from, to) => movements.filter((m) => m.date > from && m.date <= to).reduce((s, m) => s + m.net, 0);
    for (const d of t.days) {
      const last = oracleAnchor(counts, d);
      const want = last === undefined ? movedIn('0000-00-00', d) : last.counted + movedIn(last.day, d);
      const got = t.balanceThrough(d, account);
      if (got !== want) {
        return `Kasse ${reg ?? 'default'}, day ${d}: balance ${got}, want ${want} (${last === undefined ? 'no booked count' : `last booked count ${last.id} of ${last.day}, counted ${last.counted}`})`;
      }
    }
  }
  return null;
}

/** The count-related entries a reverse_entry may aim at: difference entries and every storno of them. */
function countEntries(t) {
  const roots = new Set(oracleCounts(t).filter((c) => c.entry !== null).map((c) => c.entry));
  const accounts = new Set([t.kasseId, ...oracleRegisters(t).map((r) => r.account)]);
  return [...accounts]
    .flatMap((a) => kasseEntries(t, a).map((e) => e.id))
    .filter((id) => roots.has(rootOf(t, id)));
}

// --- the critic's three repros of round 2 (each fails on c1d8a3b76) -----------------------------------------------

test('D248 r3 repro (a): reverse_entry on the storno of reverse_cash_count is refused; the difference is never booked again', () => {
  const t = world();
  t.move(50_000, '2037-07-10', 'fund');
  const c = t.run('record_cash_count', { day: '2037-07-14', countedMinor: 48_000, reason: 'gezählt', idempotencyKey: 'a-count' });
  assert.equal(c.ok, true, JSON.stringify(c));
  const rev = t.run('reverse_cash_count', { countId: c.count.id, reason: 'falsch gezählt', idempotencyKey: 'a-rev' });
  assert.equal(rev.ok, true, JSON.stringify(rev));
  assert.equal(t.balanceThrough('2037-07-16'), 50_000);
  const storno = rev.reversal.entryIds[0];
  const again = t.run('reverse_entry', { entryId: storno, idempotencyKey: 'a-raw' });
  assert.equal(again.ok, false, `the storno was reversed raw: the Kasse now reads ${t.balanceThrough('2037-07-16')}`);
  assert.equal(again.error, 'owned_by');
  assert.equal(again.verb, 'reverse_cash_count');
  // The original difference entry is locked the same way while the count stands.
  const c2 = t.run('record_cash_count', { day: '2037-07-15', countedMinor: 47_000, reason: 'gezählt', idempotencyKey: 'a-count-2' });
  const raw = t.run('reverse_entry', { entryId: c2.count.differenceEntryId, idempotencyKey: 'a-raw-2' });
  assert.equal(raw.error, 'owned_by');
  assert.equal(raw.verb, 'reverse_cash_count');
  assert.equal(t.balanceThrough('2037-07-16'), 47_000, 'the count of 47\'000 is the books');
  assert.equal(invariantBreach(t), null);
});

test('D248 r3 repro (b): a second count on the SAME day blocks the reversal of the first', () => {
  const t = world();
  t.move(50_000, '2037-07-10', 'fund');
  const first = t.run('record_cash_count', { day: '2037-07-14', countedMinor: 48_000, idempotencyKey: 'b-1' });
  const second = t.run('record_cash_count', { day: '2037-07-14', countedMinor: 47_500, idempotencyKey: 'b-2' });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.count.differenceMinor, -500);
  const rev = t.run('reverse_cash_count', { countId: first.count.id, reason: 'x', idempotencyKey: 'b-rev' });
  assert.equal(rev.ok, false, `the earlier same-day count was reversed: the Kasse reads ${t.balanceThrough('2037-07-14')} while the later count says 47'500`);
  assert.equal(rev.error, 'later_count_exists');
  assert.equal(rev.laterCountId, second.count.id);
  assert.equal(t.balanceThrough('2037-07-14'), 47_500);
  // Newest first works: the later one, then the earlier one, back to the Soll.
  assert.equal(t.run('reverse_cash_count', { countId: second.count.id, reason: 'x', idempotencyKey: 'b-rev-2' }).ok, true);
  assert.equal(t.balanceThrough('2037-07-14'), 48_000);
  assert.equal(t.run('reverse_cash_count', { countId: first.count.id, reason: 'x', idempotencyKey: 'b-rev-3' }).ok, true);
  assert.equal(t.balanceThrough('2037-07-14'), 50_000);
  assert.equal(invariantBreach(t), null);
});

test('D248 r3 repro (c): a count that a back-dated count rests on is not reversed while that count stands', () => {
  const t = world();
  t.set('cash.backdated_count', 'allow_with_reason');
  t.move(50_000, '2037-07-10', 'fund');
  const later = t.run('record_cash_count', { day: '2037-07-14', countedMinor: 48_000, idempotencyKey: 'c-later' });
  const back = t.run('record_cash_count', { day: '2037-07-13', countedMinor: 49_000, overrideReason: 'nachgetragen', idempotencyKey: 'c-back' });
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.equal(back.count.differenceEntryId, null);
  assert.equal(back.count.differenceMinor, -1_000);
  const rev = t.run('reverse_cash_count', { countId: later.count.id, reason: 'x', idempotencyKey: 'c-rev' });
  assert.equal(
    rev.ok,
    false,
    `the later count was reversed: the Kasse reads ${t.balanceThrough('2037-07-13')} on 13.07. while the stored count says 49'000 and no entry carries its -1'000`,
  );
  assert.equal(rev.error, 'dependent_counts_stand');
  assert.deepEqual(rev.dependentCountIds, [back.count.id]);
  assert.deepEqual(rev.dependentDays, ['2037-07-13']);
  assert.match(rev.reason, /reverse_cash_count/);
  // The remedy: the back-dated count moved no money, so it is reversed first, whatever stands after it.
  const r1 = t.run('reverse_cash_count', { countId: back.count.id, reason: 'zurück', idempotencyKey: 'c-rev-back' });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.deepEqual(r1.reversal.entryIds, [], 'it posts nothing');
  assert.equal(t.run('reverse_cash_count', { countId: later.count.id, reason: 'x', idempotencyKey: 'c-rev-2' }).ok, true);
  assert.equal(t.balanceThrough('2037-07-16'), 50_000);
  const recount = t.run('record_cash_count', { day: '2037-07-13', countedMinor: 49_000, idempotencyKey: 'c-recount' });
  assert.equal(recount.ok, true, JSON.stringify(recount));
  assert.notEqual(recount.count.differenceEntryId, null, 'counted again, it books');
  assert.equal(invariantBreach(t), null);
});

// --- the property test ----------------------------------------------------------------------------------------------

/** mulberry32: a small seeded PRNG, so every sequence replays exactly from its seed. */
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

// Every refusal must name one of these codes; anything else (or a thrown error) fails the sequence.
const NAMED_REFUSALS = new Set([
  'later_count_exists',
  'later_count_other_period',
  'override_reason_required',
  'dependent_counts_stand',
  'cash_day_closed',
  'day_already_closed',
  'day_not_closed',
  'already_reversed',
  'owned_by',
  'count_required',
  'period_locked',
  'later_day_sealed',
  'reopen_disabled',
]);
// A refusal that names a field: only this one is expected (a back-dated count taxes no surplus as a sale).
const NAMED_FIELD_REFUSALS = new Set(['invalid_input:surplusAsSale']);

const SEQUENCES = Number(process.env.TILL_D248_SEQUENCES ?? 200);
const FIRST_SEED = Number(process.env.TILL_D248_SEED ?? 1);
// The days span a month end, so a period lock (June) and a count across it are reachable. Today is 16.07.
const PROPERTY_DAYS = [
  ...Array.from({ length: 7 }, (_, i) => `2037-06-${String(i + 24).padStart(2, '0')}`),
  ...Array.from({ length: 16 }, (_, i) => `2037-07-${String(i + 1).padStart(2, '0')}`),
];
const LOCK_PERIOD = '2037-06';

test(`D248 r5 property: ${SEQUENCES} random sequences over two Kassen, surplusAsSale, later movements and a period lock keep (iii) to (vi), book no difference twice, over every setting combination, name every refusal`, () => {
  let deps = null;
  const tally = { ok: 0, refused: 0, codes: {}, verbs: {} };
  for (let s = FIRST_SEED; s < FIRST_SEED + SEQUENCES; s += 1) {
    if ((s - FIRST_SEED) % 25 === 0) deps = freshDeps(AT);
    const rnd = prng(s);
    const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
    const t = { ...world(deps, `p${s}`), days: PROPERTY_DAYS };
    const ctx = makeContext(t.deps.store, { workspaceId: t.workspaceId, actor: 'studio', clock: t.deps.clock, ids: t.deps.ids });
    const mode = rnd() < 0.3 ? 'refuse' : 'allow_with_reason';
    if (mode !== 'refuse') t.set('cash.backdated_count', mode);
    // Round 6: the reopen rule varies too (off-default some of the time).
    const reopenRule = rnd() < 0.6 ? 'with_reason' : 'never';
    if (reopenRule !== 'with_reason') t.set('cash.day_reopen', reopenRule);
    // Two Kassen, each on its own account; and VAT, so a surplus may be taxed as a sale.
    t.set('cash.registers', 'several');
    const second = t.run('create_cash_register', { name: 'Marktstand', idempotencyKey: `reg-${s}` });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(t.run('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, asOf: '2037-01-01', idempotencyKey: `vat-${s}` }).ok, true);
    const kassen = [
      { registerId: undefined, account: t.kasseId },
      { registerId: second.register.id, account: second.register.ledgerAccountId },
    ];
    // Movements first, across the range: the Soll differs from day to day.
    for (const k of kassen) {
      for (let i = 0; i < 3; i += 1) {
        t.move(i === 0 ? 40_000 + Math.floor(rnd() * 20_000) : Math.floor(rnd() * 6_000) - 2_000, pick(PROPERTY_DAYS.slice(0, 15)), `m${s}-${k.account}-${i}`, k.account);
      }
    }
    t.set('cash.year_dossier', true);
    t.ledgerDifferences = new Map();
    // Two ordinary counts per Kasse, in order, so a recount of a day under a later count (evidence), its carrier and
    // the close of that day are reachable from the first step.
    for (const k of kassen) {
      const i = Math.floor(rnd() * 10);
      const j = i + 1 + Math.floor(rnd() * 8);
      for (const [n, d] of [[0, PROPERTY_DAYS[i]], [1, PROPERTY_DAYS[j]]]) {
        const c = t.run('record_cash_count', {
          ...(k.registerId === undefined ? {} : { registerId: k.registerId }),
          day: d,
          countedMinor: Math.max(0, t.balanceThrough(d, k.account) + pick([0, 0, -400, 600])),
          reason: 'gezählt',
          idempotencyKey: `seedcount-${s}-${k.account}-${n}`,
        });
        assert.equal(c.ok, true, JSON.stringify(c));
      }
    }
    let locked = false;
    const steps = 6 + Math.floor(rnd() * 10);
    const log = [`seed ${s}, cash.backdated_count ${mode}, cash.day_reopen ${reopenRule}`];
    for (let k = 0; k < steps; k += 1) {
      const verb = pick(['record', 'record', 'recount', 'recount', 'recount', 'close', 'close', 'reverse_count', 'reverse_count', 'reverse_count', 'reverse_entry', 'reopen', 'move', 'lock']);
      const kasse = pick(kassen);
      const reg = kasse.registerId === undefined ? {} : { registerId: kasse.registerId };
      // Half the time a day this Kasse already counted: a recount of a day, the shape a close must not get wrong (v).
      const regNow = oracleRegisters(t).find((x) => x.account === kasse.account);
      const countedDays = regNow === undefined ? [] : [...new Set(oracleCounts(t).filter((c) => c.reg === regNow.id).map((c) => c.day))];
      const day = countedDays.length > 0 && rnd() < 0.5 ? pick(countedDays) : pick(PROPERTY_DAYS);
      const delta = pick([0, 0, -500, -1_200, 800, 2_000]);
      const counted = Math.max(0, t.balanceThrough(day, kasse.account) + delta);
      const withReason = rnd() < 0.7 ? { overrideReason: `Grund ${k}` } : {};
      const asSale = delta > 0 && rnd() < 0.4 ? { surplusAsSale: { reason: 'Verkauf nicht erfasst' } } : {};
      const key = `${s}-${k}`;
      let input;
      let name;
      if (verb === 'record') [name, input] = ['record_cash_count', { ...reg, day, countedMinor: counted, reason: 'gezählt', ...withReason, ...asSale, idempotencyKey: key }];
      else if (verb === 'close') [name, input] = ['close_cash_day', { ...reg, day, ...(rnd() < 0.5 ? { countedMinor: counted, reason: 'gezählt' } : {}), ...withReason, idempotencyKey: key }];
      else if (verb === 'recount') {
        // A recount of a day this Kasse counted, while a later count stands: refused, or evidence under
        // allow_with_reason; the shape where an earlier count of the day must not carry the close (v).
        const mine = regNow === undefined ? [] : oracleCounts(t).filter((c) => c.reg === regNow.id && !c.reversed);
        const earlier = mine.filter((c) => mine.some((l) => l.day > c.day));
        if (earlier.length === 0) continue;
        const d = pick(earlier).day;
        const n = Math.max(0, t.balanceThrough(d, kasse.account) + pick([-500, -1_200, 800]));
        [name, input] = ['record_cash_count', { ...reg, day: d, countedMinor: n, reason: 'nachgezählt', overrideReason: 'Nachzählung', idempotencyKey: key }];
      } else if (verb === 'reverse_count') {
        const all = oracleCounts(t);
        if (all.length === 0) continue;
        // Half the time the last standing booked count of a Kasse, the one count a booked reversal can reach (iv).
        const lastBooked = [...new Set(all.map((c) => c.reg))].map((g) => all.filter((c) => c.reg === g && bookedByOracle(c)).at(-1)).filter(Boolean);
        const target = lastBooked.length > 0 && rnd() < 0.5 ? pick(lastBooked) : pick(all);
        [name, input] = ['reverse_cash_count', { countId: target.id, reason: 'storniert', idempotencyKey: key }];
      } else if (verb === 'reverse_entry') {
        const targets = countEntries(t);
        if (targets.length === 0) continue;
        [name, input] = ['reverse_entry', { entryId: pick(targets), ...(rnd() < 0.5 ? { date: pick(PROPERTY_DAYS) } : {}), idempotencyKey: key }];
      } else if (verb === 'move') {
        // A cash movement dated AFTER every count of this Kasse (a back-dated one into a counted day is a separate
        // movement rule, outside D248).
        const regRow = oracleRegisters(t).find((r) => r.account === kasse.account);
        const lastDay = oracleCounts(t).filter((c) => regRow !== undefined && c.reg === regRow.id).reduce((m, c) => (c.day > m ? c.day : m), '0000-00-00');
        const after = PROPERTY_DAYS.filter((d) => d > lastDay);
        if (after.length === 0) continue;
        const amount = Math.floor(rnd() * 4_000) - 1_000;
        if (amount === 0) continue;
        const lines = amount > 0 ? [{ account: kasse.account, debit: amount }, { account: t.accId('1020'), credit: amount }] : [{ account: kasse.account, credit: -amount }, { account: t.accId('1020'), debit: -amount }];
        [name, input] = ['post_entry', { date: pick(after), source: 'manual', description: 'Bargeld', lines, idempotencyKey: key }];
      } else if (verb === 'lock') {
        [name, input] = locked
          ? ['unlock_period', { period: LOCK_PERIOD, idempotencyKey: key }]
          : ['lock_period', { period: LOCK_PERIOD, kind: 'hard', reason: 'Monatsabschluss', idempotencyKey: key }];
      } else {
        const closed = t.db.prepare("SELECT DISTINCT register_id AS r, business_day AS d FROM cash_day_event WHERE workspace_id = ? AND action = 'close'").all(t.workspaceId);
        if (closed.length === 0) continue;
        const c = pick(closed);
        [name, input] = ['reopen_cash_day', { registerId: c.r, day: c.d, reason: 'korrigieren', idempotencyKey: key }];
      }
      // (iv) by the oracle, before the step: what rests on the count to be reversed.
      const dependents = name === 'reverse_cash_count' ? oracleDependents(t, input.countId) : [];
      let r;
      try {
        r = t.run(name, input);
      } catch (x) {
        assert.fail(`${log.join('\n')}\nstep ${k} ${name} ${JSON.stringify(input)} threw: ${x.stack}`);
      }
      log.push(`step ${k} ${name} ${JSON.stringify(input)} -> ${r.ok ? 'ok' : `${r.error}${r.field ? `:${r.field}` : ''}`}`);
      if (name === 'close_cash_day' && !r.ok && r.unbookedCountIds !== undefined) tally.closeRefusedUnbooked = (tally.closeRefusedUnbooked ?? 0) + 1;
      tally.verbs[name] = (tally.verbs[name] ?? 0) + 1;
      if (r.ok) {
        tally.ok += 1;
        if (name === 'lock_period') locked = true;
        if (name === 'unlock_period') locked = false;
        if (name === 'reverse_cash_count' && dependents.length > 0) {
          assert.fail(`${log.join('\n')}\n(iv) BROKEN: ${input.countId} was reversed while ${dependents.join(', ')} rest on it\nreplay: TILL_D248_SEED=${s} TILL_D248_SEQUENCES=1`);
        }
      } else {
        if (r.error === 'dependent_counts_stand') assert.deepEqual(r.dependentCountIds, dependents, `${log.join('\n')}\n(iv): the engine's dependents differ from the oracle's`);
        tally.refused += 1;
        const code = r.field ? `${r.error}:${r.field}` : r.error;
        tally.codes[code] = (tally.codes[code] ?? 0) + 1;
        assert.ok(NAMED_REFUSALS.has(r.error) || NAMED_FIELD_REFUSALS.has(code), `${log.join('\n')}\nunnamed refusal: ${JSON.stringify(r)}`);
        // Round 7 (critics F3, F4): an act a refusal offers is one the engine accepts. Half the time, take it.
        if (r.act !== undefined && rnd() < 0.5) {
          // The act EXACTLY as given (round 8, F7): its own registerId, never the refusal's top level.
          const actInput = { ...(r.act.verb === 'reverse_cash_count' ? { countId: r.act.countId } : { registerId: r.act.registerId, day: r.act.day }), reason: 'laut Hinweis', idempotencyKey: `${key}-act` };
          const actDeps = r.act.verb === 'reverse_cash_count' ? oracleDependents(t, r.act.countId) : [];
          const done = t.run(r.act.verb, actInput);
          log.push(`  offered act ${r.act.verb} ${JSON.stringify(actInput)} -> ${done.ok ? 'ok' : done.error}`);
          assert.equal(done.ok, true, `${log.join('\n')}\nthe engine refused the act it offered: ${JSON.stringify(done)}\nreplay: TILL_D248_SEED=${s} TILL_D248_SEQUENCES=1`);
          assert.deepEqual(actDeps, [], 'an offered reversal has nothing resting on it');
          tally.actsTaken = (tally.actsTaken ?? 0) + 1;
        }
      }
      const breach = invariantBreach(t);
      if (breach !== null) assert.fail(`${log.join('\n')}\nINVARIANT BROKEN after step ${k}: ${breach}\nreplay: TILL_D248_SEED=${s} TILL_D248_SEQUENCES=1`);
      // The engine's anchor of (iii) is the oracle's, for one Kasse and day per step; and (vi) the year dossier of
      // that Kasse totals what the ledger carries and counts its standing counts.
      const regRow = oracleRegisters(t).find((x) => x.account === kasse.account);
      if (regRow !== undefined) {
        const dossier = t.run('cash_year_dossier', { year: '2037', registerId: regRow.id });
        assert.equal(dossier.ok, true, JSON.stringify(dossier));
        const text = Buffer.from(dossier.contentBase64, 'base64').toString('latin1');
        const m = /Gebuchte Differenzen: Fehlbetrag (-?[\d'.]+), \S*berschuss (-?[\d'.]+)/.exec(text);
        assert.ok(m, `${log.join('\n')}\nthe dossier states no booked totals`);
        const minor = (x) => Number(x.replace(/['.]/g, ''));
        const ledger = t.ledgerDifferences.get(regRow.id) ?? { shortfall: 0, surplus: 0 };
        assert.deepEqual({ shortfall: minor(m[1]), surplus: minor(m[2]) }, ledger, `${log.join('\n')}\n(vi) the dossier totals differ from the ledger`);
        const standingCounts = oracleCounts(t).filter((c) => c.reg === regRow.id && !c.reversed).length;
        assert.equal(dossier.counts, standingCounts, `${log.join('\n')}\n(vi) the dossier counts ${dossier.counts}, ${standingCounts} stand`);
        const d = pick(PROPERTY_DAYS);
        const want = oracleAnchor(oracleCounts(t).filter((c) => c.reg === regRow.id), d)?.id;
        assert.equal(lastBookedCountUpTo(ctx, regRow.id, d)?.id, want, `${log.join('\n')}\nlastBookedCountUpTo(${regRow.id}, ${d})`);
      }
    }
  }
  // The sequences reached every branch: successes and refusals both, and the codes that guard the invariant.
  assert.ok(tally.ok > 0 && tally.refused > 0, JSON.stringify(tally));
  if (SEQUENCES >= 200) {
    for (const code of ['later_count_exists', 'later_count_other_period', 'period_locked', 'dependent_counts_stand', 'owned_by', 'already_reversed', 'count_required', 'later_day_sealed', 'reopen_disabled']) {
      assert.ok(tally.codes[code] > 0, `no ${code} in ${JSON.stringify(tally)}`);
    }
    assert.ok(tally.actsTaken > 0, `no offered act was taken in ${JSON.stringify(tally)}`);
    assert.ok(tally.closeRefusedUnbooked > 0, `no close refused on an unbooked last count in ${JSON.stringify(tally)}`);
  }
  console.log(`# D248 property: ${JSON.stringify(tally)}`);
});
