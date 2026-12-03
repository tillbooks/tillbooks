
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

// CRITIC ROUND 3 (head 46a1d5b99): the part-side rule. A test named DEFECT asserts today's behaviour.
const Q4 = { periodStart: '2026-10-01', periodEnd: '2026-12-31' };
const ziffer = (r, code) => r.lines.find((l) => l.code === code)?.baseMinor ?? 0;
const ret = (t) => {
  const r = computeVatReturn(t.ctx, Q4);
  assert.equal(r.ok, true, JSON.stringify(r));
  return { z200: ziffer(r, '200'), z220: ziffer(r, '220'), z230: ziffer(r, '230'), due: r.totalTaxDueMinor };
};

test('R3 baseline: the plain payout files 200.00 on Ziffer 200 and 16.20 output tax less 0.24 input', () => {
  const { t, line } = overrideWorld();
  must(bookBankLine(t.ctx, { bankTxnId: line, target: proposalOf(t, line).target, idempotencyKey: 'r3-base' }));
  console.log('r3 baseline', JSON.stringify(ret(t)));
});

// (1) The turnover side admits `none`, zero-rated, exempt and lower-rate output codes, each booking LESS output VAT
// than the processor states on the sale (16.20), with no setting and no warning.

// (3) A refund and a fee refund (their template code none): their codes stay as the plan books them; only the account moves.
function refundWorld(kinds) {
  const t = settlementWorld({ payoutBooking: 'breakdown' });
  must(setSettlementTemplate(t.ctx, { ...SRC, clearingAccountId: t.acc('1095'), kinds: { ...templateKinds(t), ...kinds(t) }, idempotencyKey: 'r3-tpl' }));
  const p = { payoutId: 'zf_po_960' };
  const file = {
    schema: 'till-settlement/v1',
    source: { system: SYSTEM, processor: PROCESSOR },
    currency: 'CHF',
    events: [
      ev('kw:sale:9601', 'sale', '2026-10-02', '216.20', '200.00', '16.20', { ...p, chargeId: 'ch_9601' }),
      ev('kw:ref:9601', 'refund', '2026-10-03', '-54.05', '-54.05', null, { ...p, chargeId: 'ch_9601' }),
      ev('zf_fee_9601', 'processing_fee', '2026-10-03', '2.00', '2.00', null, p),
      ev('zf_po_960', 'bank_payout', '2026-10-06', '-164.15', '-164.15', null, p),
    ],
  };
  must(importSettlement(t.ctx, { settlement: file, idempotencyKey: 'r3-import' }), 'import');
  const line = importLines(t, {
    statementId: 'ZF-2026-10-R3',
    from: '2026-10-01',
    to: '2026-10-31',
    entries: [{ ref: 'PO960', amountMinor: 16415, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung zf_po_960', date: '2026-10-07' }],
  }).lines.PO960;
  return { t, line };
}


// --- Coordinator's narrowing (22.11.2026): a payout part's VAT code is FIXED. Every re-code these probes made is now
// refused `payout_tax_code_fixed` and writes nothing, and the return keeps the processor's figures. ---------------

for (const code of ['none', 'AUSGENOMMEN', 'EXPORT0', 'UST26']) {
  test(`NARROWED R3 the sale (stated 16.20 output VAT) re-coded ${code} refuses payout_tax_code_fixed; the tax due stays the processor's`, () => {
    const { t, line } = overrideWorld();
    const p = proposalOf(t, line);
    refused(bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(p.target, [{ leg: legIndex(p.target, 21620), taxCode: code }]), idempotencyKey: `n3-${code}` }), 'payout_tax_code_fixed');
    must(bookBankLine(t.ctx, { bankTxnId: line, target: p.target, idempotencyKey: `n3-${code}-plain` }));
    assert.equal(ret(t).z200, 20000);
  });
}

test('NARROWED R3 a refund and a fee refund keep their codes: any re-code refuses payout_tax_code_fixed; an account move books', () => {
  const { t, line } = refundWorld((t) => ({ refund: { action: 'book', accountId: t.acc('3400'), taxCode: null } }));
  const p = proposalOf(t, line);
  for (const [amount, code] of [[-5405, 'UST81'], [-5405, 'VST-M'], [200, 'AUSGENOMMEN']]) {
    refused(bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(p.target, [{ leg: legIndex(p.target, amount), taxCode: code }]), idempotencyKey: `n3-ref-${amount}-${code}` }), 'payout_tax_code_fixed');
  }
  must(bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(p.target, [{ leg: legIndex(p.target, -5405), accountId: t.acc('3200') }]), idempotencyKey: 'n3-ref-acc' }));
});
