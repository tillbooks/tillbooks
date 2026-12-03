// D221 critic, round 1 (non-author): probes of the payout rule ("Freigeben und künftig automatisch" on a payout line).
// Each test named FIXED reproduced a round 1 finding (it passed while the defect was there); its assertions are flipped
// to the fixed behaviour. Each test named HOLDS confirms an attack that the code refuses.
//
// SYNTHETIC BY CONSTRUCTION: the platform, the processor, every id, day and amount below is invented for this file.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { runGoverned } from '../../dist/api/agent-gate.js';
import { importSettlement } from '../../dist/core/settlement/index.js';
import { planPayout } from '../../dist/core/settlement/payoutBreakdown.js';
import { bookBankLine, listBankInbox, reopenBankLine, setBankStandard } from '../../dist/core/banking/index.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { settlementWorld, setTemplate, SYSTEM, PROCESSOR, must, refused } from './support.mjs';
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
const file = (events) => ({ schema: 'till-settlement/v1', source: { system: SYSTEM, processor: PROCESSOR }, currency: 'CHF', events });

function octoberFile() {
  const p = { payoutId: 'zf_po_c50' };
  return file([
    ev('kw:sale:c501', 'sale', '2026-10-02', '216.20', '200.00', '16.20', { ...p, chargeId: 'ch_c501' }),
    ev('zf_fee_c501', 'processing_fee', '2026-10-02', '-6.50', '-6.50', null, { ...p, chargeId: 'ch_c501' }),
    ev('zf_sf_c501', 'service_fee', '2026-10-03', '-3.24', '-3.00', '-0.24', p),
    ev('zf_po_c50', 'bank_payout', '2026-10-06', '-206.46', '-206.46', null, p),
  ]);
}

function novemberFile() {
  const p = { payoutId: 'zf_po_c60' };
  return file([
    ev('kw:sale:c601', 'sale', '2026-11-02', '324.30', '300.00', '24.30', { ...p, chargeId: 'ch_c601' }),
    ev('zf_fee_c601', 'processing_fee', '2026-11-02', '-9.00', '-9.00', null, { ...p, chargeId: 'ch_c601' }),
    ev('zf_sf_c601', 'service_fee', '2026-11-03', '-3.24', '-3.00', '-0.24', p),
    ev('zf_sf_c602', 'service_fee', '2026-11-03', '-6.49', '-6.00', '-0.49', p),
    ev('zf_po_c60', 'bank_payout', '2026-11-05', '-305.57', '-305.57', null, p),
  ]);
}

