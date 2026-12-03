/**
 * US-A14.13 (D233, row pay-fee-camt): a camt credit short of its invoice by exactly the charges its statement
 * names as deducted (`Chrgs`, `ChrgInclInd` true) proposes the shortfall as Bankspesen when
 * `payments.camt_charges` = `propose`; `ignore` (the default) leaves the proposal as it was. Booked with
 * `remainder: 'fee'`, the line settles the invoice and debits `bank.fee_account` (6900 on the core seed).
 *
 * SYNTHETIC BY CONSTRUCTION: Atelier Feldmann's canonical 1'081.00 invoice and a hand-spelled camt.053 whose
 * one credit of 1'075.00 carries CHF 6.00 of charges. Held on ROWS: the proposal, the legs, the reopen.
 */

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { world, camt, must, refused, balanceOf, issueInvoice, assertClaimInvariantHolds } from './bank-inbox-support.mjs';
import { importCamt, listBankInbox, bookBankLine, reopenBankLine } from '../../dist/core/banking/index.js';
import { readLineFee } from '../../dist/core/banking/statementFacts.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { buildQrrReference } from '../../dist/core/payments/reference.js';

afterEach(assertClaimInvariantHolds);

const CHARGES = '<Chrgs><Rcrd><Amt Ccy="CHF">6.00</Amt><CdtDbtInd>DBIT</CdtDbtInd><ChrgInclInd>true</ChrgInclInd></Rcrd></Chrgs>';

function scene({ propose = true, chargesMinor = 600, amountMinor = 107500, charges = true, included = true, ustrd } = {}) {
  const t = world();
  if (propose) must(settingsSet(t.ctx, { key: 'payments.camt_charges', value: 'propose', reason: 'test', idempotencyKey: 'cc' }), 'setting');
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'inv-fee' });
  const qrr = buildQrrReference(inv.number);
  const chrgs = CHARGES.replace('6.00', (chargesMinor / 100).toFixed(2)).replace('<ChrgInclInd>true', `<ChrgInclInd>${included}`);
  const xml = camt({ statementId: 'fee', entries: [{ ref: 'F1', amountMinor, cd: 'CRDT', name: 'Feldmann Kunde AG', qrr, ...(ustrd !== undefined ? { ustrd } : {}) }] }).replace(
    '</TxDtls>',
    `${charges ? chrgs : ''}</TxDtls>`,
  );
  must(importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml, idempotencyKey: 'imp-fee' }), 'import');
  const lineId = t.store.db.prepare("SELECT id FROM bank_txn WHERE workspace_id = ? AND entry_ref = 'F1'").get(t.workspaceId).id;
  return { t, inv, lineId };
}

const lineOf = (t, id) => must(listBankInbox(t.ctx, { bankTxnId: id, status: 'all' })).lines[0];

test('propose: the shortfall equal to the statement charges is proposed as Bankspesen; booking it settles the invoice on 6900', () => {
  const { t, inv, lineId } = scene();
  const line = lineOf(t, lineId);
  assert.equal(line.proposal.target.kind, 'open_item');
  assert.equal(line.proposal.target.documentId, inv.id);
  assert.equal(line.proposal.target.remainder, 'fee');
  assert.equal(line.proposal.certainty, 'check', 'the amount differs: a person confirms');
  assert.equal(line.proposal.reasonParams.bankFeeMinor, 600);

  const booked = must(bookBankLine(t.ctx, { bankTxnId: lineId, target: line.proposal.target, idempotencyKey: 'b' }), 'book');
  assert.equal(booked.remainder.kind, 'fee');
  assert.equal(booked.remainder.amountMinor, 600);
  assert.equal(balanceOf(t.store, t.workspaceId, '6900'), 600);
  assert.equal(balanceOf(t.store, t.workspaceId, '1100'), 0);
  assert.equal(balanceOf(t.store, t.workspaceId, '3805'), 0, 'not an Ausbuchung');
  assert.equal(t.store.db.prepare('SELECT status FROM document WHERE id = ?').get(inv.id).status, 'settled');

  must(reopenBankLine(t.ctx, { bankTxnId: lineId, reason: 'falsch', idempotencyKey: 'r' }), 'reopen');
  assert.equal(balanceOf(t.store, t.workspaceId, '6900'), 0, 'the reopen reverses the fee leg with the payment');
  assert.equal(balanceOf(t.store, t.workspaceId, '1100'), 108100);
});

test('ignore (the default): the same line proposes no Bankspesen', () => {
  const { t, lineId } = scene({ propose: false });
  const line = lineOf(t, lineId);
  assert.notEqual(line.proposal?.target?.remainder, 'fee');
});

