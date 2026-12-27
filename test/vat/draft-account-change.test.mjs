/**
 * VAT benchmark of 26.12.2026, error V7: a draft written for an item on one revenue account was issued on another
 * after the item's account moved, and under Saldosteuersatz by account the sale changed its Tätigkeit without a word.
 * Invented data only: Velowerk Sihl (Saldo, Reparatur 5,3 % on 3400 and 3600, Handel 2,1 % on 3200) and Atelier
 * Lindenhof GmbH (effektiv) do not exist.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { velowerk, book, H1 } from './velowerk-world.mjs';

const world = (w) => {
  const entries = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(w.workspaceId).n;
  const booked = (id) => w.journal(w.store.db.prepare('SELECT posted_entry_id AS e FROM document WHERE id = ?').get(id).e);
  /** A draft of 3'000.00 for the item on 3400, then the item is moved to `to`. */
  const moved = (to = '3200') => {
    const id = w.draft([['3400', 300_000]]);
    w.do('update_item', { itemId: w.item('3400'), patch: { revenueAccountId: w.acc(to) } });
    return id;
  };
  return { entries, booked, moved };
};
const saldo = () => velowerk({}, { reparatur: ['3600'] });

test('V7 default: the item moved to another Tätigkeit since the draft: the issue asks and books nothing', () => {
  const w = saldo();
  const { entries, moved } = world(w);
  const id = moved();
  const before = entries();
  const r = w.try('issue_invoice', { invoiceId: id });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'draft_account_changed');
  assert.deepEqual(r.lines, [{ position: 1, draftAccount: '3400', itemAccount: '3200', draftActivity: 'Reparatur', itemActivity: 'Handel' }]);
  assert.equal(r.settingKey, 'invoices.draft_account_change');
  assert.equal(entries(), before);
  const doc = w.store.db.prepare('SELECT status, number FROM document WHERE id = ?').get(id);
  assert.equal(doc.status, 'draft');
  assert.equal(doc.number, null, 'no number is used up');
});

test('V7 the person keeps the draft account for this issue: booked as Reparatur, 3\'243.00 at 5,3 % = 171.88, and audited', () => {
  const w = saldo();
  const { booked, moved } = world(w);
  const id = moved();
  w.do('issue_invoice', { invoiceId: id, draftAccount: 'keep' });
  assert.deepEqual(booked(id).filter((l) => l.startsWith('3')), ['3400 -300000 UST81']);
  assert.deepEqual(w.acts(H1), [['Reparatur', 324_300], ['Handel', 0]]);
  assert.equal(w.payable(H1), 17_188);
  const audit = w.store.db.prepare("SELECT action FROM audit_log WHERE workspace_id = ? AND action LIKE 'draft account%'").all(w.workspaceId);
  assert.equal(audit.length, 1);
  assert.match(audit[0].action, /keep/);
});

test('V7 the person follows the item for this issue: booked as Handel, 3\'243.00 at 2,1 % = 68.10', () => {
  const w = saldo();
  const { booked, moved } = world(w);
  const id = moved();
  w.do('issue_invoice', { invoiceId: id, draftAccount: 'follow' });
  assert.deepEqual(booked(id).filter((l) => l.startsWith('3')), ['3200 -300000 UST81']);
  assert.equal(w.payable(H1), 6_810);
});

