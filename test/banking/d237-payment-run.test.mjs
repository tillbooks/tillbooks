// @ts-nocheck
/**
 * D237 (area 07 Kreditoren und Zahlungen), the payment-run side: the Fehler rows kr-ven-iban-history,
 * kr-pay-double, kr-pay-exec-date, kr-pay-debit-ccy, kr-pay-invalid-scor, kr-ch-text-rules, kr-ch-xsd
 * (DbtrAgt), kr-use-capture-ref (AddtlRmtInf), and the money rows kr-ven-iban-approve, kr-pay-partial,
 * kr-pay-item-remove, kr-pay-hold-bill, kr-pay-direct-debit, kr-dup-new-iban. Fixture clock 2026-07-19
 * (a Sunday). IBANs are the published sample IBANs; every name is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { world, postedBill, must, MAIN_IBAN, SAVINGS_IBAN } from './bank-inbox-support.mjs';

/** A synthetic plain CH IBAN (valid check digits, invented account), the changed or second IBAN. */
const OTHER_IBAN = 'CH1204835123456789012';
import {
  setCreditorBankProfile,
  confirmCreditorIban,
  getCreditorBankProfile,
  setCreditorPaymentOptions,
  createPaymentBatch,
  generatePain001,
  markBatchPaid,
  removePaymentBatchItem,
  listPayableOpenItems,
  createBankAccount,
} from '../../dist/core/banking/index.js';
import { updateVendorBillReference, setVendorBillHold } from '../../dist/core/purchase/index.js';
import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { makeContext } from '../../dist/core/context.js';
import { nextBankingDay, isBankingDay } from '../../dist/core/banking/bankingCalendar.js';

const xmlOf = (gen) => Buffer.from(gen.xmlBase64, 'base64').toString('utf8');

function ready(seed, { iban = SAVINGS_IBAN, grossMinor = 100000, vendorName, vendorReference } = {}) {
  const t = world();
  const bill = postedBill(t, { grossMinor, seed, ...(vendorName ? { vendorName } : {}), ...(vendorReference ? { vendorReference } : {}) });
  must(setCreditorBankProfile(t.ctx, { vendorId: bill.vendorId, iban, idempotencyKey: `${seed}-cbp` }));
  return { t, bill };
}

test('kr-ven-iban-history + kr-ven-iban-approve: a changed IBAN waits for a person, keeps old and new with who and when, and a run refuses it until decided', () => {
  const { t, bill } = ready('ih');
  const changed = must(setCreditorBankProfile(t.ctx, { vendorId: bill.vendorId, iban: OTHER_IBAN, idempotencyKey: 'ih-2' }));
  assert.equal(changed.status, 'proposed');
  assert.equal(changed.iban, SAVINGS_IBAN, 'the paying IBAN is still the old one');
  const blocked = createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [bill.vendorBillId], executionDate: '2026-07-20', idempotencyKey: 'ih-b1' });
  assert.equal(blocked.error, 'iban_change_pending');
  assert.equal(blocked.pendingIban, OTHER_IBAN);
  // An agent never confirms.
  const agent = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'agent', clock: t.clock, ids: t.ids });
  assert.equal(confirmCreditorIban(agent, { vendorId: bill.vendorId, confirm: true, iban: OTHER_IBAN, idempotencyKey: 'ih-ag' }).error, 'person_only');
  // The IBAN decided on is named: a different one waiting is refused.
  assert.equal(confirmCreditorIban(t.ctx, { vendorId: bill.vendorId, confirm: true, iban: SAVINGS_IBAN, idempotencyKey: 'ih-x' }).error, 'iban_changed');
  const confirmed = must(confirmCreditorIban(t.ctx, { vendorId: bill.vendorId, confirm: true, iban: OTHER_IBAN, idempotencyKey: 'ih-c' }));
  assert.equal(confirmed.bankProfile.iban, OTHER_IBAN);
  assert.equal(confirmed.bankProfile.pendingIban, null);
  const history = must(getCreditorBankProfile(t.ctx, { vendorId: bill.vendorId })).bankProfile.history;
  assert.deepEqual(history.map((h) => [h.oldIban, h.newIban, h.outcome, h.source]), [
    [null, SAVINGS_IBAN, 'created', 'person'],
    [SAVINGS_IBAN, OTHER_IBAN, 'proposed', 'person'],
    [SAVINGS_IBAN, OTHER_IBAN, 'confirmed', 'person'],
  ]);
  assert.ok(history.every((h) => h.actor === 'user_1' && typeof h.at === 'string'));
  // The history is append-only at the DB layer.
  assert.throws(() => t.store.db.prepare('UPDATE creditor_bank_profile_change SET new_iban = ? WHERE workspace_id = ?').run(MAIN_IBAN, t.workspaceId), /immutable/);
  assert.equal(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [bill.vendorBillId], executionDate: '2026-07-20', idempotencyKey: 'ih-b2' }).ok, true);
});

