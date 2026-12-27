// A46 K2: the Konzern chart, the mappings and the check before a run (US-A46.62, .63, .65, .66, .67, .68, .69, .72,
// .74, .80). Every company, person, account and amount is invented (Muster Holding AG the parent, Muster Handel AG and
// Muster Service GmbH its members; Muster Immobilien AG and Muster Vertrieb GmbH form the second group).
//
// Mutants proven 20.12.2026, each run once against dist, seen red, restored (named in the commit message):
// - .62 groupAccountsAnswer reading the parent's live chart through the gate: the later parent account appears.
// - .62 (build note) group_get answering accounts regardless of hidden: the partial viewer reads the copied names.
// - .63 groupAccountsAnswer returning every version: two 1140 lines.
// - .65 the section kept from creation on a type change: the digest does not move.
// - .66 any icRole on any type: receivable on an expense account passes.
// - .67 the translation derived from the type: 2800 answers historical.
// - .68 effectiveGroupAccount answering nothing without a row: 3200 is lost.
// - .69 group_check skipping excluded accounts: no excluded_balance.
// - .72 the valid-from date ignored: 6100 answers for 2026.
// - .74 two accounts holding retained_earnings: 2910 passes.
// - .80 the movement instead of the closing balance for Bilanz accounts: 1850 is missed.
import test from 'node:test';
import assert from 'node:assert/strict';

import { answerDigest } from '../../dist/core/group/chart.js';
import { effectiveGroupAccount, unmappedBalances } from '../../dist/core/group/consolidate/compute/mapping.js';
import { GROUP_START } from '../../dist/core/group/schema.js';
import { call, grant, groupAuditRows, journalCounts } from './fixture.mjs';
import {
  k2World,
  setDepth,
  flag,
  post,
  createAccount,
  STUDIO,
  companyCensus,
  rowCount,
  hideFrom,
  secondGroup,
  auditLogCount,
} from './k2-fixture.mjs';

const chartOf = (deps, g, actor = 'studio') => call({ ...deps, actor }, 'group_get', { groupId: g });
const accountsOf = (deps, g) => chartOf(deps, g).accounts;
const setAccount = (deps, g, input, key, actor = 'studio') => call({ ...deps, actor }, 'group_account_set', { groupId: g, ...input, idempotencyKey: key });
const mapping = (deps, g, company, input, key, actor = 'studio') =>
  call({ ...deps, actor }, 'account_mapping_set', { groupId: g, companyWorkspaceId: company, ...input, idempotencyKey: key });
const check = (deps, g, input = {}, actor = 'studio') => call({ ...deps, actor }, 'group_check', { groupId: g, periodEnd: '2026-12-31', ...input });

function worldWithSecond(depth = 'view') {
  const w = k2World({ n: 5, members: 3, depth });
  const g2 = secondGroup(w.deps, [w.I, w.V]);
  return { ...w, g2, group2: () => JSON.stringify(chartOf(w.deps, g2)) };
}

// --- US-A46.62 -----------------------------------------------------------------------------------------------

