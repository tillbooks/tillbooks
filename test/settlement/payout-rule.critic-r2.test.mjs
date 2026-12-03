// D221 critic, round 2 (non-author): probes of the round 1 fixes (the evidence signature of a payout, the new check
// reasons of `payoutRuleEffect`, the setting settlement.payout_rule_mode). HOLDS: an attack the code refuses, or a
// behaviour the fix must keep. NOTE: a behaviour recorded for the owner, not a defect.
//
// SYNTHETIC BY CONSTRUCTION: the platform, the processor, every id, day and amount below is invented for this file.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { runGoverned } from '../../dist/api/agent-gate.js';
import { importSettlement, setSettlementTemplate } from '../../dist/core/settlement/index.js';
import { planPayout } from '../../dist/core/settlement/payoutBreakdown.js';
import { bookBankLine, listBankInbox, setBankStandard } from '../../dist/core/banking/index.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { settlementWorld, setTemplate, templateKinds, SYSTEM, PROCESSOR, must, refused } from './support.mjs';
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

const agentOf = (t) => ({ store: t.store, clock: t.clock, ids: t.ids, actor: 'agent' });
const draftBook = (t, bankTxnId, target, key) => {
  const drafted = runGoverned(agentOf(t), getAction('book_bank_line'), { workspaceId: t.workspaceId, bankTxnId, target, idempotencyKey: key });
  assert.equal(drafted.ok, true, JSON.stringify(drafted));
  assert.equal(drafted.drafted, true);
  return drafted;
};

// --- the setting (D172) -----------------------------------------------------------------------------------------

test('HOLDS R2-1: settlement.payout_rule_mode = check keeps a clean payout rule proposal check, its moves still prefilled; like_rules gives sure back', () => {
  const { t, oct, nov } = world();
  bookOctoberAndSave(t, oct);
  assert.equal(proposalOf(t, nov).certainty, 'sure', 'the default like_rules');
  must(settingsSet(t.ctx, { key: 'settlement.payout_rule_mode', value: 'check', reason: 'probe', idempotencyKey: 'r2-1-check' }));
  const p = proposalOf(t, nov);
  assert.equal(p.certainty, 'check');
  assert.equal(p.reasonParams.payoutRuleCheck, 'payout_rule_mode_check');
  assert.equal(p.target.settlement.overrides.length, 2, 'the kept moves still prefill the parts');
  assert.notEqual(lineOf(t, nov).attention, 'sure');
  assert.equal(settingsSet(t.ctx, { key: 'settlement.payout_rule_mode', value: 'bulk', reason: 'probe', idempotencyKey: 'r2-1-bad' }).ok, false, 'only like_rules | check');
  must(settingsSet(t.ctx, { key: 'settlement.payout_rule_mode', value: 'like_rules', reason: 'probe', idempotencyKey: 'r2-1-back' }));
  assert.equal(proposalOf(t, nov).certainty, 'sure');
});

// --- the evidence signature (CR-1 fix) --------------------------------------------------------------------------

test('HOLDS R2-2: the engine\'s moves in another order still agree (sorted), so a faithful Vorschlag is not pushed to check', () => {
  const { t, oct, nov } = world();
  bookOctoberAndSave(t, oct);
  const engine = proposalOf(t, nov);
  draftBook(t, nov, withOverrides(engine.target, [...engine.target.settlement.overrides].reverse()), 'r2-2');
  const line = lineOf(t, nov);
  assert.equal(line.vorschlagEvidence.agrees, true);
  assert.equal(line.vorschlagEvidence.certainty, 'sure');
});

test('HOLDS R2-3: the engine\'s legs without the payout marker, with a stale digest, without the rule\'s moves, or with one move elsewhere never agree', () => {
  const { t, oct, nov } = world();
  bookOctoberAndSave(t, oct);
  const engine = proposalOf(t, nov);
  const { settlement, ...noMarker } = engine.target;
  const { overrides, ...withoutMoves } = settlement;
  const cases = [
    ['no-marker', noMarker],
    ['stale-digest', { ...engine.target, settlement: { ...settlement, planSha256: '0'.repeat(64) } }],
    ['without-moves', { ...engine.target, settlement: withoutMoves }],
    ['one-move-elsewhere', withOverrides(engine.target, overrides.map((o, i) => (i === 0 ? { ...o, accountId: t.acc('6576') } : o)))],
  ];
  const judged = [];
  for (const [name, target] of cases) {
    const r = runGoverned(agentOf(t), getAction('book_bank_line'), { workspaceId: t.workspaceId, bankTxnId: nov, target, idempotencyKey: `r2-3-${name}` });
    // A draft the engine refuses up front (a stale digest, a payout leg without its marker) is never drafted at all,
    // which is as safe.
    if (r.ok !== true) continue;
    judged.push(name);
    const line = lineOf(t, nov);
    assert.equal(line.vorschlagEvidence.agrees, false, name);
    assert.equal(line.bulkBookable, false, name);
    must(call(t, 'reject_drafted_action', { actionId: r.actionId, reason: 'probe' }), `reject ${name}`);
  }
  for (const name of ['without-moves', 'one-move-elsewhere']) assert.ok(judged.includes(name), `${name} was drafted and judged (${judged.join(', ')})`);
});