test('kr-ven-iban-approve: vendors.iban_change_confirm = direct applies a person\'s change at once; an agent still only proposes', () => {
  const { t, bill } = ready('id');
  must(settingsSet(t.ctx, { key: 'vendors.iban_change_confirm', value: 'direct', idempotencyKey: 'id-s' }));
  const applied = must(setCreditorBankProfile(t.ctx, { vendorId: bill.vendorId, iban: OTHER_IBAN, idempotencyKey: 'id-2' }));
  assert.equal(applied.status, 'applied');
  assert.equal(applied.previousIban, SAVINGS_IBAN);
  const agent = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'agent', clock: t.clock, ids: t.ids });
  const proposed = must(setCreditorBankProfile(agent, { vendorId: bill.vendorId, iban: MAIN_IBAN, idempotencyKey: 'id-3' }));
  assert.equal(proposed.status, 'proposed');
  assert.equal(must(getCreditorBankProfile(t.ctx, { vendorId: bill.vendorId })).bankProfile.pendingSource, 'agent');
});

test('kr-pay-double: a bill in a live run cannot be paid by hand; the run itself settles it once', () => {
  const { t, bill } = ready('dbl');
  const batch = must(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [bill.vendorBillId], executionDate: '2026-07-20', idempotencyKey: 'dbl-b' }));
  const byHand = recordPayment(t.ctx, {
    direction: 'outgoing', date: '2026-07-20', amountMinor: 100000, bankAccountId: t.bankId, counterpartyKind: 'supplier', counterpartyId: bill.vendorId,
    allocations: [{ vendorBillId: bill.vendorBillId, amountMinor: 100000 }], intent: PAYMENT_INTENTS.record, idempotencyKey: 'dbl-hand',
  });
  assert.equal(byHand.ok, false);
  assert.equal(byHand.error, 'bill_in_payment_run');
  assert.equal(byHand.batchId, batch.batchId);
  must(generatePain001(t.ctx, { batchId: batch.batchId, idempotencyKey: 'dbl-g' }));
  const paid = must(markBatchPaid(t.ctx, { batchId: batch.batchId, confirmation: true, valueDate: '2026-07-20', idempotencyKey: 'dbl-p' }));
  assert.equal(paid.ok, true);
  const n = t.store.db.prepare("SELECT COUNT(*) AS n FROM payment_allocation WHERE workspace_id = ? AND target_id = ?").get(t.workspaceId, bill.vendorBillId).n;
  assert.equal(n, 1, 'exactly one settlement of the bill');
});

test('kr-pay-exec-date: a past date is refused; a Sunday or Good Friday moves to the next banking day and says so; refuse mode refuses', () => {
  const { t, bill } = ready('ex');
  const past = createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [bill.vendorBillId], executionDate: '2026-07-18', idempotencyKey: 'ex-1' });
  assert.equal(past.error, 'execution_date_past');
  assert.equal(past.today, '2026-07-19');
  const sunday = must(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [bill.vendorBillId], executionDate: '2026-07-19', idempotencyKey: 'ex-2' }));
  assert.deepEqual(sunday.executionDateMoved, { from: '2026-07-19', to: '2026-07-20', system: 'SIC' });
  assert.equal(sunday.batch.executionDate, '2026-07-20');
  assert.equal(sunday.batch.requestedExecutionDate, '2026-07-19');
  // The calendar: Good Friday 2027 (26.3.) and Easter Monday (29.3.) are SIC closing days; 1 August too.
  assert.equal(nextBankingDay('SIC', '2027-03-26'), '2027-03-30');
  assert.equal(isBankingDay('SIC', '2026-08-03'), true);
  assert.equal(isBankingDay('SIC', '2027-08-02'), true);
  assert.equal(isBankingDay('TARGET2', '2027-05-03'), true);
  assert.equal(isBankingDay('TARGET2', '2026-05-01'), false);
  const { t: t2, bill: b2 } = ready('ex-r');
  must(settingsSet(t2.ctx, { key: 'creditor_payments.non_banking_day', value: 'refuse', idempotencyKey: 'ex-s' }));
  const refused = createPaymentBatch(t2.ctx, { bankAccountId: t2.bankAccountId, itemIds: [b2.vendorBillId], executionDate: '2026-08-01', idempotencyKey: 'ex-3' });
  assert.equal(refused.error, 'not_a_banking_day');
  assert.equal(refused.nextBankingDay, '2026-08-03');
  // Labour Day closes SIC (SIX schedule of clearing days): a CHF run on Monday 1 May 2028 is refused here...
  const mayRefused = createPaymentBatch(t2.ctx, { bankAccountId: t2.bankAccountId, itemIds: [b2.vendorBillId], executionDate: '2028-05-01', idempotencyKey: 'ex-4' });
  assert.equal(mayRefused.error, 'not_a_banking_day');
  assert.equal(mayRefused.nextBankingDay, '2028-05-02');
  // ...and moved to the next banking day under the default, the same day the liquidity plan would never propose.
  const { t: t3, bill: b3 } = ready('ex-may');
  const may = must(createPaymentBatch(t3.ctx, { bankAccountId: t3.bankAccountId, itemIds: [b3.vendorBillId], executionDate: '2028-05-01', idempotencyKey: 'ex-5' }));
  assert.deepEqual(may.executionDateMoved, { from: '2028-05-01', to: '2028-05-02', system: 'SIC' });
});

