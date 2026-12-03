// UI pilot unit 2 (owner, 21.11.2026; D172 per-call override): a payout booked with all its parts, with ONE part on
// another account or MWST code. `book_bank_line { target: { kind: 'accounts', legs, settlement: { ..., overrides } } }`
// re-plans the payout, checks the digest and the legs the caller saw, THEN applies the overrides
// (`src/core/settlement/payoutLegOverrides.ts`). The amounts never change; a kept code keeps the stated VAT, a changed
// code books the VAT it gives on the leg's gross; every override is recorded append-only with its reason.
// The tests marked [INVARIANT] are money-path assertions for the non-author critic: each names the code it guards.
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
import { bookBankLine, listBankInbox, reopenBankLine } from '../../dist/core/banking/index.js';
import { computeLineTax } from '../../dist/core/vat/applyVat.js';
import { archiveAccount, createAccount } from '../../dist/core/accounts/accounts.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { settlementWorld, setTemplate, templateKinds, SYSTEM, PROCESSOR, must, refused, secondWorkspace } from './support.mjs';
import { importLines, assertClaimInvariantHolds } from '../banking/bank-inbox-support.mjs';
import { configureVat } from '../../dist/core/vat/config.js';

afterEach(assertClaimInvariantHolds);

const SRC = { system: SYSTEM.toLowerCase(), processor: PROCESSOR.toLowerCase() };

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

/**
 * The invented October feed, one payout, every member in Q4 so each rides in the line entry:
 *   sale 216.20 (16.20 VAT), card fee -6.50 (no VAT stated), service fee -3.24 (0.24 input VAT), transfer to the
 *   seller -100.00, a hold -5.00 (stays on the clearing account). Payout -101.46 on 06.10, on the bank 07.10.
 */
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

