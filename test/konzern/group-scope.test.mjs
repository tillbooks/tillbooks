// @ts-nocheck
// A46 K1, critic finding 1 (MEDIUM, 19.12.2026): every port and reader query is scoped to its own group.
// TWO groups in one file: disjoint companies, both live over the same year, and one company (Muster Vertrieb
// GmbH) that leaves group 1 at the end of June and joins group 2 the next day. For every function of the port
// (the list is the port's own keys, so a new function fails here until it has a case) and for every group
// read and every gate reader, group 1's call never returns a row of group 2. Every company and amount invented.
//
// Mutants measured red: `memberRows` without its group filter (`OR 1=1`, the critic's M2); `history`,
// `appendHistory`'s next seq, `appendAudit`'s chain head, `hasGrant` and `idempotencyHit` each without theirs;
// the gate skipping the door for the first company it is asked (M1, also red in the field-rule test of
// `group-k1-fixes.test.mjs` and in the served-stranger test of `group-view.test.mjs`).
import test from 'node:test';
import assert from 'node:assert/strict';

import { bindPort } from '../../dist/core/group/port.js';
import { bindGate } from '../../dist/core/group/gate.js';
import { GROUP_TABLES } from '../../dist/core/group/schema.js';
import { call, groupFile, makeGroup, seatPerson, grant } from './fixture.mjs';

const YEAR = { periodStart: '2026-01-01', periodEnd: '2026-12-31' };
const scoped = (actor, key) => JSON.stringify([actor, key]);

/** The two-group file. Group 2 carries more history and audit rows than group 1, so an unscoped MAX or head bites. */
function twoGroups() {
  const { deps, companies } = groupFile(5);
  const [P1, A, P2, B, M] = companies;
  const set = (input) => {
    const r = call(deps, 'group_member_set', input);
    assert.equal(r.ok, true, JSON.stringify(r));
    return r;
  };
  const g1 = makeGroup(deps, [P1, A, M], 'kz-g1');
  set({ groupId: g1, companyWorkspaceId: M, validFrom: '2025-01-01', validTo: '2026-06-30', capitalShareBp: 6100, idempotencyKey: 'm-left' });
  const g2 = makeGroup(deps, [P2, B], 'kz-g2');
  set({ groupId: g2, companyWorkspaceId: M, validFrom: '2026-07-01', capitalShareBp: 8200, idempotencyKey: 'm-join' });
  set({ groupId: g2, companyWorkspaceId: B, validFrom: '2024-01-01', capitalShareBp: 9300, idempotencyKey: 'b-1' });
  set({ groupId: g2, companyWorkspaceId: B, validFrom: '2025-01-01', capitalShareBp: 9400, idempotencyKey: 'b-2' });
  grant(deps, g2, 'p-zoe', 'group.view');
  const g1Only = [P1, A];
  const g2Only = [P2, B];
  return { deps, g1, g2, P1, A, P2, B, M, g1Only, g2Only };
}

/** Every row of every group table that belongs to `groupId`, for a before/after comparison. */
function groupRows(deps, groupId) {
  return Object.fromEntries(GROUP_TABLES.map((t) => [t, deps.store.db.prepare(`SELECT * FROM ${t} WHERE group_id = ? ORDER BY rowid`).all(groupId)]));
}

const G2_SHARES = [8200, 9300, 9400];
const mentionsAny = (value, ids) => ids.some((id) => JSON.stringify(value).includes(id));

