/**
 * A03 §3b (US-A07.15, `vat-warn`): a booking into a period whose VAT return is ready. Driven through the registry, the door
 * every face uses. What must hold: `off` changes nothing at all; `warn` never keeps a booking out and never forgets one, whichever
 * verb posted; `refuse` writes nothing; what touches no VAT, the settlement and another book are never asked.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { fixedClock } from '../../dist/core/clock.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts, postEntry } from '../../dist/core/ledger/index.js';
import { withReadyReturnAct } from '../../dist/core/ledger/readyReturn.js';

let seq = 0;
const key = () => `ready-${(seq += 1)}`;
const Q2 = { periodStart: '2026-04-01', periodEnd: '2026-06-30' };

function world(mode, { deps = freshDeps() } = {}) {
  deps.actor = 'studio';
  const { workspaceId, accId } = mintWorkspace(deps, 'Bereit GmbH', key());
  const call = (name, input = {}) => getAction(name).run(deps, { workspaceId, idempotencyKey: key(), ...input });
  const must = (name, input) => {
    const r = call(name, input);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  must('vat_seed_defaults');
  must('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  must('update_company_profile', { name: 'Bereit GmbH', uid: 'CHE-116.281.271' });
  if (mode !== undefined) must('settings_set', { key: 'vat.ready_period_booking', value: mode });
  const entry = (date, more = {}) => ({
    date,
    source: 'manual',
    lines: [
      { account: accId('1100'), debit: 108100 },
      { account: accId('3200'), credit: 100000, taxCode: 'UST81' },
      { account: accId('2200'), credit: 8100 },
    ],
    idempotencyKey: key(),
    ...more,
  });
  const plain = (date) => ({ date, source: 'manual', lines: [{ account: accId('6500'), debit: 5000 }, { account: accId('1020'), credit: 5000 }], idempotencyKey: key() });
  const count = () => deps.store.db.prepare(`SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?`).get(workspaceId).n;
  /** Export Q2 through the checklist, the way the page does. */
  const ready = ({ handedIn = false } = {}) => {
    must('post_entry', entry('2026-05-10'));
    const { runId } = must('checklist_start', { templateId: 'vat_period', period: '2026-Q2', idempotencyKey: key() });
    for (const itemId of ['vat_return_computed', 'abstimmung_reviewed', 'ech0217_exported']) must('checklist_item_complete', { runId, itemId, idempotencyKey: key() });
    if (handedIn) must('checklist_item_complete', { runId, itemId: 'eportal_filed', evidence: { kind: 'filed_attestation', ref: '2026-07-16' }, idempotencyKey: key() });
    return runId;
  };
  return { deps, workspaceId, accId, call, must, entry, plain, count, ready };
}

test('US-A07.15: off is the default, and an answer into a ready return is what it always was', () => {
  const w = world();
  assert.equal(w.must('settings_get', { key: 'vat.ready_period_booking' }).setting.value, 'off');
  w.ready();
  assert.deepEqual(Object.keys(w.must('post_entry', w.entry('2026-05-20'))).sort(), ['entryId', 'ok']);
});

test('US-A07.15: warn books and says it, once per return, only between the export and the filing', () => {
  const w = world('warn');
  assert.equal(w.must('post_entry', w.entry('2026-04-10')).vatReturnReady, undefined, 'nothing is ready yet');
  const runId = w.ready();
  const late = w.must('post_entry', w.entry('2026-05-20'));
  assert.equal(late.vatReturnReady.length, 1);
  const { since, ...rest } = late.vatReturnReady[0];
  assert.deepEqual(rest, { period: '2026-Q2', by: 'exported', bookings: 1 });
  assert.match(since, /^2026-07-16T/);
  // The booking stands and moved the return; the next one is told as well, although the export is stale by now.
  assert.equal(w.must('vat_return', Q2).lines.find((l) => l.code === '303').baseMinor, 300000);
  assert.equal(w.must('post_entry', w.entry('2026-06-30')).vatReturnReady[0].bookings, 1);
  assert.equal(w.must('post_entry', w.entry('2026-07-01')).vatReturnReady, undefined, 'the next quarter');
  assert.equal(w.must('post_entry', w.plain('2026-05-20')).vatReturnReady, undefined, 'no VAT in it');
  // Taking the export back takes the readiness back.
  w.must('checklist_item_reopen', { runId, itemId: 'ech0217_exported', idempotencyKey: key() });
  assert.equal(w.must('post_entry', w.entry('2026-05-21')).vatReturnReady, undefined);
});

test('US-A07.15: the word that it was handed in wins, and once it is marked as filed the lock answers', () => {
  const w = world('warn');
  w.ready({ handedIn: true });
  assert.equal(w.must('post_entry', w.entry('2026-05-20')).vatReturnReady[0].by, 'handed_in');
  w.must('vat_mark_filed', { period: '2026-Q2', idempotencyKey: key() });
  assert.equal(w.call('post_entry', w.entry('2026-05-22')).error, 'period_locked');
  // The settlement is dated inside the period by its nature: never a warning about itself.
  assert.equal(w.must('vat_settlement_post', { period: '2026-Q2', idempotencyKey: key() }).vatReturnReady, undefined);
});