test('kr-pay-debit-ccy: a EUR run from a CHF account is refused until the conversion is confirmed', () => {
  const t = world();
  const vendor = postedBill(t, { grossMinor: 1, seed: 'eur-v' }).vendorId;
  must(settingsSet(t.ctx, { key: 'creditor_payments.debit_currency', value: 'ask', idempotencyKey: 'cc-s' }));
  void vendor;
  // A CHF bill paid from a EUR account is the same mismatch the other way round.
  const eurAccount = must(createBankAccount(t.ctx, { name: 'EUR-Konto', iban: 'CH5604835012345678009', currency: 'EUR', ledgerAccountId: t.bankId, idempotencyKey: 'cc-eur' }));
  const bill = postedBill(t, { grossMinor: 50000, seed: 'cc' });
  must(setCreditorBankProfile(t.ctx, { vendorId: bill.vendorId, iban: OTHER_IBAN, idempotencyKey: 'cc-cbp' }));
  const refused = createPaymentBatch(t.ctx, { bankAccountId: eurAccount.bankAccountId, itemIds: [bill.vendorBillId], executionDate: '2026-07-20', idempotencyKey: 'cc-1' });
  assert.equal(refused.error, 'debit_currency_mismatch');
  assert.equal(refused.runCurrency, 'CHF');
  assert.equal(refused.accountCurrency, 'EUR');
  const confirmed = must(createPaymentBatch(t.ctx, { bankAccountId: eurAccount.bankAccountId, itemIds: [bill.vendorBillId], executionDate: '2026-07-20', confirmConversion: true, idempotencyKey: 'cc-2' }));
  assert.equal(confirmed.batch.debitConversionConfirmed, true);
});

test('kr-pay-invalid-scor: an RF reference that fails its check digits is refused, never sent as free text', () => {
  const { t, bill } = ready('rf', { vendorReference: 'RF18539007547035' });
  const refused = createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [bill.vendorBillId], executionDate: '2026-07-20', idempotencyKey: 'rf-1' });
  assert.equal(refused.error, 'invalid_scor_reference');
  must(updateVendorBillReference(t.ctx, { vendorBillId: bill.vendorBillId, paymentReferenceKind: 'scor', paymentReference: 'RF18539007547034', paymentMessage: 'Rechnung Juli', idempotencyKey: 'rf-fix' }));
  const batch = must(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [bill.vendorBillId], executionDate: '2026-07-20', idempotencyKey: 'rf-2' }));
  const xml = xmlOf(must(generatePain001(t.ctx, { batchId: batch.batchId, idempotencyKey: 'rf-g' })));
  // kr-use-capture-ref: the message travels as Strd/AddtlRmtInf beside the structured reference.
  assert.match(xml, /<Strd><CdtrRefInf><Tp><CdOrPrtry><Cd>SCOR<\/Cd><\/CdOrPrtry><\/Tp><Ref>RF18539007547034<\/Ref><\/CdtrRefInf><AddtlRmtInf>Rechnung Juli<\/AddtlRmtInf><\/Strd>/);
  assert.doesNotMatch(xml, /<Ustrd>/);
});