/** One case per port function. A read case asserts group 1's answer holds no group-2 row; a write case that group 2 stays byte-equal. */
const PORT_CASES = {
  groupById(f, port) {
    const g = port.groupById(f.g1);
    assert.equal(g.groupId, f.g1);
    assert.equal(g.parentCompanyId, f.P1);
    assert.equal(port.groupById(f.g2).parentCompanyId, f.P2);
  },
  memberRows(f, port) {
    assert.deepEqual(port.memberRows(f.g1).map((m) => m.companyWorkspaceId).sort(), [f.P1, f.A, f.M].sort());
    assert.deepEqual(port.memberRows(f.g2).map((m) => m.companyWorkspaceId).sort(), [f.P2, f.B, f.M].sort());
  },
  history(f, port) {
    const rows = port.history(f.g1);
    const direct = f.deps.store.db.prepare('SELECT COUNT(*) AS n FROM group_history WHERE group_id = ?').get(f.g1).n;
    assert.equal(rows.length, direct);
    assert.equal(mentionsAny(rows, f.g2Only), false, 'group 1 history names a group-2 company');
    for (const r of rows) assert.equal(G2_SHARES.includes(r.capitalShareBp), false, 'group 1 history carries a group-2 share');
  },
  companyHistoryOutside(f, port) {
    const fromG1 = port.companyHistoryOutside(f.M, f.g1);
    assert.deepEqual([...fromG1.keys()], [f.g2]);
    assert.deepEqual(fromG1.get(f.g2).map((r) => r.capitalShareBp).filter((v) => v !== null), [8200]);
    const fromG2 = port.companyHistoryOutside(f.M, f.g2);
    assert.deepEqual([...fromG2.keys()], [f.g1]);
    assert.equal(fromG2.get(f.g1).some((r) => r.capitalShareBp === 8200), false);
    assert.equal(port.companyHistoryOutside(f.B, f.g2).size, 0, 'a company in one group only has no rows outside it');
    assert.deepEqual([...port.companyHistoryOutside(f.M, null).keys()].sort(), [f.g1, f.g2].sort());
  },
  hasGrant(f, port) {
    assert.equal(port.hasGrant(f.g2, 'p-zoe', 'group.view'), true);
    assert.equal(port.hasGrant(f.g1, 'p-zoe', 'group.view'), false, "group 2's grant opens group 1");
  },
  idempotencyHit(f, port) {
    assert.notEqual(port.idempotencyHit(f.g2, 'group_member_set', scoped('studio', 'm-join')), undefined);
    assert.equal(port.idempotencyHit(f.g1, 'group_member_set', scoped('studio', 'm-join')), undefined, "group 2's key replays in group 1");
    // The bootstrap lookup has no group yet; each key finds its own group.
    assert.equal(port.idempotencyHit(null, 'group_set', scoped('studio', 'kz-g1')).groupId, f.g1);
    assert.equal(port.idempotencyHit(null, 'group_set', scoped('studio', 'kz-g2')).groupId, f.g2);
  },
  insertGroup(f, port) {
    const before = groupRows(f.deps, f.g2);
    port.insertGroup({ groupId: 'grp-third', name: 'Dritte', currency: 'CHF', parentCompanyId: f.A, createdBy: 'studio', createdAt: '2026-07-16T00:00:00.000Z' });
    assert.deepEqual(groupRows(f.deps, f.g2), before);
  },
  insertMember(f, port) {
    const before = groupRows(f.deps, f.g2);
    port.insertMember(f.g1, f.B, 'instance', 'studio', '2026-07-16T00:00:00.000Z');
    assert.deepEqual(groupRows(f.deps, f.g2), before);
  },
  appendHistory(f, port) {
    const before = groupRows(f.deps, f.g2);
    const g1Max = Math.max(...port.history(f.g1).map((r) => r.seq));
    const written = port.appendHistory(f.g1, f.P1, [{ companyWorkspaceId: f.A, holderCompanyId: f.P1, validFrom: '2026-08-01', validTo: null, capitalShareBp: 5000, votingShareBp: null, method: 'full', taxRateBp: null, setBy: 'studio', at: '2026-07-16T00:00:00.000Z' }]);
    assert.equal(written.ok, true, JSON.stringify(written));
    assert.equal(written.rows[0].seq, g1Max + 1, "the next seq is group 1's own, not the file's");
    assert.deepEqual(groupRows(f.deps, f.g2), before);
  },
  insertGrant(f, port) {
    const before = groupRows(f.deps, f.g2);
    port.insertGrant(f.g1, 'p-yva', 'group.view', 'studio', '2026-07-16T00:00:00.000Z');
    assert.equal(port.hasGrant(f.g2, 'p-yva', 'group.view'), false);
    assert.deepEqual(groupRows(f.deps, f.g2), before);
  },
  insertIdempotency(f, port) {
    const before = groupRows(f.deps, f.g2);
    port.insertIdempotency(f.g1, 'group_member_set', scoped('studio', 'only-g1'), 'h', '{"ok":true}', '2026-07-16T00:00:00.000Z');
    assert.equal(port.idempotencyHit(f.g2, 'group_member_set', scoped('studio', 'only-g1')), undefined);
    assert.deepEqual(groupRows(f.deps, f.g2), before);
  },
  appendAudit(f, port) {
    const before = groupRows(f.deps, f.g2);
    const g1Rows = f.deps.store.db.prepare('SELECT seq, row_hash FROM group_audit WHERE group_id = ? ORDER BY seq').all(f.g1);
    port.appendAudit(f.g1, { id: 'gaud-scope', at: '2026-07-16T00:00:00.000Z', actor: 'studio', verb: 'group_get', argsDigest: 'd', companiesRead: 0, outcome: 'ok' });
    const row = f.deps.store.db.prepare("SELECT seq, prev_hash FROM group_audit WHERE id = 'gaud-scope'").get();
    assert.equal(row.seq, g1Rows.length + 1, "the chain head is group 1's own");
    assert.equal(row.prev_hash, g1Rows.at(-1).row_hash);
    assert.deepEqual(groupRows(f.deps, f.g2), before);
  },

  // --- A46 K2: each read answers group 1's rows only; each write leaves group 2 byte-equal, and a seq is group 1's own.
  nextAuditSeq(f, port) {
    const g1Head = f.deps.store.db.prepare('SELECT MAX(seq) AS n FROM group_audit WHERE group_id = ?').get(f.g1).n ?? 0;
    assert.equal(port.nextAuditSeq(f.g1), g1Head + 1, "the next seq is group 1's head, not the file's");
  },
  grantRow(f, port) {
    assert.notEqual(port.grantRow(f.g2, 'p-zoe', 'group.view'), undefined);
    assert.equal(port.grantRow(f.g1, 'p-zoe', 'group.view'), undefined, "group 2's grant row reads in group 1");
  },
  grants(f, port) {
    assert.equal(port.grants(f.g1).some((g) => g.seat === 'p-zoe'), false, "group 1's grants list a group-2 grant");
    assert.equal(port.grants(f.g2).some((g) => g.seat === 'p-zoe'), true);
  },
  writeGrant(f, port) {
    const before = groupRows(f.deps, f.g2);
    port.writeGrant(f.g1, 'p-zoe', 'group.view', 'studio', K2_AT, 7);
    assert.equal(port.grantRow(f.g1, 'p-zoe', 'group.view').auditSeq, 7);
    assert.deepEqual(groupRows(f.deps, f.g2), before);
  },
  deleteGrant(f, port) {
    const before = groupRows(f.deps, f.g2);
    assert.equal(port.deleteGrant(f.g1, 'p-zoe', 'group.view'), false, "group 1 deleted group 2's grant");
    assert.deepEqual(groupRows(f.deps, f.g2), before);
  },
  setting(f, port) {
    port.writeSetting(f.g2, 'group.depth', '"view"', 'studio', K2_AT, 3);
    assert.equal(port.setting(f.g1, 'group.depth'), undefined, "group 2's key reads in group 1");
    assert.equal(port.setting(f.g2, 'group.depth').valueJson, '"view"');
  },
  writeSetting(f, port) {
    const before = groupRows(f.deps, f.g2);
    port.writeSetting(f.g1, 'group.depth', '"intercompany"', 'studio', K2_AT, 4);
    assert.deepEqual(groupRows(f.deps, f.g2), before);
  },
  groupAccounts(f, port) {
    port.insertGroupAccount(f.g2, k2Account('2999'));
    assert.deepEqual(port.groupAccounts(f.g1), [], "group 2's chart reads in group 1");
  },
  insertGroupAccount(f, port) {
    port.insertGroupAccount(f.g2, k2Account('1140'));
    port.insertGroupAccount(f.g2, k2Account('1140'));
    const before = groupRows(f.deps, f.g2);
    assert.equal(port.insertGroupAccount(f.g1, k2Account('1140')), 1, "the seq is group 1's own, not the file's");
    assert.deepEqual(groupRows(f.deps, f.g2), before);
  },
  mappings(f, port) {
    port.insertMapping(f.g2, { companyWorkspaceId: f.B, accountNumber: '1020', validFrom: '0001-01-01', groupAccountNumber: null, excluded: true, setBy: 'studio', at: K2_AT });
    assert.equal(mentionsAny(port.mappings(f.g1), f.g2Only), false);
    assert.deepEqual(port.mappings(f.g1), []);
  },
  insertMapping(f, port) {
    const row = { accountNumber: '1020', validFrom: '0001-01-01', groupAccountNumber: null, excluded: true, setBy: 'studio', at: K2_AT };
    port.insertMapping(f.g2, { ...row, companyWorkspaceId: f.M });
    const before = groupRows(f.deps, f.g2);
    assert.equal(port.insertMapping(f.g1, { ...row, companyWorkspaceId: f.M }), 1, "the seq is group 1's own");
    assert.deepEqual(groupRows(f.deps, f.g2), before);
  },
  partners(f, port) {
    port.insertPartner(f.g2, { companyWorkspaceId: f.B, partnerCompanyId: f.P2, contactId: null, defaultExpenseAccount: null, setBy: 'studio', at: K2_AT });
    assert.deepEqual(port.partners(f.g1), []);
  },
  insertPartner(f, port) {
    const row = { companyWorkspaceId: f.M, partnerCompanyId: f.P1, contactId: null, defaultExpenseAccount: '4400', setBy: 'studio', at: K2_AT };
    port.insertPartner(f.g2, { ...row, partnerCompanyId: f.P2 });
    const before = groupRows(f.deps, f.g2);
    assert.equal(port.insertPartner(f.g1, row), 1);
    assert.deepEqual(groupRows(f.deps, f.g2), before);
  },
  rates(f, port) {
    port.insertRate(f.g2, k2Rate());
    assert.deepEqual(port.rates(f.g1), []);
  },
  insertRate(f, port) {
    port.insertRate(f.g2, k2Rate());
    const before = groupRows(f.deps, f.g2);
    assert.equal(port.insertRate(f.g1, k2Rate()), 1, "the seq is group 1's own");
    assert.deepEqual(groupRows(f.deps, f.g2), before);
  },
};

