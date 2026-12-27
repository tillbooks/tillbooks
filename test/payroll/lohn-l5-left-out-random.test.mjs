// @ts-nocheck
// Lohn L5, random companies whose released months are corrected again and again, with people left out, archived without a
// last day, first days moved and moved back, and one-off lines. Two rules, whatever the order: a correction never touches
// whoever is left out of it, and once every question is answered and every month corrected, the book holds exactly the
// wage its facts say, with 5.3 % and 1.1 % taken of it. SYNTHETIC BY CONSTRUCTION: people, dates and wages are invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { key, must, runBook } from './lohn-l4-run-support.mjs';

const COMPANIES = Number(process.env.TILL_RANDOM_COMPANIES ?? 6);
const MONTHS = ['2027-01', '2027-02', '2027-03', '2027-04'];
const random = (seed) => () => { seed = (seed + 0x6d2b79f5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };

for (const seed of (process.env.TILL_RANDOM_SEEDS ?? '1,2').split(',').map(Number)) {
  test(`random corrections with people left out, seed ${seed}`, (t) => {
    const next = random(seed);
    const pick = (list) => list[Math.floor(next() * list.length)];
    for (let company = 0; company < COMPANIES; company += 1) {
      const w = runBook(t, { day: '2027-12-20', live: true });
      const payer = w.hire({ startsOn: '2027-01-01', amountMinor: 400000, birthDate: '1990-04-11' });
      const people = [1, 2, 3].map(() => ({ ...w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: '1985-07-02' }), wage: 500000, state: 'open', bonus: {} }));
      const upsert = (id, employee) => must(w.fx, 'hr_employee_upsert', { employee: { id, ...employee }, idempotencyKey: key() });
      const lines = () => w.rows('run_lines').map((l) => ({ ...l, month: w.rows('runs').find((r) => r.id === l.run_id).run_month }));
      const of = (rows, id, month) => rows.filter((l) => l.employee_id === id && l.month === month).map((l) => l.id).join();
      const log = [];
      const say = () => `seed ${seed}, company ${company}: ${log.join(' | ')}`;
      const runs = {};
      const entriesOf = (month, out) => people.filter((p) => p.bonus[month] !== undefined && !out.includes(p.id)).map((p) => ({ employeeId: p.id, employment: 1, wagetypeNumber: '2000', amountMinor: p.bonus[month] }));
      const correct = (month, out) => {
        const before = lines();
        const { unchanged, draftId } = w.call('payroll_run_correct', { runId: runs[month], entries: entriesOf(month, out), leaveOut: out, reason: 'Zufall' });
        if (unchanged) return true;
        w.review(draftId);
        const { body } = w.raw('payroll_run_release', { draftId });
        if (!body.ok) { w.call('payroll_run_discard', { draftId, reason: 'Zufall' }); return body.error === 'no_rows' ? true : body; }
        for (const id of out) assert.equal(of(lines(), id, month), of(before, id, month), `left out and touched: ${say()}`);
        return true;
      };
      for (const month of MONTHS) {
        for (const p of people) if (next() < 0.3) p.bonus[month] = 100000 + Math.floor(next() * 50000) * 5;
        // Whoever has an open question is left out of a new month; they are paid for it by a correction at the end.
        const out = people.filter((p) => p.state === 'waiting' || p.state === 'archived').map((p) => p.id);
        const draft = w.draft(month);
        w.calculate(draft, { entries: entriesOf(month, out), leaveOut: out });
        w.review(draft);
        runs[month] = w.call('payroll_run_release', { draftId: draft }).runId;
        w.payOut(month, [{ employeeId: payer.id, netMinor: 100000 }], '2027-12-20');
        for (let step = 0; step < 4; step += 1) {
          const p = pick(people);
          const what = next();
          if (what < 0.2) { p.wage += 5000 * Math.ceil(next() * 9); w.raise(p.id, p.wage); log.push(`raise ${people.indexOf(p)}`); }
          else if (what < 0.35 && p.state === 'open') { must(w.fx, 'hr_employee_archive', { employeeId: p.id, idempotencyKey: key() }); p.state = 'archived'; log.push(`archive ${people.indexOf(p)}`); }
          else if (what < 0.5 && p.state === 'open') { upsert(p.id, { startsOn: '2027-01-11' }); p.state = 'waiting'; log.push(`moved ${people.indexOf(p)}`); }
          else if (what < 0.6 && p.state === 'archived') { upsert(p.id, { endsOn: '2027-12-31' }); p.state = 'closed'; log.push(`exit ${people.indexOf(p)}`); }
          else {
            const m = pick(Object.keys(runs));
            const waiting = people.filter((x) => x.state === 'waiting' || x.state === 'archived').map((x) => x.id);
            const away = [...new Set([...waiting, ...people.filter(() => next() < 0.3).map((x) => x.id)])];
            if (next() < 0.3) { const q = pick(people); if (!away.includes(q.id)) q.bonus[m] = 100000 + Math.floor(next() * 5000) * 5; }
            log.push(`correct ${m} without ${away.map((id) => people.findIndex((x) => x.id === id))}`);
            assert.equal(correct(m, away), true, say());
          }
        }
      }
      // Every question answered, every month corrected with everybody in it.
      for (const p of people) {
        if (p.state === 'waiting') must(w.fx, 'hr_employments_set', { employeeId: p.id, employments: [{ startsOn: '2027-01-01', endsOn: null }], changes: ['2027-01-01', '2027-01-11'], entriesSeen: must(w.fx, 'hr_employments_get', { employeeId: p.id }).entries, idempotencyKey: key() });
        if (p.state === 'archived') upsert(p.id, { endsOn: '2027-12-31' });
      }
      for (const month of MONTHS) assert.equal(correct(month, []), true, say());
      for (const month of MONTHS) assert.equal(w.call('payroll_run_correct', { runId: runs[month], entries: entriesOf(month, []), leaveOut: [], reason: 'Zufall' }).unchanged, true, `${month} ${say()}`);
      const all = lines();
      for (const p of people) {
        const sum = (keep) => all.filter((l) => l.employee_id === p.id && keep(l)).reduce((n, l) => n + l.amount_minor, 0);
        const wage = MONTHS.reduce((n, m) => n + p.wage + (p.bonus[m] ?? 0), 0);
        assert.equal(sum((l) => !['deduction', 'employer'].includes(l.origin)), wage, `wage of ${people.indexOf(p)}: ${say()}`);
        for (const [code, share] of [['ahv', 0.053], ['alv', 0.011]]) for (const [side, sign] of [['deduction', -1], ['employer', 1]]) {
          // Each released line was rounded once, to 5 Rappen.
          const rows = all.filter((l) => l.employee_id === p.id && l.origin === side && l.source_id === code);
          const off = Math.abs(sign * rows.reduce((n, l) => n + l.amount_minor, 0) - wage * share);
          assert.ok(off <= 2.5 * rows.length + 1e-6, `${code} ${side} off by ${off}: ${say()}`);
        }
      }
    }
  });
}
