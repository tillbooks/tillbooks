// A46 K2: the Konzernkonto stories in their partner suite. US-A46.90 (r7): the default expense account per partner
// company (`ic_partner_set`), read by the receiver in its own seat through `groupFactsOf`; US-A46.84 and .85: the
// partner on the line; US-A46.87: the chart style; US-A46.88: the OR 959a proposal; US-A46.91: the VAT map.
// The S3 halves (the take, K3) are held against K3 by name. Every company, account and amount is invented.
//
// Mutants proven 20.12.2026, each run once against dist, seen red, restored (named in the commit message):
// - .90 groupFactsOf reading every company's partner rows (the seat filter dropped).
// - .84 the check dropped; the check moved after the pre-draft screen (prevalidate skips it); every caller judged
//   as manual (the bank booking refuses).
// - .85 the reversal mirror without the partner.
// - .87 the switch guard skipped.
// - .88 proposing by the seat alone (owners for every partner); related_party set with the flag.
// - .91 the map looked up by rate alone.
import test from 'node:test';
import assert from 'node:assert/strict';

import { makeContext } from '../../dist/core/context.js';
import { groupFactsOf } from '../../dist/core/intercompany/groupFacts.js';
import { icVatMapLookup } from '../../dist/core/intercompany/vatMap.js';
import { callTool } from '../../dist/api/mcp.js';
import { call, grant, groupAuditRows, journalCounts, groupFile } from './fixture.mjs';
import {
  k2World,
  STUDIO,
  companyCensus,
  rowCount,
  hideFrom,
  secondGroup,
  auditLogCount,
  setDepth,
  icWorld,
  companyKey,
  post,
  linePartner,
  entryCount,
  issueInvoiceOn,
  bookBankLineOnto,
  createAccount,
  flag,
  accountId,
} from './k2-fixture.mjs';

const partnerSet = (deps, g, company, partner, extra, key, actor = 'studio') =>
  call({ ...deps, actor }, 'ic_partner_set', { groupId: g, companyWorkspaceId: company, partnerCompanyId: partner, ...extra, idempotencyKey: key });
const seatFacts = (deps, company) => groupFactsOf(makeContext(deps.store, { workspaceId: company, actor: 'studio', clock: deps.clock, ids: deps.ids }), '2026-07-16', 'intercompany');

test('US-A46.90: each seat reads its own default per partner (6500 and 4400); an unknown account refuses', () => {
  const w = k2World({ depth: 'intercompany' });
  assert.equal(partnerSet(w.deps, w.g, w.P, w.S, { defaultExpenseAccount: '6500' }, 'p1').ok, true);
  assert.equal(partnerSet(w.deps, w.g, w.S, w.P, { defaultExpenseAccount: '4400' }, 'p2').ok, true);
  assert.deepEqual(seatFacts(w.deps, w.P).partners, [{ partnerCompanyId: w.S, contactId: null, defaultExpenseAccount: '6500' }]);
  assert.deepEqual(seatFacts(w.deps, w.S).partners, [{ partnerCompanyId: w.P, contactId: null, defaultExpenseAccount: '4400' }]);
  assert.deepEqual(seatFacts(w.deps, w.H).partners, []);
  const unknown = partnerSet(w.deps, w.g, w.P, w.H, { defaultExpenseAccount: '6999' }, 'p3');
  assert.deepEqual([unknown.error, unknown.field], ['not_found', 'defaultExpenseAccount']);
  // A partner is another member: the company itself refuses unknown_partner.
  assert.equal(partnerSet(w.deps, w.g, w.P, w.P, {}, 'p4').error, 'unknown_partner');
  // At view the facts at intercompany answer null: the seat behaves as today.
  setDepth(w.deps, w.g, 'view', 'down');
  assert.equal(seatFacts(w.deps, w.P), null);
});