function overrideWorld() {
  const t = settlementWorld({ payoutBooking: 'breakdown' });
  setTemplate(t);
  must(importSettlement(t.ctx, { settlement: octoberFile(), idempotencyKey: 'plo-import' }), 'import');
  const line = importLines(t, {
    statementId: 'ZF-2026-10-PLO',
    from: '2026-10-01',
    to: '2026-10-31',
    entries: [{ ref: 'PO950', amountMinor: 10146, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung zf_po_950', date: '2026-10-07' }],
  }).lines.PO950;
  return { t, line };
}

const proposalOf = (t, line) => must(listBankInbox(t.ctx, { status: 'all' }), 'inbox').lines.find((l) => l.bankTxnId === line).proposal;

/** The index in the proposal's legs of the leg with this amount (the members are found by their own figures). */
function legIndex(target, amountMinor) {
  const i = target.legs.findIndex((l) => l.amountMinor === amountMinor);
  assert.ok(i >= 0, `a leg of ${amountMinor}`);
  return i;
}

/** The proposal's target with overrides on its settlement. */
const withOverrides = (target, overrides) => ({ ...target, settlement: { ...target.settlement, overrides } });

/** Net (debit - credit) per account number of one entry, and the VAT trace per account number. */
function netByAccount(t, entryId) {
  const out = {};
  for (const l of t.store.db
    .prepare('SELECT a.number AS number, l.debit_minor AS d, l.credit_minor AS c FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ?')
    .all(entryId)) {
    out[l.number] = (out[l.number] ?? 0) + l.d - l.c;
  }
  return out;
}
function taxTrace(t, entryId) {
  return t.store.db
    .prepare(
      `SELECT a.number AS number, l.tax_code AS taxCode, l.tax_amount_minor AS taxAmount, l.debit_minor - l.credit_minor AS net
         FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? AND l.tax_code IS NOT NULL ORDER BY a.number, l.rowid`,
    )
    .all(entryId);
}

function counts(t) {
  const one = (sql) => t.store.db.prepare(sql).get(t.workspaceId).n;
  return {
    entries: one('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?'),
    lines: one('SELECT COUNT(*) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ?'),
    links: one('SELECT COUNT(*) AS n FROM bank_txn_link WHERE workspace_id = ?'),
    decisions: one('SELECT COUNT(*) AS n FROM bank_line_decision WHERE workspace_id = ?'),
    marks: one('SELECT COUNT(*) AS n FROM settlement_event_override WHERE workspace_id = ?'),
    overrides: one('SELECT COUNT(*) AS n FROM settlement_payout_leg_override WHERE workspace_id = ?'),
    audit: one('SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ?'),
    drafts: one('SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ?'),
  };
}

const overrideRows = (t) =>
  t.store.db
    .prepare(
      `SELECT leg_index AS leg, event_id AS eventId, gross_minor AS gross, plan_account_id AS planAccount, plan_tax_code AS planCode,
              plan_tax_minor AS planVat, account_id AS account, tax_code AS code, tax_minor AS vat, reason, actor, entry_id AS entryId, link_id AS linkId
         FROM settlement_payout_leg_override WHERE workspace_id = ? ORDER BY rowid`,
    )
    .all(t.workspaceId);

const studio = (t) => ({ store: t.store, clock: t.clock, ids: t.ids, actor: 'studio' });
const call = (t, name, input) => getAction(name).run(studio(t), { workspaceId: t.workspaceId, ...input });

// ---------------------------------------------------------------------------------------------------------------

test('the plan the overrides name: five legs (sale, card fee, service fee, transfer, the hold on the clearing account)', () => {
  const { t, line } = overrideWorld();
  const p = proposalOf(t, line);
  assert.equal(p.reasonCode, 'payout_breakdown');
  assert.deepEqual(
    p.target.legs.map((l) => [l.accountId === t.acc('1095') ? '1095' : l.amountMinor, l.taxCode ?? null, l.taxAmountMinor ?? null]).sort(),
    [[-10000, null, null], [-324, 'VST-M', 24], [-650, null, null], [21620, 'UST81', 1620], ['1095', null, null]].sort(),
  );
  // The transfer and the card fee state no VAT under an input code: no VAT leg (`linesFor`, vat null under input).
  void t;
});

test('[INVARIANT PLO-1] an account override keeps the amounts and the stated VAT: the service fee on 6500, 0.24 input VAT unchanged', () => {
  const { t, line } = overrideWorld();
  const p = proposalOf(t, line);
  const before = must(bookBankLine(t.ctx, { bankTxnId: line, target: p.target, idempotencyKey: 'plo-dry' }));
  // Undo the plain booking so the same line books again with the override (append-only: a reversal).
  must(reopenBankLine(t.ctx, { bankTxnId: line, idempotencyKey: 'plo-dry-undo' }));
  const plain = netByAccount(t, before.entryId);

  const again = proposalOf(t, line);
  const sf = legIndex(again.target, -324);
  const booked = must(bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(again.target, [{ leg: sf, accountId: t.acc('6500') }]), idempotencyKey: 'plo-acc' }));
  const net = netByAccount(t, booked.entryId);
  // Exactly the 3.00 net moved from 6940 to 6500; the bank, the clearing account, the VAT and every other leg are the plan's.
  assert.equal(net['6500'], 300);
  assert.equal(net['6940'], plain['6940'] - 300);
  for (const n of ['1020', '1095', '1170', '2200', '3400', '4400']) assert.equal(net[n], plain[n], `${n} unchanged`);
  assert.equal(Object.values(net).reduce((s, x) => s + x, 0), 0, 'balanced');
  assert.deepEqual(taxTrace(t, booked.entryId).filter((l) => l.number === '6500'), [{ number: '6500', taxCode: 'VST-M', taxAmount: 24, net: 300 }], 'the stated VAT rides on the new account');
  // The answer and the record.
  assert.equal(booked.payoutOverrides.length, 1);
  assert.deepEqual(booked.payoutOverrides[0].from, { accountId: t.acc('6940'), taxCode: 'VST-M', taxAmountMinor: 24 });
  assert.deepEqual(booked.payoutOverrides[0].to, { accountId: t.acc('6500'), taxCode: 'VST-M', taxAmountMinor: 24 });
  assert.equal(booked.payoutOverrides[0].grossMinor, -324, 'the gross in the line\'s direction, never changed');
  const rows = overrideRows(t);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].reason, 'Konto geändert in der Bankzeile', 'the reason defaults to the edit');
  assert.equal(rows[0].actor, t.ctx.actor);
  assert.equal(rows[0].entryId, booked.entryId);
  assert.equal(rows[0].linkId, booked.linkId);
  assert.equal(rows[0].eventId, 'zf_sf_9501');
  const note = t.store.db.prepare('SELECT note FROM bank_line_decision WHERE workspace_id = ? AND link_id = ?').get(t.workspaceId, booked.linkId).note;
  assert.match(note, /^abweichend: Teil \d+ 6940 VST-M an 6500 VST-M; Grund: Konto geändert in der Bankzeile$/);
  // The audit-chain row is asserted through the registry (PLO-6b): this direct engine context records no audit.
});

