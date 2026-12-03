// D221: a processor payout's bank line saved as a rule ("Freigeben und künftig automatisch", "Als Regel speichern").
// `set_bank_standard { outcome: 'payout', fromBankTxnId }` saves the settlement source's PAYOUT RULE from a line booked
// with all its parts: later payouts of that source keep booking with all their parts as their plan states, the account
// changes the booking made are kept per part kind and template account, and the proposal is `sure` under
// `bank.buchungsregel_mode` = bulk while the plan is clean (`src/core/settlement/payoutRule.ts`).
// The tests marked [INVARIANT] are money-path assertions for the non-author critic: each names what it guards.
//
// SYNTHETIC BY CONSTRUCTION: the platform, the processor, every id, day and amount below is invented for this file.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { runGoverned } from '../../dist/api/agent-gate.js';
import { handleRest } from '../../dist/api/rest.js';
import { callTool } from '../../dist/api/mcp.js';
import { importSettlement } from '../../dist/core/settlement/index.js';
import { setSettlementTemplate } from '../../dist/core/settlement/index.js';
import { bookBankLine, createBankAccount, listBankInbox, reopenBankLine, setBankStandard, listBankStandards, clearBankStandard } from '../../dist/core/banking/index.js';
import { archiveAccount, createAccount } from '../../dist/core/accounts/accounts.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { settlementWorld, setTemplate, templateKinds, SYSTEM, PROCESSOR, must, refused, secondWorkspace } from './support.mjs';
import { importLines, assertClaimInvariantHolds } from '../banking/bank-inbox-support.mjs';

afterEach(assertClaimInvariantHolds);

const ev = (id, kind, day, amount, net, vat, refs = {}) => ({
  id,
  kind,
  day,
  date: `${day}T09:00:00.000Z`,
  currency: 'CHF',
  amount,
  net,
  vat: vat === null ? null : { code: 'PRODUCER', rate: 8.1, amount: vat },
  ...(Object.keys(refs).length > 0 ? { refs } : {}),
});

/** October: sale 216.20 (16.20 VAT), card fee -6.50, service fee -3.24 (0.24 VAT), transfer -100.00, hold -5.00; payout 101.46. */
function octoberFile() {
  const p = { payoutId: 'zf_po_950' };
  return {
    schema: 'till-settlement/v1',
    source: { system: SYSTEM, processor: PROCESSOR },
    currency: 'CHF',
    events: [
      ev('kw:sale:9501', 'sale', '2026-10-02', '216.20', '200.00', '16.20', { ...p, chargeId: 'ch_9501' }),
      ev('zf_fee_9501', 'processing_fee', '2026-10-02', '-6.50', '-6.50', null, { ...p, chargeId: 'ch_9501' }),
      ev('zf_sf_9501', 'service_fee', '2026-10-03', '-3.24', '-3.00', '-0.24', p),
      ev('zf_tr_9501', 'third_party_payout', '2026-10-03', '-100.00', '-100.00', null, { ...p, transferId: 'tr_9501' }),
      ev('zf_res_9501', 'reserve', '2026-10-04', '-5.00', '-5.00', null, p),
      ev('zf_po_950', 'bank_payout', '2026-10-06', '-101.46', '-101.46', null, p),
    ],
  };
}

/** November: sale 324.30 (24.30 VAT), two service fees -3.24 and -6.49 (0.24, 0.49 VAT), card fee -9.00; payout 305.57. */
function novemberFile() {
  const p = { payoutId: 'zf_po_960' };
  return {
    schema: 'till-settlement/v1',
    source: { system: SYSTEM, processor: PROCESSOR },
    currency: 'CHF',
    events: [
      ev('kw:sale:9601', 'sale', '2026-11-02', '324.30', '300.00', '24.30', { ...p, chargeId: 'ch_9601' }),
      ev('zf_fee_9601', 'processing_fee', '2026-11-02', '-9.00', '-9.00', null, { ...p, chargeId: 'ch_9601' }),
      ev('zf_sf_9601', 'service_fee', '2026-11-03', '-3.24', '-3.00', '-0.24', p),
      ev('zf_sf_9602', 'service_fee', '2026-11-03', '-6.49', '-6.00', '-0.49', p),
      ev('zf_po_960', 'bank_payout', '2026-11-05', '-305.57', '-305.57', null, p),
    ],
  };
}