test('US-A46.90: replay writes nothing; equal content writes no version; one audit row in the company read; group 2 unchanged', () => {
  const w = k2World({ n: 5, members: 3, depth: 'intercompany' });
  const g2 = secondGroup(w.deps, [w.I, w.V]);
  const group2 = JSON.stringify(call(STUDIO(w.deps), 'group_get', { groupId: g2 }));
  const census = w.companies.map((c) => companyCensus(w.deps, c));
  const logs = w.companies.map((c) => auditLogCount(w.deps, c));
  const journal = journalCounts(w.deps, w.companies);
  const input = { defaultExpenseAccount: '6500' };
  const first = partnerSet(w.deps, w.g, w.P, w.S, input, 'r1');
  assert.equal(first.companiesRead, 1);
  assert.deepEqual(w.companies.map((c) => companyCensus(w.deps, c)), census);
  assert.deepEqual(w.companies.map((c) => auditLogCount(w.deps, c)), logs.map((n, i) => (w.companies[i] === w.P ? n + 1 : n)));
  const audit = groupAuditRows(w.deps, w.g).length;
  assert.deepEqual(partnerSet(w.deps, w.g, w.P, w.S, input, 'r1'), first);
  assert.equal(groupAuditRows(w.deps, w.g).length, audit);
  assert.equal(partnerSet(w.deps, w.g, w.P, w.S, input, 'r2').unchanged, true);
  assert.equal(rowCount(w.deps, 'ic_partner'), 1);
  assert.equal(JSON.stringify(call(STUDIO(w.deps), 'group_get', { groupId: g2 })), group2);
  assert.deepEqual(journalCounts(w.deps, w.companies), journal, 'the partner row posts nothing');
  // A member of group 2 (a company the caller sees) is no partner of group 1.
  assert.equal(partnerSet(w.deps, w.g, w.P, w.I, {}, 'r3').error, 'unknown_partner');
});

test('US-A46.90: without manage_master_data in the receiver the door refuses and writes nothing', () => {
  const w = k2World({ depth: 'intercompany' });
  hideFrom(w.deps, w.P, 'p-ute', 'ute@muster-holding.ch');
  grant(w.deps, w.g, 'p-ute', 'group.view');
  grant(w.deps, w.g, 'p-ute', 'group.managers');
  const audit = groupAuditRows(w.deps, w.g).length;
  const refused = partnerSet(w.deps, w.g, w.P, w.S, { defaultExpenseAccount: '6500' }, 'u', 'p-ute');
  assert.deepEqual(refused, { ok: false, error: 'permission_denied' });
  assert.equal(rowCount(w.deps, 'ic_partner'), 0);
  assert.equal(groupAuditRows(w.deps, w.g).length, audit);
  // The same answer as an unknown company.
  const unknown = partnerSet(w.deps, w.g, 'ws-does-not-exist', w.S, {}, 'u2', 'p-ute');
  assert.equal(JSON.stringify(unknown), JSON.stringify(refused));
});

// --- US-A46.84 -------------------------------------------------------------------------------------------------

const icPost = (w, key, partner, extra = {}) => post(w.deps, w.P, { debit: '1140', credit: '3400', amount: 480000, key, partner, ...extra });

test('US-A46.84: require refuses a 1140 line without a partner and writes nothing; the key is not spent; warn warns; off is today', () => {
  const w = icWorld();
  companyKey(w.deps, w.P, 'group.ic_partner_on_line', 'require');
  const before = entryCount(w.deps, w.P);
  const refused = icPost(w, 'k1');
  assert.deepEqual([refused.error, refused.field, refused.account], ['partner_required', 'lines[0].partner', '1140']);
  assert.equal(entryCount(w.deps, w.P), before);
  const corrected = icPost(w, 'k1', w.S);
  assert.equal(corrected.ok, true, JSON.stringify(corrected));
  assert.equal(linePartner(w.deps, corrected.entryId, '1140'), w.S);
  assert.deepEqual(icPost(w, 'k1', w.S), corrected, 'a replay returns the same entry');
  assert.equal(entryCount(w.deps, w.P), before + 1);
  companyKey(w.deps, w.P, 'group.ic_partner_on_line', 'warn');
  const warned = icPost(w, 'k2');
  assert.equal(warned.ok, true);
  assert.deepEqual(warned.icWarnings, [{ code: 'partner_missing', line: 0, account: '1140' }]);
  companyKey(w.deps, w.P, 'group.ic_partner_on_line', 'off');
  assert.deepEqual(Object.keys(icPost(w, 'k3')).sort(), ['entryId', 'ok'], 'off answers as today');
  assert.equal(entryCount(w.deps, w.P), before + 3);
});

test('US-A46.84: under require the bank booking and the invoice post with no partner, as today', () => {
  const w = icWorld();
  createAccount(w.deps, w.P, '3410', 'Konzernerlöse', 'income');
  flag(w.deps, w.P, '3410');
  companyKey(w.deps, w.P, 'group.ic_partner_on_line', 'require');
  const bank = bookBankLineOnto(w.deps, w.P, '1140', 'bank-1');
  assert.equal(bank.ok, true, JSON.stringify(bank));
  const bankEntry = bank.entryId ?? bank.decision?.entryId;
  if (bankEntry !== undefined) assert.equal(linePartner(w.deps, bankEntry, '1140'), null);
  const invoice = issueInvoiceOn(w.deps, w.P, '3410', 'inv-1');
  assert.equal(invoice.ok, true, JSON.stringify(invoice));
  assert.equal('icWarnings' in invoice, false);
});