test('[INVARIANT PLO-3] an override that changes nothing is no override: not applied, not recorded', () => {
  const { t, line } = overrideWorld();
  const p = proposalOf(t, line);
  const sf = legIndex(p.target, -324);
  const booked = must(bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(p.target, [{ leg: sf, accountId: t.acc('6940') }]), idempotencyKey: 'plo-noop' }));
  assert.equal(booked.payoutOverrides, undefined);
  assert.equal(overrideRows(t).length, 0);
  assert.equal(t.store.db.prepare('SELECT note FROM bank_line_decision WHERE workspace_id = ? AND link_id = ?').get(t.workspaceId, booked.linkId).note, null);
});

test('[INVARIANT PLO-4] every refusal names the override and writes nothing', () => {
  const { t, line } = overrideWorld();
  const p = proposalOf(t, line);
  const sf = legIndex(p.target, -324);
  const sale = legIndex(p.target, 21620);
  const clearingLeg = p.target.legs.findIndex((l) => l.accountId === t.acc('1095'));
  const other = secondWorkspace(t, 'breakdown');
  const foreignAccount = must(createAccount(other.ctx, { number: '6510', name: 'Fremdes Konto', type: 'expense', idempotencyKey: 'plo-foreign' })).accountId;
  must(createAccount(t.ctx, { number: '6575', name: 'Altes Konto', type: 'expense', idempotencyKey: 'plo-old' }));
  must(archiveAccount(t.ctx, { accountId: t.acc('6575') }));
  const before = counts(t);
  const cases = [
    [[{ leg: 99, accountId: t.acc('6500') }], 'payout_leg_unknown'],
    [[{ leg: clearingLeg, accountId: t.acc('6500') }], 'payout_leg_not_overridable'],
    [[{ leg: sf, accountId: 'acc_does_not_exist' }], 'invalid_account', 'no_such_account'],
    [[{ leg: sf, accountId: foreignAccount }], 'invalid_account', 'no_such_account'],
    [[{ leg: sf, accountId: t.acc('6575') }], 'account_archived'],
    [[{ leg: sf, accountId: t.bankId }], 'invalid_account', 'bank_ledger'],
    [[{ leg: sf, accountId: t.acc('1095') }], 'invalid_account', 'clearing_account'],
    [[{ leg: sf, accountId: t.acc('1170') }], 'invalid_account', 'vat_account'],
    [[{ leg: sf, accountId: t.acc('1171') }], 'invalid_account', 'vat_account'],
    [[{ leg: sf, accountId: t.acc('2200') }], 'invalid_account', 'vat_account'],
    [[{ leg: sf, accountId: t.acc('2850') }], 'input_vat_not_deductible'],
    [[{ leg: sf, taxCode: 'UST81' }], 'payout_tax_code_fixed'],
    [[{ leg: sale, accountId: t.acc('3200'), taxCode: 'none' }], 'payout_tax_code_fixed'],
    [[{ leg: sf }], 'invalid_input'],
    [[{ leg: sf, accountId: t.acc('6500') }, { leg: sf, accountId: t.acc('6570') }], 'invalid_input'],
    [[{ leg: -1, accountId: t.acc('6500') }], 'invalid_input'],
    [[{ leg: sf, accountId: t.acc('6500'), reason: 'x'.repeat(501) }], 'invalid_input'],
    ['not an array', 'invalid_input'],
  ];
  for (const [overrides, code, reason] of cases) {
    const r = refused(bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(p.target, overrides), idempotencyKey: `plo-r-${code}-${JSON.stringify(overrides).length}` }), code);
    if (reason !== undefined) assert.equal(r.reason, reason, JSON.stringify(r));
    if (code !== 'invalid_input') assert.match(String(r.field ?? ''), /^target\.settlement\.overrides\[/, `${code} names the override`);
  }
  assert.deepEqual(counts(t), before, 'no refusal wrote anything');
  // The line is still open and books as planned.
  must(bookBankLine(t.ctx, { bankTxnId: line, target: p.target, idempotencyKey: 'plo-after' }));
});