test('US-A46.62: the copy holds the parent non-archived accounts; a later parent account is absent; one audit row in the source', () => {
  const w = worldWithSecond();
  const group2 = w.group2();
  const census = w.companies.map((c) => companyCensus(w.deps, c));
  const journal = journalCounts(w.deps, w.companies);
  const audits = w.companies.map((c) => auditLogCount(w.deps, c));
  const input = { groupId: w.g, source: 'parent', idempotencyKey: 'c1' };
  const copied = call(STUDIO(w.deps), 'group_chart_set', input);
  assert.equal(copied.ok, true, JSON.stringify(copied));
  const parent = call(STUDIO(w.deps), 'list_accounts', { workspaceId: w.P }).accounts.filter((a) => !a.archived);
  assert.equal(copied.copied, parent.length);
  const chart = accountsOf(w.deps, w.g);
  assert.deepEqual(
    chart.map((a) => [a.number, a.nameDe, a.type]),
    parent.map((a) => [a.number, a.name, a.type]).sort((x, y) => (x[0] < y[0] ? -1 : 1)),
  );
  assert.deepEqual(w.companies.map((c) => companyCensus(w.deps, c)), census, 'no company table changed');
  assert.deepEqual(
    w.companies.map((c) => auditLogCount(w.deps, c)),
    audits.map((n, i) => (w.companies[i] === w.P ? n + 1 : n)),
    'one audit_log row in the source only',
  );
  assert.deepEqual(journalCounts(w.deps, w.companies), journal);
  assert.equal(w.group2(), group2, 'group 2 unchanged');
  assert.equal(rowCount(w.deps, 'group_account', 'group_id = ?', w.g2), 0);
  // A copy is a copy: an account the parent creates afterwards is not in the Konzern chart.
  createAccount(w.deps, w.P, '1850', 'Darlehen an Muster Handel AG', 'asset');
  assert.equal(accountsOf(w.deps, w.g).some((a) => a.number === '1850'), false);
  // Replay, conflict, chart_exists.
  const audit = groupAuditRows(w.deps, w.g).length;
  assert.deepEqual(call(STUDIO(w.deps), 'group_chart_set', input), copied);
  assert.equal(groupAuditRows(w.deps, w.g).length, audit, 'a replay writes not even an audit row');
  const conflict = call(STUDIO(w.deps), 'group_chart_set', { ...input, source: 'member', fromCompanyId: w.H });
  assert.equal(conflict.error, 'idempotency_key_conflict');
  const again = call(STUDIO(w.deps), 'group_chart_set', { ...input, idempotencyKey: 'c2' });
  assert.equal(again.reason, 'chart_exists');
  assert.equal(groupAuditRows(w.deps, w.g).length, audit + 1);
});

test('US-A46.62: no group.managers, or not admitted to the source, refuses at the door and writes nothing', () => {
  const w = k2World({ depth: 'view' });
  grant(w.deps, w.g, 'p-vera', 'group.view');
  const audit = groupAuditRows(w.deps, w.g).length;
  assert.deepEqual(call({ ...w.deps, actor: 'p-vera' }, 'group_chart_set', { groupId: w.g, source: 'parent', idempotencyKey: 'v' }), { ok: false, error: 'permission_denied' });
  hideFrom(w.deps, w.P, 'p-ute', 'ute@muster-holding.ch');
  grant(w.deps, w.g, 'p-ute', 'group.view');
  grant(w.deps, w.g, 'p-ute', 'group.managers');
  const hidden = call({ ...w.deps, actor: 'p-ute' }, 'group_chart_set', { groupId: w.g, source: 'parent', idempotencyKey: 'u' });
  assert.deepEqual(hidden, { ok: false, error: 'permission_denied' });
  assert.equal(rowCount(w.deps, 'group_account'), 0);
  assert.equal(groupAuditRows(w.deps, w.g).length, audit, 'a door refusal writes no group_audit row');
});

test('US-A46.62 (build note): a group.view seat that does not see every company reads chartHidden and no copied name', () => {
  const w = k2World({ depth: 'view' });
  assert.equal(call(STUDIO(w.deps), 'group_chart_set', { groupId: w.g, source: 'parent', idempotencyKey: 'c' }).ok, true);
  hideFrom(w.deps, w.P, 'p-ute', 'ute@muster-holding.ch');
  grant(w.deps, w.g, 'p-ute', 'group.view');
  const partial = chartOf(w.deps, w.g, 'p-ute');
  assert.equal(partial.ok, true, JSON.stringify(partial));
  assert.equal(partial.hidden, 1);
  assert.equal(partial.chartHidden, true);
  assert.equal('accounts' in partial, false);
  for (const name of ['Kassenbestand', 'Gewinnvortrag', 'Verwaltungs- und Bürokosten']) assert.equal(JSON.stringify(partial).includes(name), false, name);
  const full = chartOf(w.deps, w.g);
  assert.equal(full.hidden, 0);
  assert.equal('chartHidden' in full, false);
  assert.ok(full.accounts.some((a) => a.nameDe === 'Kassenbestand'));
});

// --- US-A46.63, .65, .67, .74 ----------------------------------------------------------------------------------