const K2_AT = '2026-07-16T00:00:00.000Z';
const k2Account = (number) => ({
  number, nameDe: 'Konto', nameFr: null, nameIt: null, nameEn: null, type: 'asset', section: 'x', icRole: null,
  translationType: 'closing', role: null, archived: false, setBy: 'studio', at: K2_AT,
});
const k2Rate = () => ({ baseCurrency: 'EUR', quoteCurrency: 'CHF', asOf: '2026-03-01', period: 'month', rate: '0.94', rateScaled: 94000000, setBy: 'studio', at: K2_AT });

test('finding 1: the case list covers every function of the port (a new function fails here until it has a case)', () => {
  const { deps } = groupFile(1);
  assert.deepEqual(Object.keys(bindPort(deps.store)).sort(), Object.keys(PORT_CASES).sort());
});

for (const name of Object.keys(PORT_CASES)) {
  test(`finding 1: port.${name} of group 1 never returns or touches a row of group 2 (two groups in one file)`, () => {
    const f = twoGroups();
    PORT_CASES[name](f, bindPort(f.deps.store));
  });
}

test('finding 1: group_report, group_get and group_history of group 1 name no company and carry no row of group 2, and back', () => {
  const f = twoGroups();
  const reads = (g) => ({
    report: call(f.deps, 'group_report', { groupId: g, ...YEAR }),
    get: call(f.deps, 'group_get', { groupId: g, asOf: '2026-03-31' }),
    history: call(f.deps, 'group_history', { groupId: g }),
  });
  const one = reads(f.g1);
  const two = reads(f.g2);
  for (const r of [...Object.values(one), ...Object.values(two)]) assert.equal(r.ok, true, JSON.stringify(r));
  for (const r of Object.values(one)) assert.equal(mentionsAny(r, f.g2Only), false, `group 1 answer names a group-2 company: ${JSON.stringify(r).slice(0, 200)}`);
  for (const r of Object.values(two)) assert.equal(mentionsAny(r, f.g1Only), false, 'group 2 answer names a group-1 company');
  // Both groups live over 2026; the company that moved counts in each for its own months.
  assert.deepEqual(one.report.columns.map((c) => c.company).sort(), [f.P1, f.A, f.M].sort());
  assert.deepEqual(two.report.columns.map((c) => c.company).sort(), [f.P2, f.B, f.M].sort());
  assert.deepEqual(one.get.members.map((m) => m.companyWorkspaceId).sort(), [f.P1, f.A, f.M].sort());
  for (const r of one.history.rows) assert.equal(G2_SHARES.includes(r.capitalShareBp), false);
  assert.equal(one.history.rows.length, f.deps.store.db.prepare('SELECT COUNT(*) AS n FROM group_history WHERE group_id = ?').get(f.g1).n);
  // A seat with a right in group 2 only gets nothing of group 1, the same answer as an unknown group.
  for (const verb of ['group_report', 'group_get', 'group_history']) {
    const extra = verb === 'group_report' ? YEAR : {};
    const refused = call({ ...f.deps, actor: 'p-zoe' }, verb, { groupId: f.g1, ...extra });
    assert.deepEqual(refused, call({ ...f.deps, actor: 'p-zoe' }, verb, { groupId: 'grp-unknown', ...extra }));
    assert.equal(refused.error, 'permission_denied');
  }
});