test('[INVARIANT PLO-5] the plan is still verified: overrides on a stale plan or on tampered legs refuse payout_breakdown_changed', () => {
  const { t, line } = overrideWorld();
  const p = proposalOf(t, line);
  const sf = legIndex(p.target, -324);
  const before = counts(t);
  const tampered = { ...p.target, legs: p.target.legs.map((l, i) => (i === sf ? { ...l, accountId: t.acc('6500') } : l)) };
  refused(bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(tampered, [{ leg: sf, accountId: t.acc('6500') }]), idempotencyKey: 'plo-tamper' }), 'payout_breakdown_changed');
  // The exact legs under a tampered digest: the digest alone refuses.
  const badSha = { ...p.target, settlement: { ...p.target.settlement, planSha256: '0'.repeat(64) } };
  refused(bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(badSha, [{ leg: sf, accountId: t.acc('6500') }]), idempotencyKey: 'plo-badsha' }), 'payout_breakdown_changed');
  must(setSettlementTemplate(t.ctx, { ...SRC, clearingAccountId: t.acc('1095'), kinds: { ...templateKinds(t), service_fee: { action: 'book', accountId: t.acc('6570'), taxCode: 'VST-M' } }, idempotencyKey: 'plo-tpl2' }));
  refused(bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(p.target, [{ leg: sf, accountId: t.acc('6500') }]), idempotencyKey: 'plo-stale' }), 'payout_breakdown_changed');
  assert.deepEqual(counts(t), { ...before, audit: counts(t).audit }, 'nothing booked');
  assert.equal(counts(t).entries, before.entries);
});

test('[INVARIANT PLO-6] idempotent on ROWS: the same key twice books once; the same key with other overrides is refused, never a second posting', () => {
  const { t, line } = overrideWorld();
  const p = proposalOf(t, line);
  const sf = legIndex(p.target, -324);
  const target = withOverrides(p.target, [{ leg: sf, accountId: t.acc('6500') }]);
  const first = must(bookBankLine(t.ctx, { bankTxnId: line, target, idempotencyKey: 'plo-k1' }));
  const after = counts(t);
  assert.deepEqual(must(bookBankLine(t.ctx, { bankTxnId: line, target, idempotencyKey: 'plo-k1' })), first, 'the replay answers the first booking');
  assert.deepEqual(counts(t), after, 'the replay wrote nothing');
  // The engine: the memo scope carries the overrides, so other overrides under the same key find the line decided.
  refused(bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(p.target, [{ leg: sf, accountId: t.acc('6570') }]), idempotencyKey: 'plo-k1' }), 'line_not_open');
  refused(bookBankLine(t.ctx, { bankTxnId: line, target, idempotencyKey: 'plo-k2' }), 'line_not_open');
  assert.deepEqual(counts(t), after, 'neither wrote anything');
  assert.equal(overrideRows(t).length, 1, 'one override recorded, once');
});

test('[INVARIANT PLO-6b] through the registry the same key with other overrides refuses idempotency_key_conflict before the verb runs', () => {
  const { t, line } = overrideWorld();
  const p = proposalOf(t, line);
  const sf = legIndex(p.target, -324);
  const first = call(t, 'book_bank_line', { bankTxnId: line, target: withOverrides(p.target, [{ leg: sf, accountId: t.acc('6500') }]), idempotencyKey: 'plo-reg' });
  assert.equal(first.ok, true, JSON.stringify(first));
  const after = counts(t);
  // One audit-chain row per override, in the booking's transaction.
  const audit = t.store.db.prepare("SELECT entity_id AS id, action FROM audit_log WHERE workspace_id = ? AND entity_kind = 'settlement_payout_leg_override'").all(t.workspaceId);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].action, 'create');
  assert.equal(audit[0].id, t.store.db.prepare('SELECT id FROM settlement_payout_leg_override WHERE workspace_id = ?').get(t.workspaceId).id);
  const again = call(t, 'book_bank_line', { bankTxnId: line, target: withOverrides(p.target, [{ leg: sf, accountId: t.acc('6500') }]), idempotencyKey: 'plo-reg' });
  assert.equal(again.ok, true, 'the same call replays');
  assert.equal(again.entryId, first.entryId);
  const other = call(t, 'book_bank_line', { bankTxnId: line, target: withOverrides(p.target, [{ leg: sf, accountId: t.acc('6570') }]), idempotencyKey: 'plo-reg' });
  assert.equal(other.ok, false);
  assert.equal(other.error, 'idempotency_key_conflict', JSON.stringify(other));
  assert.deepEqual(counts(t), after, 'nothing written by the replay or the conflict');
});

