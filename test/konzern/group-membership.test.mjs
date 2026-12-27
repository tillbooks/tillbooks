// @ts-nocheck
// A46 K1, critic r2 finding 1 (19.12.2026): the membership model. A company is a member of a group on a day
// when ANY of its rows in that group (any holder) is in force that day: the latest row of its (company,
// holder) pair by valid-from then seq, covering the day. Every company, person and amount is invented.
import test from 'node:test';
import assert from 'node:assert/strict';

import { memberDuring, inForceRows } from '../../dist/core/group/structure.js';
import { call, groupFile, makeGroup } from './fixture.mjs';

const set = (deps, input, actor = 'studio') => call({ ...deps, actor }, 'group_member_set', input);
const cols = (deps, groupId, start, end) => {
  const r = call(deps, 'group_report', { groupId, periodStart: start, periodEnd: end });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.columns.map((c) => c.company);
};
const memberOn = (deps, groupId, company, asOf) => call(deps, 'group_get', { groupId, asOf }).members.find((m) => m.companyWorkspaceId === company);

test('P3: a minority holder whose row ends never ends the membership the parent row carries', () => {
  const { deps, companies } = groupFile(4);
  const [P1, S, A, P2] = companies;
  const g1 = makeGroup(deps, [P1, S, A], 'kz-g1');
  // Muster Immobilien AG holds 20 percent of Muster Service GmbH for 2025 only; the parent's open row stays.
  const minority = set(deps, { groupId: g1, companyWorkspaceId: S, holderCompanyId: A, capitalShareBp: 2000, validFrom: '2025-01-01', validTo: '2025-12-31', idempotencyKey: 'a-2025' });
  assert.equal(minority.ok, true, JSON.stringify(minority));
  assert.equal(cols(deps, g1, '2026-01-01', '2026-12-31').includes(S), true, 'S dropped out of the 2026 report');
  assert.equal(cols(deps, g1, '2025-01-01', '2025-12-31').includes(S), true);
  assert.equal(memberOn(deps, g1, S, '2026-03-31').member, true);
  // The facts shown on a day are a row in force that day, never the ended minority row.
  assert.equal(memberOn(deps, g1, S, '2026-03-31').validTo, null);
  assert.equal(memberOn(deps, g1, S, '2025-03-31').capitalShareBp, 2000);
  // And S can therefore not join a second group in 2026.
  const g2 = makeGroup(deps, [P2], 'kz-g2');
  assert.equal(set(deps, { groupId: g2, companyWorkspaceId: S, validFrom: '2026-02-01', idempotencyKey: 'join' }).error, 'company_in_group');
  assert.equal(call(deps, 'group_set', { name: 'Dritte', parentCompanyId: S, idempotencyKey: 'third' }).error, 'company_in_group');
});

test('two holders, one row ends: the company stays in; when every holder row has ended it is out and may join elsewhere', () => {
  const { deps, companies } = groupFile(4);
  const [P1, S, A, P2] = companies;
  const g1 = makeGroup(deps, [P1, S, A], 'kz-g1');
  // The parent's own row for S ends at the end of 2026; A holds 30 percent until mid-2027.
  assert.equal(set(deps, { groupId: g1, companyWorkspaceId: S, capitalShareBp: 7000, validFrom: '2020-01-01', validTo: '2026-12-31', idempotencyKey: 'p' }).ok, true);
  assert.equal(set(deps, { groupId: g1, companyWorkspaceId: S, holderCompanyId: A, capitalShareBp: 3000, validFrom: '2020-01-01', validTo: '2027-06-30', idempotencyKey: 'a' }).ok, true);
  assert.equal(cols(deps, g1, '2027-01-01', '2027-03-31').includes(S), true, 'the parent row ended, A still holds S');
  assert.equal(memberOn(deps, g1, S, '2027-03-31').member, true);
  assert.equal(memberOn(deps, g1, S, '2027-03-31').capitalShareBp, 3000);
  assert.equal(cols(deps, g1, '2027-07-01', '2027-12-31').includes(S), false, 'every holder row has ended');
  assert.equal(memberOn(deps, g1, S, '2027-09-30').member, false);
  const g2 = makeGroup(deps, [P2], 'kz-g2');
  assert.equal(set(deps, { groupId: g2, companyWorkspaceId: S, validFrom: '2027-06-30', idempotencyKey: 'early' }).error, 'company_in_group');
  assert.equal(set(deps, { groupId: g2, companyWorkspaceId: S, validFrom: '2027-07-01', idempotencyKey: 'join' }).ok, true);
});