test('finding 1: every gate reader opened for a company of group 1 answers that company only (reader list from the gate)', () => {
  const f = twoGroups();
  const READERS = ['balances', 'accounts', 'openItems', 'payables', 'periodLocks', 'contact', 'search', 'files'];
  const gate = bindGate(f.deps.store, f.deps.ids, f.deps.clock);
  const opened = gate.read({ groupId: f.g1, actor: 'studio', identitySource: undefined, companies: [f.A], readers: READERS });
  assert.equal(opened.ok, true);
  const [member] = opened.answer.admitted;
  assert.deepEqual(Object.keys(member).filter((k) => k !== 'company').sort(), [...READERS].sort(), 'a new reader needs a case here');
  const others = [f.P1, f.P2, f.B, f.M];
  const contactOf = (workspaceId) => call({ ...f.deps, actor: 'studio' }, 'create_contact', { workspaceId, partyRole: 'customer', name: 'Muster Kunde AG', idempotencyKey: 'gate-c' }).contact.id;
  const [own, foreign] = [contactOf(f.A), contactOf(f.B)];
  assert.equal(member.contact(foreign).error, 'not_found', 'a contact of another company is not there');
  assert.deepEqual(member.search({ q: 'Muster Kunde', limit: 50 }).results.map((r) => r.entityId), [own], 'the search finds the own contact only');
  const answers = {
    balances: member.balances({ periodStart: '2026-01-01', periodEnd: '2026-12-31' }),
    accounts: member.accounts(),
    openItems: member.openItems({}),
    payables: member.payables({ asOf: '2026-07-16' }),
    periodLocks: member.periodLocks(),
    contact: member.contact(own),
    search: member.search({ q: 'Muster', limit: 50 }),
    files: member.files({ q: 'Muster' }),
  };
  for (const [reader, answer] of Object.entries(answers)) {
    assert.equal(answer.ok, true, `${reader}: ${JSON.stringify(answer).slice(0, 200)}`);
    assert.equal(mentionsAny(answer, others), false, `${reader} of company A names another company`);
  }
  // Company A (the second fixture company) booked 2000 on 6500, nobody else did.
  const row6500 = answers.balances.rows.find((r) => String(r.account.number) === '6500');
  assert.equal(Math.abs(row6500.closingMinor), 2000);
  // `sees` names only companies asked, never one of another group.
  assert.deepEqual(gate.sees({ actor: 'studio', identitySource: undefined, companies: [f.P1, f.A] }), { shown: [f.P1, f.A], hidden: 0 });
});

test('finding 1 (M1): a member of every group-1 company but the first one asked sees it hidden in the report and in group_get', () => {
  const f = twoGroups();
  const ordered = bindPort(f.deps.store).memberRows(f.g1).map((m) => m.companyWorkspaceId);
  const [first, ...rest] = ordered;
  seatPerson(f.deps, first, 'p-other', 'other@muster-holding.ch', 'bookkeeper');
  for (const c of rest) seatPerson(f.deps, c, 'p-yan', 'yan@muster-holding.ch', 'bookkeeper', 'active', `${c}-yan`);
  grant(f.deps, f.g1, 'p-yan');
  const report = call({ ...f.deps, actor: 'p-yan' }, 'group_report', { groupId: f.g1, ...YEAR });
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.hidden, 1);
  assert.equal(JSON.stringify(report).includes(first), false, 'the gate skipped the door of the first company');
  const got = call({ ...f.deps, actor: 'p-yan' }, 'group_get', { groupId: f.g1, asOf: '2026-03-31' });
  assert.equal(got.hidden, 1);
  assert.equal(JSON.stringify(got).includes(first), false);
});
