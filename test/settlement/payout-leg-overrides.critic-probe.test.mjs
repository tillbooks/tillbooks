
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
import { settlementWorld, setTemplate, templateKinds, SYSTEM, PROCESSOR, must, refused, secondWorkspace } from './support.mjs';
import { importLines, assertClaimInvariantHolds } from '../banking/bank-inbox-support.mjs';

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

import { computeVatReturn } from '../../dist/core/vat/abrechnung.js';
import { deactivateTaxCode } from '../../dist/core/vat/taxCodes.js';

const Q4 = { periodStart: '2026-10-01', periodEnd: '2026-12-31' };
const ziffer = (r, code) => r.lines.find((l) => l.code === code)?.baseMinor ?? 0;

function bookWith(t, line, overrides, key) {
  const p = proposalOf(t, line);
  return bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(p.target, overrides(p.target)), idempotencyKey: key });
}

test('PROBE baseline: Ziffer 200 / 220 / 230 of the plain payout', () => {
  const { t, line } = overrideWorld();
  const p = proposalOf(t, line);
  must(bookBankLine(t.ctx, { bankTxnId: line, target: p.target, idempotencyKey: 'base' }));
  const r = computeVatReturn(t.ctx, Q4);
  assert.equal(r.ok, true, JSON.stringify(r));
  console.log('baseline', { z200: ziffer(r, '200'), z220: ziffer(r, '220'), z230: ziffer(r, '230') });
  assert.equal(ziffer(r, '200'), 20000);
});


for (const number of ['1170', '1171', '2200']) {
  test(`FIXED F4 a leg overridden onto the VAT account ${number} is refused invalid_account vat_account, naming the override`, () => {
    const { t, line } = overrideWorld();
    const before = counts(t);
    const r = refused(bookWith(t, line, (tg) => [{ leg: legIndex(tg, -650), accountId: t.acc(number) }], `vatacc-${number}`), 'invalid_account');
    assert.equal(r.reason, 'vat_account');
    assert.equal(r.field, 'target.settlement.overrides[0].accountId');
    assert.deepEqual(counts(t), before, 'a refusal writes nothing');
  });
}
for (const number of ['1100', '2000']) {
  test(`FIXED F3 a leg moved onto the control account ${number} books and warns control_account_leg`, () => {
    const { t, line } = overrideWorld();
    const booked = must(bookWith(t, line, (tg) => [{ leg: legIndex(tg, -650), accountId: t.acc(number) }], `ctl-${number}`));
    assert.ok(booked.warnings.includes('control_account_leg'), JSON.stringify(booked.warnings));
    assert.equal(netByAccount(t, booked.entryId)[number], 650);
  });
}

test('PROBE the actor recorded when a person approves an agent Vorschlag with overrides', () => {
  const { t, line } = overrideWorld();
  const p = proposalOf(t, line);
  const agent = { store: t.store, clock: t.clock, ids: t.ids, actor: 'agent' };
  const drafted = runGoverned(agent, getAction('book_bank_line'), { workspaceId: t.workspaceId, bankTxnId: line, target: withOverrides(p.target, [{ leg: legIndex(p.target, -324), accountId: t.acc('6500') }]), idempotencyKey: 'ag' });
  assert.equal(drafted.drafted, true);
  const approved = call(t, 'approve_drafted_action', { actionId: drafted.actionId });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  const row = t.store.db.prepare('SELECT actor, reason FROM settlement_payout_leg_override WHERE workspace_id = ?').get(t.workspaceId);
  const audit = t.store.db.prepare("SELECT actor FROM audit_log WHERE workspace_id = ? AND entity_kind = 'settlement_payout_leg_override'").all(t.workspaceId);
  // The approver is the actor of the record and of its audit row; the agent stays the Vorschlag's proposer.
  assert.equal(row.actor, 'studio');
  assert.deepEqual(audit.map((a) => a.actor), ['studio']);
  assert.equal(t.store.db.prepare('SELECT actor FROM agent_action WHERE workspace_id = ? AND id = ?').get(t.workspaceId, drafted.actionId).actor, 'agent');
});

test('PROBE the same overrides in another order under the same key: no second posting', () => {
  const { t, line } = overrideWorld();
  const p = proposalOf(t, line);
  const a = legIndex(p.target, -324);
  const b = legIndex(p.target, -650);
  must(bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(p.target, [{ leg: a, accountId: t.acc('6500') }, { leg: b, accountId: t.acc('6570') }]), idempotencyKey: 'ord' }));
  const after = counts(t);
  const r = bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(p.target, [{ leg: b, accountId: t.acc('6570') }, { leg: a, accountId: t.acc('6500') }]), idempotencyKey: 'ord' });
  assert.ok(r.ok || r.error === 'line_not_open', JSON.stringify(r));
  assert.deepEqual(counts(t), after);
});

test('PROBE the planSha256 check alone: the exact legs with a tampered digest refuse (no PLO test pins this; PLO-5 also tampers the legs)', () => {
  const { t, line } = overrideWorld();
  const p = proposalOf(t, line);
  const before = counts(t);
  const target = withOverrides({ ...p.target, settlement: { ...p.target.settlement, planSha256: '0'.repeat(64) } }, [{ leg: legIndex(p.target, -324), accountId: t.acc('6500') }]);
  refused(bookBankLine(t.ctx, { bankTxnId: line, target, idempotencyKey: 'sha-only' }), 'payout_breakdown_changed');
  assert.deepEqual(counts(t), { ...before, audit: counts(t).audit });
});

// --- Coordinator's narrowing (22.11.2026): a payout part's VAT code is FIXED. Every re-code these probes made is now
// refused `payout_tax_code_fixed` and writes nothing, and the return keeps the processor's figures. ---------------

for (const [amount, code] of [[-324, 'AUSGENOMMEN'], [-324, 'EXPORT0'], [-324, 'UST81'], [-650, 'VST-M'], [21620, 'UST26'], [21620, 'UST38']]) {
  test(`NARROWED the part of ${amount} re-coded ${code} refuses payout_tax_code_fixed; Ziffer 200 stays the sale`, () => {
    const { t, line } = overrideWorld();
    const before = counts(t);
    const r = refused(bookWith(t, line, (tg) => [{ leg: legIndex(tg, amount), taxCode: code }], `n1-${amount}-${code}`), 'payout_tax_code_fixed');
    assert.equal(r.field, 'target.settlement.overrides[0].taxCode');
    assert.deepEqual(counts(t), before);
    must(bookBankLine(t.ctx, { bankTxnId: line, target: proposalOf(t, line).target, idempotencyKey: `n1-${amount}-${code}-plain` }));
    assert.equal(ziffer(computeVatReturn(t.ctx, Q4), '200'), 20000);
  });
}

test('NARROWED class 28: a part with an input code moved onto 2850 refuses input_vat_not_deductible; without a code it books', () => {
  const { t, line } = overrideWorld();
  refused(bookWith(t, line, (tg) => [{ leg: legIndex(tg, -324), accountId: t.acc('2850') }], 'n1-priv'), 'input_vat_not_deductible');
  must(bookWith(t, line, (tg) => [{ leg: legIndex(tg, -650), accountId: t.acc('2850') }], 'n1-priv-none'));
});