test('[INVARIANT PLO-10] the faces: REST (handleRest) and MCP (tools/call) book the same override once, and refuse other overrides under the key', () => {
  for (const face of ['rest', 'mcp']) {
    const { t, line } = overrideWorld();
    const p = proposalOf(t, line);
    const sf = legIndex(p.target, -324);
    const send = (overrides, key) => {
      const input = { workspaceId: t.workspaceId, bankTxnId: line, target: withOverrides(p.target, overrides), idempotencyKey: key };
      return face === 'rest' ? handleRest('book_bank_line', input, studio(t)).body : JSON.parse(callTool(studio(t), 'book_bank_line', input).content[0].text);
    };
    const first = send([{ leg: sf, accountId: '6500' }], `plo-${face}`);
    assert.equal(first.ok, true, `${face}: ${JSON.stringify(first)}`);
    assert.equal(first.payoutOverrides[0].to.accountId, t.acc('6500'), `${face}: the number resolved`);
    const after = counts(t);
    assert.equal(send([{ leg: sf, accountId: '6500' }], `plo-${face}`).entryId, first.entryId, `${face}: the replay answers the booking`);
    const other = send([{ leg: sf, accountId: '6570' }], `plo-${face}`);
    assert.equal(other.ok, false);
    assert.equal(other.error, 'idempotency_key_conflict', `${face}: ${JSON.stringify(other)}`);
    const wrong = send([{ leg: sf, accountId: '3400' }], `plo-${face}-wrong`);
    assert.equal(wrong.error, 'line_not_open', `${face}: the line is decided`);
    assert.deepEqual(counts(t), after, `${face}: nothing written after the booking`);
  }
});

test('PLO an override names its account by number at the transport boundary, like every account field', () => {
  const { t, line } = overrideWorld();
  const p = proposalOf(t, line);
  const sf = legIndex(p.target, -324);
  const booked = call(t, 'book_bank_line', { bankTxnId: line, target: withOverrides(p.target, [{ leg: sf, accountId: '6500' }]), idempotencyKey: 'plo-number' });
  assert.equal(booked.ok, true, JSON.stringify(booked));
  assert.equal(overrideRows(t)[0].account, t.acc('6500'));
});

test('[INVARIANT PLO-7] append-only: the record and the entry cannot be edited or deleted; undo is a reversal and the record stays', () => {
  const { t, line } = overrideWorld();
  const p = proposalOf(t, line);
  const sf = legIndex(p.target, -324);
  const booked = must(bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(p.target, [{ leg: sf, accountId: t.acc('6500') }]), idempotencyKey: 'plo-ao' }));
  assert.throws(() => t.store.db.prepare("UPDATE settlement_payout_leg_override SET reason = 'anders'").run(), /append-only/);
  assert.throws(() => t.store.db.prepare('DELETE FROM settlement_payout_leg_override').run(), /append-only/);
  assert.throws(() => t.store.db.prepare('UPDATE journal_line SET account_id = ? WHERE entry_id = ?').run(t.acc('6940'), booked.entryId), /posted_immutable/);
  const entries = counts(t).entries;
  must(reopenBankLine(t.ctx, { bankTxnId: line, idempotencyKey: 'plo-ao-undo' }));
  assert.equal(counts(t).entries, entries + 1, 'one reversal, nothing deleted');
  assert.ok(t.store.db.prepare('SELECT id FROM journal_entry WHERE reverses_entry_id = ?').get(booked.entryId) !== undefined, 'the overridden entry has its reversal');
  assert.equal(netByAccount(t, booked.entryId)['6500'], 300, 'the posted entry still books what it booked');
  assert.equal(overrideRows(t).length, 1, 'the record of what was booked stays');
  // The line is open again and books anew with another override, recorded beside the first.
  const again = proposalOf(t, line);
  must(bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(again.target, [{ leg: legIndex(again.target, -324), accountId: t.acc('6570') }]), idempotencyKey: 'plo-ao-2' }));
  assert.equal(overrideRows(t).length, 2);
});