test('US-A07.15: the warning stands on the answer of every verb that posts, not only of post_entry', () => {
  const w = world('warn');
  const vendorId = w.must('create_contact', { kind: 'company', name: 'Muster Lieferant AG', partyRole: 'vendor' }).contact.id;
  w.ready();
  const draftEntry = w.must('save_draft', w.entry('2026-05-26'));
  const bill = { vendorId, billDate: '2026-05-25', lines: [{ text: 'Ware', amountMinor: 10810, taxCode: 'VST-M', accountId: w.accId('4000') }] };
  assert.equal(w.must('record_expense', bill).vatReturnReady?.[0].bookings, 1);
  const draft = w.must('create_vendor_bill', { ...bill, billDate: '2026-05-26' });
  assert.equal(draft.vatReturnReady, undefined, 'a draft books nothing');
  assert.equal(w.must('post_vendor_bill', { vendorBillId: draft.vendorBillId }).vatReturnReady?.[0].bookings, 1);
  assert.equal(w.must('post_entry', w.entry('2026-05-26', { draftId: draftEntry.entryId })).vatReturnReady?.[0].bookings, 1);
  const target = w.must('post_entry', w.entry('2026-05-27')).entryId;
  assert.equal(w.must('reverse_entry', { entryId: target, date: '2026-06-01', idempotencyKey: key() }).vatReturnReady?.[0].bookings, 1);
});

test('US-A07.15: a proposal of an agent, approved by a person, warns that person', () => {
  const w = world('warn');
  w.ready();
  const drafted = handleRest('post_entry', { workspaceId: w.workspaceId, ...w.entry('2026-05-20') }, { ...w.deps, actor: 'agent' }).body;
  assert.equal(drafted.drafted, true, JSON.stringify(drafted).slice(0, 200));
  assert.equal(drafted.vatReturnReady, undefined, 'a proposal books nothing');
  assert.equal(w.must('approve_drafted_action', { actionId: drafted.actionId }).vatReturnReady?.[0].bookings, 1);
});

test('US-A07.15: refuse writes nothing, names the period and the setting, and an agent hears it before it proposes', () => {
  const w = world('refuse');
  w.ready();
  const before = w.count();
  const input = w.entry('2026-05-20');
  const { since, sentence, ...no } = w.call('post_entry', input);
  assert.match(sentence['de-CH'], /Q2\/2026 ist schon exportiert/);
  assert.deepEqual(no, { ok: false, error: 'vat_return_ready', period: '2026-Q2', by: 'exported', setting: 'vat.ready_period_booking' });
  const proposed = handleRest('post_entry', { workspaceId: w.workspaceId, ...w.entry('2026-05-20') }, { ...w.deps, actor: 'agent' }).body;
  assert.equal(proposed.error, 'vat_return_ready', 'a proposal nobody could approve is refused when it is made');
  assert.equal(w.count(), before);
  w.must('post_entry', w.plain('2026-05-20'));
  // The setting is the way through, and the same key books then: a refusal is never remembered as the answer.
  w.must('settings_set', { key: 'vat.ready_period_booking', value: 'warn' });
  assert.equal(w.must('post_entry', input).vatReturnReady.length, 1);
  assert.equal(w.must('post_entry', input).vatReturnReady, undefined, 'a replay booked nothing');
});

test('US-A07.15: refuse lets the year close through', () => {
  const w = world('refuse');
  w.must('post_entry', w.entry('2026-11-10'));
  w.deps.clock = fixedClock('2027-02-01T09:00:00.000Z'); // a running year is not closed (D328)
  const { runId } = w.must('checklist_start', { templateId: 'vat_period', period: '2026-Q4', idempotencyKey: key() });
  for (const itemId of ['vat_return_computed', 'abstimmung_reviewed', 'ech0217_exported']) w.must('checklist_item_complete', { runId, itemId, idempotencyKey: key() });
  // The closing entry is dated 31.12., so the ready return is the one of Q4.
  assert.equal(w.call('post_entry', w.entry('2026-12-31')).error, 'vat_return_ready');
  const closed = w.call('close_year', { year: '2026', idempotencyKey: key() });
  assert.equal(closed.ok, true, JSON.stringify(closed));
});

test('US-A07.15 §H-TENANT: another book in the same file is never asked', () => {
  const a = world('warn');
  const b = world('warn', { deps: a.deps });
  a.ready();
  assert.equal(b.must('post_entry', b.entry('2026-05-20')).vatReturnReady, undefined);
  assert.equal(a.must('post_entry', a.entry('2026-05-20')).vatReturnReady.length, 1);
});

