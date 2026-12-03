// @ts-nocheck
// D248 rounds 6 and 7: the days of a Kasse close in any order (the owner dropped the order rule, 30.11.2026); a
// back-dated count that could never be closed under `cash.day_reopen = never` is refused before it is written
// (`later_day_sealed`); the Z report is self-consistent; and every combination of `cash.backdated_count` x
// `cash.day_reopen` reaches the honest end state through the acts its refusals offer.
// SYNTHETIC DATA ONLY: every name and figure is invented for this suite.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { recordCashCount } from '../../dist/core/cash/count/count.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function world(key = 'ws') {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, `Beispiel Kiosk ${key}`, key);
  const h = { ...deps, actor: 'studio' };
  const run = (verb, input = {}) => getAction(verb).run(h, { workspaceId, ...input });
  const db = deps.store.db;
  const kasseId = accId('1000');
  const set = (k, value) => {
    const r = run('settings_set', { key: k, value, idempotencyKey: `set-${k}-${String(value)}-${Math.random()}` });
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  const move = (minor, date, k, account = kasseId) => {
    const lines = minor >= 0 ? [{ account, debit: minor }, { account: accId('1020'), credit: minor }] : [{ account, credit: -minor }, { account: accId('1020'), debit: -minor }];
    const r = run('post_entry', { date, source: 'manual', description: 'Bargeld', lines, idempotencyKey: k });
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  const bal = (day, account = kasseId) =>
    db
      .prepare(
        `SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
          WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ? AND e.date <= ?`,
      )
      .get(workspaceId, account, day).n;
  return { deps, db, workspaceId, accId, kasseId, run, set, move, bal };
}

let keyN = 0;
const key = () => `k${(keyN += 1)}`;

// --- later_day_sealed ---------------------------------------------------------------------------------------------

test('D248 r6 later_day_sealed: under day_reopen never a back-dated count with a difference behind a closed day is refused; a zero one passes', () => {
  const t = world('seal');
  t.set('cash.backdated_count', 'allow_with_reason');
  t.set('cash.day_reopen', 'never');
  t.move(500, '2026-07-01', 'fund');
  assert.equal(t.run('close_cash_day', { day: '2026-07-10', countedMinor: 490, reason: 'x', idempotencyKey: key() }).ok, true);
  const r = t.run('record_cash_count', { day: '2026-07-05', countedMinor: 480, reason: 'x', overrideReason: 'nachgezählt', idempotencyKey: key() });
  assert.equal(r.error, 'later_day_sealed', JSON.stringify(r));
  assert.deepEqual(r.reopenDays, ['2026-07-10']);
  assert.equal(r.setting, 'cash.day_reopen');
  assert.match(r.reason, /cash\.day_reopen is never: a person who manages settings sets it to with_reason/);
  assert.equal(r.actBlocked, 'cash.day_reopen');
  assert.equal(r.act, undefined, 'no act is offered: none would be accepted');
  const zero = t.run('record_cash_count', { day: '2026-07-05', countedMinor: 500, reason: 'x', overrideReason: 'nachgezählt', idempotencyKey: key() });
  assert.equal(zero.ok, true, 'a zero difference closes its day, so it is no trap');
  assert.equal(t.run('close_cash_day', { day: '2026-07-05', idempotencyKey: key() }).ok, true);
});

test('D248 r7 later_count_exists under day_reopen never names the setting to change and offers no act (reopenBlocked, actBlocked)', () => {
  const t = world('blk');
  t.set('cash.day_reopen', 'never');
  t.move(500, '2026-07-01', 'fund');
  assert.equal(t.run('close_cash_day', { day: '2026-07-10', countedMinor: 490, reason: 'x', idempotencyKey: key() }).ok, true);
  const r = t.run('record_cash_count', { day: '2026-07-05', countedMinor: 480, idempotencyKey: key() });
  assert.equal(r.error, 'later_count_exists');
  assert.equal(r.reopenBlocked, true);
  assert.equal(r.actBlocked, 'cash.day_reopen');
  assert.equal(r.act, undefined);
  assert.match(r.reason, /cash\.day_reopen is never/);
});

// --- every combination reaches the honest end state through the acts the engine offers ------------------------------

/**
 * Round 7 (critic F6): follow ONLY what a refusal offers. `act` is executed exactly as given and MUST be accepted (that
 * is the claim under test: the engine never offers an act it would refuse). `actBlocked: cash.day_reopen` is the one
 * setting change it names. A plain `count_required` (no count of the day at all) asks a person to count. Anything else
 * offers nothing and fails the test.
 */
function follow(t, r, log, stats) {
  stats.refusals += 1;
  if (r.act !== undefined) {
    // EXACTLY as given (round 8, F7): the act names its Kasse; the walk never fills one in.
    const input = { ...actInput(r.act), reason: 'laut Hinweis', idempotencyKey: key() };
    const done = t.run(r.act.verb, input);
    log.push(`  act ${r.act.verb} ${JSON.stringify(input)} -> ${done.ok ? 'ok' : done.error}`);
    assert.equal(done.ok, true, `the engine refused the act it offered (${r.error} -> ${JSON.stringify(r.act)}): ${JSON.stringify(done)}\n${log.join('\n')}`);
    stats.acts += 1;
    return;
  }
  if (r.actBlocked === 'cash.day_reopen') {
    assert.ok(r.act === undefined, 'no act beside a blocked one');
    t.set('cash.day_reopen', 'with_reason');
    log.push('  setting cash.day_reopen with_reason (actBlocked)');
    stats.settings += 1;
    return;
  }
  assert.ok(r.error === 'count_required' && r.unbookedCountIds === undefined, `a refusal that offers no act and names nothing to change: ${JSON.stringify(r)}\n${log.join('\n')}`);
  assert.match(String(r.reason), /count the Kasse/);
  log.push('  a person counts the day');
  return 'count';
}

/** An offered act's own input: a reversal names its count, a reopening its Kasse and day. Nothing is added. */
function actInput(act) {
  return act.verb === 'reverse_cash_count' ? { countId: act.countId } : { registerId: act.registerId, day: act.day };
}

/** The day's last standing count of a Kasse, read through the engine's own list. */
function lastCountOf(t, reg, day) {
  return t.run('list_cash_counts', { ...reg, from: day, to: day }).counts.find((c) => c.status !== 'reversed');
}

/** Reverse a count completely, following each refusal's own act on the way. */
function reverseFully(t, countId, log, stats) {
  for (let i = 0; i < 30; i += 1) {
    const r = t.run('reverse_cash_count', { countId, reason: 'laut Hinweis', idempotencyKey: key() });
    log.push(`reverse ${countId} -> ${r.ok ? 'ok' : r.error}`);
    if (r.ok || r.error === 'already_reversed') return;
    follow(t, r, log, stats);
  }
  assert.fail(`${countId} was never reversed\n${log.join('\n')}`);
}

/**
 * Bring `day` of the Kasse `k` ({ registerId?, account }) to closed with a last count of `want` (null: the Soll of the
 * day), following only offered acts.
 */
function closeWith(t, k, day, want, log, stats) {
  const reg = k.registerId === undefined ? {} : { registerId: k.registerId };
  for (let i = 0; i < 40; i += 1) {
    const last = t.run('list_cash_days', { ...reg, from: day, to: day }).closed.find((d) => d.businessDay === day);
    const target = want ?? t.bal(day, k.account);
    const standing = lastCountOf(t, reg, day);
    if (last !== undefined) {
      const z = t.run('cash_z_report', { ...reg, day });
      if (z.report.countedMinor === target) return;
      const re = t.run('record_cash_count', { ...reg, day, countedMinor: target, reason: 'nachgezählt', overrideReason: 'Nachzählung', idempotencyKey: key() });
      log.push(`record ${day} ${target} on a closed day -> ${re.ok ? 'ok' : re.error}`);
      if (!re.ok) follow(t, re, log, stats);
      continue;
    }
    if (standing === undefined || standing.countedMinor !== target) {
      const rec = t.run('record_cash_count', { ...reg, day, countedMinor: target, reason: 'gezählt', overrideReason: 'Nachzählung', idempotencyKey: key() });
      log.push(`record ${day} ${target} -> ${rec.ok ? `ok (${rec.count.status})` : rec.error}`);
      if (!rec.ok) {
        follow(t, rec, log, stats);
        continue;
      }
    }
    const cl = t.run('close_cash_day', { ...reg, day, idempotencyKey: key() });
    log.push(`close ${day} -> ${cl.ok ? `ok (counted ${cl.report.countedMinor})` : cl.error}`);
    if (cl.ok) continue;
    const said = follow(t, cl, log, stats);
    // The plan an unbooked count names: it is reversed first (the act just taken), and to BOOK its difference the
    // later counts go too; each of those reversals again follows only the engine's own acts.
    if (said === undefined && cl.error === 'count_required' && cl.unbookedCountIds !== undefined && cl.carrierCountId !== undefined) {
      reverseFully(t, cl.carrierCountId, log, stats);
    }
  }
  assert.fail(`${day} never closed with ${want}\n${log.join('\n')}`);
}

for (const backdated of ['refuse', 'allow_with_reason']) {
  for (const reopen of ['with_reason', 'never']) {
    test(`D248 r7 walk backdated=${backdated} reopen=${reopen}: a movement-only day, a recounted day and a day with no count close honestly; every offered act is accepted`, () => {
      const t = world(`w-${backdated}-${reopen}`);
      t.set('cash.backdated_count', backdated);
      t.set('cash.day_reopen', reopen);
      t.move(500, '2026-07-01', 'fund');
      t.move(30, '2026-07-03', 'movement-only'); // 07-03: a movement and no count
      assert.equal(t.run('record_cash_count', { day: '2026-07-05', countedMinor: 530, idempotencyKey: key() }).ok, true); // matches
      // 07-08: neither a movement nor a count. 07-10: counted short and closed.
      const close10 = t.run('close_cash_day', { day: '2026-07-10', countedMinor: 520, reason: 'x', idempotencyKey: key() });
      assert.equal(close10.ok, true, JSON.stringify(close10));
      const log = [];
      const stats = { refusals: 0, acts: 0, settings: 0 };
      const k = { account: t.kasseId };
      closeWith(t, k, '2026-07-03', null, log, stats);
      closeWith(t, k, '2026-07-05', 515, log, stats); // the finding: 07-05 really held 515
      closeWith(t, k, '2026-07-08', null, log, stats);
      assert.equal(t.bal('2026-07-05'), 515, `the books hold the real count of 07-05:\n${log.join('\n')}`);
      for (const d of ['2026-07-03', '2026-07-05', '2026-07-08']) {
        const z = t.run('cash_z_report', { day: d });
        assert.equal(z.report.countedMinor - z.report.expectedMinor, z.report.differenceMinor, `the Z report of ${d} is self-consistent`);
      }
      assert.ok(stats.refusals > 0 && stats.acts > 0, `the walk met refusals and took offered acts: ${JSON.stringify(stats)}\n${log.join('\n')}`);
      if (reopen === 'never') assert.ok(stats.settings > 0, 'under never the walk met the blocked act and changed the named setting');
    });
  }
}

// --- two Kassen: every act names its own Kasse (round 8, F7) ---------------------------------------------------------------

for (const backdated of ['refuse', 'allow_with_reason']) {
  test(`D248 r8 two Kassen backdated=${backdated}: a refusal on the Markt Kasse offers acts on the Markt Kasse; run exactly as given, they never touch the default Kasse`, () => {
    const t = world(`two-${backdated}`);
    t.set('cash.backdated_count', backdated);
    t.set('cash.registers', 'several');
    const markt = t.run('create_cash_register', { name: 'Markt', idempotencyKey: key() });
    assert.equal(markt.ok, true, JSON.stringify(markt));
    const m = { registerId: markt.register.id, account: markt.register.ledgerAccountId };
    t.move(500, '2026-07-01', 'fund-kasse');
    t.move(300, '2026-07-01', 'fund-markt', m.account);
    // Both Kassen close 07-10 (counted at the Soll); the Markt also counted 07-05.
    assert.equal(t.run('close_cash_day', { day: '2026-07-10', countedMinor: 500, idempotencyKey: key() }).ok, true);
    assert.equal(t.run('record_cash_count', { registerId: m.registerId, day: '2026-07-05', countedMinor: 300, idempotencyKey: key() }).ok, true);
    assert.equal(t.run('close_cash_day', { registerId: m.registerId, day: '2026-07-10', countedMinor: 300, idempotencyKey: key() }).ok, true);
    const defaultClosed = () => t.run('list_cash_days', { from: '2026-07-10', to: '2026-07-10' }).closed.some((d) => d.businessDay === '2026-07-10');
    // The repro: count 07-07 on the Markt. Every act offered names the Markt.
    const r = t.run('record_cash_count', { registerId: m.registerId, day: '2026-07-07', countedMinor: 290, reason: 'x', overrideReason: 'nachgezählt', idempotencyKey: key() });
    if (!r.ok) {
      assert.ok(r.act !== undefined, JSON.stringify(r));
      assert.equal(r.act.registerId, m.registerId, `the act names the Markt Kasse: ${JSON.stringify(r.act)}`);
      assert.equal(r.act.registerName, 'Markt');
      assert.match(r.reason, /Markt/);
    }
    const log = [];
    const stats = { refusals: 0, acts: 0, settings: 0 };
    closeWith(t, m, '2026-07-07', 290, log, stats);
    assert.equal(t.bal('2026-07-07', m.account), 290, `the Markt books hold its real count:\n${log.join('\n')}`);
    assert.ok(defaultClosed(), `an act offered for the Markt reopened the default Kasse:\n${log.join('\n')}`);
    assert.equal(t.bal('2026-07-16'), 500, 'the default Kasse is untouched');
  });
}

// --- rights: an act the caller may not run is not offered (round 8, F8) ------------------------------------------------

test('D248 r8 rights: a cashier with cash.count but not cash.close is told the right, not offered a reopening', () => {
  const t = world('rights');
  t.move(500, '2026-07-01', 'fund');
  assert.equal(t.run('close_cash_day', { day: '2026-07-10', countedMinor: 490, reason: 'x', idempotencyKey: key() }).ok, true);
  const asked = [];
  const capabilities = { assert: (c) => (asked.push(c), ['cash.count', 'cash.read'].includes(c) ? { ok: true } : { ok: false, error: 'permission_denied', capability: c }) };
  const ctx = makeContext(t.deps.store, { workspaceId: t.workspaceId, actor: 'studio', clock: t.deps.clock, ids: t.deps.ids, capabilities });
  const r = recordCashCount(ctx, { day: '2026-07-05', countedMinor: 480, idempotencyKey: key() });
  assert.equal(r.error, 'later_count_exists', JSON.stringify(r));
  assert.equal(r.act, undefined, 'the reopening needs cash.close, which this cashier lacks');
  assert.equal(r.actBlocked, 'rights');
  assert.equal(r.actCapability, 'cash.close');
  assert.match(r.reason, /without the right cash\.close/);
  // With cash.close as well, the same refusal offers the reopening of the right Kasse.
  const full = recordCashCount(makeContext(t.deps.store, { workspaceId: t.workspaceId, actor: 'studio', clock: t.deps.clock, ids: t.deps.ids }), { day: '2026-07-05', countedMinor: 480, idempotencyKey: key() });
  assert.equal(full.act.verb, 'reopen_cash_day');
  assert.equal(full.act.day, '2026-07-10');
  assert.ok(full.act.registerId);
});

// --- the Z report is self-consistent ---------------------------------------------------------------------------------

test('D248 r6 Z report: Soll, counted and difference come from the count; a movement after it is listed apart', () => {
  const t = world('z');
  t.move(500, '2026-07-01', 'fund');
  const c = t.run('record_cash_count', { day: '2026-07-05', countedMinor: 490, reason: 'x', idempotencyKey: key() });
  assert.equal(c.count.differenceMinor, -10);
  t.move(20, '2026-07-05', 'after-the-count');
  const cl = t.run('close_cash_day', { day: '2026-07-05', idempotencyKey: key() });
  assert.equal(cl.ok, true, JSON.stringify(cl));
  assert.equal(cl.report.expectedMinor, 500, 'the count\'s own Soll, not the live balance of 510');
  assert.equal(cl.report.countedMinor, 490);
  assert.equal(cl.report.differenceMinor, -10);
  assert.equal(cl.report.countedMinor - cl.report.expectedMinor, cl.report.differenceMinor);
  assert.equal(cl.report.afterCountMinor, 20);
  const csv = t.run('cash_z_report', { day: '2026-07-05', format: 'csv' });
  assert.match(csv.content, /figure,after_count_minor,20/);
  const pdf = t.run('cash_z_report', { day: '2026-07-05', format: 'pdf' });
  assert.match(Buffer.from(pdf.contentBase64, 'base64').toString('latin1'), /Nach dem Kassensturz gebucht/);
});
