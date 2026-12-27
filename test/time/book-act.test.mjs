// @ts-nocheck
/**
 * One act, one book day, at the chokepoint itself (engine-book-day r3, 12.12.2026).
 *
 * The class guard (`test/sales/sales-book-day-class-guard.test.mjs`) drives the verbs it names under a clock that
 * crosses local midnight. It found the same defect a third time (`resolveTax` reading its own clock under
 * `issue_invoice`, `po_upsert` and `po_bill_draft`), so the rule now holds by construction: the registry's dispatch
 * runs every act inside `inBookAct` (`src/core/time/day.ts`), and every day cut from one of the act's own clock reads
 * is cut from the act's first such read. This file proves the two halves without driving any verb:
 *
 * 1. the scope: inside an act, every helper that cuts a day answers one day for all the act's clock reads; a given
 *    instant is cut as written; a nested act shares the day (`at` included); the scope closes on return and on throw;
 *    stored instants (the clock's answers) are untouched;
 * 2. the dispatch: EVERY registered verb's `run` (ctx, deps and the preview-wrapped ones alike) opens exactly one act,
 *    so the `NOT_YET_DRIVEN` verbs of the class guard are covered as well as the driven ones.
 *
 * SYNTHETIC BY CONSTRUCTION: invented names; no book data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { ACTIONS, getAction, wiredContext } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { bookToday, bookDayOf, dayInZone, inBookAct, observeBookActs, observeBookDays, workDayOf, bookMonthOf } from '../../dist/core/time/day.js';

/** 00:00:00.000 on 01.01.2027 in Zurich (CET). */
const LOCAL_MIDNIGHT_MS = Date.parse('2026-12-31T23:00:00.000Z');
const ZURICH = 'Europe/Zurich';

/** `k` reads before local midnight, then one millisecond per read. */
function crossingClock(k) {
  let n = 0;
  const answered = [];
  return {
    now: () => {
      const v = new Date(LOCAL_MIDNIGHT_MS - k + n++).toISOString();
      answered.push(v);
      return v;
    },
    answered,
  };
}

test('inside an act, every clock read is cut as the first one cut, whichever helper cuts it', () => {
  const clock = crossingClock(1);
  const days = inBookAct(clock, (c) => {
    const a = c.now(); // 22:59:59.999Z: 31.12 in Zurich
    const b = c.now(); // 23:00:00.000Z: 01.01 in Zurich
    // The first cut decides: b is cut first, so the act is on 01.01, and a (cut later) is too.
    return [dayInZone(ZURICH, b), dayInZone(ZURICH, a), dayInZone('UTC', a), dayInZone('UTC', b)];
  });
  assert.deepEqual(days, ['2027-01-01', '2027-01-01', '2026-12-31', '2026-12-31']);
  // The clock answered two distinct instants: stored stamps keep their own moment.
  assert.deepEqual(clock.answered, ['2026-12-31T22:59:59.999Z', '2026-12-31T23:00:00.000Z']);
});

test('a given instant is never pinned; the scope closes on return and on throw', () => {
  const clock = crossingClock(1);
  let first;
  inBookAct(clock, (c) => {
    first = c.now();
    assert.equal(dayInZone(ZURICH, first), '2026-12-31');
    c.now();
    // Not one of the act's clock reads: cut as written.
    assert.equal(dayInZone(ZURICH, '2026-12-31T23:30:00.000Z'), '2027-01-01');
    assert.equal(dayInZone(ZURICH, '2027-01-01'), '2027-01-01');
  });
  // Closed: the same instant read later, outside any act, is cut as itself.
  assert.equal(dayInZone(ZURICH, clock.answered[1]), '2027-01-01');
  assert.throws(() =>
    inBookAct(clock, (c) => {
      dayInZone(ZURICH, c.now());
      throw new Error('boom');
    }),
  );
  assert.equal(dayInZone(ZURICH, clock.answered[2]), '2027-01-01', 'a throwing act left its scope open');
});

test('a nested act shares the open act (an invoker, a batch item, a firing), its `at` clock included', () => {
  let opened = 0;
  observeBookActs(() => opened++);
  try {
    const clock = crossingClock(1);
    const days = inBookAct(clock, (c) => {
      const outer = c.now();
      const outerDay = dayInZone(ZURICH, outer);
      const at = '2026-12-31T23:10:00.000Z'; // a composite's named instant, past local midnight
      const inner = inBookAct({ now: () => at }, (ic) => [dayInZone(ZURICH, ic.now()), dayInZone(ZURICH, c.now())]);
      return [outerDay, ...inner];
    });
    assert.deepEqual(days, ['2026-12-31', '2026-12-31', '2026-12-31']);
    assert.equal(opened, 1, 'a nested act opened a second scope');
  } finally {
    observeBookActs(undefined);
  }
});