test('US-A07.15: an agent does not turn the setting', () => {
  const w = world();
  const res = getAction('settings_set').run({ ...w.deps, actor: 'agent' }, { workspaceId: w.workspaceId, key: 'vat.ready_period_booking', value: 'warn' });
  assert.equal(res.ok === true && res.drafted !== true, false, JSON.stringify(res));
});

test('US-A07.15: a preview refuses what the booking refuses, for a payment with a Skonto', () => {
  const w = world('refuse');
  const counterpartyId = w.must('create_contact', { kind: 'company', name: 'Muster Kunde AG', partyRole: 'customer', address: { street: 'Musterweg', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' } }).contact.id;
  const draft = w.must('create_document', { type: 'invoice', contactId: counterpartyId, lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }] });
  const invoice = w.must('issue_invoice', { invoiceId: draft.document.id }).document;
  w.ready();
  const paid = invoice.totalMinor - 432;
  const pay = { date: '2026-05-15', direction: 'incoming', counterpartyKind: 'customer', counterpartyId, bankAccountId: w.accId('1020'), amountMinor: paid, allocations: [{ documentId: invoice.id, amountMinor: paid, skontoMinor: 216 }] };
  const preview = w.call('preview_payment', pay);
  const booked = w.call('record_payment', { ...pay, intent: 'post_payment' });
  assert.equal(booked.error, 'vat_return_ready', JSON.stringify(booked).slice(0, 300));
  assert.equal(JSON.stringify(preview).includes('"vat_return_ready"'), true, JSON.stringify(preview).slice(0, 400));
});

test('US-A07.15: a replayed approval books nothing again and says nothing again', () => {
  const w = world('warn');
  w.ready();
  const { actionId } = handleRest('post_entry', { workspaceId: w.workspaceId, ...w.entry('2026-05-20') }, { ...w.deps, actor: 'agent' }).body;
  const again = { actionId, idempotencyKey: key() };
  assert.equal(w.must('approve_drafted_action', again).vatReturnReady?.length, 1);
  const n = w.count();
  assert.equal(w.must('approve_drafted_action', again).vatReturnReady, undefined);
  assert.equal(w.count(), n);
});

test('US-A07.15: a checklist somebody gave up makes nothing ready', () => {
  const w = world('warn');
  const runId = w.ready();
  w.must('checklist_abandon', { runId, idempotencyKey: key() });
  assert.equal(w.must('post_entry', w.entry('2026-05-20')).vatReturnReady, undefined);
});

test('US-A07.15: an entry that rolled back is not reported, and an act of one book is silent about another', () => {
  const a = world('warn');
  const b = world('warn', { deps: a.deps });
  a.ready();
  b.ready();
  const ctxOf = (w) => makeContext(w.deps.store, { workspaceId: w.workspaceId, actor: 'studio', clock: w.deps.clock, ids: w.deps.ids, ...ledgerPorts({ store: w.deps.store, workspaceId: w.workspaceId, ids: w.deps.ids }) });
  const [ca, cb] = [ctxOf(a), ctxOf(b)];
  const answer = withReadyReturnAct(ca, () => {
    assert.throws(() => ca.store.tx(() => { assert.equal(postEntry(ca, a.entry('2026-05-20')).ok, true); throw new Error('back'); }), /back/);
    assert.equal(postEntry(cb, b.entry('2026-05-21')).ok, true);
    return { ok: true };
  });
  assert.deepEqual(answer, { ok: true });
  assert.equal(withReadyReturnAct(ca, () => postEntry(ca, a.entry('2026-05-22'))).vatReturnReady.length, 1, 'the same act without a rollback does report');
});

test('US-A07.15: a Kassensturz behind a later count names the ready return as what stands in the way, not a lock', () => {
  const w = world('refuse');
  w.must('settings_set', { key: 'cash.surplus_sale_tax_code', value: 'UST81' });
  w.must('post_entry', { date: '2026-05-01', source: 'manual', lines: [{ account: w.accId('1000'), debit: 50000 }, { account: w.accId('1020'), credit: 50000 }], idempotencyKey: key() });
  const taxed = w.must('record_cash_count', { day: '2026-05-20', countedMinor: 51081, surplusAsSale: { reason: 'Barverkauf vergessen' }, reason: 'gezählt' });
  w.ready();
  const before = w.count();
  const earlier = w.call('record_cash_count', { day: '2026-05-10', countedMinor: 50000, reason: 'nachgezählt', overrideReason: 'nachgezählt' });
  assert.equal(earlier.error, 'later_count_exists', JSON.stringify(earlier));
  assert.equal(earlier.actBlocked, 'vat_return_ready');
  assert.match(earlier.reason, /vat\.ready_period_booking is refuse/);
  assert.equal(w.call('reverse_cash_count', { countId: taxed.count.id, reason: 'falsch' }).error, 'vat_return_ready');
  assert.equal(w.count(), before);
});