test('FIXED R2-4 (LOW): an agent\'s own REASON on the engine\'s moves differs from the engine, so it is check and its words never ride a bulk approval', () => {
  const { t, oct, nov } = world();
  bookOctoberAndSave(t, oct);
  const engine = proposalOf(t, nov);
  const worded = withOverrides(engine.target, engine.target.settlement.overrides.map((o) => ({ ...o, reason: 'vom Inhaber so angeordnet' })));
  draftBook(t, nov, worded, 'r2-4');
  const line = lineOf(t, nov);
  assert.equal(line.vorschlagEvidence.agrees, false, 'the reasons are signed (belegEvidence.ts signatureOf)');
  assert.equal(line.bulkBookable, false);
});

// --- override_unreachable (CR-3, CR-4 fix) ----------------------------------------------------------------------

test('HOLDS R2-5: an off-line member of ANOTHER kind on the kept template account does not make the proposal check', () => {
  const { t, oct, nov } = world();
  bookOctoberAndSave(t, oct);
  // A September card fee (processing_fee, template 6940): the rule keeps service_fee on 6940 only.
  must(importSettlement(t.ctx, { settlement: file([ev('zf_fee_c597', 'processing_fee', '2026-09-28', '-2.00', '-2.00', null)]), idempotencyKey: 'r2-5-import' }));
  const sept = planOf(t, nov).members.find((m) => m.eventId === 'zf_fee_c597');
  assert.equal(sept?.outcome, 'booked');
  assert.notEqual(sept.entryIndex, 0, 'it rides an earlier period\'s entry');
  const p = proposalOf(t, nov);
  assert.equal(p.certainty, 'sure', 'nothing the rule keeps misses a part');
  assert.equal(p.reasonParams.payoutRuleCheck, undefined);
});

test('HOLDS R2-6: once the template books the kept kind elsewhere, an off-line member of it is no longer unreachable (a template change wins)', () => {
  const { t, oct, nov } = world();
  bookOctoberAndSave(t, oct);
  must(importSettlement(t.ctx, { settlement: file([ev('zf_sf_c596', 'service_fee', '2026-09-27', '-3.24', '-3.00', '-0.24')]), idempotencyKey: 'r2-6-import' }));
  assert.equal(proposalOf(t, nov).reasonParams.payoutRuleCheck, 'override_unreachable');
  const kinds = { ...templateKinds(t), service_fee: { action: 'book', accountId: t.acc('6500'), taxCode: 'VST-M' } };
  must(setSettlementTemplate(t.ctx, { system: SYSTEM, processor: PROCESSOR, clearingAccountId: t.acc('1095'), kinds, idempotencyKey: 'r2-6-tpl' }));
  const p = proposalOf(t, nov);
  assert.equal(p.certainty, 'sure');
  assert.equal(p.target.settlement.overrides, undefined, 'the kept change no longer matches anything');
});

test('HOLDS R2-7: a rule with no kept change is sure under members_via_clearing (nothing to reach)', () => {
  const { t, oct, nov } = world();
  must(bookBankLine(t.ctx, { bankTxnId: oct, target: proposalOf(t, oct).target, idempotencyKey: 'r2-7-oct' }));
  must(setBankStandard(t.ctx, { fromBankTxnId: oct, outcome: 'payout', idempotencyKey: 'r2-7-save' }));
  must(settingsSet(t.ctx, { key: 'settlement.book_with_bank_line', value: 'members_via_clearing', reason: 'probe', idempotencyKey: 'r2-7-mode' }));
  assert.equal(proposalOf(t, nov).certainty, 'sure');
});

test('HOLDS R2-8: a kept change refused alone AND a part out of reach: check, the refusal named first, the move that applies still proposed and bookable', () => {
  const { t, oct, nov } = world();
  must(bookBankLine(t.ctx, { bankTxnId: oct, target: proposalOf(t, oct).target, idempotencyKey: 'r2-8-oct' }));
  must(createAccount(t.ctx, { number: '2898', name: 'Privat Probe', type: 'equity', idempotencyKey: 'r2-8-2898' }));
  must(
    setBankStandard(t.ctx, {
      fromBankTxnId: oct,
      outcome: 'payout',
      payoutOverrides: [
        { kind: 'processing_fee', fromAccountId: t.acc('6940'), accountId: t.acc('6575') },
        { kind: 'service_fee', fromAccountId: t.acc('6940'), accountId: t.acc('2898') },
      ],
      idempotencyKey: 'r2-8-save',
    }),
  );
  must(importSettlement(t.ctx, { settlement: file([ev('zf_sf_c595', 'service_fee', '2026-09-26', '-3.24', '-3.00', '-0.24')]), idempotencyKey: 'r2-8-import' }));
  const p = proposalOf(t, nov);
  assert.equal(p.certainty, 'check');
  assert.equal(p.reasonParams.payoutRuleCheck, 'override_refused');
  assert.equal(p.reasonParams.payoutRuleRefused, 'input_vat_not_deductible');
  assert.deepEqual(p.target.settlement.overrides.map((o) => o.accountId), [t.acc('6575')]);
  must(bookBankLine(t.ctx, { bankTxnId: nov, target: p.target, idempotencyKey: 'r2-8-book' }), 'what the proposal names books as it stands');
});
