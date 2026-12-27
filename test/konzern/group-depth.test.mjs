// A46 K2, US-A46.1 (r7): `group.depth`, the group key that opens the Konzern level by level (off, view,
// intercompany, consolidation), cumulative, default `off`. Every company, person and amount is invented.
//
// Mutant proven (20.12.2026): `groupFactsOf` ignoring `need` (answering the facts at `off`) makes the `require`
// posting at `off` refuse `partner_required` and turns "at off every company hook is inert" red.
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, groupFile, grant, groupAuditRows, journalCounts } from './fixture.mjs';
import { k2World, setDepth, groupKey, companyKey, flag, post, createAccount, STUDIO, companyCensus, rowCount } from './k2-fixture.mjs';

test('US-A46.1: with no group_setting row the depth reads off; a one-person book answers as today', () => {
  const { deps, companies } = groupFile(1);
  const [solo] = companies;
  const posted = post(deps, solo, { debit: '6500', credit: '1000', amount: 2500, key: 'solo-1' });
  assert.deepEqual(Object.keys(posted).sort(), ['entryId', 'ok'], 'no icWarnings, no new field');
  const listed = call(STUDIO(deps), 'list_accounts', { workspaceId: solo });
  assert.equal(listed.accounts.some((a) => 'icAccount' in a || 'icPartnerCompany' in a), false);
  const entry = call(STUDIO(deps), 'get_entry', { workspaceId: solo, entryId: posted.entryId });
  assert.equal(entry.lines.some((l) => 'partner' in l), false);
  assert.equal(rowCount(deps, 'group_setting'), 0);
});

test('US-A46.1: off refuses a K2 write naming the level, view opens the chart, intercompany the partners (cumulative)', () => {
  const w = k2World();
  const get = call(STUDIO(w.deps), 'group_get', { groupId: w.g });
  assert.equal(get.depth, 'off');
  const account = { groupId: w.g, number: '1140', nameDe: 'Forderungen Konzern', type: 'asset' };
  const atOff = call(STUDIO(w.deps), 'group_account_set', { ...account, idempotencyKey: 'a-off' });
  assert.deepEqual(atOff, { ok: false, error: 'invalid_input', field: 'group.depth', reason: 'group_depth', needs: 'view', depth: 'off' });
  assert.equal(rowCount(w.deps, 'group_account'), 0);
  // N6: the refusal is audited in a transaction of its own.
  assert.equal(groupAuditRows(w.deps, w.g).at(-1).outcome.startsWith('invalid_input'), true);
  setDepth(w.deps, w.g, 'view');
  assert.equal(call(STUDIO(w.deps), 'group_account_set', { ...account, idempotencyKey: 'a-view' }).ok, true);
  const partner = call(STUDIO(w.deps), 'ic_partner_set', { groupId: w.g, companyWorkspaceId: w.P, partnerCompanyId: w.H, idempotencyKey: 'p-view' });
  assert.equal(partner.reason, 'group_depth');
  assert.equal(partner.needs, 'intercompany');
  setDepth(w.deps, w.g, 'intercompany');
  assert.equal(call(STUDIO(w.deps), 'ic_partner_set', { groupId: w.g, companyWorkspaceId: w.P, partnerCompanyId: w.H, idempotencyKey: 'p-ic' }).ok, true);
  // Lowering keeps every row readable (a read answers at every depth).
  const before = call(STUDIO(w.deps), 'group_get', { groupId: w.g });
  setDepth(w.deps, w.g, 'off');
  const after = call(STUDIO(w.deps), 'group_get', { groupId: w.g });
  assert.deepEqual({ ...after, depth: null, settings: null }, { ...before, depth: null, settings: null });
});

test('US-A46.1: a value outside the list refuses; no right refuses at the door; an agent is refused human_only even under allow', () => {
  const w = k2World();
  for (const value of ['statutory', 'big', 3]) {
    const r = call(STUDIO(w.deps), 'group_setting_set', { groupId: w.g, key: 'group.depth', value, idempotencyKey: `bad-${value}` });
    assert.equal(r.error, 'invalid_input', JSON.stringify(r));
    assert.equal(r.field, 'value');
  }
  grant(w.deps, w.g, 'p-vera', 'group.view');
  const before = rowCount(w.deps, 'group_setting');
  const viewer = call({ ...w.deps, actor: 'p-vera' }, 'group_setting_set', { groupId: w.g, key: 'group.depth', value: 'view', idempotencyKey: 'v-1' });
  assert.deepEqual(viewer, { ok: false, error: 'permission_denied' });
  assert.equal(rowCount(w.deps, 'group_setting'), before);
  groupKey(w.deps, w.g, 'group.agent_managers', 'allow');
  assert.equal(call(STUDIO(w.deps), 'group_grant_set', { groupId: w.g, seat: 'agent', right: 'group.managers', idempotencyKey: 'g-agent' }).ok, true);
  const agent = call({ ...w.deps, actor: 'agent' }, 'group_setting_set', { groupId: w.g, key: 'group.depth', value: 'view', idempotencyKey: 'a-1' });
  assert.equal(agent.error, 'human_only');
  assert.equal(agent.key, 'group.depth');
});