test('the ctx helpers (bookToday, bookDayOf, workDayOf, bookMonthOf) answer the act day in a Zurich book', () => {
  const setup = { now: () => '2026-12-01T09:00:00.000Z' };
  const store = new SqliteStore({ clock: setup });
  const deps = { store, clock: setup, ids: sequenceIdGen(), actor: 'studio' };
  const workspaceId = getAction('create_workspace').run(deps, { name: 'Erfunden AG', idempotencyKey: 'act-ws' }).workspaceId;
  // Before local midnight until the act has taken `now`, then past it: the reads after `now` are 01.01 in Zurich.
  let crossed = false;
  let n = 0;
  const answered = [];
  const clock = {
    now: () => {
      const v = new Date((crossed ? LOCAL_MIDNIGHT_MS : LOCAL_MIDNIGHT_MS - 500) + n++).toISOString();
      answered.push(v);
      return v;
    },
    answered,
  };
  const seen = [];
  observeBookDays((i) => seen.push(i));
  let out;
  try {
    out = inBookAct(clock, (c) => {
      const ctx = wiredContext({ ...deps, clock: c }, workspaceId);
      const now = c.now(); // 31.12 in Zurich, cut first: the act's deciding instant
      crossed = true;
      return { now, days: [bookToday(ctx, now), bookToday(ctx), bookDayOf(ctx, c.now()), workDayOf(ctx, c.now()), bookMonthOf(ctx, c.now())] };
    });
  } finally {
    observeBookDays(undefined);
  }
  assert.deepEqual(out.days, ['2026-12-31', '2026-12-31', '2026-12-31', '2026-12-31', '2026-12']);
  assert.ok(answered.at(-1) > '2026-12-31T23:00:00.000Z', 'the clock never crossed local midnight');
  // Several clock reads, one deciding instant: what the class guard counts.
  assert.ok(clock.answered.length >= 5, `the act read the clock ${clock.answered.length} times`);
  assert.deepEqual([...new Set(seen.filter((i) => clock.answered.includes(i)))], [out.now]);
});

/** A value of the wrong type for a declared field, so the dispatch refuses it before the verb runs. */
function wrongTyped(schema) {
  for (const [field, spec] of Object.entries(schema.properties ?? {})) {
    const t = spec?.type;
    if (t === 'string') return { [field]: 0 };
    if (t === 'boolean' || t === 'integer' || t === 'array' || t === 'object') return { [field]: 'x' };
  }
  return undefined;
}

test('every registered verb opens exactly one act (the not-yet-driven verbs are covered by construction)', () => {
  const clock = { now: () => '2026-12-31T23:00:00.000Z' };
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'studio' };
  assert.ok(ACTIONS.length > 300, `the registry lists ${ACTIONS.length} verbs; the import broke`);
  const untyped = [];
  const missed = [];
  for (const action of ACTIONS) {
    const input = wrongTyped(action.inputSchema);
    if (input === undefined) {
      untyped.push(action.name);
      continue;
    }
    let opened = 0;
    observeBookActs(() => opened++);
    let res;
    try {
      res = action.run(deps, input);
    } finally {
      observeBookActs(undefined);
    }
    assert.equal(res.ok, false, `${action.name} accepted a wrong-typed field`);
    if (opened !== 1) missed.push(`${action.name}: ${opened}`);
  }
  assert.deepEqual(missed, [], 'a verb whose run does not open exactly one book act');
  // A verb with no typed field cannot be refused before it runs, and calling these for real would read the host's
  // backup folder: each is a pre-workspace read whose run is the dispatch's own, which opens the act in its source.
  // `instance_settings_list` and `instance_whoami` (M01) are two more: instance reads with no field.
  assert.deepEqual(untyped.sort(), ['delivery_status', 'instance_settings_list', 'instance_whoami', 'list_restorable_backups', 'migration_list_extraction_guides', 'migration_list_locale_packs', 'migration_list_source_adapters']);
  for (const name of untyped) {
    const action = getAction(name);
    assert.equal(action.kind, 'read', `${name} is not a read`);
    assert.match(action.run.toString(), /inBookAct\(/, `${name}: its run is not the dispatch's`);
  }
});