/** December: a payout of 50.00 whose stated members explain only 40.00 (a residual of 10.00). */
function decemberFile() {
  const p = { payoutId: 'zf_po_970' };
  return {
    schema: 'till-settlement/v1',
    source: { system: SYSTEM, processor: PROCESSOR },
    currency: 'CHF',
    events: [ev('kw:sale:9701', 'sale', '2026-12-02', '43.24', '40.00', '3.24', { ...p, chargeId: 'ch_9701' }), ev('zf_sf_9701', 'service_fee', '2026-12-02', '-3.24', '-3.00', '-0.24', p), ev('zf_po_970', 'bank_payout', '2026-12-04', '-50.00', '-50.00', null, p)],
  };
}

function ruleWorld() {
  const t = settlementWorld({ payoutBooking: 'breakdown' });
  setTemplate(t);
  must(importSettlement(t.ctx, { settlement: octoberFile(), idempotencyKey: 'pr-import-10' }), 'import october');
  must(importSettlement(t.ctx, { settlement: novemberFile(), idempotencyKey: 'pr-import-11' }), 'import november');
  must(createAccount(t.ctx, { number: '6575', name: 'Software-Abos', type: 'expense', idempotencyKey: 'pr-acc-6575' }));
  const lines = importLines(t, {
    statementId: 'ZF-2026-PR',
    from: '2026-10-01',
    to: '2026-11-30',
    entries: [
      { ref: 'PO950', amountMinor: 10146, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung zf_po_950', date: '2026-10-07' },
      { ref: 'PO960', amountMinor: 30557, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung zf_po_960', date: '2026-11-06' },
      { ref: 'OTHER', amountMinor: -4870, cd: 'DBIT', name: 'Papeterie Sonnhalde', ustrd: 'Rechnung 77', date: '2026-10-08' },
    ],
  }).lines;
  return { t, oct: lines.PO950, nov: lines.PO960, other: lines.OTHER };
}

const lineOf = (t, id) => must(listBankInbox(t.ctx, { status: 'all' }), 'inbox').lines.find((l) => l.bankTxnId === id);
const proposalOf = (t, id) => lineOf(t, id).proposal;
const legIndex = (target, amountMinor) => {
  const i = target.legs.findIndex((l) => l.amountMinor === amountMinor);
  assert.ok(i >= 0, `a leg of ${amountMinor}`);
  return i;
};
const withOverrides = (target, overrides) => ({ ...target, settlement: { ...target.settlement, overrides } });
const ruleRows = (t, ws = t.workspaceId) => t.store.db.prepare('SELECT * FROM settlement_payout_rule WHERE workspace_id = ? ORDER BY rowid').all(ws);
const studio = (t) => ({ store: t.store, clock: t.clock, ids: t.ids, actor: 'studio' });
const call = (t, name, input) => getAction(name).run(studio(t), { workspaceId: t.workspaceId, ...input });

/** Book October with its service fee moved onto 6575, then save the rule from that booking. */
function bookOctoberAndSave(t, oct, key = 'pr-save') {
  const p = proposalOf(t, oct);
  const sf = legIndex(p.target, -324);
  must(bookBankLine(t.ctx, { bankTxnId: oct, target: withOverrides(p.target, [{ leg: sf, accountId: t.acc('6575') }]), idempotencyKey: 'pr-book-oct' }), 'book october');
  return must(setBankStandard(t.ctx, { fromBankTxnId: oct, outcome: 'payout', idempotencyKey: key }), 'save the payout rule');
}

function netByAccount(t, entryId) {
  const out = {};
  for (const l of t.store.db.prepare('SELECT a.number AS number, l.debit_minor AS d, l.credit_minor AS c FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ?').all(entryId)) {
    out[l.number] = (out[l.number] ?? 0) + l.d - l.c;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------

test('before a rule: a payout line is proposed with all its parts and always check (D212 phase B unchanged)', () => {
  const { t, nov } = ruleWorld();
  const p = proposalOf(t, nov);
  assert.equal(p.reasonCode, 'payout_breakdown');
  assert.equal(p.certainty, 'check');
  assert.equal(p.reasonParams.payoutRuleId, undefined);
  assert.equal(p.target.settlement.overrides, undefined);
});

test('[INVARIANT PR-1] the rule keeps the account change per part kind: the next payout\'s two service fees go to 6575, sure, amounts and VAT the plan\'s', () => {
  const { t, oct, nov } = ruleWorld();
  const saved = bookOctoberAndSave(t, oct);
  assert.equal(saved.unchanged, false);
  assert.equal(saved.standard.outcome, 'payout');
  assert.deepEqual(saved.standard.payout.overrides.map((o) => [o.kind, o.fromAccountNumber, o.accountNumber]), [['service_fee', '6940', '6575']]);
  assert.deepEqual(saved.standard.legs, [], 'a payout rule has no legs');

  const plain = proposalOf(t, nov);
  assert.equal(plain.reasonCode, 'payout_breakdown');
  assert.equal(plain.certainty, 'sure', 'bank.buchungsregel_mode = bulk and a clean plan: sure');
  assert.equal(plain.reasonParams.payoutRuleId, saved.standard.id);
  assert.equal(plain.reasonParams.payoutRuleOverrides, 2);
  const sf1 = legIndex(plain.target, -324);
  const sf2 = legIndex(plain.target, -649);
  assert.deepEqual(
    plain.target.settlement.overrides.map((o) => [o.leg, o.accountId, o.reason]).sort(),
    [
      [sf1, t.acc('6575'), 'Konto aus der Auszahlungsregel'],
      [sf2, t.acc('6575'), 'Konto aus der Auszahlungsregel'],
    ].sort(),
  );
  // The legs themselves (accounts, amounts, VAT) are the plan's: the override moves the account only at booking.
  assert.equal(plain.target.legs[sf1].accountId, t.acc('6940'));
  assert.equal(plain.target.legs[sf1].taxAmountMinor, 24);
  assert.equal(lineOf(t, nov).attention, 'sure', 'the bulk button may book it');

  const booked = must(bookBankLine(t.ctx, { bankTxnId: nov, target: plain.target, idempotencyKey: 'pr-book-nov' }), 'book the sure proposal as it stands');
  const net = netByAccount(t, booked.entryId);
  assert.equal(net['6575'], 900, 'both service fees net 3.00 + 6.00 on 6575');
  assert.equal(net['6940'], 900, 'the card fee stays on the template account');
  assert.equal(net['1170'], 73, 'the stated input VAT 0.24 + 0.49, unchanged');
  assert.equal(net['2200'], -2430, 'the stated output VAT, unchanged');
  assert.equal(Object.values(net).reduce((s, x) => s + x, 0), 0, 'balanced');
  const recorded = t.store.db.prepare('SELECT reason, account_id FROM settlement_payout_leg_override WHERE workspace_id = ? AND bank_txn_id = ?').all(t.workspaceId, nov);
  assert.equal(recorded.length, 2);
  for (const r of recorded) assert.deepEqual(r, { reason: 'Konto aus der Auszahlungsregel', account_id: t.acc('6575') });
});

test('[INVARIANT PR-2] a rule saved from a payout booked as drafted keeps no change: the next payout is sure with the template\'s accounts', () => {
  const { t, oct, nov } = ruleWorld();
  must(bookBankLine(t.ctx, { bankTxnId: oct, target: proposalOf(t, oct).target, idempotencyKey: 'pr-plain' }));
  const saved = must(setBankStandard(t.ctx, { fromBankTxnId: oct, outcome: 'payout', idempotencyKey: 'pr-plain-save' }));
  assert.deepEqual(saved.standard.payout.overrides, []);
  const p = proposalOf(t, nov);
  assert.equal(p.certainty, 'sure');
  assert.equal(p.target.settlement.overrides, undefined);
  assert.equal(p.reasonParams.payoutRuleOverrides, 0);
});

test('[INVARIANT PR-3] bank.buchungsregel_mode = suggest keeps a payout rule\'s proposal check (the rules\' one setting, D172)', () => {
  const { t, oct, nov } = ruleWorld();
  bookOctoberAndSave(t, oct);
  must(settingsSet(t.ctx, { key: 'bank.buchungsregel_mode', value: 'suggest', reason: 'test', idempotencyKey: 'pr-suggest' }));
  const p = proposalOf(t, nov);
  assert.equal(p.certainty, 'check');
  assert.equal(p.reasonParams.payoutRuleCheck, 'rule_mode_suggest');
  assert.equal(p.target.settlement.overrides.length, 2, 'the kept changes still prefill the parts');
});

test('[INVARIANT PR-4] a payout the members do not explain stays check, rule or not (residual)', () => {
  const { t, oct } = ruleWorld();
  bookOctoberAndSave(t, oct);
  must(importSettlement(t.ctx, { settlement: decemberFile(), idempotencyKey: 'pr-import-12' }));
  const dec = importLines(t, {
    statementId: 'ZF-2026-12-PR',
    from: '2026-12-01',
    to: '2026-12-31',
    entries: [{ ref: 'PO970', amountMinor: 5000, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung zf_po_970', date: '2026-12-05' }],
  }).lines.PO970;
  const p = proposalOf(t, dec);
  assert.equal(p.reasonCode, 'payout_breakdown');
  assert.equal(p.certainty, 'check');
  assert.equal(p.reasonParams.payoutRuleCheck, 'residual');
});

test('[INVARIANT PR-4b] a payout with a member the template cannot book exactly (it stays on the clearing account) stays check', () => {
  const { t, oct } = ruleWorld();
  bookOctoberAndSave(t, oct);
  const p = { payoutId: 'zf_po_980' };
  must(
    importSettlement(t.ctx, {
      settlement: {
        schema: 'till-settlement/v1',
        source: { system: SYSTEM, processor: PROCESSOR },
        currency: 'CHF',
        // 0.48 is not 8.1 % of 6.00 to the Rappen: the import refuses to book that VAT, so the member waits for a person.
        events: [ev('kw:sale:9801', 'sale', '2026-11-12', '108.10', '100.00', '8.10', p), ev('zf_sf_9801', 'service_fee', '2026-11-12', '-6.48', '-6.00', '-0.48', p), ev('zf_po_980', 'bank_payout', '2026-11-13', '-101.62', '-101.62', null, p)],
      },
      idempotencyKey: 'pr-import-980',
    }),
  );
  const line = importLines(t, {
    statementId: 'ZF-2026-11-PR-980',
    from: '2026-11-01',
    to: '2026-11-30',
    entries: [{ ref: 'PO980', amountMinor: 10162, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung zf_po_980', date: '2026-11-14' }],
  }).lines.PO980;
  const proposal = proposalOf(t, line);
  assert.equal(proposal.reasonCode, 'payout_breakdown');
  assert.equal(proposal.certainty, 'check');
  assert.equal(proposal.reasonParams.payoutRuleCheck, 'member_needs_you');
});

test('[INVARIANT PR-5] a kept change the plan refuses (its account archived since) proposes no override and stays check, naming the refusal', () => {
  const { t, oct, nov } = ruleWorld();
  bookOctoberAndSave(t, oct);
  must(archiveAccount(t.ctx, { accountId: t.acc('6575') }));
  const p = proposalOf(t, nov);
  assert.equal(p.certainty, 'check');
  assert.equal(p.reasonParams.payoutRuleCheck, 'override_refused');
  assert.equal(p.reasonParams.payoutRuleRefused, 'account_archived');
  assert.equal(p.target.settlement.overrides, undefined, 'nothing the booking would refuse is proposed');
  must(bookBankLine(t.ctx, { bankTxnId: nov, target: p.target, idempotencyKey: 'pr-archived-book' }), 'the plan books as the template says');
  const listed = must(listBankStandards(t.ctx, {})).standards.find((s) => s.outcome === 'payout');
  assert.equal(listed.invalidReason, 'account_archived', 'the rule says why it went quiet');
});

test('[INVARIANT PR-6] a template change wins over a kept change: once service fees book elsewhere, the rule\'s change no longer matches', () => {
  const { t, oct, nov } = ruleWorld();
  bookOctoberAndSave(t, oct);
  const kinds = { ...templateKinds(t), service_fee: { action: 'book', accountId: t.acc('6500'), taxCode: 'VST-M' } };
  must(setSettlementTemplate(t.ctx, { system: SYSTEM, processor: PROCESSOR, clearingAccountId: t.acc('1095'), kinds, idempotencyKey: 'pr-tpl-2' }));
  const p = proposalOf(t, nov);
  assert.equal(p.certainty, 'sure');
  assert.equal(p.target.settlement.overrides, undefined);
  assert.equal(p.target.legs[legIndex(p.target, -324)].accountId, t.acc('6500'));
});

test('[INVARIANT PR-7] APPEND-ONLY: a new save supersedes in the same transaction, a clear only stamps, no row is ever changed or deleted', () => {
  const { t, oct, nov } = ruleWorld();
  const first = bookOctoberAndSave(t, oct);
  // The same rule again: unchanged, no new row.
  const same = must(setBankStandard(t.ctx, { fromBankTxnId: oct, outcome: 'payout', idempotencyKey: 'pr-same' }));
  assert.equal(same.unchanged, true);
  assert.equal(same.standard.id, first.standard.id);
  assert.equal(ruleRows(t).length, 1);
  // Another change list: a new version replaces the live one.
  const second = must(setBankStandard(t.ctx, { fromBankTxnId: oct, outcome: 'payout', payoutOverrides: [{ kind: 'processing_fee', fromAccountId: t.acc('6940'), accountId: t.acc('6500') }], idempotencyKey: 'pr-second' }));
  assert.equal(second.supersededId, first.standard.id);
  let rows = ruleRows(t);
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0].superseded_at, null);
  assert.equal(rows[1].superseded_at, null);
  assert.equal(rows[1].replaces_id, rows[0].id);
  assert.equal(rows.filter((r) => r.superseded_at === null).length, 1, 'one live rule per source');
  // The triggers: no column but the stamp, never twice, never a delete.
  assert.throws(() => t.store.db.prepare('UPDATE settlement_payout_rule SET overrides_json = ? WHERE id = ?').run('[]', rows[1].id), /only the supersession stamp/);
  assert.throws(() => t.store.db.prepare('UPDATE settlement_payout_rule SET superseded_at = ? WHERE id = ?').run('2026-12-01T00:00:00.000Z', rows[0].id), /only the supersession stamp/);
  assert.throws(() => t.store.db.prepare('DELETE FROM settlement_payout_rule WHERE id = ?').run(rows[0].id), /never deleted/);
  assert.throws(
    () => t.store.db.prepare("INSERT INTO settlement_payout_rule (id, workspace_id, source_system, source_processor, overrides_json, from_bank_txn_id, set_at) VALUES ('x', ?, ?, ?, '[]', 'b', 'now')").run(t.workspaceId, rows[1].source_system, rows[1].source_processor),
    /UNIQUE/,
    'the partial unique index holds one live rule per source',
  );
  // The clear stamps; the row stays; the next payout is a person's look again, with no kept change.
  const cleared = must(clearBankStandard(t.ctx, { standardId: second.standard.id, idempotencyKey: 'pr-clear' }));
  assert.equal(cleared.cleared, true);
  rows = ruleRows(t);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.superseded_at !== null));
  const again = must(clearBankStandard(t.ctx, { standardId: second.standard.id, idempotencyKey: 'pr-clear-2' }));
  assert.equal(again.alreadyCleared, true);
  const p = proposalOf(t, nov);
  assert.equal(p.certainty, 'check');
  assert.equal(p.reasonParams.payoutRuleId, undefined);
  assert.equal(must(listBankStandards(t.ctx, {})).standards.some((s) => s.outcome === 'payout'), false);
});

test('[INVARIANT PR-8] IDEMPOTENT: the same key answers the first save\'s outcome, even after the rule changed', () => {
  const { t, oct } = ruleWorld();
  const first = bookOctoberAndSave(t, oct, 'pr-idem');
  must(setBankStandard(t.ctx, { fromBankTxnId: oct, outcome: 'payout', payoutOverrides: [], idempotencyKey: 'pr-idem-other' }));
  const replay = must(setBankStandard(t.ctx, { fromBankTxnId: oct, outcome: 'payout', idempotencyKey: 'pr-idem' }));
  assert.deepEqual(replay, first, 'the memo answers, nothing is written');
  assert.equal(ruleRows(t).length, 2);
  // A booked line saved under the faces twice books and saves once.
  const viaRest = handleRest('set_bank_standard', { workspaceId: t.workspaceId, fromBankTxnId: oct, outcome: 'payout', idempotencyKey: 'pr-face' }, studio(t)).body;
  const viaMcp = JSON.parse(callTool(studio(t), 'set_bank_standard', { workspaceId: t.workspaceId, fromBankTxnId: oct, outcome: 'payout', idempotencyKey: 'pr-face' }).content[0].text);
  assert.equal(viaRest.ok, true, JSON.stringify(viaRest));
  assert.equal(viaMcp.standard.id, viaRest.standard.id, 'REST and MCP share the one memo');
  assert.equal(ruleRows(t).length, 3);
});

test('[INVARIANT PR-9] what a rule is saved from: a booked payout only, and every rule field a payout rule has no use for is refused, writing nothing', () => {
  const { t, oct, other } = ruleWorld();
  refused(setBankStandard(t.ctx, { fromBankTxnId: oct, outcome: 'payout', idempotencyKey: 'pr-open' }), 'not_booked_to_accounts');
  must(bookBankLine(t.ctx, { bankTxnId: other, target: { kind: 'accounts', legs: [{ accountId: t.acc('6500'), amountMinor: 4870 }] }, idempotencyKey: 'pr-other-book' }));
  refused(setBankStandard(t.ctx, { fromBankTxnId: other, outcome: 'payout', idempotencyKey: 'pr-other' }), 'not_a_payout_booking');
  must(bookBankLine(t.ctx, { bankTxnId: oct, target: proposalOf(t, oct).target, idempotencyKey: 'pr-oct' }));
  for (const [field, value] of [
    ['legs', [{ accountId: t.acc('6500'), taxCode: null, amount: { kind: 'rest' } }]],
    ['accountId', t.acc('6500')],
    ['taxCode', 'VST-M'],
    ['viaAccountId', t.acc('1095')],
    ['matchText', 'zahlfix'],
    ['standardId', 'bstd_x'],
    ['note', 'eine Notiz'],
    ['followUpStandardId', 'bstd_y'],
  ]) {
    const r = refused(setBankStandard(t.ctx, { fromBankTxnId: oct, outcome: 'payout', [field]: value, idempotencyKey: `pr-field-${field}` }), field === 'note' ? 'invalid_input' : 'invalid_input');
    assert.equal(r.field, field);
  }
  refused(setBankStandard(t.ctx, { fromBankTxnId: oct, scope: 'manual', outcome: 'payout', idempotencyKey: 'pr-scope' }), 'invalid_input');
  // payoutOverrides belong to a payout rule only.
  const bad = refused(setBankStandard(t.ctx, { bankTxnId: other, accountId: t.acc('6500'), payoutOverrides: [], idempotencyKey: 'pr-legs-po' }), 'invalid_input');
  assert.equal(bad.field, 'payoutOverrides');
  // A change list's own shape and accounts.
  const b = secondWorkspace(t, 'breakdown');
  const foreign = must(createAccount(b.ctx, { number: '6512', name: 'Fremdes Konto', type: 'expense', idempotencyKey: 'pr-foreign' })).accountId;
  must(createAccount(t.ctx, { number: '6576', name: 'Altes Konto', type: 'expense', idempotencyKey: 'pr-old' }));
  must(archiveAccount(t.ctx, { accountId: t.acc('6576') }));
  const change = (accountId, extra = {}) => [{ kind: 'service_fee', fromAccountId: t.acc('6940'), accountId, ...extra }];
  const cases = [
    [change(foreign), 'invalid_account', 'no_such_account'],
    [[{ kind: 'service_fee', fromAccountId: foreign, accountId: t.acc('6500') }], 'invalid_account', 'no_such_account'],
    [change(t.acc('6576')), 'account_archived'],
    [change(t.bankId), 'invalid_account', 'bank_ledger'],
    [change(t.acc('1095')), 'invalid_account', 'clearing_account'],
    [change(t.acc('1170')), 'invalid_account', 'vat_account'],
    [change(t.acc('2200')), 'invalid_account', 'vat_account'],
    [change(t.acc('6500'), { taxCode: 'UST81' }), 'invalid_input'],
    [change(t.acc('6500'), { amountMinor: 100 }), 'invalid_input'],
    [[...change(t.acc('6500')), ...change(t.acc('6575'))], 'invalid_input'],
    ['not an array', 'invalid_input'],
  ];
  for (const [payoutOverrides, code, reason] of cases) {
    const r = refused(setBankStandard(t.ctx, { fromBankTxnId: oct, outcome: 'payout', payoutOverrides, idempotencyKey: `pr-case-${code}-${reason ?? ''}-${JSON.stringify(payoutOverrides).length}` }), code);
    if (reason !== undefined) assert.equal(r.reason, reason);
  }
  assert.equal(ruleRows(t).length, 0, 'no refusal wrote a rule');
});

test('[INVARIANT PR-10] §H-TENANT: another workspace neither saves from the line nor sees, clears or is proposed by the rule', () => {
  const { t, oct } = ruleWorld();
  const saved = bookOctoberAndSave(t, oct);
  const b = secondWorkspace(t, 'breakdown');
  refused(setBankStandard(b.ctx, { fromBankTxnId: oct, outcome: 'payout', idempotencyKey: 'pr-b-save' }), 'not_found');
  assert.equal(must(listBankStandards(b.ctx, {})).standards.some((s) => s.outcome === 'payout'), false);
  refused(clearBankStandard(b.ctx, { standardId: saved.standard.id, idempotencyKey: 'pr-b-clear' }), 'not_found');
  assert.equal(ruleRows(t).filter((r) => r.superseded_at === null).length, 1, 'still live in its own workspace');
  // The other workspace's own payout of the same source names no rule.
  must(createAccount(b.ctx, { number: '1095', name: 'Durchlaufkonto Zahlfix', type: 'asset', idempotencyKey: 'pr-b-1095' }));
  must(createAccount(b.ctx, { number: '6940', name: 'Zahlungsgebühren', type: 'expense', idempotencyKey: 'pr-b-6940' }));
  setTemplate(b, b.ctx, b.acc, 'tpl-b');
  must(importSettlement(b.ctx, { settlement: novemberFile(), idempotencyKey: 'pr-b-import' }));
  const bBank = must(createBankAccount(b.ctx, { name: 'Konto B', iban: 'CH9300762011623852957', currency: 'CHF', ledgerAccountId: b.bankId, idempotencyKey: 'pr-b-bank' })).bankAccountId;
  const bNov = importLines(
    t,
    {
      statementId: 'ZF-2026-PR-B',
      from: '2026-11-01',
      to: '2026-11-30',
      entries: [{ ref: 'PO960B', amountMinor: 30557, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung zf_po_960', date: '2026-11-06' }],
    },
    { ctx: b.ctx, bankAccountId: bBank },
  ).lines.PO960B;
  const p = must(listBankInbox(b.ctx, { status: 'all' })).lines.find((l) => l.bankTxnId === bNov).proposal;
  assert.equal(p.reasonCode, 'payout_breakdown');
  assert.equal(p.certainty, 'check');
  assert.equal(p.reasonParams.payoutRuleId, undefined);
});

test('[INVARIANT PR-11] an agent seat drafts a payout rule only with its changes named; approving it saves exactly those', () => {
  const { t, oct } = ruleWorld();
  must(bookBankLine(t.ctx, { bankTxnId: oct, target: proposalOf(t, oct).target, idempotencyKey: 'pr-agent-book' }));
  const agent = { store: t.store, clock: t.clock, ids: t.ids, actor: 'agent' };
  const bare = runGoverned(agent, getAction('set_bank_standard'), { workspaceId: t.workspaceId, fromBankTxnId: oct, outcome: 'payout', idempotencyKey: 'pr-agent-bare' });
  assert.equal(bare.ok, false);
  assert.equal(bare.error, 'payout_overrides_required');
  const named = [{ kind: 'service_fee', fromAccountId: t.acc('6940'), accountId: t.acc('6575') }];
  const drafted = runGoverned(agent, getAction('set_bank_standard'), { workspaceId: t.workspaceId, fromBankTxnId: oct, outcome: 'payout', payoutOverrides: named, idempotencyKey: 'pr-agent' });
  assert.equal(drafted.ok, true, JSON.stringify(drafted));
  assert.equal(drafted.drafted, true, 'set_bank_standard is drafted for an agent seat');
  assert.equal(ruleRows(t).length, 0, 'a draft saves nothing');
  const badDraft = runGoverned(agent, getAction('set_bank_standard'), { workspaceId: t.workspaceId, fromBankTxnId: oct, outcome: 'payout', payoutOverrides: [{ kind: 'sale', fromAccountId: t.acc('3400'), accountId: t.acc('2200') }], idempotencyKey: 'pr-agent-bad' });
  assert.equal(badDraft.error, 'invalid_account', 'a refused save is never drafted');
  const approved = call(t, 'approve_drafted_action', { actionId: drafted.actionId });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  const rows = ruleRows(t);
  assert.equal(rows.length, 1);
  assert.deepEqual(JSON.parse(rows[0].overrides_json), named);
});

test('[INVARIANT PR-12] a payout rule never posts by itself: no autobook grant exists for it, and the line stays open until a person books it', () => {
  const { t, oct, nov } = ruleWorld();
  bookOctoberAndSave(t, oct);
  const before = t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(t.workspaceId).n;
  // Reading the inbox (every rung) and listing the rules write nothing.
  proposalOf(t, nov);
  must(listBankStandards(t.ctx, {}));
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(t.workspaceId).n, before);
  assert.equal(lineOf(t, nov).state ?? 'open', 'open');
  // A Buchungsregel's grant names a bank_standard row; a payout rule is none (the FK).
  const rule = ruleRows(t)[0];
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM bank_standard WHERE id = ?').get(rule.id).n, 0);
});

test('[INVARIANT PR-13] a reopened payout booking keeps the rule; saving from the reopened line refuses (it is no longer booked)', () => {
  const { t, oct } = ruleWorld();
  bookOctoberAndSave(t, oct);
  must(reopenBankLine(t.ctx, { bankTxnId: oct, idempotencyKey: 'pr-reopen' }));
  refused(setBankStandard(t.ctx, { fromBankTxnId: oct, outcome: 'payout', idempotencyKey: 'pr-after-reopen' }), 'not_booked_to_accounts');
  assert.equal(ruleRows(t).filter((r) => r.superseded_at === null).length, 1, 'the rule stays until a person clears it');
});