test('US-A46.1: replay writes nothing, not even an audit row; the value in force under a new key writes one audit row', () => {
  const w = k2World();
  const input = { groupId: w.g, key: 'group.depth', value: 'view', idempotencyKey: 'd-1' };
  const first = call(STUDIO(w.deps), 'group_setting_set', input);
  const audit = groupAuditRows(w.deps, w.g).length;
  const settings = JSON.stringify(w.deps.store.db.prepare('SELECT * FROM group_setting').all());
  assert.deepEqual(call(STUDIO(w.deps), 'group_setting_set', input), first);
  assert.equal(groupAuditRows(w.deps, w.g).length, audit);
  const again = call(STUDIO(w.deps), 'group_setting_set', { ...input, idempotencyKey: 'd-2' });
  assert.equal(again.unchanged, true);
  assert.equal(groupAuditRows(w.deps, w.g).length, audit + 1);
  assert.equal(JSON.stringify(w.deps.store.db.prepare('SELECT * FROM group_setting').all()), settings);
});

test('US-A46.1: group_setting_set changes no company table; journal counts unchanged; a company key is refused', () => {
  const w = k2World();
  const census = w.companies.map((c) => companyCensus(w.deps, c));
  const journal = journalCounts(w.deps, w.companies);
  setDepth(w.deps, w.g, 'consolidation');
  assert.deepEqual(w.companies.map((c) => companyCensus(w.deps, c)), census);
  assert.deepEqual(journalCounts(w.deps, w.companies), journal);
  const company = call(STUDIO(w.deps), 'group_setting_set', { groupId: w.g, key: 'group.ic_manual_posting', value: 'warn', idempotencyKey: 'ck' });
  assert.equal(company.reason, 'company_key');
  // And the other way: settings_set refuses a group key in a company.
  const asCompany = call(STUDIO(w.deps), 'settings_set', { workspaceId: w.P, key: 'group.depth', value: 'view', idempotencyKey: 'gk' });
  assert.equal(asCompany.reason, 'group_key');
});

test('US-A46.1: at off every company hook is inert: a flagged 1140 posts under require exactly as today', () => {
  const w = k2World({ depth: 'intercompany' });
  createAccount(w.deps, w.P, '1140', 'Forderungen Konzern', 'asset');
  flag(w.deps, w.P, '1140');
  companyKey(w.deps, w.P, 'group.ic_partner_on_line', 'require');
  const refused = post(w.deps, w.P, { debit: '1140', credit: '3400', amount: 480000, key: 'req-1' });
  assert.equal(refused.error, 'partner_required');
  setDepth(w.deps, w.g, 'off', 'down');
  const posted = post(w.deps, w.P, { debit: '1140', credit: '3400', amount: 480000, key: 'req-2' });
  assert.deepEqual(Object.keys(posted).sort(), ['entryId', 'ok'], JSON.stringify(posted));
});

test('US-A46.1: one group lowered leaves the other group untouched (two groups in one file)', () => {
  const { deps, companies } = groupFile(4);
  const [P1, A, P2, B] = companies;
  const g1 = call(STUDIO(deps), 'group_set', { name: 'Eins', parentCompanyId: P1, members: [A], idempotencyKey: 'g1' }).groupId;
  const g2 = call(STUDIO(deps), 'group_set', { name: 'Zwei', parentCompanyId: P2, members: [B], idempotencyKey: 'g2' }).groupId;
  setDepth(deps, g2, 'intercompany', 'g2-d');
  const before = call(STUDIO(deps), 'group_get', { groupId: g2 });
  setDepth(deps, g1, 'view', 'g1-d');
  assert.deepEqual(call(STUDIO(deps), 'group_get', { groupId: g2 }), before);
  assert.equal(before.depth, 'intercompany');
});
