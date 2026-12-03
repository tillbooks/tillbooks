// K1 critic 23.11.2026 (probe P6): an erasure refuses while the book still holds money of the person or
// owes them money: an unapplied payment over the identity, either direction, any currency.
//
// SYNTHETIC BY CONSTRUCTION: every name and amount is invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { world, must, importLines } from '../banking/bank-inbox-support.mjs';
import { bookBankLine } from '../../dist/core/banking/index.js';
import { createAccount } from '../../dist/core/accounts/index.js';
import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { createContact, anonymiseContact, mergeContacts } from '../../dist/core/sales/index.js';

test('P6: an open Guthaben (incoming, unapplied) refuses the erasure with open_guthaben', () => {
  const t = world();
  const nameBefore = t.store.db.prepare('SELECT name FROM contact WHERE id = ?').get(t.customerId).name;
  const pay = must(
    recordPayment(t.ctx, { direction: 'incoming', date: '2026-09-20', amountMinor: 50000, bankAccountId: t.bankId, counterpartyId: t.customerId, intent: PAYMENT_INTENTS.record, idempotencyKey: 'p6' }),
    'recordPayment',
  );
  const an = anonymiseContact(t.ctx, { contactId: t.customerId, idempotencyKey: 'an' });
  assert.equal(an.ok, false, JSON.stringify(an));
  assert.equal(an.error, 'open_guthaben');
  assert.equal(an.payments.length, 1);
  assert.equal(an.payments[0].openMinor, 50000);
  assert.equal(an.payments[0].direction, 'incoming');
  assert.ok(pay.ok);
  const row = t.store.db.prepare('SELECT name FROM contact WHERE id = ?').get(t.customerId);
  assert.equal(row.name, nameBefore, 'the refused erasure wrote nothing');
});

test('P6: the Guthaben held on a merged-away duplicate refuses the survivor\'s erasure too', () => {
  const t = world();
  const dup = must(createContact(t.ctx, { partyRole: 'customer', name: 'Doppel Kunde AG' }), 'dup').contact.id;
  must(
    recordPayment(t.ctx, { direction: 'incoming', date: '2026-09-20', amountMinor: 12000, bankAccountId: t.bankId, counterpartyId: dup, intent: PAYMENT_INTENTS.record, idempotencyKey: 'p6b' }),
    'recordPayment',
  );
  must(mergeContacts(t.ctx, { sourceId: dup, targetId: t.customerId, idempotencyKey: 'm' }), 'merge');
  const an = anonymiseContact(t.ctx, { contactId: t.customerId, idempotencyKey: 'an' });
  assert.equal(an.ok, false, JSON.stringify(an));
  assert.equal(an.error, 'open_guthaben');
});

test('P6: an unapplied outgoing payment (an advance paid to a supplier) refuses too', () => {
  const t = world();
  const sup = must(createContact(t.ctx, { partyRole: 'vendor', name: 'Vorschuss Lieferant GmbH' }), 'sup').contact.id;
  must(
    recordPayment(t.ctx, { direction: 'outgoing', date: '2026-09-20', amountMinor: 30000, bankAccountId: t.bankId, counterpartyId: sup, intent: PAYMENT_INTENTS.record, idempotencyKey: 'p6c' }),
    'recordPayment',
  );
  const an = anonymiseContact(t.ctx, { contactId: sup, idempotencyKey: 'an' });
  assert.equal(an.ok, false, JSON.stringify(an));
  assert.equal(an.error, 'open_guthaben');
  assert.equal(an.payments[0].direction, 'outgoing');
});

test('P6: no unapplied payment, the erasure runs', () => {
  const t = world();
  const an = anonymiseContact(t.ctx, { contactId: t.customerId, idempotencyKey: 'an' });
  assert.equal(an.ok, true, JSON.stringify(an));
});

// --- K1 critic r2 (probe G1): a bank line booked as an Anzahlung writes no payment ----------------------

function anzahlungWorld() {
  const t = world();
  must(createAccount(t.ctx, { number: '2030', name: 'Erhaltene Anzahlungen', type: 'liability', idempotencyKey: 'acc-2030' }), '2030');
  const { lines } = importLines(t, { statementId: 'g1a', entries: [{ ref: 'IN', amountMinor: 50000, cd: 'CRDT', name: 'Muster AG', ustrd: 'Anzahlung' }] });
  const b = must(bookBankLine(t.ctx, { bankTxnId: lines.IN, target: { kind: 'contact', contactId: t.customerId, mode: 'anzahlung' }, idempotencyKey: 'b1' }), 'book anzahlung');
  return { t, b };
}

test('G1: a bank-line Anzahlung (mode anzahlung, no payment) refuses the erasure with open_anzahlung', () => {
  const { t } = anzahlungWorld();
  const an = anonymiseContact(t.ctx, { contactId: t.customerId, idempotencyKey: 'an' });
  assert.equal(an.ok, false, JSON.stringify(an));
  assert.equal(an.error, 'open_anzahlung');
  assert.equal(an.bankLines.length, 1);
  assert.equal(an.overrideWith, 'overrideReason');
  const blank = anonymiseContact(t.ctx, { contactId: t.customerId, idempotencyKey: 'an', overrideReason: '  ' });
  assert.equal(blank.error, 'open_anzahlung', 'a blank reason is no reason');
});

test('G1: after a manual reclassification the person passes overrideReason and the erasure runs, audited', () => {
  const { t } = anzahlungWorld();
  const events = [];
  const ctx = { ...t.ctx, audit: { record: (e) => events.push(e) } };
  const an = must(anonymiseContact(ctx, { contactId: t.customerId, idempotencyKey: 'an', overrideReason: 'Anzahlung am 30.09. von Hand auf 3200 umgebucht' }), 'override');
  assert.equal(an.anzahlungOverride.linkIds.length, 1);
  assert.equal(an.anzahlungOverride.reason, 'Anzahlung am 30.09. von Hand auf 3200 umgebucht');
  assert.equal(events.filter((e) => e.action === 'anonymise_anzahlung_override').length, 1, 'one audit event per bank line');
});