test('a holder change on the same day keeps the company in without a gap', () => {
  const { deps, companies } = groupFile(4);
  const [P1, S, A, P2] = companies;
  const g1 = makeGroup(deps, [P1, S, A], 'kz-g1');
  // The parent sells S to A at the end of 30.06.2026: its row ends that day, A's starts the next morning.
  assert.equal(set(deps, { groupId: g1, companyWorkspaceId: S, capitalShareBp: 10000, validFrom: '2020-01-01', validTo: '2026-06-30', idempotencyKey: 'p' }).ok, true);
  const a = set(deps, { groupId: g1, companyWorkspaceId: S, holderCompanyId: A, capitalShareBp: 10000, validFrom: '2026-07-01', idempotencyKey: 'a' });
  assert.equal(a.ok, true, `the ended parent row counts in the share sum: ${JSON.stringify(a)}`);
  for (const day of ['2026-06-30', '2026-07-01', '2027-01-01']) assert.equal(memberOn(deps, g1, S, day).member, true, day);
  assert.equal(cols(deps, g1, '2026-07-01', '2026-12-31').includes(S), true);
  const g2 = makeGroup(deps, [P2], 'kz-g2');
  assert.equal(set(deps, { groupId: g2, companyWorkspaceId: S, validFrom: '2026-08-01', idempotencyKey: 'join' }).error, 'company_in_group');
  // A holder must be a member of the group during the row's days.
  const g3holder = set(deps, { groupId: g2, companyWorkspaceId: P2, holderCompanyId: S, capitalShareBp: 100, validFrom: '2026-08-01', idempotencyKey: 'h' });
  assert.equal(g3holder.error, 'invalid_input', JSON.stringify(g3holder));
});

test('the share sum counts the rows in force on every day of the new row, never an ended row', () => {
  const { deps, companies } = groupFile(3);
  const [P1, S, A] = companies;
  const g1 = makeGroup(deps, [P1, S, A], 'kz-g1');
  assert.equal(set(deps, { groupId: g1, companyWorkspaceId: S, holderCompanyId: A, capitalShareBp: 6000, validFrom: '2025-01-01', validTo: '2025-12-31', idempotencyKey: 'a25' }).ok, true);
  // The 2025 row has ended: 60 percent from 2026 is within 100.
  const after = set(deps, { groupId: g1, companyWorkspaceId: S, capitalShareBp: 6000, validFrom: '2026-01-01', validTo: '2026-12-31', idempotencyKey: 'p26' });
  assert.equal(after.ok, true, JSON.stringify(after));
  // A row of A starting inside a new open row's days is summed on its first day.
  assert.equal(set(deps, { groupId: g1, companyWorkspaceId: S, holderCompanyId: A, capitalShareBp: 6000, validFrom: '2028-01-01', idempotencyKey: 'a28' }).ok, true);
  assert.equal(set(deps, { groupId: g1, companyWorkspaceId: S, capitalShareBp: 6000, validFrom: '2027-01-01', idempotencyKey: 'p27' }).error, 'share_out_of_range');
  assert.equal(set(deps, { groupId: g1, companyWorkspaceId: S, capitalShareBp: 4000, validFrom: '2027-01-01', idempotencyKey: 'p27b' }).ok, true);
});

// --- the rule itself, on crafted rows -------------------------------------------------------------------------
const row = (seq, holder, validFrom, validTo, capitalShareBp = null) => ({
  seq, companyWorkspaceId: 'S', holderCompanyId: holder, validFrom, validTo, capitalShareBp, votingShareBp: null, method: 'full', taxRateBp: null, setBy: 'studio', at: '',
});

test('memberDuring: an open-ended row plus a later ended row of another holder', () => {
  const h = [row(1, 'P', '0001-01-01', null), row(2, 'A', '2025-01-01', '2025-12-31', 2000)];
  assert.equal(memberDuring(h, 'S', '2026-01-01', '2026-12-31'), true);
  assert.deepEqual(inForceRows(h, 'S', '2026-06-01').map((r) => r.holderCompanyId), ['P']);
  assert.deepEqual(inForceRows(h, 'S', '2025-06-01').map((r) => r.holderCompanyId).sort(), ['A', 'P']);
});

test('memberDuring: the pair rule, a later row of the SAME holder replaces the earlier one', () => {
  const h = [row(1, 'P', '0001-01-01', null), row(2, 'P', '2020-01-01', '2025-06-30')];
  assert.equal(memberDuring(h, 'S', '2019-01-01', '2019-12-31'), true, 'before 2020 the start row is in force');
  assert.equal(memberDuring(h, 'S', '2025-07-01', '2030-12-31'), false, 'the 2020 row replaced the open start row');
  assert.equal(memberDuring(h, 'S', '2025-06-30', '2025-06-30'), true, 'the last day counts');
});

test('memberDuring: a row starting inside the range counts; a range before any row does not', () => {
  const h = [row(1, 'P', '2026-05-01', '2026-05-31')];
  assert.equal(memberDuring(h, 'S', '2026-01-01', '2026-12-31'), true);
  assert.equal(memberDuring(h, 'S', '2026-01-01', '2026-04-30'), false);
  assert.equal(memberDuring(h, 'S', '2026-06-01', '2026-12-31'), false);
  // Same valid-from, two holders, one ended the same day: the other carries it.
  const same = [row(1, 'P', '2026-01-01', '2026-01-01'), row(2, 'A', '2026-01-01', null)];
  assert.equal(memberDuring(same, 'S', '2026-01-02', '2026-01-02'), true);
});