test('US-A46.63: a second name is a version; exactly one 1140 in force; replay and unchanged; no company changed', () => {
  const w = worldWithSecond();
  const group2 = w.group2();
  const census = w.companies.map((c) => companyCensus(w.deps, c));
  const audits = w.companies.map((c) => auditLogCount(w.deps, c));
  assert.equal(setAccount(w.deps, w.g, { number: '1140', nameDe: 'Forderungen Konzern', type: 'asset' }, 'a1').ok, true);
  const second = { number: '1140', nameDe: 'Forderungen gegenüber Konzerngesellschaften', type: 'asset' };
  const set = setAccount(w.deps, w.g, second, 'a2');
  assert.equal(rowCount(w.deps, 'group_account', "group_id = ? AND number = '1140'", w.g), 2);
  const in1140 = accountsOf(w.deps, w.g).filter((a) => a.number === '1140');
  assert.equal(in1140.length, 1);
  assert.equal(in1140[0].nameDe, second.nameDe);
  assert.equal(setAccount(w.deps, w.g, { number: '12345678901', nameDe: 'Zu lang', type: 'asset' }, 'a3').field, 'number');
  const audit = groupAuditRows(w.deps, w.g).length;
  assert.deepEqual(setAccount(w.deps, w.g, second, 'a2'), set);
  assert.equal(groupAuditRows(w.deps, w.g).length, audit);
  const same = setAccount(w.deps, w.g, second, 'a4');
  assert.equal(same.unchanged, true);
  assert.equal(rowCount(w.deps, 'group_account', "group_id = ? AND number = '1140'", w.g), 2);
  assert.equal(groupAuditRows(w.deps, w.g).length, audit + 1);
  assert.deepEqual(w.companies.map((c) => companyCensus(w.deps, c)), census);
  assert.deepEqual(w.companies.map((c) => auditLogCount(w.deps, c)), audits, 'no company is read');
  assert.equal(w.group2(), group2);
  grant(w.deps, w.g, 'p-vera', 'group.view');
  const before = rowCount(w.deps, 'group_account');
  assert.deepEqual(setAccount(w.deps, w.g, { number: '1141', nameDe: 'X', type: 'asset' }, 'v', 'p-vera'), { ok: false, error: 'permission_denied' });
  assert.equal(rowCount(w.deps, 'group_account'), before);
});

test('US-A46.65: a type change moves the section and the digest; the same content leaves the digest equal', () => {
  const w = k2World({ depth: 'view' });
  setAccount(w.deps, w.g, { number: '1140', nameDe: 'Konzernkonto', type: 'asset' }, 't1');
  const asAsset = accountsOf(w.deps, w.g);
  setAccount(w.deps, w.g, { number: '1140', type: 'liability' }, 't2');
  const asLiability = accountsOf(w.deps, w.g);
  assert.notEqual(asLiability[0].section, asAsset[0].section);
  assert.notEqual(answerDigest(asLiability), answerDigest(asAsset));
  setAccount(w.deps, w.g, { number: '1140', type: 'liability' }, 't3');
  assert.equal(answerDigest(accountsOf(w.deps, w.g)), answerDigest(asLiability));
});

test('US-A46.67: 2800 stored as closing answers closing although equity defaults to historical; a value outside the list refuses', () => {
  const w = k2World({ depth: 'view' });
  setAccount(w.deps, w.g, { number: '2800', nameDe: 'Aktienkapital', type: 'equity' }, 'e1');
  assert.equal(accountsOf(w.deps, w.g)[0].translationType, 'historical');
  setAccount(w.deps, w.g, { number: '2800', translationType: 'closing' }, 'e2');
  assert.equal(accountsOf(w.deps, w.g)[0].translationType, 'closing');
  assert.equal(setAccount(w.deps, w.g, { number: '2800', translationType: 'spot' }, 'e3').field, 'translationType');
});

test('US-A46.74: one account per role: 2910 refuses retained_earnings while 2900 holds it and names 2900', () => {
  const w = k2World({ depth: 'view' });
  assert.equal(setAccount(w.deps, w.g, { number: '2900', nameDe: 'Gewinnreserven', type: 'equity', role: 'retained_earnings' }, 'r1').ok, true);
  const taken = setAccount(w.deps, w.g, { number: '2910', nameDe: 'Andere Reserven', type: 'equity', role: 'retained_earnings' }, 'r2');
  assert.deepEqual([taken.error, taken.reason, taken.heldBy], ['invalid_input', 'role_taken', '2900']);
  assert.equal(setAccount(w.deps, w.g, { number: '2979', nameDe: 'Jahresergebnis', type: 'equity', role: 'annual_result' }, 'r3').ok, true);
  const roles = accountsOf(w.deps, w.g).map((a) => a.role).filter((r) => r !== null);
  assert.deepEqual(roles.sort(), ['annual_result', 'retained_earnings']);
  assert.equal(setAccount(w.deps, w.g, { number: '3900', nameDe: 'Ertrag', type: 'income', role: 'annual_result' }, 'r4').reason, 'needs_equity');
});