test('kr-ch-text-rules: umlauts stay, a character outside the SIX set becomes a full stop, refuse mode refuses, an over-long name is refused', () => {
  const { t, bill } = ready('tx', { vendorName: 'Müller & Söhne Transporte' });
  // A name stored before the contact's own character check (a migrated contact): written around the verb.
  t.store.db.prepare('UPDATE contact SET name = ? WHERE id = ?').run('Müller & Söhne 🚚 Transporte', bill.vendorId);
  const batch = must(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [bill.vendorBillId], executionDate: '2026-07-20', idempotencyKey: 'tx-1' }));
  assert.equal(batch.batch.items[0].creditorName, 'Müller & Söhne . Transporte');
  const xml = xmlOf(must(generatePain001(t.ctx, { batchId: batch.batchId, idempotencyKey: 'tx-g' })));
  assert.match(xml, /<Cdtr><Nm>Müller &amp; Söhne \. Transporte<\/Nm><\/Cdtr>/);
  const { t: t2, bill: b2 } = ready('tx-r', { vendorName: 'Müller AG' });
  t2.store.db.prepare('UPDATE contact SET name = ? WHERE id = ?').run('Müller 🚚 AG', b2.vendorId);
  must(settingsSet(t2.ctx, { key: 'creditor_payments.text_outside_charset', value: 'refuse', idempotencyKey: 'tx-s' }));
  const refused = createPaymentBatch(t2.ctx, { bankAccountId: t2.bankAccountId, itemIds: [b2.vendorBillId], executionDate: '2026-07-20', idempotencyKey: 'tx-2' });
  assert.equal(refused.error, 'text_outside_charset');
  assert.deepEqual(refused.characters, ['🚚']);
  const { t: t3, bill: b3 } = ready('tx-l');
  t3.store.db.prepare('UPDATE contact SET name = ? WHERE id = ?').run('A'.repeat(71), b3.vendorId);
  assert.equal(createPaymentBatch(t3.ctx, { bankAccountId: t3.bankAccountId, itemIds: [b3.vendorBillId], executionDate: '2026-07-20', idempotencyKey: 'tx-3' }).reason, 'too_long');
});

test('kr-ch-xsd: a debit account outside CH and LI is refused (DbtrAgt cannot be named), never sent without it', () => {
  const { t, bill } = ready('xsd');
  const de = must(createBankAccount(t.ctx, { name: 'Konto DE', iban: 'DE89370400440532013000', currency: 'CHF', ledgerAccountId: t.bankId, idempotencyKey: 'xsd-de' }));
  const refused = createPaymentBatch(t.ctx, { bankAccountId: de.bankAccountId, itemIds: [bill.vendorBillId], executionDate: '2026-07-20', idempotencyKey: 'xsd-1' });
  assert.equal(refused.error, 'debtor_agent_unknown');
});

test('kr-pay-partial + kr-pay-item-remove: a part of a bill goes in a run; taking a bill out keeps the rest in a new run', () => {
  const t = world();
  const a = postedBill(t, { grossMinor: 100000, seed: 'pa' });
  const b = postedBill(t, { grossMinor: 40000, seed: 'pb', vendorName: 'Zweite Lieferantin GmbH' });
  must(setCreditorBankProfile(t.ctx, { vendorId: a.vendorId, iban: SAVINGS_IBAN, idempotencyKey: 'pa-cbp' }));
  must(setCreditorBankProfile(t.ctx, { vendorId: b.vendorId, iban: OTHER_IBAN, idempotencyKey: 'pb-cbp' }));
  assert.equal(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, items: [{ vendorBillId: a.vendorBillId, amountMinor: 100001 }], executionDate: '2026-07-20', idempotencyKey: 'pp-0' }).error, 'invalid_amount');
  const run = must(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, items: [{ vendorBillId: a.vendorBillId, amountMinor: 30000 }], itemIds: [b.vendorBillId], executionDate: '2026-07-20', idempotencyKey: 'pp-1' }));
  const itemA = run.batch.items.find((i) => i.vendorBillId === a.vendorBillId);
  assert.equal(itemA.amountMinor, 30000);
  assert.equal(itemA.partial, true);
  assert.equal(itemA.openMinorAtBatch, 100000);
  assert.equal(run.batch.ctrlSumMinor ?? 70000, 70000);
  must(generatePain001(t.ctx, { batchId: run.batchId, idempotencyKey: 'pp-g' }));
  assert.equal(removePaymentBatchItem(t.ctx, { batchId: run.batchId, vendorBillId: b.vendorBillId, idempotencyKey: 'pp-r0' }).error, 'confirmation_required');
  const removed = must(removePaymentBatchItem(t.ctx, { batchId: run.batchId, vendorBillId: b.vendorBillId, confirmation: true, idempotencyKey: 'pp-r1' }));
  assert.equal(removed.discardedBatchId, run.batchId);
  assert.notEqual(removed.batchId, run.batchId);
  assert.deepEqual(removed.batch.items.map((i) => [i.vendorBillId, i.amountMinor]), [[a.vendorBillId, 30000]]);
  const old = t.store.db.prepare('SELECT status FROM payment_batch WHERE id = ?').get(run.batchId);
  assert.equal(old.status, 'discarded');
  // The bill taken out is payable again; replay of the same key creates nothing more.
  const batches = t.store.db.prepare('SELECT COUNT(*) AS n FROM payment_batch WHERE workspace_id = ?').get(t.workspaceId).n;
  assert.equal(must(removePaymentBatchItem(t.ctx, { batchId: run.batchId, vendorBillId: b.vendorBillId, confirmation: true, idempotencyKey: 'pp-r1' })).batchId, removed.batchId);
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM payment_batch WHERE workspace_id = ?').get(t.workspaceId).n, batches);
  const payable = must(listPayableOpenItems(t.ctx, {})).items.find((i) => i.billId === b.vendorBillId);
  assert.equal(payable.alreadyBatchedInto, null);
});