test('[INVARIANT PLO-8] §H-TENANT: another workspace neither books the line nor sees the record; the override reads only its own workspace', () => {
  const { t, line } = overrideWorld();
  const p = proposalOf(t, line);
  const sf = legIndex(p.target, -324);
  const b = secondWorkspace(t, 'breakdown');
  refused(bookBankLine(b.ctx, { bankTxnId: line, target: withOverrides(p.target, [{ leg: sf, accountId: t.acc('6500') }]), idempotencyKey: 'plo-b' }), 'not_found');
  // An account only the other workspace has is no account here.
  const foreign = must(createAccount(b.ctx, { number: '6511', name: 'Fremdes Konto', type: 'expense', idempotencyKey: 'plo-fremd-acc' })).accountId;
  const r = refused(bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(p.target, [{ leg: sf, accountId: foreign }]), idempotencyKey: 'plo-fremd' }), 'invalid_account');
  assert.equal(r.reason, 'no_such_account');
  must(bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(p.target, [{ leg: sf, accountId: t.acc('6500') }]), idempotencyKey: 'plo-a' }));
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM settlement_payout_leg_override WHERE workspace_id = ?').get(b.workspaceId).n, 0);
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM settlement_payout_leg_override WHERE workspace_id = ?').get(t.workspaceId).n, 1);
});

test('[INVARIANT PLO-9] an agent at dial ask drafts a Vorschlag that carries the overrides; approving it books them, as the agent asked', () => {
  const { t, line } = overrideWorld();
  const p = proposalOf(t, line);
  const sf = legIndex(p.target, -324);
  const target = withOverrides(p.target, [{ leg: sf, accountId: t.acc('6500'), reason: 'Software-Abo, nicht Zahlungsgebühr' }]);
  const agent = { store: t.store, clock: t.clock, ids: t.ids, actor: 'agent' };
  const before = counts(t);
  const drafted = runGoverned(agent, getAction('book_bank_line'), { workspaceId: t.workspaceId, bankTxnId: line, target, idempotencyKey: 'plo-agent' });
  assert.equal(drafted.ok, true, JSON.stringify(drafted));
  assert.equal(drafted.drafted, true, 'the agent seat drafts');
  assert.equal(counts(t).entries, before.entries, 'a draft books nothing');
  assert.equal(counts(t).overrides, 0);
  const payload = JSON.parse(t.store.db.prepare('SELECT payload_json AS p FROM agent_action WHERE workspace_id = ? AND id = ?').get(t.workspaceId, drafted.actionId).p);
  assert.deepEqual(payload.target.settlement.overrides, [{ leg: sf, accountId: t.acc('6500'), reason: 'Software-Abo, nicht Zahlungsgebühr' }], 'the Vorschlag carries the overrides');
  // An invalid override is refused before it is drafted (the pre-draft screen runs the booking and rolls it back).
  const bad = runGoverned(agent, getAction('book_bank_line'), { workspaceId: t.workspaceId, bankTxnId: line, target: withOverrides(p.target, [{ leg: sf, accountId: t.acc('2850') }]), idempotencyKey: 'plo-agent-bad' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'input_vat_not_deductible');
  const coded = runGoverned(agent, getAction('book_bank_line'), { workspaceId: t.workspaceId, bankTxnId: line, target: withOverrides(p.target, [{ leg: sf, taxCode: 'UST81' }]), idempotencyKey: 'plo-agent-code' });
  assert.equal(coded.error, 'payout_tax_code_fixed', 'a VAT-code change is never drafted');
  const approved = call(t, 'approve_drafted_action', { actionId: drafted.actionId });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  const rows = overrideRows(t);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].account, t.acc('6500'));
  assert.equal(rows[0].reason, 'Software-Abo, nicht Zahlungsgebühr');
  // The approver is the actor of the record; the agent stays the proposer on its Vorschlag.
  assert.equal(rows[0].actor, 'studio');
  assert.equal(t.store.db.prepare('SELECT actor FROM agent_action WHERE workspace_id = ? AND id = ?').get(t.workspaceId, drafted.actionId).actor, 'agent');
});

