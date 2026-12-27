// @ts-nocheck
/** Critic probes (D344 part 1), each through the registry or REST. Invented data only. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { world, must, onlyPay } from './refund-world.mjs';

const A = (w) => w.db.prepare('SELECT * FROM payment_allocation WHERE workspace_id = ? ORDER BY rowid').all(w.workspaceId);
const agent = (w, verb, input) => handleRest(verb, { workspaceId: w.workspaceId, ...input }, { ...w.deps, actor: 'agent' }).body;
const approve = (w, actionId, rest = {}) => getAction('approve_drafted_action').run(w.deps, { workspaceId: w.workspaceId, actionId, ...rest });
const settle = (id, amountMinor) => ({ allocations: [{ documentId: id, amountMinor }] });
const rel = (w, allocationId, rest = {}) => w.raw('release_payment_allocation', { allocationId, intent: 'release_allocation', ...rest });
const open = (w, id) => w.read('list_open_items', {}).items.find((i) => i.documentId === id)?.openMinor ?? 0;

test('B1: the relation can be ended through the verb', () => {
  const w = world('b1');
  const b = w.customer('Filiale Nord AG');
  w.c('contacts_set_head_office', { contactId: b, headOfficeId: w.kunde, headOfficePays: true });
  const input = { workspaceId: w.workspaceId, contactId: b, headOfficeId: null, idempotencyKey: 'end' };
  const rest = handleRest('contacts_set_head_office', input, w.deps).body;
  const reg = getAction('contacts_set_head_office').run(w.deps, input);
  assert.deepEqual([rest.ok, reg.ok], [true, true], JSON.stringify([rest, reg]));
  assert.equal(w.read('get_contact', { contactId: b }).headOffice, null);
});

test('an approval of a head office payment is refused once the relation has ended', () => {
  const w = world('ap');
  const b = w.customer('Filiale Nord AG');
  w.c('contacts_set_head_office', { contactId: b, headOfficeId: w.kunde, headOfficePays: true });
  const inv = w.invoice(b, 50000);
  const d = agent(w, 'record_payment', { direction: 'incoming', date: '2026-12-02', amountMinor: 50000, bankAccountId: w.acc('1020'), counterpartyId: w.kunde, ...settle(inv, 50000), intent: 'post_payment', idempotencyKey: 'ag' });
  assert.equal(d.drafted, true, JSON.stringify(d));
  w.c('contacts_set_head_office', { contactId: b, headOfficeId: w.kunde, headOfficePays: false });
  const res = approve(w, d.actionId);
  console.error('APPROVE', JSON.stringify(res).slice(0, 400));
  assert.equal(res.ok, false);
  assert.equal(w.payments(), 0);
});

test('an agent draft of a head office does not silently replace what a person set since', () => {
  const w = world('ho');
  const b = w.customer('Filiale Nord AG');
  const other = w.customer('Anderer Hauptsitz AG');
  const d = agent(w, 'contacts_set_head_office', { contactId: b, headOfficeId: w.kunde, headOfficePays: true, idempotencyKey: 'ag' });
  assert.equal(d.drafted, true, JSON.stringify(d));
  w.c('contacts_set_head_office', { contactId: b, headOfficeId: other, headOfficePays: false });
  const res = approve(w, d.actionId);
  console.error('REPLACE', JSON.stringify(res).slice(0, 300), JSON.stringify(w.read('get_contact', { contactId: b }).headOffice));
});

test('duplicate: a second one booked while the draft waits', () => {
  for (const mode of ['warn', 'ask_reason']) {
    const w = world(`dup-${mode}`);
    w.c('settings_set', { key: 'payments.duplicate_check', value: mode, reason: 'x' });
    const call = { direction: 'incoming', date: '2026-12-02', amountMinor: 33300, bankAccountId: w.acc('1020'), counterpartyId: w.kunde, intent: 'post_payment' };
    const d = agent(w, 'record_payment', { ...call, idempotencyKey: 'ag' });
    assert.equal(d.drafted, true);
    w.c('record_payment', call);
    const res = approve(w, d.actionId);
    console.error('DUP', mode, JSON.stringify(res).slice(0, 500));
    // a reason given for one state, another state at approval
    const d2 = agent(w, 'record_payment', { ...call, idempotencyKey: 'ag2', duplicateReason: 'Zwei Raten' });
    // A reason names its payments since the second reading (B2): this person saw all that stand.
    const standing = w.db.prepare("SELECT id FROM payment WHERE status = 'posted'").all().map((x) => x.id);
    w.c('record_payment', { ...call, duplicateReason: 'Dritte', duplicateReasonFor: standing });
    const res2 = approve(w, d2.actionId);
    console.error('DUP2', mode, JSON.stringify(d2).slice(0, 700), JSON.stringify(res2).slice(0, 500));
  }
});

test('preview of an assignment names the parked payment itself', () => {
  const w = world('pv');
  const inv = w.invoice(w.kunde, 50000);
  w.c('settings_set', { key: 'payments.duplicate_check', value: 'ask_reason', reason: 'x' });
  const p = w.receive(w.kunde, 50000).paymentId;
  const pv = w.read('preview_payment', { direction: 'incoming', date: '2026-12-02', amountMinor: 50000, bankAccountId: w.acc('1020'), counterpartyId: w.kunde, ...settle(inv, 50000) });
  console.error('PREVIEW', JSON.stringify([pv.error, pv.warnings]).slice(0, 700));
  must(w.raw('allocate_payment', { paymentId: p, ...settle(inv, 50000), intent: 'allocate_payment' }), 'alloc');
});

test('a foreign payment released and put on an invoice of another rate', () => {
  const w = world('fx');
  w.setNow('2026-12-01');
  for (const [asOf, rate] of [['2026-12-01', '0.95'], ['2026-12-10', '0.97']]) w.c('record_exchange_rate', { baseCurrency: 'EUR', rate, asOf, source: 'manual', method: 'daily', provenance: 'probe' });
  const a = w.invoice(w.kunde, 100000, { currency: 'EUR' });
  const p = w.receive(w.kunde, 100000, { date: '2026-12-01', currency: 'EUR', ...settle(a, 100000) }).paymentId;
  w.setNow('2026-12-10');
  const b = w.invoice(w.kunde, 100000, { currency: 'EUR' });
  must(rel(w, A(w)[0].id), 'release');
  const al = w.raw('allocate_payment', { paymentId: p, ...settle(b, 100000), intent: 'allocate_payment' });
  const oi = w.read('list_open_items', {});
  console.error('FX', al.ok, al.error, oi.reconciled, oi.reconciliationDifferenceMinor);
});

test('the reason of a release drafted by an agent: other words, dropped, added; who may read it; after an erasure', () => {
  const w = world('rs');
  const inv = w.invoice(w.kunde, 50000);
  w.receive(w.kunde, 50000, settle(inv, 50000));
  const id = A(w)[0].id;
  const send = (rest = {}) => agent(w, 'release_payment_allocation', { allocationId: id, intent: 'release_allocation', idempotencyKey: 'ag', ...rest });
  const d = send();
  assert.equal(d.drafted, true, JSON.stringify(d));
  const again = send({ reason: 'Frau Beispiel hat angerufen' });
  console.error('ADDED', JSON.stringify(again).slice(0, 300));
  must(approve(w, d.actionId), 'approve');
  console.error('KEPT', A(w)[1].release_reason);
  // second: with a reason, then read by who may not read sales, then erased
  const p2 = w.receive(w.kunde, 50000, settle(inv, 50000)).paymentId;
  const id2 = A(w)[2].id;
  const d2 = agent(w, 'release_payment_allocation', { allocationId: id2, intent: 'release_allocation', idempotencyKey: 'ag2', reason: 'Frau Beispiel hat angerufen' });
  must(approve(w, d2.actionId), 'approve 2');
  w.c('reverse_payment', { paymentId: p2, intent: 'reverse_payment', date: '2026-12-02' });
  const holding = () => w.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND sql NOT LIKE 'CREATE VIRTUAL%'").all().map((x) => x.name).filter((n) => w.db.prepare(`SELECT * FROM "${n}"`).all().some((r) => Object.values(r).some((v) => typeof v === 'string' && v.includes('Frau Beispiel'))));
  console.error('HOLDING', holding());
  const later = onlyPay(w.deps, w.workspaceId);
  for (const [verb, input] of [['list_drafted_actions', { status: 'executed' }], ['get_payment', { paymentId: p2 }], ['approve_drafted_action', { actionId: d2.actionId }], ['release_payment_allocation', { allocationId: id2, intent: 'release_allocation', idempotencyKey: 'ag2' }]]) {
    const r = getAction(verb).run(w.deps, { workspaceId: w.workspaceId, ...input });
    console.error('READ', verb, r.ok, r.error ?? '', JSON.stringify(r).includes('Frau Beispiel') ? 'SHOWS THE REASON' : 'cut', JSON.stringify(r).slice(0, 160));
  }
  void later;
});

test('ask_reason: a reason an agent gave for one state does not book a duplicate that came later unseen', () => {
  const w = world('pre');
  w.c('settings_set', { key: 'payments.duplicate_check', value: 'ask_reason', reason: 'x' });
  const call = { direction: 'incoming', date: '2026-12-02', amountMinor: 33300, bankAccountId: w.acc('1020'), counterpartyId: w.kunde, intent: 'post_payment' };
  const d = agent(w, 'record_payment', { ...call, idempotencyKey: 'a', duplicateReason: 'geprüft' });
  w.c('record_payment', call);
  const said = /payment_maybe_duplicate/.test(JSON.stringify([d, w.read('list_drafted_actions', {})]));
  approve(w, d.actionId);
  assert.ok(said || w.payments() === 1, 'booked twice, and nobody was told before');
});