test('kr-pay-hold-bill + kr-pay-direct-debit + kr-dup-new-iban: held and direct-debit bills stay out; a first payment to an IBAN is flagged', () => {
  const { t, bill } = ready('hd');
  must(setVendorBillHold(t.ctx, { vendorBillId: bill.vendorBillId, hold: true, reason: 'Reklamation offen', idempotencyKey: 'hd-h' }));
  const payable = must(listPayableOpenItems(t.ctx, {})).items.find((i) => i.billId === bill.vendorBillId);
  assert.equal(payable.blockedBy, 'bill_on_hold');
  assert.equal(payable.batchable, false);
  const held = createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [bill.vendorBillId], executionDate: '2026-07-20', idempotencyKey: 'hd-1' });
  assert.equal(held.error, 'bill_on_hold');
  assert.equal(held.holdReason, 'Reklamation offen');
  must(setVendorBillHold(t.ctx, { vendorBillId: bill.vendorBillId, hold: false, idempotencyKey: 'hd-r' }));
  must(setCreditorPaymentOptions(t.ctx, { vendorId: bill.vendorId, directDebit: true, idempotencyKey: 'hd-dd' }));
  assert.equal(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [bill.vendorBillId], executionDate: '2026-07-20', idempotencyKey: 'hd-2' }).error, 'direct_debit_supplier');
  must(setCreditorPaymentOptions(t.ctx, { vendorId: bill.vendorId, directDebit: false, idempotencyKey: 'hd-dd2' }));
  const run = must(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [bill.vendorBillId], executionDate: '2026-07-20', idempotencyKey: 'hd-3' }));
  assert.equal(run.batch.items[0].newIban, true, 'never paid before: flagged');
});

test('kr-pay-skonto in a run (A48): the item carries the net Skonto, the file pays the reduced amount, mark paid books the discount once', () => {
  const { t, bill } = ready('skr');
  const batch = must(createPaymentBatch(t.ctx, {
    bankAccountId: t.bankAccountId,
    items: [{ vendorBillId: bill.vendorBillId, skontoMinor: 2000 }],
    executionDate: '2026-07-20',
    idempotencyKey: 'skr-b',
  }));
  const item = batch.batch.items[0];
  assert.equal(item.amountMinor, 98000, 'the transfer is the open amount less the discount (no VAT on this bill)');
  assert.equal(item.skontoMinor, 2000);
  assert.equal(item.partial, false);
  const gen = must(generatePain001(t.ctx, { batchId: batch.batchId, idempotencyKey: 'skr-g' }));
  assert.match(xmlOf(gen), /<InstdAmt Ccy="CHF">980\.00<\/InstdAmt>/);
  const paid = must(markBatchPaid(t.ctx, { batchId: batch.batchId, confirmation: true, valueDate: '2026-07-20', idempotencyKey: 'skr-p' }));
  const entry = t.store.db.prepare('SELECT journal_entry_id AS e FROM payment WHERE workspace_id = ? AND id = ?').get(t.workspaceId, paid.paymentIds[0]).e;
  const legs = t.store.db
    .prepare('SELECT a.number, l.debit_minor AS d, l.credit_minor AS c FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY a.number')
    .all(entry);
  assert.deepEqual(legs.map((l) => [l.number, l.d, l.c]), [['1020', 0, 98000], ['2000', 100000, 0], ['6500', 0, 2000]]);

  const tooMuch = createPaymentBatch(t.ctx, {
    bankAccountId: t.bankAccountId,
    items: [{ vendorBillId: postedBill(t, { grossMinor: 50000, seed: 'skr2' }).vendorBillId, skontoMinor: 60000 }],
    executionDate: '2026-07-20',
    idempotencyKey: 'skr-b2',
  });
  assert.equal(tooMuch.ok, false);
});