// --- US-A46.66 ------------------------------------------------------------------------------------------------

test('US-A46.66: receivable on an expense refuses; a flagged company account on a role-less Konzern account is ic_role_mismatch', () => {
  const w = k2World({ depth: 'intercompany' });
  const bad = setAccount(w.deps, w.g, { number: '6900', nameDe: 'Konzernaufwand', type: 'expense', icRole: 'receivable' }, 'i1');
  assert.deepEqual([bad.error, bad.field, bad.reason], ['invalid_input', 'icRole', 'role_does_not_fit_type']);
  assert.equal(setAccount(w.deps, w.g, { number: '6900', nameDe: 'Konzernaufwand', type: 'expense', icRole: 'expense' }, 'i2').ok, true);
  assert.equal(setAccount(w.deps, w.g, { number: '1140', nameDe: 'Forderungen Konzern', type: 'asset' }, 'i3').ok, true);
  createAccount(w.deps, w.H, '1140', 'Forderungen Muster Holding AG', 'asset');
  flag(w.deps, w.H, '1140');
  const found = check(w.deps, w.g);
  assert.ok(
    found.findings.some((f) => f.company === w.H && f.code === 'ic_role_mismatch' && f.accountNumber === '1140' && f.reason === 'flag_without_role'),
    JSON.stringify(found.findings),
  );
  // Read: no key, one group_audit row and one audit_log row per admitted company per call.
  const audit = groupAuditRows(w.deps, w.g).length;
  const logs = w.companies.map((c) => auditLogCount(w.deps, c));
  const census = w.companies.map((c) => companyCensus(w.deps, c));
  const again = check(w.deps, w.g);
  assert.deepEqual(again, found);
  assert.equal(groupAuditRows(w.deps, w.g).length, audit + 1);
  assert.deepEqual(w.companies.map((c) => auditLogCount(w.deps, c)), logs.map((n) => n + 1));
  assert.deepEqual(w.companies.map((c) => companyCensus(w.deps, c)), census);
});

// --- US-A46.68, .69, .72 ---------------------------------------------------------------------------------------

test('US-A46.68: the rule maps 4000 to 6000 and leaves 3200 as 3200; a target not in force refuses not_found', () => {
  const rows = [{ accountNumber: '4000', validFrom: GROUP_START, seq: 1, groupAccountNumber: '6000', excluded: false }];
  assert.equal(effectiveGroupAccount(rows, '4000', '2026-12-31').groupAccountNumber, '6000');
  assert.deepEqual(effectiveGroupAccount(rows, '3200', '2026-12-31'), { groupAccountNumber: '3200', excluded: false, mapped: false });
  const w = worldWithSecond();
  setAccount(w.deps, w.g, { number: '6000', nameDe: 'Materialaufwand', type: 'expense' }, 'm0');
  assert.equal(mapping(w.deps, w.g, w.H, { accountNumber: '4000', groupAccountNumber: '6999' }, 'm1').error, 'not_found');
  const census = w.companies.map((c) => companyCensus(w.deps, c));
  const logs = w.companies.map((c) => auditLogCount(w.deps, c));
  const input = { accountNumber: '4000', groupAccountNumber: '6000' };
  const set = mapping(w.deps, w.g, w.H, input, 'm2');
  assert.equal(set.ok, true, JSON.stringify(set));
  assert.deepEqual(w.companies.map((c) => companyCensus(w.deps, c)), census, 'the company account table is not changed');
  assert.deepEqual(
    w.companies.map((c) => auditLogCount(w.deps, c)),
    logs.map((n, i) => (w.companies[i] === w.H ? n + 1 : n)),
  );
  const audit = groupAuditRows(w.deps, w.g).length;
  assert.deepEqual(mapping(w.deps, w.g, w.H, input, 'm2'), set);
  assert.equal(groupAuditRows(w.deps, w.g).length, audit);
  assert.equal(mapping(w.deps, w.g, w.H, input, 'm3').unchanged, true);
  assert.equal(rowCount(w.deps, 'account_mapping'), 1);
  assert.deepEqual(chartOf(w.deps, w.g2).mappings, [], 'a mapping of group 1 never answers for group 2');
  // A manager without manage_chart in the company: the same answer as an unknown company.
  hideFrom(w.deps, w.H, 'p-ute', 'ute@muster-handel.ch');
  grant(w.deps, w.g, 'p-ute', 'group.view');
  grant(w.deps, w.g, 'p-ute', 'group.managers');
  const noRight = mapping(w.deps, w.g, w.H, { accountNumber: '4000', groupAccountNumber: null }, 'u1', 'p-ute');
  const unknown = mapping(w.deps, w.g, 'ws-does-not-exist', { accountNumber: '4000', groupAccountNumber: null }, 'u2', 'p-ute');
  assert.deepEqual(noRight, { ok: false, error: 'permission_denied' });
  assert.equal(JSON.stringify(noRight), JSON.stringify(unknown));
  assert.equal(rowCount(w.deps, 'account_mapping'), 1);
});