test('V7 a wrong value of draftAccount is refused', () => {
  const w = saldo();
  const id = world(w).moved();
  const r = w.try('issue_invoice', { invoiceId: id, draftAccount: 'maybe' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'invalid_input');
});

test('V7 inside one Tätigkeit nothing is asked: the item moved from 3400 to 3600, both Reparatur', () => {
  const w = saldo();
  const { booked, moved } = world(w);
  const id = moved('3600');
  w.do('issue_invoice', { invoiceId: id });
  assert.deepEqual(booked(id).filter((l) => l.startsWith('3')), ['3600 -300000 UST81']);
  assert.deepEqual(w.acts(H1), [['Reparatur', 324_300], ['Handel', 0]]);
});

test('V7 the item moved to an account in no Tätigkeit: asked too', () => {
  const w = saldo();
  const id = world(w).moved('3000');
  const r = w.try('issue_invoice', { invoiceId: id });
  assert.equal(r.error, 'draft_account_changed');
  assert.equal(r.lines[0].itemActivity, null);
});

test('V7 the setting: follow books the item account as before, keep the draft account, ask asks in every book', () => {
  for (const [value, account] of [['follow', '3200'], ['keep', '3400']]) {
    const w = saldo();
    const { booked, moved } = world(w);
    w.do('settings_set', { key: 'invoices.draft_account_change', value });
    const id = moved();
    w.do('issue_invoice', { invoiceId: id });
    assert.deepEqual(booked(id).filter((l) => l.startsWith('3')), [`${account} -300000 UST81`], value);
  }
  const e = book({ name: 'Atelier Lindenhof GmbH' }).sales();
  e.do('settings_set', { key: 'invoices.draft_account_change', value: 'ask' });
  const id = world(e).moved();
  const r = e.try('issue_invoice', { invoiceId: id });
  assert.equal(r.error, 'draft_account_changed');
  assert.deepEqual(r.lines, [{ position: 1, draftAccount: '3400', itemAccount: '3200', draftActivity: null, itemActivity: null }]);
});

test('V7 unchanged: an effektiv book, and a Saldo year declared by the highest rate, issue on the item account without a question', () => {
  const e = book({ name: 'Atelier Lindenhof GmbH' }).sales();
  const a = world(e);
  const id = a.moved();
  e.do('issue_invoice', { invoiceId: id });
  assert.deepEqual(a.booked(id).filter((l) => l.startsWith('3')), ['3200 -300000 UST81']);

  const w = saldo();
  w.do('vat_saldo_declaration_basis', { taxPeriod: '2026', basis: 'highest_rate' });
  const b = world(w);
  const id2 = b.moved();
  w.do('issue_invoice', { invoiceId: id2 });
  assert.deepEqual(b.booked(id2).filter((l) => l.startsWith('3')), ['3200 -300000 UST81']);
});

test('V7 a line without an item and a draft whose item did not move are issued as before', () => {
  const w = saldo();
  const { booked } = world(w);
  const id = w.draft([['3400', 100_000], [null, 50_000]]);
  w.do('issue_invoice', { invoiceId: id });
  assert.deepEqual(booked(id).filter((l) => l.startsWith('3')), ['3400 -100000 UST81', '3200 -50000 UST81']);
});

test('V7 the same issue twice under one key books once; the preview shows the question', () => {
  const w = saldo();
  const { entries, moved } = world(w);
  const id = moved();
  const preview = w.try('issue_preview', { documentId: id });
  assert.ok(JSON.stringify(preview).includes('draft_account_changed'));
  const first = w.call('issue_invoice', { invoiceId: id, draftAccount: 'keep', idempotencyKey: 'v7-once' });
  assert.equal(first.ok, true);
  const n = entries();
  const again = w.call('issue_invoice', { invoiceId: id, draftAccount: 'keep', idempotencyKey: 'v7-once' });
  assert.equal(again.ok, true);
  assert.equal(entries(), n);
});

test('V7 a filled line asks by its own stamp; another workspace is not touched', () => {
  const w = saldo();
  const { moved } = world(w);
  const other = saldo();
  const quiet = world(other);
  const id = w.do('create_document', { type: 'invoice', contactId: w.customer, supplyDate: '2026-05-17', lines: [{ itemId: w.item('3400'), fillFromItem: true, quantityMilli: 1000 }] }).document.id;
  w.do('update_item', { itemId: w.item('3400'), patch: { revenueAccountId: w.acc('3200') } });
  assert.equal(w.try('issue_invoice', { invoiceId: id }).error, 'draft_account_changed');
  // The other book wrote the same draft and moved nothing.
  const same = other.draft([['3400', 300_000]]);
  other.do('issue_invoice', { invoiceId: same });
  assert.deepEqual(quiet.booked(same).filter((l) => l.startsWith('3')), ['3400 -300000 UST81']);
  assert.ok(moved);
});

test('V7 the item moved and moved back before the issue: nothing to ask', () => {
  const w = saldo();
  const { booked, moved } = world(w);
  const id = moved();
  w.do('update_item', { itemId: w.item('3400'), patch: { revenueAccountId: w.acc('3400') } });
  w.do('issue_invoice', { invoiceId: id });
  assert.deepEqual(booked(id).filter((l) => l.startsWith('3')), ['3400 -300000 UST81']);
});

test('V7 round 2: a line whose item was swapped after the first item moved asks about nothing; the new item moving later asks', () => {
  const w = saldo();
  const { booked } = world(w);
  const id = w.draft([['3400', 300_000]]);
  w.do('update_item', { itemId: w.item('3400'), patch: { revenueAccountId: w.acc('3200') } });
  // The line now carries another item (on 3600, Reparatur), put there after the first item moved.
  const other = w.item('3600');
  w.do('update_document', { documentId: id, patch: { lines: [{ description: 'Arbeit', quantityMilli: 1000, unitPriceMinor: 300_000, taxCode: 'UST81', itemId: other }] } });
  w.do('update_item', { itemId: other, patch: { revenueAccountId: w.acc('3200') } });
  const r = w.try('issue_invoice', { invoiceId: id });
  assert.equal(r.error, 'draft_account_changed');
  assert.deepEqual(r.lines, [{ position: 1, draftAccount: '3600', itemAccount: '3200', draftActivity: 'Reparatur', itemActivity: 'Handel' }]);
  w.do('issue_invoice', { invoiceId: id, draftAccount: 'keep' });
  assert.deepEqual(booked(id).filter((l) => l.startsWith('3')), ['3600 -300000 UST81']);
});

test('V7 round 2: every door checks the answer: transition_document and issue_preview refuse a made-up draftAccount', () => {
  const w = saldo();
  const { entries, moved } = world(w);
  const id = moved();
  const before = entries();
  for (const [verb, input] of [['transition_document', { documentId: id, to: 'issued' }], ['issue_preview', { documentId: id }], ['issue_invoice', { invoiceId: id }]]) {
    const r = w.try(verb, { ...input, draftAccount: 'maybe' });
    assert.equal(r.ok, false, verb);
    assert.equal(r.error, 'invalid_input', verb);
  }
  assert.equal(entries(), before);
  assert.equal(w.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action LIKE 'draft account%'").get().n, 0);
});