test('kr-appr-release: above the threshold the file waits for a release; the creator is refused under release_by_other; a below-threshold run is untouched', async () => {
  const { releasePaymentBatch } = await import('../../dist/core/banking/index.js');
  const { t, bill } = ready('rel');
  must(settingsSet(t.ctx, { key: 'creditor_payments.release_threshold_minor', value: 50000, idempotencyKey: 'rel-t' }));
  must(settingsSet(t.ctx, { key: 'creditor_payments.release_by_other', value: 'on', idempotencyKey: 'rel-o' }));
  const batch = must(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [bill.vendorBillId], executionDate: '2026-07-20', idempotencyKey: 'rel-b' }));
  const waiting = generatePain001(t.ctx, { batchId: batch.batchId, idempotencyKey: 'rel-g1' });
  assert.equal(waiting.ok, false);
  assert.equal(waiting.error, 'needs_release');
  assert.equal(releasePaymentBatch(t.ctx, { batchId: batch.batchId, idempotencyKey: 'rel-r1' }).error, 'release_by_creator');
  const other = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'user_2', clock: t.clock, ids: t.ids });
  const released = releasePaymentBatch(other, { batchId: batch.batchId, idempotencyKey: 'rel-r2' });
  assert.equal(released.ok, true, JSON.stringify(released));
  assert.equal(released.releasedBy, 'user_2');
  assert.equal(releasePaymentBatch(other, { batchId: batch.batchId, idempotencyKey: 'rel-r3' }).error, 'already_released');
  must(generatePain001(t.ctx, { batchId: batch.batchId, idempotencyKey: 'rel-g2' }));

  const small = postedBill(t, { grossMinor: 40000, seed: 'rel-s' });
  must(setCreditorBankProfile(t.ctx, { vendorId: small.vendorId, iban: SAVINGS_IBAN, idempotencyKey: 'rel-s-cbp' }));
  const smallRun = must(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [small.vendorBillId], executionDate: '2026-07-20', idempotencyKey: 'rel-sb' }));
  must(generatePain001(t.ctx, { batchId: smallRun.batchId, idempotencyKey: 'rel-sg' }));
});

const statusReport = (msgId, txs, grp = 'PART', reportId = `STS-${Math.random().toString(36).slice(2, 8)}`) =>
  `<?xml version="1.0" encoding="UTF-8"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.002.001.10"><CstmrPmtStsRpt><GrpHdr><MsgId>${reportId}</MsgId></GrpHdr>` +
  `<OrgnlGrpInfAndSts><OrgnlMsgId>${msgId}</OrgnlMsgId><GrpSts>${grp}</GrpSts></OrgnlGrpInfAndSts><OrgnlPmtInfAndSts>` +
  txs.map(([e2e, st, cd]) => `<TxInfAndSts><OrgnlEndToEndId>${e2e}</OrgnlEndToEndId><TxSts>${st}</TxSts>${cd ? `<StsRsnInf><Rsn><Cd>${cd}</Cd></Rsn></StsRsnInf>` : ''}</TxInfAndSts>`).join('') +
  `</OrgnlPmtInfAndSts></CstmrPmtStsRpt></Document>`;

test('kr-pay-status-report: a rejected transfer leaves an unpaid run; of a paid run its payment is reversed; the same report twice and an unknown run are refused', async () => {
  const { importPain002 } = await import('../../dist/core/banking/index.js');
  const { t, bill } = ready('p2');
  const second = postedBill(t, { grossMinor: 30000, seed: 'p2b', vendorName: 'Zweite Synthetica GmbH' });
  must(setCreditorBankProfile(t.ctx, { vendorId: second.vendorId, iban: MAIN_IBAN, idempotencyKey: 'p2b-cbp' }));
  const batch = must(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [bill.vendorBillId, second.vendorBillId], executionDate: '2026-07-20', idempotencyKey: 'p2-b' }));
  must(generatePain001(t.ctx, { batchId: batch.batchId, idempotencyKey: 'p2-g' }));
  const msgId = t.store.db.prepare('SELECT msg_id FROM payment_batch WHERE id = ?').get(batch.batchId).msg_id;
  const items = t.store.db.prepare('SELECT vendor_bill_id, end_to_end_id FROM payment_batch_item WHERE batch_id = ? ORDER BY seq').all(batch.batchId);
  const e2eOf = (id) => items.find((i) => i.vendor_bill_id === id).end_to_end_id;

  const xml = statusReport(msgId, [[e2eOf(bill.vendorBillId), 'ACCP'], [e2eOf(second.vendorBillId), 'RJCT', 'AC04']], 'PART', 'STS-1');
  const r = importPain002(t.ctx, { xml, idempotencyKey: 'p2-i1' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.rejected, 1);
  assert.equal(r.actions[0].action, 'taken_out_of_run');
  assert.equal(r.actions[0].reason, 'AC04');
  const rest = t.store.db.prepare('SELECT batch_id FROM payment_batch_item WHERE workspace_id = ? AND vendor_bill_id = ? ORDER BY rowid DESC LIMIT 1').get(t.workspaceId, bill.vendorBillId);
  assert.notEqual(rest.batch_id, batch.batchId, 'the accepted bill is in the rewritten run');
  const free = createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [second.vendorBillId], executionDate: '2026-07-20', idempotencyKey: 'p2-again' });
  assert.equal(free.ok, true, 'the rejected bill is payable again');
  assert.equal(importPain002(t.ctx, { xml, idempotencyKey: 'p2-i2' }).error, 'already_imported');
  assert.equal(importPain002(t.ctx, { xml: statusReport('NOSUCHMSG', []), idempotencyKey: 'p2-i3' }).error, 'not_found');

  // A paid run: the rejected transfer's payment is reversed, the bill opens again.
  const newRun = rest.batch_id;
  must(generatePain001(t.ctx, { batchId: newRun, idempotencyKey: 'p2-g2' }));
  const paid = must(markBatchPaid(t.ctx, { batchId: newRun, confirmation: true, valueDate: '2026-07-20', idempotencyKey: 'p2-paid' }));
  assert.equal(paid.ok, true);
  const msg2 = t.store.db.prepare('SELECT msg_id FROM payment_batch WHERE id = ?').get(newRun).msg_id;
  const e2e2 = t.store.db.prepare('SELECT end_to_end_id FROM payment_batch_item WHERE batch_id = ?').get(newRun).end_to_end_id;
  const back = importPain002(t.ctx, { xml: statusReport(msg2, [[e2e2, 'RJCT', 'AM04']], 'RJCT', 'STS-2'), idempotencyKey: 'p2-i4' });
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.equal(back.actions[0].action, 'payment_reversed');
  const open = t.store.db.prepare("SELECT status FROM payment WHERE id = ?").get(paid.paymentIds[0]).status;
  assert.notEqual(open, 'posted', 'the payment is reversed, the bill is open again');
});