test('[INVARIANT PLO-12] a part moved onto the Debitoren or Kreditoren account books and warns control_account_leg; another account does not', () => {
  for (const [number, warns] of [['1100', true], ['2000', true], ['6500', false]]) {
    const { t, line } = overrideWorld();
    const p = proposalOf(t, line);
    const booked = must(bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(p.target, [{ leg: legIndex(p.target, -650), accountId: t.acc(number) }]), idempotencyKey: `plo-ctl-${number}` }));
    assert.equal(booked.warnings.includes('control_account_leg'), warns, number);
    assert.equal(netByAccount(t, booked.entryId)[number], 650, `${number} carries the part`);
  }
});


test('[INVARIANT PLO-2] the VAT code of a payout part is fixed: every taxCode in an override refuses payout_tax_code_fixed, writing nothing, on every door', () => {
  const { t, line } = overrideWorld();
  const p = proposalOf(t, line);
  const before = counts(t);
  for (const amount of [-324, -650, 21620]) {
    for (const code of ['UST81', 'VST-M', 'EXPORT0', 'AUSGENOMMEN', 'none', 'NOPE']) {
      for (const accountId of [undefined, t.acc('6500')]) {
        const o = { leg: legIndex(p.target, amount), taxCode: code, ...(accountId !== undefined ? { accountId } : {}) };
        const r = refused(bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(p.target, [o]), idempotencyKey: `plo-2-${amount}-${code}-${accountId ?? 'x'}` }), 'payout_tax_code_fixed');
        assert.equal(r.field, 'target.settlement.overrides[0].taxCode');
      }
    }
  }
  const preview = getAction('compose_entry').run(studio(t), { workspaceId: t.workspaceId, mode: 'expand', bankTxnId: line, target: withOverrides(p.target, [{ leg: legIndex(p.target, -650), taxCode: 'VST-M' }]) });
  assert.equal(preview.ok === false ? preview.error : preview.booking?.blockedBy ?? preview.verdict?.error, 'payout_tax_code_fixed');
  const viaRest = handleRest('book_bank_line', { workspaceId: t.workspaceId, bankTxnId: line, target: withOverrides(p.target, [{ leg: legIndex(p.target, -650), taxCode: 'VST-M' }]), idempotencyKey: 'plo-2-rest' }, studio(t)).body;
  assert.equal(viaRest.error, 'payout_tax_code_fixed');
  assert.deepEqual(counts(t), before, 'nothing written');
});

test('PLO compose_entry previews an account override as it books (the stated VAT moves with the part) and writes nothing', () => {
  const { t, line } = overrideWorld();
  const p = proposalOf(t, line);
  const before = counts(t);
  const preview = getAction('compose_entry').run(studio(t), { workspaceId: t.workspaceId, mode: 'expand', bankTxnId: line, target: withOverrides(p.target, [{ leg: legIndex(p.target, -324), accountId: t.acc('6500') }]) });
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.equal(preview.booking.bookable, true, JSON.stringify(preview.booking.verdict));
  assert.deepEqual(preview.booking.payoutOverrides[0].to, { accountId: t.acc('6500'), taxCode: 'VST-M', taxAmountMinor: 24 });
  assert.deepEqual(counts(t), before, 'the preview wrote nothing');
  const refusedPreview = getAction('compose_entry').run(studio(t), { workspaceId: t.workspaceId, mode: 'expand', bankTxnId: line, target: withOverrides(p.target, [{ leg: legIndex(p.target, -324), accountId: t.acc('2850') }]) });
  assert.equal(refusedPreview.booking.blockedBy, 'input_vat_not_deductible');
});

test('[INVARIANT PLO-11] class 28: a part with an input code may not move onto an equity account; a part without a code may', () => {
  const { t, line } = overrideWorld();
  const p = proposalOf(t, line);
  const before = counts(t);
  for (const n of ['2800', '2850', '2970', '2979']) {
    const r = refused(bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(p.target, [{ leg: legIndex(p.target, -324), accountId: t.acc(n) }]), idempotencyKey: `plo-11-${n}` }), 'input_vat_not_deductible');
    assert.equal(r.field, 'target.settlement.overrides[0].accountId');
  }
  assert.deepEqual(counts(t), before);
  // The card fee states no VAT and has no code: a private share of it goes to 2850.
  const booked = must(bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(p.target, [{ leg: legIndex(p.target, -650), accountId: t.acc('2850') }]), idempotencyKey: 'plo-11-ok' }));
  assert.equal(netByAccount(t, booked.entryId)['2850'], 650);
});