test('US-A46.84: an agent seat at ask is refused partner_required at draft time and nothing is queued', () => {
  const w = icWorld();
  companyKey(w.deps, w.P, 'group.ic_partner_on_line', 'require');
  const args = {
    workspaceId: w.P,
    date: '2026-07-01',
    description: 'Konzernverrechnung',
    source: 'manual',
    idempotencyKey: 'agent-1',
    lines: [
      { account: accountId(w.deps, w.P, '1140'), debit: 480000 },
      { account: accountId(w.deps, w.P, '3400'), credit: 480000 },
    ],
  };
  const answer = JSON.parse(callTool({ ...w.deps, actor: 'agent' }, 'post_entry', args).content[0].text);
  assert.equal(answer.error, 'partner_required', JSON.stringify(answer));
  assert.equal(rowCount(w.deps, 'agent_action', 'workspace_id = ?', w.P), 0);
});

test('US-A46.84: the posting in Muster Holding AG changes nothing of the other members and writes no outbox row', () => {
  const w = icWorld();
  const others = [w.H, w.S].map((c) => companyCensus(w.deps, c));
  assert.equal(icPost(w, 'x', w.S).ok, true);
  assert.deepEqual([w.H, w.S].map((c) => companyCensus(w.deps, c)), others);
  const outbox = w.deps.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ic_outbox'").get();
  if (outbox !== undefined) assert.equal(rowCount(w.deps, 'ic_outbox'), 0);
});

// --- US-A46.85 -------------------------------------------------------------------------------------------------

test('US-A46.85: the reversal carries the partner; a group 2 partner refuses; a saved draft keeps the partner and posts it', () => {
  const w = icWorld({ n: 5, members: 3 });
  secondGroup(w.deps, [w.I, w.V]);
  const census = companyCensus(w.deps, w.S);
  const posted = icPost(w, 'r1', w.S);
  const reversed = call(STUDIO(w.deps), 'reverse_entry', { workspaceId: w.P, entryId: posted.entryId, idempotencyKey: 'rev-1' });
  assert.equal(reversed.ok, true, JSON.stringify(reversed));
  assert.equal(linePartner(w.deps, reversed.reversalId, '1140'), w.S);
  assert.deepEqual(call(STUDIO(w.deps), 'reverse_entry', { workspaceId: w.P, entryId: posted.entryId, idempotencyKey: 'rev-1' }), reversed);
  assert.equal(call(STUDIO(w.deps), 'reverse_entry', { workspaceId: w.P, entryId: posted.entryId, idempotencyKey: 'rev-2' }).error, 'already_reversed');
  const foreign = icPost(w, 'r2', w.I);
  assert.deepEqual([foreign.error, foreign.field], ['unknown_partner', 'lines[0].partner']);
  // A partner on an account that is no Konzernkonto refuses rather than being dropped.
  assert.equal(post(w.deps, w.P, { debit: '6500', credit: '1000', amount: 100, key: 'r3', partner: w.S }).reason, 'not_an_ic_account');
  const lines = [
    { account: accountId(w.deps, w.P, '1140'), debit: 120000, partner: w.S },
    { account: accountId(w.deps, w.P, '3400'), credit: 120000 },
  ];
  const draft = call(STUDIO(w.deps), 'save_draft', { workspaceId: w.P, date: '2026-07-02', description: 'Entwurf Konzern', lines, idempotencyKey: 'd1' });
  assert.equal(draft.ok, true, JSON.stringify(draft));
  assert.equal(linePartner(w.deps, draft.entryId, '1140'), w.S);
  const promoted = call(STUDIO(w.deps), 'post_entry', { workspaceId: w.P, entryId: draft.entryId, date: '2026-07-02', source: 'manual', lines, idempotencyKey: 'd1-post' });
  assert.equal(promoted.ok, true, JSON.stringify(promoted));
  assert.equal(linePartner(w.deps, promoted.entryId, '1140'), w.S);
  assert.deepEqual(companyCensus(w.deps, w.S), census, 'nothing of the partner changed');
});

// --- US-A46.87 -------------------------------------------------------------------------------------------------