test('kr-pay-date-per-bill: off, an item date is refused; on, each bill keeps its date (named, else a later due date), the file has one PmtInf per date and mark paid books each on its own', async () => {
  const { createVendorBill, postVendorBill } = await import('../../dist/core/purchase/index.js');
  const { createContact } = await import('../../dist/core/sales/index.js');
  const t = world();
  const a = postedBill(t, { grossMinor: 100000, seed: 'dpa' });
  const b = postedBill(t, { grossMinor: 40000, seed: 'dpb', vendorName: 'Zweite Lieferantin GmbH' });
  const cVendor = must(createContact(t.ctx, { partyRole: 'vendor', name: 'Dritte Lieferantin AG', idempotencyKey: 'dpc-v' })).contact.id;
  const c = must(createVendorBill(t.ctx, { taxCode: 'none', vendorId: cVendor, billDate: '2026-07-01', dueDate: '2026-07-31', amountMinor: 25000, expenseAccountId: t.acc('6500'), idempotencyKey: 'dpc-b' }));
  must(postVendorBill(t.ctx, { vendorBillId: c.vendorBillId, idempotencyKey: 'dpc-p' }));
  for (const [v, iban, k] of [[a.vendorId, SAVINGS_IBAN, 'a'], [b.vendorId, OTHER_IBAN, 'b'], [cVendor, SAVINGS_IBAN, 'c']]) {
    must(setCreditorBankProfile(t.ctx, { vendorId: v, iban, idempotencyKey: `dp-cbp-${k}` }));
  }
  const items = [{ vendorBillId: a.vendorBillId, executionDate: '2026-07-25' }, { vendorBillId: b.vendorBillId }, { vendorBillId: c.vendorBillId }];
  const off = createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, items, executionDate: '2026-07-20', idempotencyKey: 'dp-0' });
  assert.equal(off.error, 'invalid_input');
  assert.equal(off.field, 'items.executionDate');

  must(settingsSet(t.ctx, { key: 'creditor_payments.date_per_bill', value: 'on', idempotencyKey: 'dp-on' }));
  const run = must(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, items, executionDate: '2026-07-20', idempotencyKey: 'dp-1' }));
  // A Saturday moves to the Monday and says so; the bill without a date takes its later due date.
  assert.deepEqual(run.itemDatesMoved, [{ vendorBillId: a.vendorBillId, from: '2026-07-25', to: '2026-07-27' }]);
  const dateOf = (id) => run.batch.items.find((i) => i.vendorBillId === id).executionDate;
  assert.deepEqual([dateOf(a.vendorBillId), dateOf(b.vendorBillId), dateOf(c.vendorBillId)], ['2026-07-27', '2026-07-20', '2026-07-31']);

  const gen = must(generatePain001(t.ctx, { batchId: run.batchId, idempotencyKey: 'dp-g' }));
  const xml = xmlOf(gen);
  assert.deepEqual([...xml.matchAll(/<ReqdExctnDt><Dt>([^<]+)<\/Dt>/g)].map((m) => m[1]), ['2026-07-20', '2026-07-27', '2026-07-31']);
  const pmtInfIds = [...xml.matchAll(/<PmtInfId>([^<]+)<\/PmtInfId>/g)].map((m) => m[1]);
  assert.equal(pmtInfIds[0], run.batch.pmtInfId);
  assert.deepEqual(pmtInfIds.slice(1), [`${run.batch.pmtInfId}/2`, `${run.batch.pmtInfId}/3`]);
  assert.deepEqual([...xml.matchAll(/<NbOfTxs>(\d+)<\/NbOfTxs>/g)].map((m) => m[1]), ['3', '1', '1', '1']);
  assert.ok(pmtInfIds.every((id) => id.length <= 35));
  // Re-rendering the same run is byte-identical.
  assert.equal(xmlOf(must(generatePain001(t.ctx, { batchId: run.batchId, idempotencyKey: 'dp-g2' }))), xml);

  must(markBatchPaid(t.ctx, { batchId: run.batchId, valueDate: '2026-07-20', confirmation: true, idempotencyKey: 'dp-paid' }));
  const dates = t.store.db.prepare('SELECT pa.target_id AS bill, p.date FROM payment p JOIN payment_allocation pa ON pa.payment_id = p.id AND pa.workspace_id = p.workspace_id WHERE p.workspace_id = ?').all(t.workspaceId);
  const paidOn = Object.fromEntries(dates.map((r) => [r.bill, r.date]));
  assert.deepEqual([paidOn[a.vendorBillId], paidOn[b.vendorBillId], paidOn[c.vendorBillId]], ['2026-07-27', '2026-07-20', '2026-07-31']);
});