test('US-A46.69: an excluded 2850 with CHF 900.00 is listed excluded_balance; excluding a flagged 1140 refuses', () => {
  const w = k2World({ depth: 'intercompany' });
  assert.equal(call(STUDIO(w.deps), 'group_chart_set', { groupId: w.g, source: 'parent', idempotencyKey: 'c' }).ok, true);
  assert.equal(post(w.deps, w.H, { debit: '2850', credit: '1020', amount: 90000, key: 'priv' }).ok, true);
  assert.equal(mapping(w.deps, w.g, w.H, { accountNumber: '2850', excluded: true }, 'x1').ok, true);
  const found = check(w.deps, w.g).findings.filter((f) => f.company === w.H && f.accountNumber === '2850');
  assert.deepEqual(found.map((f) => [f.code, f.amountMinor]), [['excluded_balance', 90000]]);
  createAccount(w.deps, w.H, '1140', 'Forderungen Muster Holding AG', 'asset');
  flag(w.deps, w.H, '1140');
  const refused = mapping(w.deps, w.g, w.H, { accountNumber: '1140', excluded: true }, 'x2');
  assert.deepEqual([refused.error, refused.field, refused.reason], ['invalid_input', 'excluded', 'ic_account']);
});

test('US-A46.72: a dated mapping: 6000 at 31.12.2026, 6100 at 31.01.2027; a back-dated correction of the same date wins', () => {
  const rows = [
    { accountNumber: '4000', validFrom: GROUP_START, seq: 1, groupAccountNumber: '6000', excluded: false },
    { accountNumber: '4000', validFrom: '2027-01-01', seq: 1, groupAccountNumber: '6100', excluded: false },
  ];
  assert.equal(effectiveGroupAccount(rows, '4000', '2026-12-31').groupAccountNumber, '6000');
  assert.equal(effectiveGroupAccount(rows, '4000', '2027-01-31').groupAccountNumber, '6100');
  const corrected = [...rows, { accountNumber: '4000', validFrom: '2027-01-01', seq: 2, groupAccountNumber: '6110', excluded: false }];
  assert.equal(effectiveGroupAccount(corrected, '4000', '2027-01-31').groupAccountNumber, '6110');
  assert.equal(effectiveGroupAccount(corrected, '4000', '2026-12-31').groupAccountNumber, '6000');
  // Through the verb: two dated rows answer side by side.
  const w = k2World({ depth: 'view' });
  for (const n of ['6000', '6100']) setAccount(w.deps, w.g, { number: n, nameDe: `Konto ${n}`, type: 'expense' }, `k${n}`);
  assert.equal(mapping(w.deps, w.g, w.H, { accountNumber: '4000', groupAccountNumber: '6000' }, 'd1').ok, true);
  assert.equal(mapping(w.deps, w.g, w.H, { accountNumber: '4000', groupAccountNumber: '6100', validFrom: '2027-01-01' }, 'd2').ok, true);
  const listed = chartOf(w.deps, w.g).mappings.map((m) => [m.validFrom, m.groupAccountNumber]);
  assert.deepEqual(listed, [[null, '6000'], ['2027-01-01', '6100']]);
});