test('US-A46.87: the switch refuses with 1140 at CHF 4800.00 and names it; at zero it switches; per_partner stamps 1140.01', () => {
  const w = icWorld();
  const posted = icPost(w, 's1', w.S);
  const style = (value, key) => call(STUDIO(w.deps), 'settings_set', { workspaceId: w.P, key: 'group.ic_account_style', value, idempotencyKey: key });
  const refused = style('per_partner', 'st-1');
  assert.deepEqual([refused.error, refused.reason, refused.accounts], ['invalid_input', 'ic_account_balance', [{ number: '1140', balanceMinor: 480000 }]]);
  assert.equal(call(STUDIO(w.deps), 'reverse_entry', { workspaceId: w.P, entryId: posted.entryId, idempotencyKey: 's-rev' }).ok, true);
  assert.equal(style('per_partner', 'st-2').ok, true);
  const journal = entryCount(w.deps, w.P);
  assert.equal(style('per_partner', 'st-3').ok, true, 'the value in force');
  assert.equal(entryCount(w.deps, w.P), journal, 'settings_set posts nothing');
  createAccount(w.deps, w.P, '1140.01', 'Forderungen Muster Service GmbH', 'asset');
  flag(w.deps, w.P, '1140.01', { icPartnerCompany: w.S });
  const stamped = post(w.deps, w.P, { debit: '1140.01', credit: '3400', amount: 50000, key: 's2' });
  assert.equal(stamped.ok, true, JSON.stringify(stamped));
  assert.equal(linePartner(w.deps, stamped.entryId, '1140.01'), w.S);
  assert.equal(post(w.deps, w.P, { debit: '1140.01', credit: '3400', amount: 50000, key: 's3', partner: w.H }).reason, 'not_the_account_partner');
});

// --- US-A46.88 -------------------------------------------------------------------------------------------------

test('US-A46.88: owners, participations (indirect), sister_partner and mixed_partners; the proposal writes nothing', () => {
  const { deps, companies } = groupFile(5);
  const [P, , S, G, V] = companies;
  const g = call(STUDIO(deps), 'group_set', { name: 'Muster Gruppe', parentCompanyId: P, members: [S, V], idempotencyKey: 'g' }).groupId;
  setDepth(deps, g, 'intercompany');
  const held = call(STUDIO(deps), 'group_member_set', { groupId: g, companyWorkspaceId: G, holderCompanyId: S, capitalShareBp: 10000, validFrom: '2025-01-01', idempotencyKey: 'gc' });
  assert.equal(held.ok, true, JSON.stringify(held));
  for (const c of [P, S]) companyKey(deps, c, 'group.ic_account_style', 'per_partner');
  const flagOn = (company, number, partner) => {
    createAccount(deps, company, number, `Konzernkonto ${number}`, 'asset');
    return call(STUDIO(deps), 'update_account', { workspaceId: company, accountId: accountId(deps, company, number), icAccount: true, ...(partner ? { icPartnerCompany: partner } : {}) });
  };
  const owners = flagOn(S, '1140.01', P);
  assert.equal(owners.relatedPartyProposal, 'owners', JSON.stringify(owners));
  const row = () => deps.store.db.prepare('SELECT * FROM account WHERE id = ?').get(accountId(deps, S, '1140.01'));
  assert.equal(row().related_party, null, 'the proposal is not the mark');
  const again = call(STUDIO(deps), 'update_account', { workspaceId: S, accountId: accountId(deps, S, '1140.01'), icAccount: true, icPartnerCompany: P });
  assert.deepEqual(again, owners);
  const before = JSON.stringify(row());
  call(STUDIO(deps), 'update_account', { workspaceId: S, accountId: accountId(deps, S, '1140.01'), icAccount: true, icPartnerCompany: P });
  assert.equal(JSON.stringify(row()), before, 'the same call leaves the row byte-equal');
  assert.equal(call(STUDIO(deps), 'update_account', { workspaceId: S, accountId: accountId(deps, S, '1140.01'), relatedParty: 'owners' }).ok, true);
  assert.equal(row().related_party, 'owners');
  assert.equal(flagOn(P, '1140.02', G).relatedPartyProposal, 'participations');
  const sister = flagOn(S, '1140.03', V);
  assert.deepEqual([sister.relatedPartyProposal, sister.relatedPartyHint], [undefined, 'sister_partner']);
  const mixed = flagOn(V, '1140', null);
  assert.deepEqual([mixed.relatedPartyProposal, mixed.relatedPartyHint], [undefined, 'mixed_partners']);
  for (const c of companies) assert.equal(JSON.stringify(mixed).includes(c), false, 'no company named');
});