test('charges that do not explain the shortfall are not proposed, and a fee remainder against them is refused', () => {
  const { t, inv, lineId } = scene({ chargesMinor: 500 });
  const line = lineOf(t, lineId);
  assert.notEqual(line.proposal?.target?.remainder, 'fee');
  refused(
    bookBankLine(t.ctx, { bankTxnId: lineId, target: { kind: 'open_item', documentId: inv.id, remainder: 'fee' }, idempotencyKey: 'b2' }),
    'invalid_input',
    'fee differs from the statement',
  );
  assert.equal(balanceOf(t.store, t.workspaceId, '6900'), 0, 'nothing was written');
});

// --- integration critic major (23.11.2026): `fee` never bypasses the one-click threshold ---------------------

const feeTarget = (inv) => ({ kind: 'open_item', documentId: inv.id, remainder: 'fee' });

test('no charges named: a CHF 1081.00 invoice paid with 50.00 refuses fee_above_threshold and writes nothing', () => {
  const { t, inv, lineId } = scene({ amountMinor: 5000, charges: false });
  const res = refused(bookBankLine(t.ctx, { bankTxnId: lineId, target: feeTarget(inv), idempotencyKey: 'big' }), 'fee_above_threshold', 'a 1031.00 shortfall is no Bankspesen');
  assert.equal(res.feeMinor, 103100);
  assert.equal(res.thresholdMinor, 100, 'the A14 default, CHF 1.00');
  assert.equal(balanceOf(t.store, t.workspaceId, '6900'), 0, 'nothing on 6900');
  assert.equal(balanceOf(t.store, t.workspaceId, '1100'), 108100, 'the receivable stands whole');
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM payment WHERE workspace_id = ?').get(t.workspaceId).n, 0, 'no payment row');
});

test('no charges named: a shortfall within the threshold books as Bankspesen', () => {
  const { t, inv, lineId } = scene({ amountMinor: 108050, charges: false });
  const booked = must(bookBankLine(t.ctx, { bankTxnId: lineId, target: feeTarget(inv), idempotencyKey: 'small' }), 'book');
  assert.equal(booked.remainder.kind, 'fee');
  assert.equal(booked.remainder.amountMinor, 50);
  assert.equal(balanceOf(t.store, t.workspaceId, '6900'), 50);
  assert.equal(balanceOf(t.store, t.workspaceId, '1100'), 0, '108050 + 50 = 108100, to the Rappen');
  assert.equal(t.store.db.prepare('SELECT status FROM document WHERE id = ?').get(inv.id).status, 'settled');
});

test('charges named by Chrgs and deducted book in full, above the threshold', () => {
  const { t, inv, lineId } = scene({ amountMinor: 105100, chargesMinor: 3000 });
  const booked = must(bookBankLine(t.ctx, { bankTxnId: lineId, target: feeTarget(inv), idempotencyKey: 'named' }), 'book');
  assert.equal(booked.remainder.amountMinor, 3000, 'CHF 30.00, thirty times the threshold');
  assert.equal(balanceOf(t.store, t.workspaceId, '6900'), 3000);
  assert.equal(balanceOf(t.store, t.workspaceId, '1100'), 0, '105100 + 3000 = 108100');
});

test('charges named by Chrgs but not deducted from this credit (ChrgInclInd false) are refused', () => {
  const { t, inv, lineId } = scene({ included: false });
  const res = refused(bookBankLine(t.ctx, { bankTxnId: lineId, target: feeTarget(inv), idempotencyKey: 'excl' }), 'invalid_input', 'billed separately');
  assert.equal(res.reason, 'statement_charges_not_deducted');
  assert.equal(balanceOf(t.store, t.workspaceId, '6900'), 0);
});

test('a fee the payer writes into the remittance text is unnamed: the 1081.00 / 50.00 case still refuses fee_above_threshold', () => {
  // The A20 text fallback reads "Gebühr CHF 1031.00" from Ustrd, and the payer's own EUR 1081.00 at Kurs 1.0
  // makes the arithmetic say the fee is inside the 50.00 credit. Neither is the bank's structured Chrgs.
  const { t, inv, lineId } = scene({ amountMinor: 5000, charges: false, ustrd: 'EUR 1081.00 Abgerechnet in CHF Kurs 1.0 Gebühr CHF 1031.00' });
  const fact = readLineFee(t.ctx, lineId);
  assert.deepEqual(fact, { amountMinor: 103100, currency: 'CHF', included: true, origin: 'text' }, 'control: the text fee is read and looks deducted');
  assert.notEqual(lineOf(t, lineId).proposal?.target?.remainder, 'fee', 'a text fee is never proposed as Bankspesen');
  const res = refused(bookBankLine(t.ctx, { bankTxnId: lineId, target: feeTarget(inv), idempotencyKey: 'txt' }), 'fee_above_threshold', 'a text fee never lifts the cap');
  assert.equal(res.feeMinor, 103100);
  assert.equal(balanceOf(t.store, t.workspaceId, '6900'), 0, 'nothing on 6900');
  assert.equal(balanceOf(t.store, t.workspaceId, '1100'), 108100);
});
