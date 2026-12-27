// @ts-nocheck
// D243 R04, Rückgabe und Storno, and the receipt verbs: refunds at the sale's rate, the cap across partial
// refunds, unlinked refunds with a reason, the same-day void as an owned reversal pair, the day's voids, reprint
// as KOPIE, the fiscal seam, the e-mail seam and the payment Quittung. SYNTHETIC DATA ONLY.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { fixedClock } from '../../dist/core/clock.js';
import { posWorld } from './pos-support.mjs';
import { recordingRelay } from '../api/support.mjs';

function sale(t, key, extra = {}) {
  const r = t.c('pos_sale_post', {
    lines: [
      { description: 'Schneidebrett Eiche', quantity: 3, unitPriceMinor: 4500 },
      { description: 'Bienenhonig 500 g', unitPriceMinor: 1290, taxCode: 'UST26' },
    ],
    tenders: [{ tender: 'cash', amountMinor: 14790 }],
    idempotencyKey: key,
    ...extra,
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
}

test('ka-ret-refund and ka-ret-cap: a partial return reduces revenue and VAT at the sale rate; never more back than sold', () => {
  const t = posWorld();
  const s = sale(t, 'rs-1');
  const board = s.sale.lines[0];
  const first = t.c('pos_refund_post', { saleId: s.sale.saleId, lines: [{ saleLineId: board.lineId, quantity: 1 }], idempotencyKey: 'rf-1' });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.sale.kind, 'refund');
  assert.equal(first.sale.totalMinor, 4500);
  assert.equal(first.sale.receiptLabel, '0002', 'the refund numbers in the same series');
  const lines = t.linesOf(first.sale.entryId);
  assert.equal(lines.find((l) => l.number === '1000').credit, 4500, 'cash paid back');
  assert.equal(lines.find((l) => l.number === '2200').debit, 337, 'VAT reduced: round(4500 * 810 / 10810)');
  assert.equal(lines.find((l) => l.number === '3200').debit, 4163);
  assert.match(first.receipt.text, /Rückgabe Nr\. 0002/);
  assert.match(first.receipt.text, /Bezug: Verkauf Nr\. 0001/);
  // The sale itself is untouched and now shows what is still refundable.
  const read = t.c('pos_sale_get', { saleId: s.sale.saleId });
  assert.equal(read.sale.entryId, s.sale.entryId);
  assert.equal(read.sale.lines[0].refundableQuantityMilli, 2000);
  assert.deepEqual(read.refundIds, [first.sale.saleId]);
  // The cap: 2 left, 3 asked.
  const over = t.c('pos_refund_post', { saleId: s.sale.saleId, lines: [{ saleLineId: board.lineId, quantity: 3 }], idempotencyKey: 'rf-2' });
  assert.equal(over.error, 'refund_exceeds_sale');
  // The rest in full (lines omitted): the pieces sum exactly to the sale.
  const rest = t.c('pos_refund_post', { saleId: s.sale.saleId, idempotencyKey: 'rf-3' });
  assert.equal(rest.ok, true, JSON.stringify(rest));
  assert.equal(first.sale.totalMinor + rest.sale.totalMinor, s.sale.totalMinor);
  assert.equal(t.c('pos_refund_post', { saleId: s.sale.saleId, idempotencyKey: 'rf-4' }).error, 'refund_exceeds_sale');
  // Idempotent replay.
  const n = t.count('pos_sale');
  assert.deepEqual(t.c('pos_refund_post', { saleId: s.sale.saleId, lines: [{ saleLineId: board.lineId, quantity: 1 }], idempotencyKey: 'rf-1' }), first);
  assert.equal(t.count('pos_sale'), n);
});

test('a refund paid back by card credits the card account; tenders must equal the refund', () => {
  const t = posWorld();
  const s = sale(t, 'rc-1');
  const honey = s.sale.lines[1];
  assert.equal(t.c('pos_refund_post', { saleId: s.sale.saleId, lines: [{ saleLineId: honey.lineId, quantity: 1 }], tenders: [{ tender: 'card', amountMinor: 1000 }], idempotencyKey: 'rc-2' }).error, 'tenders_not_total');
  const r = t.c('pos_refund_post', { saleId: s.sale.saleId, lines: [{ saleLineId: honey.lineId, quantity: 1 }], tenders: [{ tender: 'card', amountMinor: 1290 }], idempotencyKey: 'rc-3' });
  assert.equal(r.ok, true, JSON.stringify(r));
  const lines = t.linesOf(r.sale.entryId);
  assert.equal(lines.find((l) => l.number === '1045').credit, 1290);
  assert.equal(lines.find((l) => l.number === '2200').debit, 33, 'at 2.6 %: round(1290 * 260 / 10260)');
});

test('ka-ret-unlinked: a refund without a sale needs a reason; pos.refund_needs_original=refuse refuses it', () => {
  const t = posWorld();
  const lines = [{ description: 'Depot Harasse zurück', amountMinor: 500, taxCode: 'UST81' }];
  assert.equal(t.c('pos_refund_post', { lines, idempotencyKey: 'ru-1' }).error, 'reason_required');
  const r = t.c('pos_refund_post', { lines, reason: 'Depot für zwei Harassen zurückgegeben', idempotencyKey: 'ru-2' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.warnings, ['refund_without_sale']);
  assert.equal(r.sale.reason, 'Depot für zwei Harassen zurückgegeben');
  t.set('pos.refund_needs_original', 'refuse');
  assert.equal(t.c('pos_refund_post', { lines, reason: 'noch eins', idempotencyKey: 'ru-3' }).error, 'refund_needs_original');
});

test('ka-ret-void: a same-day void is an owned reversal pair; the raw reverse_entry is refused; the day lists it', () => {
  const t = posWorld();
  const s = sale(t, 'rv-1');
  assert.equal(t.c('pos_sale_void', { saleId: s.sale.saleId, idempotencyKey: 'rv-2' }).error, 'invalid_input');
  const raw = t.c('reverse_entry', { entryId: s.sale.entryId, idempotencyKey: 'raw-1' });
  assert.equal(raw.error, 'owned_by');
  assert.equal(raw.verb, 'pos_sale_void');
  const v = t.c('pos_sale_void', { saleId: s.sale.saleId, reason: 'falsch getippt', idempotencyKey: 'rv-3' });
  assert.equal(v.ok, true, JSON.stringify(v));
  assert.equal(v.sale.kind, 'void');
  assert.equal(v.sale.voidOfSaleId, s.sale.saleId);
  const reversal = t.deps.store.db.prepare('SELECT reverses_entry_id, source FROM journal_entry WHERE id = ?').get(v.sale.entryId);
  assert.equal(reversal.reverses_entry_id, s.sale.entryId);
  const voids = t.c('pos_day_voids', {});
  assert.equal(voids.voids.length, 1);
  assert.equal(voids.voids[0].saleId, s.sale.saleId);
  assert.equal(voids.voids[0].reason, 'falsch getippt');
  assert.equal(t.c('pos_sale_get', { saleId: s.sale.saleId }).sale.voidedBySaleId, v.sale.saleId);
  assert.equal(t.c('pos_sale_void', { saleId: s.sale.saleId, reason: 'nochmals', idempotencyKey: 'rv-4' }).error, 'already_voided');
  assert.equal(t.c('pos_refund_post', { saleId: s.sale.saleId, idempotencyKey: 'rv-5' }).error, 'sale_voided');
  const list = t.c('pos_sales_list', {});
  assert.deepEqual(list.sales.map((x) => x.kind), ['sale', 'void']);
  assert.equal(list.totals.netMinor, 0);
});

test('ka-ret-void: a sale of another day or with a refund is not voided', () => {
  const t = posWorld();
  const old = sale(t, 'rd-1', { date: '2026-07-15' });
  assert.equal(t.c('pos_sale_void', { saleId: old.sale.saleId, reason: 'gestern', idempotencyKey: 'rd-2' }).error, 'void_not_same_day');
  const s = sale(t, 'rd-3');
  assert.equal(t.c('pos_refund_post', { saleId: s.sale.saleId, lines: [{ saleLineId: s.sale.lines[1].lineId, quantity: 1 }], idempotencyKey: 'rd-4' }).ok, true);
  assert.equal(t.c('pos_sale_void', { saleId: s.sale.saleId, reason: 'x', idempotencyKey: 'rd-5' }).error, 'sale_has_refunds');
  // The clock moves on: the same day is the sale's day.
  const later = { ...t.h, clock: fixedClock('2026-07-17T09:00:00.000Z') };
  const r = getAction('pos_sale_void').run(later, { workspaceId: t.workspaceId, saleId: s.sale.saleId, reason: 'x', idempotencyKey: 'rd-6' });
  assert.equal(r.ok, false);
});

test('ka-rcpt-copy, ka-law-fiscal, ka-rcpt-roll: a reprint is marked KOPIE; a fiscal signature is stored once', () => {
  const t = posWorld();
  const s = sale(t, 'rp-1');
  const copy = t.c('pos_receipt_reprint', { saleId: s.sale.saleId, idempotencyKey: 'rp-2' });
  assert.equal(copy.ok, true, JSON.stringify(copy));
  assert.equal(copy.copyNo, 1);
  assert.match(copy.receipt.text, /^\*\*\* KOPIE 1 \*\*\*/);
  assert.ok(copy.receipt.text.includes(s.receipt.text), 'the copy carries the frozen original');
  assert.equal(t.c('pos_receipt_reprint', { saleId: s.sale.saleId, idempotencyKey: 'rp-3' }).copyNo, 2);
  assert.equal(t.c('pos_sale_get', { saleId: s.sale.saleId }).sale.fiscalSignature, null);
  const f = t.c('pos_fiscal_sign', { saleId: s.sale.saleId, fiscalReceiptId: 'TSE-0001', signature: 'c2lnbmF0dXI=', idempotencyKey: 'rp-4' });
  assert.equal(f.ok, true, JSON.stringify(f));
  assert.equal(t.c('pos_fiscal_sign', { saleId: s.sale.saleId, fiscalReceiptId: 'TSE-0002', signature: 'eA==', idempotencyKey: 'rp-5' }).error, 'already_signed');
  const read = t.c('pos_sale_get', { saleId: s.sale.saleId });
  assert.equal(read.sale.fiscalReceiptId, 'TSE-0001');
  const roll = t.c('pos_day_receipts', {});
  assert.equal(roll.receipts.length, 1);
  assert.equal(roll.receipts[0].text, s.receipt.text, 'the roll keeps the receipt as issued');
});

test('ka-rcpt-email: off by default; without a relay needs_email_transport; with one it sends and logs', () => {
  const t = posWorld();
  const s = sale(t, 're-1');
  assert.equal(t.c('pos_receipt_email', { saleId: s.sale.saleId, email: 'kundin@beispiel.example', idempotencyKey: 're-2' }).error, 'setting_off');
  t.set('pos.receipt_email', 'on');
  assert.equal(t.c('pos_receipt_email', { saleId: s.sale.saleId, email: 'kundin@beispiel.example', idempotencyKey: 're-3' }).error, 'needs_email_transport');
  const relay = recordingRelay();
  const withRelay = { ...t.h, emailRelay: relay };
  const r = getAction('pos_receipt_email').run(withRelay, { workspaceId: t.workspaceId, saleId: s.sale.saleId, email: 'kundin@beispiel.example', idempotencyKey: 're-4' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.transmitted, true);
  assert.equal(relay.sent.length, 1);
  assert.match(relay.sent[0].subject, /Quittung 0001/);
  assert.match(relay.sent[0].body, /^Guten Tag\n\nIm Anhang finden Sie: Quittung 0001\./);
  assert.equal(t.count('pos_receipt_email'), 2);
});

test('ka-rcpt-payment: a Quittung for a cash payment, frozen once; a bank payment has none', () => {
  const t = posWorld(undefined, { enable: false });
  const contact = t.c('create_contact', { name: 'Anna Beispiel', partyRole: 'customer', idempotencyKey: 'pc-1' });
  const contactId = contact.contact?.id ?? contact.contactId;
  const doc = t.c('create_document', { type: 'invoice', contactId, lines: [{ description: 'Drechselkurs', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: 'pc-doc' });
  assert.equal(doc.ok, true, JSON.stringify(doc));
  const documentId = doc.document.id;
  const issued = t.c('issue_invoice', { invoiceId: documentId, idempotencyKey: 'pc-issue' });
  assert.equal(issued.ok, true, JSON.stringify(issued));
  const pay = t.c('record_payment', { direction: 'incoming', date: '2026-07-16', amountMinor: 10810, bankAccountId: t.accId('1000'), allocations: [{ documentId, amountMinor: 10810 }], intent: 'post_payment', idempotencyKey: 'pc-2' });
  assert.equal(pay.ok, true, JSON.stringify(pay));
  const paymentId = pay.paymentId ?? pay.payment?.id;
  const r = t.c('pos_payment_receipt', { paymentId, idempotencyKey: 'pc-3' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.issued, true);
  assert.match(r.receipt.text, /Bar erhalten CHF 108\.10/);
  assert.match(r.receipt.text, /Von Anna Beispiel/);
  const again = t.c('pos_payment_receipt', { paymentId, idempotencyKey: 'pc-4' });
  assert.equal(again.issued, false);
  assert.equal(again.receiptId, r.receiptId);
  assert.match(r.receipt.text, new RegExp(`Für ${issued.document?.number ?? t.deps.store.db.prepare('SELECT number FROM document WHERE id = ?').get(documentId).number}`));
  assert.equal(t.c('pos_payment_receipt', { paymentId: 'pay-nope', idempotencyKey: 'pc-6' }).error, 'not_found');
});

test('training refunds and voids are never posted', () => {
  const t = posWorld();
  t.set('pos.training_mode', 'on');
  const s = sale(t, 'tt-1');
  const entries = t.count('journal_entry');
  const r = t.c('pos_refund_post', { saleId: s.sale.saleId, lines: [{ saleLineId: s.sale.lines[1].lineId, quantity: 1 }], idempotencyKey: 'tt-2' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.sale.training, true);
  assert.equal(r.sale.receiptLabel, 'ÜBUNG 0002');
  assert.equal(t.count('journal_entry'), entries);
  assert.equal(t.c('pos_day_voids', {}).voids.length, 0);
});

test('ka-rcpt-email: one key never mails a receipt twice, whatever breaks after the mail left', () => {
  const t = posWorld();
  const s = sale(t, 'rb-1');
  t.set('pos.receipt_email', 'on');
  const mails = [];
  let clock = t.h.clock;
  const send = (relay, idempotencyKey) => getAction('pos_receipt_email').run({ ...t.h, clock, emailRelay: { send: relay } }, { workspaceId: t.workspaceId, saleId: s.sale.saleId, email: 'kundin@beispiel.example', idempotencyKey });
  const good = (m) => { mails.push(m); return { ok: true }; };

  // Nobody knows whether it left: the key is closed, a new key is a new decision of a person.
  assert.equal(send((m) => { mails.push(m); throw new Error('Verbindung weg'); }, 'rb-unknown').ok, false);
  const again = send(good, 'rb-unknown');
  assert.equal(again.error, 'send_outcome_unknown');
  assert.equal(again.transmitted, null);
  assert.equal(send(good, 'rb-other').error, 'send_running', 'another key does not go round it');
  assert.equal(mails.length, 1);
  const later = new Date(Date.parse(clock.now()) + 11 * 60_000).toISOString();
  clock = { now: () => later };

  // It left, and the record of it failed: the same key writes the record and mails nothing.
  t.deps.store.db.exec("CREATE TRIGGER rb_break BEFORE INSERT ON pos_receipt_email BEGIN SELECT RAISE(ABORT, 'kein Platz'); END");
  assert.equal(send(good, 'rb-left').ok, false);
  t.deps.store.db.exec('DROP TRIGGER rb_break');
  assert.equal(mails.length, 2);
  const landed = send(good, 'rb-left');
  assert.equal(landed.transmitted, true);
  assert.equal(landed.email, 'kundin@beispiel.example');
  assert.deepEqual(send(good, 'rb-left'), landed, 'and from then on it answers the same');
  assert.equal(mails.length, 2);
  assert.equal(t.count('pos_receipt_email'), 1);
  assert.equal(send(good, 'rb-unknown').error, 'send_outcome_unknown', 'the lost one still mails nothing');
  assert.equal(mails.length, 2);

  // Nothing left: recorded as failed, and the same key may try again.
  assert.deepEqual([send(() => ({ ok: false, reason: 'unreachable' }), 'rb-refused')].map((r) => [r.ok, r.transmitted, r.reason]), [[true, false, 'unreachable']]);
  assert.equal(send(good, 'rb-refused').transmitted, true);
  assert.equal(mails.length, 3);
  assert.equal(t.count('pos_receipt_email'), 3);

  // A recorded send left such a row standing until 27.12.2026: it is no unrecorded mail, so a new press mails.
  const before = mails.length;
  t.h.store.db.prepare("INSERT INTO idempotency (workspace_id, key, verb, result_json, created_at) VALUES (?, ?, 'pos_receipt_email_attempt', ?, ?)").run(t.workspaceId, JSON.stringify([s.sale.saleId, 'rb-left']), JSON.stringify({ phase: 'transmitted', to: 'kundin@beispiel.example' }), later);
  assert.equal(send(good, 'rb-again').transmitted, true);
  assert.equal(mails.length, before + 1);
});

test('ka-rcpt-email: the mail goes outside every transaction', () => {
  const t = posWorld();
  const s = sale(t, 'rt-1');
  t.set('pos.receipt_email', 'on');
  let open = null;
  const r = getAction('pos_receipt_email').run({ ...t.h, emailRelay: { send: () => { try { t.deps.store.db.exec('BEGIN'); t.deps.store.db.exec('ROLLBACK'); open = false; } catch { open = true; } return { ok: true }; } } }, { workspaceId: t.workspaceId, saleId: s.sale.saleId, email: 'kundin@beispiel.example', idempotencyKey: 'rt-2' });
  assert.equal(r.transmitted, true);
  assert.equal(open, false);
});

test('ka-rcpt-email after a contact merge: the receipt of a sale named on the duplicate goes to the survivor (pos_sale.contact_id resolves on read)', () => {
  // pos_sale is append-only, so a merge cannot move its contact_id (CONTACT_REF_CLASSES, resolve_on_read). The
  // reader must see the merged party as one: the duplicate's stale address must never receive the receipt.
  const t = posWorld();
  const dup = t.c('create_contact', { name: 'Schreinerei Talgrund', partyRole: 'customer', email: 'alt@talgrund.example', idempotencyKey: 'mg-c1' });
  const keep = t.c('create_contact', { name: 'Schreinerei Talgrund GmbH', partyRole: 'customer', email: 'post@talgrund.example', idempotencyKey: 'mg-c2' });
  const dupId = dup.contact?.id ?? dup.contactId;
  const keepId = keep.contact?.id ?? keep.contactId;
  const s = sale(t, 'mg-s', { contactId: dupId });
  assert.equal(s.sale.contactId, dupId);
  const merged = t.c('contacts_merge', { sourceId: dupId, targetId: keepId, idempotencyKey: 'mg-m' });
  assert.equal(merged.ok, true, JSON.stringify(merged));
  t.set('pos.receipt_email', 'on');
  const relay = recordingRelay();
  const r = getAction('pos_receipt_email').run({ ...t.h, emailRelay: relay }, { workspaceId: t.workspaceId, saleId: s.sale.saleId, idempotencyKey: 'mg-e' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.email, 'post@talgrund.example', 'the survivor receives the receipt, never the merged-away duplicate');
  assert.equal(relay.sent[0].to, 'post@talgrund.example');
});