// --- US-A46.91 -------------------------------------------------------------------------------------------------

test('US-A46.91: found by (sender code, rate); 260 for 810 and an output code refuse; a second row wins and the first is append-only', () => {
  const w = k2World({ depth: 'intercompany' });
  call(STUDIO(w.deps), 'vat_seed_defaults', { workspaceId: w.P });
  const others = [w.H, w.S].map((c) => companyCensus(w.deps, c));
  const set = (input, key) => call(STUDIO(w.deps), 'ic_vat_map_set', { workspaceId: w.P, partnerCompanyId: w.S, ...input, idempotencyKey: key });
  const material = { senderCode: 'UST81', senderRateBp: 810, receiverCode: 'VST-M' };
  const first = set(material, 'v1');
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(set({ senderCode: 'UST81-INV', senderRateBp: 810, receiverCode: 'VST-I' }, 'v2').ok, true);
  const ctx = makeContext(w.deps.store, { workspaceId: w.P, actor: 'studio', clock: w.deps.clock, ids: w.deps.ids });
  assert.equal(icVatMapLookup(ctx, w.S, 'UST81', 810).receiverCode, 'VST-M');
  assert.equal(icVatMapLookup(ctx, w.S, 'UST81-INV', 810).receiverCode, 'VST-I');
  assert.equal(set({ senderCode: 'UST81', senderRateBp: 810, receiverCode: 'VST-M26' }, 'v3').reason, 'rate_differs');
  assert.equal(set({ senderCode: 'UST81', senderRateBp: 810, receiverCode: 'UST81' }, 'v4').reason, 'not_input_tax');
  assert.deepEqual(set(material, 'v1'), first, 'a replay');
  assert.equal(set(material, 'v5').unchanged, true);
  assert.equal(rowCount(w.deps, 'ic_vat_map', 'workspace_id = ?', w.P), 2);
  assert.equal(set({ ...material, receiverCode: 'VST-I' }, 'v6').ok, true);
  assert.equal(rowCount(w.deps, 'ic_vat_map', 'workspace_id = ? AND sender_code = ?', w.P, 'UST81'), 2);
  assert.equal(icVatMapLookup(ctx, w.S, 'UST81', 810).receiverCode, 'VST-I');
  assert.throws(() => w.deps.store.db.prepare("UPDATE ic_vat_map SET receiver_code = 'VST-M' WHERE seq = 1").run(), /append_only/);
  assert.equal(rowCount(w.deps, 'ic_vat_map', 'workspace_id <> ?', w.P), 0, "the rows are the receiver's");
  assert.deepEqual([w.H, w.S].map((c) => companyCensus(w.deps, c)), others);
  assert.equal(call(STUDIO(w.deps), 'ic_vat_map_list', { workspaceId: w.P }).rows.length, 2);
});

