// @ts-nocheck
/**
 * A month opened again beside a sealed business year (D328) and a company that left the MWST meanwhile (train 12): a line
 * whose rule was refused by the lock is booked once when its day is open, with the tax of ITS day, and never into a year
 * that is closed. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ruleWorld, debits, bookAsProposed, autopilot, runs, at, entryCount, decisionOf } from './n04-autobook-support.mjs';
import { must } from './bank-inbox-support.mjs';
import { grantRuleAutobook } from '../../dist/core/banking/autobook.js';
import { configureVat } from '../../dist/core/vat/index.js';
import { computeVatReturn } from '../../dist/core/vat/abrechnung.js';
import { getAction } from '../../dist/api/registry.js';

let n = 0;
const LOCK = 'not_booked|period_locked';
function granted(t, { taxCode = null, businessYear } = {}) {
  const w = ruleWorld({ taxCode });
  t.after(() => w.store.close());
  if (businessYear !== undefined) w.store.db.prepare('UPDATE workspace SET fiscal_year_start = ? WHERE id = ?').run(businessYear, w.workspaceId);
  for (const id of debits(w, [1100, 1200, 1300])) bookAsProposed(w, id);
  must(grantRuleAutobook(w.ctx, { standardId: w.ruleId, idempotencyKey: 'g' }));
  const act = (verb, input = {}) => getAction(verb).run({ ...w.deps, actor: 'studio' }, { workspaceId: w.workspaceId, idempotencyKey: `m${(n += 1)}`, ...input });
  const ap = autopilot(w);
  const rows = (line) => runs(w).filter((r) => r.bank_txn_id === line).map((r) => (r.reason === null ? r.outcome : `${r.outcome}|${r.reason}`));
  return { w, act, ok: (verb, input) => must(act(verb, input), verb), tick: (times = 1) => { for (let i = 0; i < times; i += 1) ap.tick(); }, rows };
}

test('the month of a closed business year opened again books nothing into it, a month of the running year does', (t) => {
  for (const [businessYear, year] of [[undefined, '2026'], ['04-01', '2025']]) {
    const s = granted(t, { businessYear });
    at(s.w, '2026-07-20T08:00:00.000Z');
    s.ok('close_month', { period: '2026-02' });
    const [line] = debits(s.w, [1500], { from: '2026-02-10' });
    s.tick();
    assert.deepEqual(s.rows(line), [LOCK]);
    at(s.w, '2027-01-15T08:00:00.000Z');
    s.ok('close_year', { year });
    const before = entryCount(s.w);
    s.act('reopen_month', { period: '2026-02' });
    s.tick(3);
    assert.deepEqual([s.rows(line), entryCount(s.w) - before, decisionOf(s.w, line)], [[LOCK], 0, undefined], `closed year ${year}`);
    if (businessYear === undefined) continue;
    s.ok('close_month', { period: '2026-05' });
    const [later] = debits(s.w, [1400], { from: '2026-05-10' });
    s.tick();
    s.ok('reopen_month', { period: '2026-05' });
    s.tick(3);
    assert.deepEqual([s.rows(later), entryCount(s.w) - before], [[LOCK, 'booked'], 1], 'the next business year is open');
  }
});

test('a line of the time before is booked with its input tax after the company left the MWST, and stands in the last return', (t) => {
  const s = granted(t, { taxCode: 'VST-M' });
  at(s.w, '2026-12-20T08:00:00.000Z');
  s.ok('close_month', { period: '2026-11' });
  const [line] = debits(s.w, [1081], { from: '2026-11-10' });
  s.tick();
  assert.deepEqual(s.rows(line), [LOCK]);
  at(s.w, '2027-01-15T08:00:00.000Z');
  must(configureVat(s.w.ctx, { method: 'none', timing: 'soll', registered: false, methodChange: { validFrom: '2027-01-01' }, idempotencyKey: 'leave' }));
  const q4 = () => must(computeVatReturn(s.w.ctx, { periodStart: '2026-10-01', periodEnd: '2026-12-31' })).lines.find((l) => ['400', '405'].includes(l.code) && (l.taxMinor ?? l.amountMinor ?? 0) !== 0);
  assert.equal(q4(), undefined);
  const before = entryCount(s.w);
  s.ok('reopen_month', { period: '2026-11' });
  s.tick(3);
  assert.deepEqual([s.rows(line), entryCount(s.w) - before], [[LOCK, 'booked'], 1]);
  assert.equal(q4().taxMinor ?? q4().amountMinor, 81);
});
