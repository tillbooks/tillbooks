/**
 * O3 (benchmark of 23.12.2026): `group_report` read a company that left the group during the period up to the period's
 * end, so what it booked after leaving stood in the group's figures. A company counts up to its last day in the group
 * (US-A46.29, that day included), and every column says which days it belonged and on which day its balances stand.
 *
 * Every company and amount here is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { memberDuring, memberSpans } from '../../dist/core/group/structure.js';
import { call, groupFile, makeGroup } from './fixture.mjs';

const YEAR = { periodStart: '2026-01-01', periodEnd: '2026-12-31' };

const account = (deps, workspaceId, number) => call(deps, 'list_accounts', { workspaceId }).accounts.find((a) => a.number === number).id;
const rent = (deps, workspaceId, date, minor) => {
  const r = call(deps, 'post_entry', {
    workspaceId, date, description: 'Miete', source: 'manual', idempotencyKey: `rent-${workspaceId}-${date}`,
    lines: [{ account: account(deps, workspaceId, '6000'), debit: minor }, { account: account(deps, workspaceId, '1000'), credit: minor }],
  });
  assert.equal(r.ok, true, JSON.stringify(r));
};
const member = (deps, groupId, company, dates) => {
  const r = call(deps, 'group_member_set', { groupId, companyWorkspaceId: company, idempotencyKey: `m-${company}-${JSON.stringify(dates)}`, ...dates });
  assert.equal(r.ok, true, JSON.stringify(r));
};
const report = (deps, groupId, period = YEAR) => {
  const r = call(deps, 'group_report', { groupId, ...period });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};
const line = (r, number) => r.rows.find((x) => x.number === number);
const column = (r, company) => r.columns.find((c) => c.company === company);

test('a company that left on 30 June counts up to that day, not what it booked afterwards, and the column says so', () => {
  const { deps, companies } = groupFile(3);
  const [parent, left, stays] = companies;
  const groupId = makeGroup(deps, companies);
  rent(deps, left, '2026-03-02', 10000);
  rent(deps, left, '2026-06-30', 500); // the last day counts
  rent(deps, left, '2026-07-01', 700); // the next one does not
  rent(deps, left, '2026-09-01', 70000);
  rent(deps, stays, '2026-09-01', 20000);
  member(deps, groupId, left, { validTo: '2026-06-30' });

  const year = report(deps, groupId);
  assert.equal(line(year, '6000').amounts[left], 10500);
  assert.equal(line(year, '6000').amounts[stays], 20000);
  assert.equal(line(year, '6000').totalMinor, 30500);
  assert.equal(line(year, '1000').amounts[left], -(10500 + 2000), 'the balance sheet stands at the same day');
  assert.deepEqual([column(year, left).belonged, column(year, left).asOf], [[{ from: '2026-01-01', to: '2026-06-30' }], '2026-06-30']);
  for (const c of [parent, stays]) assert.deepEqual([column(year, c).belonged, column(year, c).asOf], [[{ from: '2026-01-01', to: '2026-12-31' }], '2026-12-31']);
  // Every column still balances: it is one company's own trial balance on its own day.
  for (const c of companies) assert.equal(year.rows.reduce((s, r) => s + (r.amounts[c] ?? 0), 0), 0);

  const half = report(deps, groupId, { periodStart: '2026-01-01', periodEnd: '2026-06-30' });
  assert.equal(line(half, '6000').amounts[left], 10500, 'the half year answers what it did');
  assert.equal(column(report(deps, groupId, { periodStart: '2026-07-01', periodEnd: '2026-12-31' }), left), undefined, 'from July it is not there');
});

test('a company that joined, or came back, is read at the period end, and the column names the days it belonged', () => {
  const { deps, companies } = groupFile(3);
  const [parent, back, joined] = companies;
  const r = call(deps, 'group_set', { name: 'Muster Gruppe', parentCompanyId: parent, members: [], idempotencyKey: 'g' });
  assert.equal(r.ok, true, JSON.stringify(r));
  const { groupId } = r;
  member(deps, groupId, joined, { validFrom: '2026-06-01' });
  member(deps, groupId, back, { validFrom: '2026-01-01', validTo: '2026-03-31' });
  member(deps, groupId, back, { validFrom: '2026-10-01', validTo: '2026-11-30' });
  rent(deps, back, '2026-11-30', 300);
  rent(deps, back, '2026-12-01', 4000);
  const year = report(deps, groupId);
  assert.deepEqual([column(year, joined).belonged, column(year, joined).asOf], [[{ from: '2026-06-01', to: '2026-12-31' }], '2026-12-31']);
  assert.deepEqual([column(year, back).belonged, column(year, back).asOf], [[{ from: '2026-01-01', to: '2026-03-31' }, { from: '2026-10-01', to: '2026-11-30' }], '2026-11-30']);
  assert.equal(line(year, '6000').amounts[back], 300);
});

test('group_check judges a company that left by its last day too', () => {
  const { deps, companies } = groupFile(2);
  const [, left] = companies;
  const groupId = makeGroup(deps, companies);
  rent(deps, left, '2026-06-30', 500);
  rent(deps, left, '2026-09-01', 70000);
  member(deps, groupId, left, { validTo: '2026-06-30' });
  // An exclusion that starts after it left says nothing about the balance of its last day.
  assert.equal(call(deps, 'group_setting_set', { groupId, key: 'group.depth', value: 'view', idempotencyKey: 'depth' }).ok, true);
  const late = call(deps, 'account_mapping_set', { groupId, companyWorkspaceId: left, accountNumber: '6000', excluded: true, validFrom: '2026-07-01', idempotencyKey: 'late' });
  assert.equal(late.ok, true, JSON.stringify(late));
  const check = call(deps, 'group_check', { groupId, ...YEAR });
  assert.equal(check.ok, true, JSON.stringify(check));
  const found = check.findings.filter((f) => f.company === left && f.accountNumber === '6000');
  assert.equal(found.length, 1);
  assert.equal(found[0].code, 'unmapped_balance');
  assert.equal(JSON.stringify(found[0]).includes('70500'), false, JSON.stringify(found[0]));
  assert.equal(JSON.stringify(found[0]).includes('500'), true, JSON.stringify(found[0]));
});

test('memberSpans: the days of the rows, whole, for every history and range (against a plain day by day count)', () => {
  const day = (i) => new Date(Date.UTC(2026, 0, 25 + i)).toISOString().slice(0, 10);
  let seed = 7;
  const next = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (let round = 0; round < 400; round += 1) {
    const history = Array.from({ length: next(5) }, (_, seq) => {
      const a = next(12);
      return { seq, companyWorkspaceId: next(6) === 0 ? 'T' : 'S', holderCompanyId: `h${next(2)}`, validFrom: day(a), validTo: next(3) === 0 ? null : day(a + next(5)) };
    });
    const start = next(8);
    const end = start + next(10);
    // The rule written out: per holder the latest row starting on or before the day, in force while it covers the day.
    const inForce = (d) => ['h0', 'h1'].some((h) => {
      const rows = history.filter((r) => r.companyWorkspaceId === 'S' && r.holderCompanyId === h && r.validFrom <= d).sort((x, y) => (x.validFrom === y.validFrom ? x.seq - y.seq : x.validFrom < y.validFrom ? -1 : 1));
      const last = rows.at(-1);
      return last !== undefined && (last.validTo === null || last.validTo >= d);
    });
    const expected = [];
    for (let i = start; i <= end; i += 1) {
      if (!inForce(day(i))) continue;
      if (expected.at(-1)?.to === day(i - 1)) expected.at(-1).to = day(i);
      else expected.push({ from: day(i), to: day(i) });
    }
    const spans = memberSpans(history, 'S', day(start), day(end));
    assert.deepEqual(spans, expected, JSON.stringify({ history, start: day(start), end: day(end) }));
    assert.equal(memberDuring(history, 'S', day(start), day(end)), expected.length > 0);
  }
  assert.deepEqual(memberSpans([], 'S', '2026-02-01', '2026-01-01'), []);
});