// The Konzern surface opens from the seat (§4.1d): `ic_vat_map_list` carries `seat` only in a group at `view` or
// deeper; a book outside a group and a group at `off` answer without the key (D278). Inside the one limit §4.1d
// accepts for ANY reader of the seat (member ids, their relation, the seat's own partner rows): the group id and the
// depth only for a holder of `group.view`, and no answer names a company (coordinator note 2, 20.12.2026).
// Mutants proven 20.12.2026: `seatGroupAnswer` asking `groupFactsOf` for nothing (depth ignored) reds the off bite;
// `seesGroup` ignored (the group id for every reader) reds the reader bite; partnerOnLine true at every depth reds the
// view bite (critic R2).
test('the seat facts ride on ic_vat_map_list only in a group at view or deeper, inside the §4.1d limit', () => {
  const w = k2World({ n: 4, members: 3, depth: 'view', key: 'seat' });
  const names = w.deps.store.db.prepare('SELECT name FROM workspace').all().map((r) => r.name);
  const noName = (answer) => {
    for (const name of names) assert.equal(JSON.stringify(answer).includes(name), false, `the answer names ${name}`);
  };
  // The holder of group.view (the person who founded the group): the group id and the depth too.
  const seat = call(STUDIO(w.deps), 'ic_vat_map_list', { workspaceId: w.H }).seat;
  assert.equal(seat.groupId, w.g);
  assert.equal(seat.depth, 'view');
  assert.deepEqual(seat.members.map((m) => m.companyWorkspaceId).sort(), [w.P, w.S].sort());
  assert.equal(seat.members.find((m) => m.companyWorkspaceId === w.P).relation, 'holds');
  noName(seat);
  // Any other reader of the seat: member ids, relations and its partner rows, never the group id or the depth.
  const reader = call({ ...w.deps, actor: 'leser@muster.example' }, 'ic_vat_map_list', { workspaceId: w.H });
  assert.equal(reader.ok, true, JSON.stringify(reader));
  assert.deepEqual(Object.keys(reader.seat).sort(), ['members', 'partnerOnLine', 'partners']);
  assert.deepEqual(reader.seat.members, seat.members);
  noName(reader);
  // partnerOnLine (critic R2, orchestrator ruling): a boolean, never the depth value; false at view, true at
  // intercompany, and still no group id, no depth and no name for the reader without group.view.
  assert.equal(reader.seat.partnerOnLine, false);
  assert.equal(seat.partnerOnLine, false);
  setDepth(w.deps, w.g, 'intercompany', 'seat-ic');
  const readerIc = call({ ...w.deps, actor: 'leser@muster.example' }, 'ic_vat_map_list', { workspaceId: w.H });
  assert.equal(readerIc.seat.partnerOnLine, true);
  assert.deepEqual(Object.keys(readerIc.seat).sort(), ['members', 'partnerOnLine', 'partners']);
  assert.equal(JSON.stringify(readerIc).includes('intercompany'), false, 'no depth value reaches the reader');
  assert.equal(JSON.stringify(readerIc).includes(w.g), false, 'no group id reaches the reader');
  noName(readerIc);
  // The company outside the group: no seat key.
  assert.equal('seat' in call(STUDIO(w.deps), 'ic_vat_map_list', { workspaceId: w.I }), false);
  // The group back at off: no seat key, and for a reader without group.view the answer is today's.
  setDepth(w.deps, w.g, 'off', 'seat-off');
  assert.equal('seat' in call(STUDIO(w.deps), 'ic_vat_map_list', { workspaceId: w.H }), false);
  assert.deepEqual(call({ ...w.deps, actor: 'leser@muster.example' }, 'ic_vat_map_list', { workspaceId: w.H }), { ok: true, rows: [] });
});

// The switch must be reachable while the group is off: the Studio learned the group id only from `seat`, which exists
// from `view` up, so a group at off could never be switched on in the Studio. `groupOff` says the id, to a holder of
// group.view only, and whether that caller may switch it on.
test('groupOff rides on ic_vat_map_list only at off, only for a holder of group.view, and canSwitchOn only for a person with group.managers', () => {
  const w = k2World({ n: 4, members: 3, depth: 'off', key: 'goff' });
  const read = (actor, workspaceId) => call({ ...w.deps, actor }, 'ic_vat_map_list', { workspaceId });
  const grant = (seat, right, key) => {
    const r = call(STUDIO(w.deps), 'group_grant_set', { groupId: w.g, seat, right, idempotencyKey: key });
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  // The person who founded the group holds both rights, from every member company.
  for (const company of [w.P, w.H, w.S]) {
    assert.deepEqual(read('studio', company), { ok: true, rows: [], groupOff: { groupId: w.g, canSwitchOn: true } });
  }
  // A company outside the group, and a reader the group does not name: today's answer, without the id anywhere.
  assert.deepEqual(read('studio', w.I), { ok: true, rows: [] });
  assert.deepEqual(read('leser@muster.example', w.H), { ok: true, rows: [] });
  // group.managers alone does not open the group's id (the read right is group.view); view alone reads, never switches.
  grant('leitung@muster.example', 'group.managers', 'goff-m');
  assert.deepEqual(read('leitung@muster.example', w.H), { ok: true, rows: [] });
  grant('sicht@muster.example', 'group.view', 'goff-v');
  assert.deepEqual(read('sicht@muster.example', w.H).groupOff, { groupId: w.g, canSwitchOn: false });
  // The agent seat never switches: the key is a person's.
  grant('agent', 'group.view', 'goff-a');
  const agent = read('agent', w.H);
  assert.equal(agent.ok, true, JSON.stringify(agent));
  assert.equal(agent.groupOff.canSwitchOn, false);
  // What canSwitchOn promises holds: the write lands, and the answer turns into seat.
  setDepth(w.deps, w.g, 'view', 'goff-on');
  const on = read('studio', w.H);
  assert.equal(on.seat.groupId, w.g);
  assert.equal('groupOff' in on, false);
});
