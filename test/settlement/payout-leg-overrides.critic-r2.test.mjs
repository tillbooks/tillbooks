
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
import { listTaxCodes, upsertTaxCode } from '../../dist/core/vat/taxCodes.js';

const Q4 = { periodStart: '2026-10-01', periodEnd: '2026-12-31' };
const ziffer = (r, code) => r.lines.find((l) => l.code === code)?.baseMinor ?? 0;

const preview = (t, line, target) => getAction('compose_entry').run(studio(t), { workspaceId: t.workspaceId, mode: 'expand', bankTxnId: line, target });

// ROUND 2, F1: every account of the chart x every bookable code, for the service fee (a debit purchase) and the sale
// (a credit). Whatever the engine books on the fee under a turnover-side code is a purchase filed as negative turnover.
test('R2 PROBE F4: a custom "Vorsteuer" account 1172 takes a part; the VAT trace and the return are unaffected', () => {
  const { t, line } = overrideWorld();
  const id = must(createAccount(t.ctx, { number: '1172', name: 'Vorsteuer Ausland', type: 'asset', idempotencyKey: 'acc-1172' })).accountId;
  const p = proposalOf(t, line);
  const r = bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(p.target, [{ leg: legIndex(p.target, -650), accountId: id }]), idempotencyKey: 'r2-1172' });
  console.log('1172', r.ok ? JSON.stringify(netByAccount(t, r.entryId)) : r.error);
  const v = computeVatReturn(t.ctx, Q4);
  console.log('1172 return ok', v.ok, 'reconciled', v.reconciled, ziffer(v, '400'), ziffer(v, '200'));
});

test('R2 PROBE F3: control account warning on 1100 and 2000; none on 6500', () => {
  for (const [n, want] of [['1100', true], ['2000', true], ['6500', false]]) {
    const { t, line } = overrideWorld();
    const p = proposalOf(t, line);
    const r = must(bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(p.target, [{ leg: legIndex(p.target, -650), accountId: t.acc(n) }]), idempotencyKey: `r2-c-${n}` }));
    assert.equal(r.warnings.includes('control_account_leg'), want, n);
  }
});

// --- Coordinator's narrowing (22.11.2026): a payout part's VAT code is FIXED. Every re-code these probes made is now
// refused `payout_tax_code_fixed` and writes nothing, and the return keeps the processor's figures. ---------------

test('NARROWED R2 matrix: every account class x every code, on the fee and the sale, refuses payout_tax_code_fixed; Ziffer 200 never moves', () => {
  const { t, line } = overrideWorld();
  must(createAccount(t.ctx, { number: '7000', name: 'Ertrag Nebenbetrieb', type: 'income', idempotencyKey: 'acc-7000' }));
  must(createAccount(t.ctx, { number: '6950', name: 'Finanzertrag', type: 'income', idempotencyKey: 'acc-6950' }));
  const p = proposalOf(t, line);
  const listed = must(listTaxCodes(t.ctx, {}));
  const codes = [...(listed.codes ?? listed.taxCodes).map((c) => c.code), 'none'];
  const accounts = t.store.db.prepare('SELECT id, number FROM account WHERE workspace_id = ? AND archived = 0 ORDER BY number').all(t.workspaceId);
  const booked = [];
  for (const amount of [-324, 21620]) {
    for (const a of accounts) {
      for (const code of codes) {
        const r = preview(t, line, withOverrides(p.target, [{ leg: legIndex(p.target, amount), accountId: a.id, taxCode: code }]));
        const why = r.ok === true && r.booking.bookable === true ? 'books' : (r.booking?.blockedBy ?? r.error);
        if (why !== 'payout_tax_code_fixed') booked.push(`${amount} ${a.number} ${code}: ${why}`);
      }
    }
  }
  assert.deepEqual(booked, []);
});

test('NARROWED R2: the fee on 1500, 2000, 6950 or 7000 under UST81 or AUSGENOMMEN refuses payout_tax_code_fixed; the account alone books', () => {
  const { t, line } = overrideWorld();
  must(createAccount(t.ctx, { number: '7000', name: 'Ertrag Nebenbetrieb', type: 'income', idempotencyKey: 'acc-7000' }));
  must(createAccount(t.ctx, { number: '6950', name: 'Finanzertrag', type: 'income', idempotencyKey: 'acc-6950' }));
  const p = proposalOf(t, line);
  for (const n of ['1500', '2000', '6950', '7000']) {
    for (const code of ['UST81', 'AUSGENOMMEN']) {
      refused(bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(p.target, [{ leg: legIndex(p.target, -324), accountId: t.acc(n), taxCode: code }]), idempotencyKey: `n2-${n}-${code}` }), 'payout_tax_code_fixed');
    }
  }
  must(bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(p.target, [{ leg: legIndex(p.target, -324), accountId: t.acc('1500') }]), idempotencyKey: 'n2-plain' }));
  assert.equal(ziffer(computeVatReturn(t.ctx, Q4), '200'), 20000, 'the fee keeps its input code: no turnover moves');
});

test('NARROWED R2 class 28: a part with an input code refuses input_vat_not_deductible on every equity account', () => {
  const { t, line } = overrideWorld();
  const p = proposalOf(t, line);
  for (const n of ['2800', '2850', '2970', '2979']) {
    refused(bookBankLine(t.ctx, { bankTxnId: line, target: withOverrides(p.target, [{ leg: legIndex(p.target, -324), accountId: t.acc(n) }]), idempotencyKey: `n2-eq-${n}` }), 'input_vat_not_deductible');
  }
});

test('NARROWED R2: the removed setting is gone from the registry', () => {
  const { t } = overrideWorld();
  const r = call(t, 'settings_get', { key: 'settlement.override_input_vat_without_stated' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'unknown_setting');
});