/** The October world under the Saldo method with three approved Tätigkeiten: 3400 and 3200 Kurse, 3000 Handel. */
function saldoWorld() {
  const w = overrideWorld();
  must(configureVat(w.t.ctx, {
    method: 'saldo',
    timing: 'soll',
    registered: true,
    asOf: '2026-01-01',
    saldoRates: [{ rateBp: 620 }, { rateBp: 370 }],
    saldoActivities: [
      { activityId: 'kurse', name: 'Kurse', rateBp: 620, accounts: ['3400'] },
      { activityId: 'kurse_online', name: 'Kurse online', rateBp: 620, accounts: ['3200'] },
      { activityId: 'handel', name: 'Handel', rateBp: 370, accounts: ['3000'] },
    ],
    idempotencyKey: 'plo-saldo',
  }), 'saldo');
  return w;
}

test('[INVARIANT PLO-14] Saldo: a turnover part keeps its Tätigkeit (same accepted, another refused, an unmapped account refused); a purchase part is free', () => {
  const { t, line } = saldoWorld();
  must(createAccount(t.ctx, { number: '3410', name: 'Kurse Zusatz', type: 'income', idempotencyKey: 'plo-3410' }));
  const p = proposalOf(t, line);
  const sale = legIndex(p.target, 21620);
  const before = counts(t);
  const other = refused(bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(p.target, [{ leg: sale, accountId: t.acc('3000') }]), idempotencyKey: 'plo-14-handel' }), 'saldo_activity_changes');
  assert.equal(other.field, 'target.settlement.overrides[0].accountId');
  assert.equal(other.activityId, 'handel');
  assert.equal(other.planActivityId, 'kurse');
  const otherSameRate = refused(bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(p.target, [{ leg: sale, accountId: t.acc('3200') }]), idempotencyKey: 'plo-14-online' }), 'saldo_activity_changes');
  assert.equal(otherSameRate.activityId, 'kurse_online', 'another Tätigkeit is another Tätigkeit, whatever its rate');
  const unmapped = refused(bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(p.target, [{ leg: sale, accountId: t.acc('3410') }]), idempotencyKey: 'plo-14-none' }), 'saldo_activity_changes');
  assert.equal(unmapped.activityId, null);
  assert.deepEqual(counts(t), before, 'no refusal wrote anything');
  // The same Tätigkeit: a second account mapped to Kurse.
  must(configureVat(t.ctx, {
    method: 'saldo',
    timing: 'soll',
    registered: true,
    asOf: '2026-01-01',
    saldoRates: [{ rateBp: 620 }, { rateBp: 370 }],
    saldoActivities: [
      { activityId: 'kurse', name: 'Kurse', rateBp: 620, accounts: ['3400', '3410'] },
      { activityId: 'kurse_online', name: 'Kurse online', rateBp: 620, accounts: ['3200'] },
      { activityId: 'handel', name: 'Handel', rateBp: 370, accounts: ['3000'] },
    ],
    idempotencyKey: 'plo-saldo-2',
  }), 'saldo 2');
  const again = proposalOf(t, line);
  const booked = must(bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(again.target, [{ leg: legIndex(again.target, 21620), accountId: t.acc('3410') }, { leg: legIndex(again.target, -650), accountId: t.acc('6500') }]), idempotencyKey: 'plo-14-same' }));
  assert.equal(netByAccount(t, booked.entryId)['3410'] < 0, true, 'the sale books on the other Kurse account');
  assert.equal(booked.payoutOverrides.length, 2, 'the purchase part moved freely');
});

test('[INVARIANT PLO-15] effektiv: no Tätigkeit check; the sale moves to any revenue account', () => {
  const { t, line } = overrideWorld();
  const p = proposalOf(t, line);
  for (const [n, key] of [['3000', 'a'], ['3200', 'b']]) {
    const w = n === '3000' ? { t, line, p } : (() => { const x = overrideWorld(); return { ...x, p: proposalOf(x.t, x.line) }; })();
    must(bookBankLine(w.t.ctx, { bankTxnId: w.line, target: withOverrides(w.p.target, [{ leg: legIndex(w.p.target, 21620), accountId: w.t.acc(n) }]), idempotencyKey: `plo-15-${key}` }));
  }
});