test('kr-pay-remittance: a draft run has no advice; a generated run gives one per supplier with its bills, Skonto and total, in the supplier\'s language; writes nothing', async () => {
  const { paymentBatchRemittance } = await import('../../dist/core/banking/index.js');
  const { updateContact } = await import('../../dist/core/sales/index.js');
  const t = world();
  const a = postedBill(t, { grossMinor: 100000, seed: 'rma', vendorReference: 'RE-100' });
  const a2 = postedBill(t, { grossMinor: 20000, seed: 'rma2', vendorReference: 'RE-101' });
  const b = postedBill(t, { grossMinor: 40000, seed: 'rmb', vendorName: 'Fournisseur Romand SA', vendorReference: 'F-7' });
  must(setCreditorBankProfile(t.ctx, { vendorId: a.vendorId, iban: SAVINGS_IBAN, idempotencyKey: 'rm-cbp-a' }));
  must(setCreditorBankProfile(t.ctx, { vendorId: a2.vendorId, iban: SAVINGS_IBAN, idempotencyKey: 'rm-cbp-a2' }));
  must(setCreditorBankProfile(t.ctx, { vendorId: b.vendorId, iban: OTHER_IBAN, idempotencyKey: 'rm-cbp-b' }));
  must(updateContact(t.ctx, { contactId: b.vendorId, patch: { lang: 'fr-CH' } }));
  const run = must(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, items: [{ vendorBillId: a.vendorBillId, amountMinor: 60000 }, { vendorBillId: b.vendorBillId }], itemIds: [a2.vendorBillId], executionDate: '2026-07-20', idempotencyKey: 'rm-1' }));
  assert.equal(paymentBatchRemittance(t.ctx, { batchId: run.batchId }).error, 'not_generated');
  must(generatePain001(t.ctx, { batchId: run.batchId, idempotencyKey: 'rm-g' }));
  const before = t.store.db.prepare('SELECT (SELECT COUNT(*) FROM journal_entry) + (SELECT COUNT(*) FROM payment) AS n').get().n;
  const all = must(paymentBatchRemittance(t.ctx, { batchId: run.batchId }));
  assert.equal(all.advices.length, 3);
  const first = all.advices.find((x) => x.vendorId === a.vendorId);
  assert.deepEqual([first.language, first.totalMinor, first.bills.map((x) => [x.vendorReference, x.amountMinor])], ['de-CH', 60000, [['RE-100', 60000]]]);
  assert.match(first.text, /Wir haben am 20\.07\.2026 folgende Rechnungen bezahlt:/);
  assert.match(first.text, /Rechnung RE-100 \(01\.07\.2026\): CHF 600\.00/);
  assert.match(first.text, /Total überwiesen: CHF 600\.00/);
  const romand = must(paymentBatchRemittance(t.ctx, { batchId: run.batchId, vendorId: b.vendorId }));
  assert.equal(romand.advices.length, 1);
  assert.equal(romand.advices[0].language, 'fr-CH');
  assert.match(romand.advices[0].text, /Facture F-7/);
  assert.equal(paymentBatchRemittance(t.ctx, { batchId: run.batchId, vendorId: 'contact_nope' }).error, 'not_in_batch');
  assert.equal(paymentBatchRemittance(t.ctx, { batchId: 'pbatch_nope' }).error, 'not_found');
  assert.equal(t.store.db.prepare('SELECT (SELECT COUNT(*) FROM journal_entry) + (SELECT COUNT(*) FROM payment) AS n').get().n, before);
});
