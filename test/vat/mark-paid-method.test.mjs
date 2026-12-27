/**
 * A07 US-A07.14 after another METHOD (critic P1, 24.12.2026): a word counts as the sum it stated, and the rest is asked for. Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { must, world } from './paid-world.mjs';

let n = 0;
const key = () => `pmm-${(n += 1)}`;
const rhythm = (w, to, validFrom) => must(w.call('vat_filing_rhythm_set', { rhythm: to, validFrom, idempotencyKey: key() }));
const correct = (w, method) => must(w.call('vat_configure', { method, timing: 'soll', registered: true, ...(method === 'saldo' ? { saldoRates: [{ rateBp: 620 }] } : {}), methodCorrection: { reason: 'Falsch erfasst' }, idempotencyKey: key() }));

test('a mark counts as its sum after another method: whoever marks the rest settles every period the old word held, and a second correction is exact', () => {
  const w = world({ method: 'saldo' });
  w.sale('2026-02-10', 500000);
  w.sale('2026-05-10', 500000);
  must(w.mark('2026-H1'));
  correct(w, 'effektiv');
  // The first quarter asks nothing, the last one asks for both: 810.00 less the 670.22 that were paid.
  assert.deepEqual([w.of('2026-Q1').marked, w.of('2026-Q2').marked, w.of('2026-Q2').restMinor, w.face().slice(0, 2)], [true, false, 13978, ['2026-Q2', 13978]]);
  assert.deepEqual([w.tile().detail.paidMinor, w.tile().detail.paidParts.map((p) => p.period)], [40500 - 13978, ['2026-H1']]);
  const said = must(w.mark('2026-Q2'));
  assert.deepEqual([said.older, w.marked('2026-Q1', '2026-Q2')], [['2026-Q1'], ['2026-Q1', '2026-Q2']]);
  assert.deepEqual(w.rows().map((r) => [r.period_label, r.vat_method, r.net_minor]), [['2026-H1', 'saldo', 67022], ['2026-Q2', 'effektiv', 40500], ['2026-Q1', 'effektiv', 40500]]);
  // Saldo after all: 810.00 were paid, 670.22 are owed. The newer words speak, not the first one of the same name.
  correct(w, 'saldo');
  assert.deepEqual([w.of('2026-H1').marked, w.of('2026-H1').restMinor], [false, -13978]);
  // Taken back, the first word speaks again.
  must(w.mark('2026-Q2', { takeBack: said.statementId }));
  assert.deepEqual([w.of('2026-H1').marked, w.of('2026-H1').statement.netMinor], [true, 67022]);
});

test('a year marked under one method asks for the difference under the other, and one that owes the same stays marked', () => {
  const w = world({ created: '2025-01-05T08:00:00.000Z' });
  rhythm(w, 'annual', '2025-01-01');
  w.sale('2025-02-10', 1000000);
  must(w.mark('2025-Y'));
  correct(w, 'saldo');
  const p = w.of('2025-Y');
  assert.deepEqual([p.marked, p.statement, p.saidFor.map((s) => s.period), p.restMinor], [false, null, ['2025-Y'], 67022 - 81000]);
  must(w.mark('2025-Y'));
  assert.deepEqual(w.marked('2025-Y'), ['2025-Y']);
  const quiet = world();
  must(quiet.mark('2026-Q1'));
  must(quiet.mark('2026-Q2'));
  correct(quiet, 'saldo');
  assert.deepEqual(quiet.marked('2026-H1'), ['2026-H1']);
});

test('a row from before the column: its label says the method, a year does not and stays a mark', () => {
  const w = world({ created: '2025-01-05T08:00:00.000Z' });
  const old = (label, net) =>
    w.store.db.prepare("INSERT INTO vat_paid_mark (id, workspace_id, period_label, action, net_minor, request, idempotency_key, actor, recorded_at) VALUES (?, ?, ?, 'paid', ?, '{}', ?, 'studio', '2026-07-01T00:00:00.000Z')").run(`old-${label}`, w.workspaceId, label, net, `old-${label}`);
  w.sale('2026-02-10', 1000000);
  old('2026-Q1', 81000);
  old('2026-Q2', 0);
  old('2025-Y', 0);
  assert.deepEqual(w.marked('2026-Q1', '2026-Q2', '2025-Q1'), ['2026-Q1', '2026-Q2', '2025-Q1']);
  correct(w, 'saldo');
  assert.deepEqual([w.of('2026-H1').marked, w.of('2026-H1').restMinor, w.of('2025-H2').marked], [false, 67022 - 81000, true]);
});

test('random marks, rhythms and corrections: what is asked for plus what was paid is what the returns say, to the Rappen', () => {
  let moves = 0;
  let paidAgain = 0;
  for (let seed = 1; seed <= 40; seed += 1) {
    let s = seed * 7919;
    const r = (max) => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % max;
    };
    const w = world();
    for (let m = 1; m <= 6; m += 1) {
      const day = `2026-0${m}-10`;
      if (r(3)) w.sale(day, 10000 * (1 + r(90)));
      if (r(4) === 0) w.buy(day, 10000 * (1 + r(200)));
    }
    // What a person paid at each statement: what was asked for then.
    const paid = new Map();
    const open = () => must(w.call('vat_periods', { year: '2026', withPaid: true })).periods.filter((p) => p.periodEnd <= '2026-06-30');
    const owed = (p) => w.returned(p.periodStart, p.periodEnd);
    const asked = (p) => (p.payment.marked ? 0 : (p.payment.restMinor ?? owed(p)));
    for (let step = 0; step < 14; step += 1) {
      const list = open();
      const p = list[r(list.length)];
      const roll = r(5);
      if (roll === 0) {
        if (w.call('vat_configure', { method: ['effektiv', 'saldo'][r(2)], timing: 'soll', registered: true, saldoRates: [{ rateBp: 620 }], methodCorrection: { reason: 'Falsch erfasst' }, idempotencyKey: key() }).ok) moves += 1;
      } else if (roll === 1) w.call('vat_filing_rhythm_set', { rhythm: ['monthly', 'statutory'][r(2)], validFrom: '2026-01-01', idempotencyKey: key() });
      else if (roll === 2 && paid.size > 0) {
        // Only the last statement: an earlier one taken back leaves later sums that were asked because of it.
        const [id, { label }] = [...paid].at(-1);
        must(w.mark(label, { takeBack: id }));
        paid.delete(id);
      } else {
        const sum = asked(p);
        const said = w.mark(p.label);
        assert.equal(said.ok, !p.payment.marked, `seed ${seed} step ${step}`);
        if (said.ok) {
          paid.set(said.statementId, { label: p.label, sum });
          if (p.payment.restMinor !== undefined) paidAgain += 1;
        }
      }
      const now = open();
      const total = [...paid.values()].reduce((all, x) => all + x.sum, 0);
      assert.equal(now.reduce((all, x) => all + asked(x), 0) + total, now.reduce((all, x) => all + owed(x), 0), `seed ${seed} step ${step}`);
    }
  }
  assert.ok(moves > 25 && paidAgain > 15, `${moves} moves, ${paidAgain} rests paid`);
});