// --- US-A46.80 ------------------------------------------------------------------------------------------------

test('US-A46.80: 1850 with CHF 1200.00 and no Konzern 1850 is listed; 1860 at zero is not; mapping 1850 clears it', () => {
  const w = k2World({ depth: 'view' });
  assert.equal(call(STUDIO(w.deps), 'group_chart_set', { groupId: w.g, source: 'parent', idempotencyKey: 'c' }).ok, true);
  setAccount(w.deps, w.g, { number: '1140', nameDe: 'Forderungen Konzern', type: 'asset' }, 'k');
  for (const company of [w.H, w.S]) {
    createAccount(w.deps, company, '1850', 'Darlehen Muster Holding AG', 'asset');
    createAccount(w.deps, company, '1860', 'Darlehen ruhend', 'asset');
    assert.equal(post(w.deps, company, { debit: '1850', credit: '2800', amount: 120000, date: '2026-01-15', key: `l-${company}` }).ok, true);
  }
  // A period after the posting: 1850 has a closing balance and no movement.
  const window = { periodStart: '2026-02-01', periodEnd: '2026-12-31' };
  const found = check(w.deps, w.g, window).findings.filter((f) => f.company === w.H);
  assert.deepEqual(found.map((f) => [f.code, f.accountNumber, f.amountMinor]), [['unmapped_balance', '1850', 120000]]);
  // Pure: the movement of a Bilanz account is not what counts.
  assert.equal(unmappedBalances([{ number: '1850', type: 'asset', closingMinor: 120000, debitMinor: 0, creditMinor: 0 }], [], new Set(), '2026-12-31').length, 1);
  assert.equal(mapping(w.deps, w.g, w.H, { accountNumber: '1850', groupAccountNumber: '1140' }, 'm').ok, true);
  assert.deepEqual(check(w.deps, w.g, window).findings.filter((f) => f.company === w.H), []);
  // A caller not admitted to Muster Service GmbH: its findings neither named nor counted, one hidden, no audit row there.
  hideFrom(w.deps, w.S, 'p-ute', 'ute@muster-service.ch');
  grant(w.deps, w.g, 'p-ute', 'group.view');
  grant(w.deps, w.g, 'p-ute', 'group.managers');
  const sLogs = auditLogCount(w.deps, w.S);
  const census = w.companies.map((c) => companyCensus(w.deps, c));
  const partial = check(w.deps, w.g, window, 'p-ute');
  assert.equal(partial.ok, true, JSON.stringify(partial));
  assert.equal(partial.hidden, 1);
  assert.equal(partial.companiesRead, 2);
  assert.equal(JSON.stringify(partial).includes(w.S), false);
  assert.equal(partial.findings.length, 0);
  assert.equal(auditLogCount(w.deps, w.S), sLogs);
  assert.deepEqual(w.companies.map((c) => companyCensus(w.deps, c)), census);
  // The full viewer sees Muster Service GmbH's 1850.
  assert.ok(check(w.deps, w.g, window).findings.some((f) => f.company === w.S && f.accountNumber === '1850'));
});

test('US-A46.62 to .80: at off every chart write refuses group_depth and writes nothing', () => {
  const w = k2World();
  for (const [verb, input] of [
    ['group_chart_set', { source: 'parent' }],
    ['group_account_set', { number: '1140', nameDe: 'K', type: 'asset' }],
    ['account_mapping_set', { companyWorkspaceId: w.H, accountNumber: '4000', groupAccountNumber: null }],
  ]) {
    const r = call(STUDIO(w.deps), verb, { groupId: w.g, ...input, idempotencyKey: `off-${verb}` });
    assert.equal(r.reason, 'group_depth', `${verb}: ${JSON.stringify(r)}`);
  }
  assert.equal(rowCount(w.deps, 'group_account') + rowCount(w.deps, 'account_mapping'), 0);
  setDepth(w.deps, w.g, 'view');
  assert.equal(check(w.deps, w.g).ok, true);
});