function world() {
  const t = settlementWorld({ payoutBooking: 'breakdown' });
  setTemplate(t);
  must(importSettlement(t.ctx, { settlement: octoberFile(), idempotencyKey: 'cr-import-10' }), 'import october');
  must(importSettlement(t.ctx, { settlement: novemberFile(), idempotencyKey: 'cr-import-11' }), 'import november');
  must(createAccount(t.ctx, { number: '6575', name: 'Software-Abos', type: 'expense', idempotencyKey: 'cr-acc-6575' }));
  must(createAccount(t.ctx, { number: '6576', name: 'Andere Abos', type: 'expense', idempotencyKey: 'cr-acc-6576' }));
  const lines = importLines(t, {
    statementId: 'ZF-2026-CR',
    from: '2026-10-01',
    to: '2026-11-30',
    entries: [
      { ref: 'POC50', amountMinor: 20646, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung zf_po_c50', date: '2026-10-07' },
      { ref: 'POC60', amountMinor: 30557, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung zf_po_c60', date: '2026-11-06' },
    ],
  }).lines;
  return { t, oct: lines.POC50, nov: lines.POC60 };
}

const lineOf = (t, id) => must(listBankInbox(t.ctx, { status: 'all' }), 'inbox').lines.find((l) => l.bankTxnId === id);
const proposalOf = (t, id) => lineOf(t, id).proposal;
const legIndex = (target, amountMinor) => {
  const i = target.legs.findIndex((l) => l.amountMinor === amountMinor);
  assert.ok(i >= 0, `a leg of ${amountMinor}`);
  return i;
};
/** The plan the proposal of a payout line was made from (the same inputs `payoutProposal` passes). */
function planOf(t, id) {
  const p = proposalOf(t, id);
  const line = lineOf(t, id);
  return must(
    planPayout(t.ctx, {
      system: p.reasonParams.system,
      processor: p.reasonParams.processor,
      payoutEventId: p.reasonParams.payoutEventId,
      line: { bankTxnId: id, ledgerAccountId: t.bankId, date: line.bookingDate, amountMinor: Math.abs(line.amountMinor) },
    }),
    'plan',
  );
}
const withOverrides = (target, overrides) => ({ ...target, settlement: { ...target.settlement, overrides } });
const studio = (t) => ({ store: t.store, clock: t.clock, ids: t.ids, actor: 'studio' });
const call = (t, name, input) => getAction(name).run(studio(t), { workspaceId: t.workspaceId, ...input });

/** Book October with its service fee moved onto 6575, then save the source's payout rule from that booking. */
function bookOctoberAndSave(t, oct) {
  const p = proposalOf(t, oct);
  must(bookBankLine(t.ctx, { bankTxnId: oct, target: withOverrides(p.target, [{ leg: legIndex(p.target, -324), accountId: t.acc('6575') }]), idempotencyKey: 'cr-book-oct' }), 'book october');
  return must(setBankStandard(t.ctx, { fromBankTxnId: oct, outcome: 'payout', idempotencyKey: 'cr-save' }), 'save the payout rule');
}

/** Every posted line of the entries a booking made, net per account number. */
function netOfEntries(t, entryIds) {
  const out = {};
  for (const id of entryIds) {
    for (const l of t.store.db.prepare('SELECT a.number AS number, l.debit_minor AS d, l.credit_minor AS c FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ?').all(id)) {
      out[l.number] = (out[l.number] ?? 0) + l.d - l.c;
    }
  }
  return out;
}

// --- CR-1 -------------------------------------------------------------------------------------------------------

test('FIXED CR-1 (HIGH): an agent Vorschlag with its OWN settlement.overrides differs from the rule\'s sure proposal, so it is check and never bulk-booked', () => {
  const { t, oct, nov } = world();
  bookOctoberAndSave(t, oct);
  const engine = proposalOf(t, nov);
  assert.equal(engine.certainty, 'sure', 'the payout rule makes the proposal sure');
  // The agent drafts the engine's legs (so the signature matches) but moves the SALE (output VAT) and the card fee.
  const sale = legIndex(engine.target, 32430);
  const card = legIndex(engine.target, -900);
  const agentTarget = withOverrides(engine.target, [
    { leg: sale, accountId: t.acc('6576') },
    { leg: card, accountId: t.acc('6576') },
  ]);
  const agent = { store: t.store, clock: t.clock, ids: t.ids, actor: 'agent' };
  const drafted = runGoverned(agent, getAction('book_bank_line'), { workspaceId: t.workspaceId, bankTxnId: nov, target: agentTarget, idempotencyKey: 'cr1-agent' });
  assert.equal(drafted.ok, true, JSON.stringify(drafted));
  assert.equal(drafted.drafted, true);
  const line = lineOf(t, nov);
  assert.equal(line.vorschlagEvidence.agrees, false, 'the evidence compares the payout\'s moves too (belegEvidence.ts signatureOf)');
  assert.equal(line.vorschlagEvidence.certainty, 'check');
  assert.equal(line.bulkBookable, false, 'the pick bar bulk never takes it');
  // The engine's own target (the rule's moves) still agrees with itself: a Vorschlag of exactly it stays sure.
  const same = runGoverned(agent, getAction('book_bank_line'), { workspaceId: t.workspaceId, bankTxnId: nov, target: engine.target, idempotencyKey: 'cr1-agent-same' });
  assert.equal(same.ok, true, JSON.stringify(same));
  assert.equal(lineOf(t, nov).vorschlagEvidence.agrees, true);
  assert.equal(lineOf(t, nov).vorschlagEvidence.certainty, 'sure');
});

// --- CR-2 -------------------------------------------------------------------------------------------------------

test('CR-2 (HIGH, fixed in the Studio): a payout target WITHOUT the rule\'s overrides is a person\'s own booking and books unrefused; the Studio now carries the overrides (Bank model.ts settlementRefOf, bookTargetOf)', () => {
  const { t, oct, nov } = world();
  bookOctoberAndSave(t, oct);
  const p = proposalOf(t, nov);
  assert.equal(p.certainty, 'sure');
  assert.equal(p.target.settlement.overrides.length, 2, 'the rule moves both service fees onto 6575');
  // Round 1: app/src/surfaces/Bank/model.ts settlementRefOf and bookTargetOf kept FOUR parts of settlement and dropped
  // overrides. Fixed there (the Studio test bank-payout-rule.test.ts); the engine still books a person's plain target.
  const { system, processor, payoutEventId, planSha256 } = p.target.settlement;
  const asTheStudioSends = { ...p.target, settlement: { system, processor, payoutEventId, planSha256 } };
  const booked = must(bookBankLine(t.ctx, { bankTxnId: nov, target: asTheStudioSends, idempotencyKey: 'cr2-book' }), 'the engine cannot tell');
  const net = netOfEntries(t, [booked.entryId]);
  assert.equal(net['6575'] ?? 0, 0, 'the kept change is lost: nothing on 6575');
  assert.equal(net['6940'], 900 + 300 + 600, 'both service fees back on the template account, the line read as sure');
});

// --- CR-3 -------------------------------------------------------------------------------------------------------

test('FIXED CR-3 (MEDIUM): a part of the kept kind in an EARLIER MWST period, which no move reaches, makes the proposal check (override_unreachable)', () => {
  const { t, oct, nov } = world();
  bookOctoberAndSave(t, oct);
  // A service fee of September, open (no payout names it), imported after October was booked: the November plan takes
  // it into an entry of its own period, which has no leg, so no kept change can reach it.
  must(importSettlement(t.ctx, { settlement: file([ev('zf_sf_c599', 'service_fee', '2026-09-29', '-3.24', '-3.00', '-0.24')]), idempotencyKey: 'cr3-import' }));
  const p = proposalOf(t, nov);
  const line = lineOf(t, nov);
  const plan = planOf(t, nov);
  const sept = plan.members.find((m) => m.eventId === 'zf_sf_c599');
  assert.equal(sept?.outcome, 'booked', 'the September fee is booked by this payout');
  assert.notEqual(sept.entryIndex, 0, 'in an earlier period\'s entry, not the line entry');
  assert.equal(p.certainty, 'check', 'a person looks at the part the rule cannot move');
  assert.equal(p.reasonParams.payoutRuleCheck, 'override_unreachable');
  assert.notEqual(line.attention, 'sure');
});

// --- CR-4 -------------------------------------------------------------------------------------------------------

test('FIXED CR-4 (MEDIUM): under settlement.book_with_bank_line = members_via_clearing no kept change can apply, so the proposal is check', () => {
  const { t, oct, nov } = world();
  bookOctoberAndSave(t, oct);
  must(settingsSet(t.ctx, { key: 'settlement.book_with_bank_line', value: 'members_via_clearing', reason: 'probe', idempotencyKey: 'cr4-mode' }));
  const p = proposalOf(t, nov);
  assert.equal(p.reasonCode, 'payout_breakdown');
  assert.equal(p.reasonParams.payoutRuleOverrides, 0, 'no leg carries a member, so no kept change applies');
  assert.equal(p.certainty, 'check');
  assert.equal(p.reasonParams.payoutRuleCheck, 'override_unreachable');
});

// --- CR-5 -------------------------------------------------------------------------------------------------------

test('FIXED CR-5 (MEDIUM): an open event the import REFUSES, which no payout names, makes the payout rule\'s proposal check', () => {
  const { t, oct, nov } = world();
  bookOctoberAndSave(t, oct);
  // 0.48 is not 8.1 % of 6.00 to the Rappen: the import refuses it (PR-4b's own case), here without a payout ref.
  must(importSettlement(t.ctx, { settlement: file([ev('zf_sf_c650', 'service_fee', '2026-11-04', '-6.48', '-6.00', '-0.48')]), idempotencyKey: 'cr5-import' }));
  const plan = planOf(t, nov);
  const odd = plan.members.find((m) => m.eventId === 'zf_sf_c650');
  assert.equal(odd?.outcome, 'refused', 'the plan lists it as refused, so a person sees it (payoutBreakdown.ts "or refuses, so a person sees it")');
  assert.equal(odd.inPayout, false);
  const p = proposalOf(t, nov);
  assert.equal(p.certainty, 'check');
  assert.equal(p.reasonParams.payoutRuleCheck, 'member_needs_you');
  assert.notEqual(lineOf(t, nov).attention, 'sure', '"Alle sicheren buchen" leaves it to a person');
});

// --- CR-6 -------------------------------------------------------------------------------------------------------

test('FIXED CR-6 (LOW): a kept change the plan refuses is left out alone; the card fee change that applies is still proposed (check)', () => {
  const { t, oct, nov } = world();
  must(bookBankLine(t.ctx, { bankTxnId: oct, target: proposalOf(t, oct).target, idempotencyKey: 'cr6-oct' }));
  must(createAccount(t.ctx, { number: '2899', name: 'Privat Probe', type: 'equity', idempotencyKey: 'cr6-2899' }));
  must(
    setBankStandard(t.ctx, {
      fromBankTxnId: oct,
      outcome: 'payout',
      payoutOverrides: [
        { kind: 'processing_fee', fromAccountId: t.acc('6940'), accountId: t.acc('6575') },
        // The service fee keeps its input code VST-M: on an equity account that refuses input_vat_not_deductible.
        { kind: 'service_fee', fromAccountId: t.acc('6940'), accountId: t.acc('2899') },
      ],
      idempotencyKey: 'cr6-save',
    }),
  );
  const p = proposalOf(t, nov);
  assert.equal(p.certainty, 'check');
  assert.equal(p.reasonParams.payoutRuleRefused, 'input_vat_not_deductible');
  const card = legIndex(p.target, -900);
  assert.deepEqual(p.target.settlement.overrides.map((o) => [o.leg, o.accountId]), [[card, t.acc('6575')]], 'only the card fee change');
});

// --- what holds -------------------------------------------------------------------------------------------------

test('HOLDS: a payout booking reopened and re-booked as a plain accounts target saves no payout rule (its marks and side entries no longer count)', () => {
  const { t, oct, nov } = world();
  // An earlier-period member gives the booking a side entry (`payout-side-<line>-`).
  must(importSettlement(t.ctx, { settlement: file([ev('zf_sf_c598', 'service_fee', '2026-09-28', '-3.24', '-3.00', '-0.24')]), idempotencyKey: 'h1-import' }));
  const p = proposalOf(t, nov);
  const first = must(bookBankLine(t.ctx, { bankTxnId: nov, target: withOverrides(p.target, [{ leg: legIndex(p.target, -324), accountId: t.acc('6575') }]), idempotencyKey: 'h1-book' }));
  assert.ok(first.entryIds.length >= 2, 'a side entry was posted');
  must(reopenBankLine(t.ctx, { bankTxnId: nov, idempotencyKey: 'h1-reopen' }));
  must(bookBankLine(t.ctx, { bankTxnId: nov, target: { kind: 'accounts', legs: [{ accountId: t.acc('1095'), amountMinor: 30557 }] }, idempotencyKey: 'h1-plain' }));
  refused(setBankStandard(t.ctx, { fromBankTxnId: nov, outcome: 'payout', idempotencyKey: 'h1-save' }), 'not_a_payout_booking');
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM settlement_payout_rule WHERE workspace_id = ?').get(t.workspaceId).n, 0);
  void oct;
});

test('HOLDS: two parts of one kind moved from one account onto different accounts refuse payout_rule_ambiguous', () => {
  const { t, nov } = world();
  const p = proposalOf(t, nov);
  must(
    bookBankLine(t.ctx, {
      bankTxnId: nov,
      target: withOverrides(p.target, [
        { leg: legIndex(p.target, -324), accountId: t.acc('6575') },
        { leg: legIndex(p.target, -649), accountId: t.acc('6576') },
      ]),
      idempotencyKey: 'h2-book',
    }),
  );
  refused(setBankStandard(t.ctx, { fromBankTxnId: nov, outcome: 'payout', idempotencyKey: 'h2-save' }), 'payout_rule_ambiguous');
});

test('HOLDS: a kept change cannot reach an amount, a VAT code or the clearing leg (the booking re-plans, then the chokepoint)', () => {
  const { t, oct, nov } = world();
  bookOctoberAndSave(t, oct);
  const p = proposalOf(t, nov);
  const clearing = p.target.legs.findIndex((l) => l.eventId === undefined && l.accountId === t.acc('1095'));
  const tries = [
    [withOverrides(p.target, [{ leg: legIndex(p.target, -324), accountId: t.acc('6575'), taxCode: 'UST81' }]), 'payout_tax_code_fixed'],
    [{ ...p.target, legs: p.target.legs.map((l, i) => (i === legIndex(p.target, -324) ? { ...l, amountMinor: -300 } : l)) }, 'payout_breakdown_changed'],
  ];
  if (clearing >= 0) tries.push([withOverrides(p.target, [{ leg: clearing, accountId: t.acc('6575') }]), 'payout_leg_not_overridable']);
  for (const [target, code] of tries) refused(bookBankLine(t.ctx, { bankTxnId: nov, target, idempotencyKey: `h3-${code}` }), code);
});

test('HOLDS (closes mutation gap M7): the memo answers BEFORE the reads, so a retry after the line was reopened still answers the first save', () => {
  const { t, oct } = world();
  const first = bookOctoberAndSave(t, oct);
  must(reopenBankLine(t.ctx, { bankTxnId: oct, idempotencyKey: 'h4-reopen' }));
  const replay = must(setBankStandard(t.ctx, { fromBankTxnId: oct, outcome: 'payout', idempotencyKey: 'cr-save' }), 'the retry replays');
  assert.deepEqual(replay, first);
});

test('HOLDS (closes mutation gap M17): the trigger freezes every column even when the stamp is written in the same UPDATE', () => {
  const { t, oct } = world();
  bookOctoberAndSave(t, oct);
  const live = t.store.db.prepare('SELECT id FROM settlement_payout_rule WHERE workspace_id = ? AND superseded_at IS NULL').get(t.workspaceId);
  for (const [column, value] of [
    ['overrides_json', '[]'],
    ['source_processor', 'x'],
    ['label', 'x'],
    ['set_by', 'x'],
    ['from_bank_txn_id', 'x'],
  ]) {
    assert.throws(
      () => t.store.db.prepare(`UPDATE settlement_payout_rule SET superseded_at = '2026-12-01T00:00:00.000Z', ${column} = ? WHERE id = ?`).run(value, live.id),
      /only the supersession stamp/,
      column,
    );
  }
});
