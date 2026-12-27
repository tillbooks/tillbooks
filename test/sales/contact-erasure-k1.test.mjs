// K1 (US-C00.9, D231): an erasure leaves no live personal data behind, and refuses while a vendor bill is
// open. Each test reads the rows, never the verb's own report alone.
//
// SYNTHETIC BY CONSTRUCTION: every name and address is invented; every IBAN is the published SIX sample
// CH9300762011623852957 or built here with a correct ISO 7064 check digit.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';
import { createContact, anonymiseContact, createDocument } from '../../dist/core/sales/index.js';
import { createVendorBill, postVendorBill } from '../../dist/core/purchase/index.js';
import {
  createBankAccount,
  setCreditorBankProfile,
  createPaymentBatch,
  generatePain001,
  markBatchPaid,
} from '../../dist/core/banking/index.js';

const AT = '2026-10-01T08:00:00.000Z';
const SAMPLE_IBAN = 'CH9300762011623852957';
const SAMPLE_IBAN_PRINTED = 'CH93 0076 2011 6238 5295 7';

function must(res, what) {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

function synthIban(iid, account) {
  const bban = `${iid}${account}`;
  const numeric = `${bban}CH00`.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let rem = 0;
  for (const ch of numeric) rem = (rem * 10 + Number(ch)) % 97;
  return `CH${String(98 - rem).padStart(2, '0')}${bban}`;
}
const DEBTOR_IBAN = synthIban('09000', '000000000001');

function world() {
  const store = new SqliteStore({ clock: fixedClock(AT) });
  const clock = fixedClock(AT);
  const workspaceId = must(createWorkspace({ store, clock, ids: systemIdGen }, { name: 'Erfundene Werkstatt GmbH' }), 'ws').workspaceId;
  pinLegacyIssue(store.db, workspaceId); // Verkauf S1a (D232): an existing book (U3), this suite is not about the preflight
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids: systemIdGen });
  const acc = (number) => store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number)?.id;
  const bank = must(createBankAccount(ctx, { name: 'Zahlkonto', iban: DEBTOR_IBAN, ledgerAccountId: acc('1020'), idempotencyKey: 'bank' }), 'bank').bankAccountId;
  const vendor = (tag, extra = {}) =>
    must(createContact(ctx, { partyRole: 'vendor', kind: 'person', name: `Erfunden ${tag}`, email: `${tag}@example.ch`, idempotencyKey: `v-${tag}`, ...extra }), 'vendor').contact.id;
  const draftBill = (vendorId, tag) =>
    must(
      createVendorBill(ctx, { taxCode: 'none', vendorId, billDate: '2026-09-01', vendorReference: `SYN-${tag}`, amountMinor: 20_000, expenseAccountId: acc('6500'), idempotencyKey: `bill-${tag}` }),
      'bill',
    ).vendorBillId;
  const postedBill = (vendorId, tag) => {
    const id = draftBill(vendorId, tag);
    must(postVendorBill(ctx, { vendorBillId: id, idempotencyKey: `post-${tag}` }), 'post');
    return id;
  };
  return { store, workspaceId, ctx, acc, bank, vendor, draftBill, postedBill };
}

test('an open posted vendor bill refuses the erasure, a settled one does not, a draft one refuses', () => {
  const w = world();
  const v = w.vendor('offen');
  must(setCreditorBankProfile(w.ctx, { vendorId: v, iban: SAMPLE_IBAN, idempotencyKey: 'cbp' }), 'cbp');
  const posted = w.postedBill(v, 'p');

  // The reproduction: the census read `document` only, so an unpaid creditor was erased.
  const open = anonymiseContact(w.ctx, { contactId: v, idempotencyKey: 'e' });
  assert.equal(open.error, 'open_documents');
  assert.equal(open.vendorBills, 1);
  assert.equal(w.store.db.prepare('SELECT name FROM contact WHERE workspace_id = ? AND id = ?').get(w.workspaceId, v).name, 'Erfunden offen');

  // Settled through a real payment run: the bill no longer blocks.
  const batch = must(createPaymentBatch(w.ctx, { bankAccountId: w.bank, itemIds: [posted], executionDate: '2027-01-11', idempotencyKey: 'batch' }), 'batch').batchId;
  must(generatePain001(w.ctx, { batchId: batch, idempotencyKey: 'gen' }), 'gen');
  must(markBatchPaid(w.ctx, { batchId: batch, confirmation: true, valueDate: '2026-10-05', idempotencyKey: 'paid' }), 'paid');

  // A draft bill still refuses (the same key: a refusal is not memoised).
  const settled = w.store.db.prepare('SELECT COUNT(*) AS n FROM vendor_bill WHERE workspace_id = ? AND contact_id = ?').get(w.workspaceId, v).n;
  assert.equal(settled, 1);
  w.draftBill(v, 'd');
  const withDraft = anonymiseContact(w.ctx, { contactId: v, idempotencyKey: 'e' });
  assert.equal(withDraft.error, 'open_documents');
  assert.equal(withDraft.vendorBills, 1, 'the settled bill does not count, the draft does');
  w.store.close();
});

test('a settled vendor bill alone does not block the erasure', () => {
  const w = world();
  const v = w.vendor('bezahlt');
  must(setCreditorBankProfile(w.ctx, { vendorId: v, iban: SAMPLE_IBAN, idempotencyKey: 'cbp' }), 'cbp');
  const posted = w.postedBill(v, 'p');
  const batch = must(createPaymentBatch(w.ctx, { bankAccountId: w.bank, itemIds: [posted], executionDate: '2027-01-11', idempotencyKey: 'batch' }), 'batch').batchId;
  must(generatePain001(w.ctx, { batchId: batch, idempotencyKey: 'gen' }), 'gen');
  must(markBatchPaid(w.ctx, { batchId: batch, confirmation: true, valueDate: '2026-10-05', idempotencyKey: 'paid' }), 'paid');
  must(anonymiseContact(w.ctx, { contactId: v, idempotencyKey: 'e' }), 'a settled bill is a retained record, not an open claim');
  w.store.close();
});

test('a vendor erasure deletes the bank profile, revokes the portal grant, blanks the send log and sweeps the IBAN', () => {
  const w = world();
  const v = w.vendor('weg');
  must(setCreditorBankProfile(w.ctx, { vendorId: v, iban: SAMPLE_IBAN, idempotencyKey: 'cbp' }), 'cbp');
  // A sent payment file: its D148 snapshot is retained, unchanged.
  const bill = w.postedBill(v, 's');
  const batch = must(createPaymentBatch(w.ctx, { bankAccountId: w.bank, itemIds: [bill], executionDate: '2027-01-11', idempotencyKey: 'batch' }), 'batch').batchId;
  must(generatePain001(w.ctx, { batchId: batch, idempotencyKey: 'gen' }), 'gen');
  must(markBatchPaid(w.ctx, { batchId: batch, confirmation: true, valueDate: '2026-10-05', idempotencyKey: 'paid' }), 'paid');

  const db = w.store.db;
  const ws = w.workspaceId;
  db.prepare(
    `INSERT INTO portal_grant (id, workspace_id, contact_id, kind, token_hash, scopes, expires_at, local_artifact_json, created_by, created_at, updated_at)
     VALUES ('g-live', ?, ?, 'vendor', 'hash-live', '[]', '2027-12-31', '{}', 'user_1', ?, ?)`,
  ).run(ws, v, AT, AT);
  db.prepare(
    `INSERT INTO portal_grant (id, workspace_id, contact_id, kind, token_hash, scopes, expires_at, revoked_at, local_artifact_json, created_by, created_at, updated_at)
     VALUES ('g-old', ?, ?, 'vendor', 'hash-old', '[]', '2027-12-31', '2026-05-01T00:00:00.000Z', '{}', 'user_1', ?, ?)`,
  ).run(ws, v, AT, AT);
  db.prepare(
    `INSERT INTO dispatches (id, workspace_id, document_kind, contact_id, recipient_email, channel, locale, subject_resolved, body_resolved, outcome, actor, sent_at)
     VALUES ('dsp-1', ?, 'invoice', ?, 'weg@example.ch', 'smtp', 'de-CH', 'Rechnung für Erfunden weg', 'Grüezi Erfunden weg', 'sent', 'user_1', ?)`,
  ).run(ws, v, AT);
  // The agent trace: an agent typed the IBAN (in its printed form) into a call and a Vorschlag.
  db.prepare(
    `INSERT INTO agent_call (id, workspace_id, turn_id, seq, verb, kind, args_json, mode, decision_reason, ok, duration_ms, at)
     VALUES ('call-1', ?, 'turn-1', 1, 'set_creditor_bank_profile', 'write', ?, 'executed', 'auto', 1, 1, ?)`,
  ).run(ws, JSON.stringify({ vendorId: v, iban: SAMPLE_IBAN_PRINTED }), AT);
  // Code critic finding 8: a lowercase IBAN is selected by LIKE and must be replaced too.
  db.prepare(
    `INSERT INTO agent_call (id, workspace_id, turn_id, seq, verb, kind, args_json, mode, decision_reason, ok, duration_ms, at)
     VALUES ('call-2', ?, 'turn-1', 2, 'set_creditor_bank_profile', 'write', ?, 'executed', 'auto', 1, 1, ?)`,
  ).run(ws, JSON.stringify({ vendorId: v, iban: SAMPLE_IBAN.toLowerCase(), note: 'erfunden weg' }), AT);
  // Code critic finding 3: a settled document that was sent to the person's address.
  db.prepare("UPDATE contact SET party_role = 'both' WHERE workspace_id = ? AND id = ?").run(ws, v);
  const doc = must(createDocument(w.ctx, { type: 'invoice', contactId: v, lines: [{ description: 'x', unitPriceMinor: 1000 }], idempotencyKey: 'doc' }), 'doc').document.id;
  db.prepare("UPDATE document SET status = 'settled', sent_to_email = 'weg@example.ch' WHERE workspace_id = ? AND id = ?").run(ws, doc);
  db.prepare(
    `INSERT INTO agent_action (id, workspace_id, actor, action_tool, payload_json, status, result_json, created_at)
     VALUES ('act-1', ?, 'agent', 'set_creditor_bank_profile', ?, 'approved', ?, ?)`,
  ).run(ws, JSON.stringify({ vendorId: v, iban: SAMPLE_IBAN }), JSON.stringify({ ok: true, iban: SAMPLE_IBAN }), AT);

  const erased = must(anonymiseContact(w.ctx, { contactId: v, idempotencyKey: 'e' }), 'erase');
  assert.deepEqual(erased.erased, { sentToEmails: 1, bankProfiles: 1 });
  assert.equal(db.prepare('SELECT sent_to_email AS e FROM document WHERE workspace_id = ? AND id = ?').get(ws, doc).e, null);
  for (const r of erased.retained) assert.ok(typeof r.rows === 'number', `${r.table}: a counted row figure`);
  // Code critic finding 2: ONE erased-string set feeds every sweep. A keyed create_contact replay returned
  // the stored name and email after the erasure.
  const replayCreate = createContact(w.ctx, { partyRole: 'vendor', kind: 'person', name: 'Erfunden weg', email: 'weg@example.ch', idempotencyKey: 'v-weg' });
  assert.equal(JSON.stringify(replayCreate).includes('Erfunden weg'), false, 'the stored create_contact result no longer names the person');
  assert.equal(JSON.stringify(replayCreate).includes('weg@example.ch'), false, 'nor their email');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM agent_call WHERE workspace_id = ? AND lower(args_json) LIKE '%erfunden weg%'").get(ws).n, 0, 'a lowercase name in the trace is swept too');
  assert.deepEqual(erased.revoked, { portalGrants: 1 });

  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM creditor_bank_profile WHERE workspace_id = ? AND contact_id = ?').get(ws, v).n, 0, 'the profile row is gone');
  const grant = (id) => db.prepare('SELECT revoked_at FROM portal_grant WHERE workspace_id = ? AND id = ?').get(ws, id).revoked_at;
  assert.equal(grant('g-live'), AT, 'the live grant is revoked now');
  assert.equal(grant('g-old'), '2026-05-01T00:00:00.000Z', 'an earlier revocation keeps its stamp');

  const dispatch = db.prepare('SELECT recipient_email, subject_resolved, body_resolved FROM dispatches WHERE workspace_id = ? AND id = ?').get(ws, 'dsp-1');
  assert.equal(dispatch.recipient_email, null);
  assert.equal(dispatch.subject_resolved.includes('Erfunden weg'), false);
  assert.equal(dispatch.body_resolved.includes('Erfunden weg'), false);

  // The IBAN survives nowhere outside the retained sent file.
  const hits = (table, column) =>
    db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ? AND (instr(${column}, ?) > 0 OR instr(${column}, ?) > 0)`).get(ws, SAMPLE_IBAN, SAMPLE_IBAN_PRINTED).n;
  assert.equal(hits('agent_call', 'args_json'), 0, 'trace call arguments');
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM agent_call WHERE workspace_id = ? AND instr(lower(args_json), ?) > 0').get(ws, SAMPLE_IBAN.toLowerCase()).n,
    0,
    'a lowercase IBAN is replaced, not only counted',
  );
  assert.equal(hits('agent_action', 'payload_json'), 0, 'the Vorschlag payload');
  assert.equal(hits('agent_action', 'result_json'), 0, 'the Vorschlag outcome');
  assert.equal(hits('idempotency', 'result_json'), 0, 'the stored set_creditor_bank_profile result');
  const item = db.prepare('SELECT creditor_iban, creditor_name FROM payment_batch_item WHERE workspace_id = ? AND batch_id = ?').get(ws, batch);
  assert.deepEqual(item, { creditor_iban: SAMPLE_IBAN, creditor_name: 'Erfunden weg' }, 'the sent file keeps its D148 snapshot');
  assert.equal(erased.retained.find((r) => r.table === 'payment_batch_item').rows, 1);

  // Finding 10: a keyed replay returns the stored result even after the book changed, and writes nothing.
  w.draftBill(w.vendor('Erfunden später'), 'later');
  const before = db.prepare('SELECT COUNT(*) AS n FROM idempotency WHERE workspace_id = ?').get(ws).n;
  const replay = must(anonymiseContact(w.ctx, { contactId: v, idempotencyKey: 'e' }), 'replay');
  assert.deepEqual(replay, JSON.parse(JSON.stringify(erased)));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM idempotency WHERE workspace_id = ?').get(ws).n, before);
  w.store.close();
});


// --- K1 round 3 (code critic r2 finding 2): the erasure never rewrites another party's records --------------

test('erasing "Max" leaves "Maximilian Bauer AG" and "Maximalbetrag" alone', async () => {
  const { setNote } = await import('../../dist/core/hausbuch/notes.js');
  const { setup: salesSetup } = await import('./support.mjs');
  const { ctx, store, workspaceId } = salesSetup();
  const max = must(createContact(ctx, { kind: 'person', partyRole: 'customer', name: 'Max', idempotencyKey: 'c-max' }), 'max').contact.id;
  const other = must(createContact(ctx, { kind: 'company', partyRole: 'customer', name: 'Maximilian Bauer AG', email: 'office@bauer-ag.example', idempotencyKey: 'c-other' }), 'other').contact;
  must(setNote(ctx, { text: 'Spesen: Maximalbetrag CHF 500 pro Monat', scope: { kind: 'workspace' }, idempotencyKey: 'n1' }), 'note');
  must(setNote(ctx, { text: 'Max zahlt immer bar', scope: { kind: 'workspace' }, idempotencyKey: 'n2' }), 'note about Max');
  const erased = must(anonymiseContact(ctx, { contactId: max, idempotencyKey: 'er1' }), 'erase');
  const replay = createContact(ctx, { kind: 'company', partyRole: 'customer', name: 'Maximilian Bauer AG', email: 'office@bauer-ag.example', idempotencyKey: 'c-other' });
  assert.equal(replay.contact.name, 'Maximilian Bauer AG', 'the reproduction: the other company replayed as "[anonymisiert]imilian Bauer AG"');
  assert.equal(store.db.prepare('SELECT name FROM contact WHERE workspace_id = ? AND id = ?').get(workspaceId, other.id).name, 'Maximilian Bauer AG');
  const notes = store.db.prepare('SELECT text FROM hausbuch_note WHERE workspace_id = ? ORDER BY created_at, rowid').all(workspaceId).map((r) => r.text);
  assert.ok(notes.includes('Spesen: Maximalbetrag CHF 500 pro Monat'), JSON.stringify(notes));
  assert.ok(notes.includes('[anonymisiert] zahlt immer bar'), 'the whole token is swept');
  assert.equal(erased.textsRedacted.hausbuchNotes, 1);
  store.close();
});

test('erasing "Ada" leaves ids, enum values and a pending Vorschlag payload intact', async () => {
  const { setup: salesSetup } = await import('./support.mjs');
  const { ctx, store, workspaceId } = salesSetup();
  const ada = must(createContact(ctx, { kind: 'person', partyRole: 'customer', name: 'Ada', idempotencyKey: 'c-ada' }), 'ada').contact.id;
  // A pending Vorschlag of another party: an id holding the hex letters "ada", an enum, prose naming Ada.
  const payload = { contactId: 'contact_ada3f1c2-0b1e-4ada-8ada-0a0a0a0a0ada', status: 'issued', kind: 'final', note: 'Ada anrufen, Adamant AG nicht' };
  store.db
    .prepare(
      `INSERT INTO agent_action (id, workspace_id, actor, action_tool, payload_json, status, created_at)
       VALUES ('act_ada', ?, 'agent', 'update_contact', ?, 'pending', '2026-07-16T00:00:00.000Z')`,
    )
    .run(workspaceId, JSON.stringify(payload));
  must(anonymiseContact(ctx, { contactId: ada, idempotencyKey: 'er-ada' }), 'erase');
  const after = JSON.parse(store.db.prepare("SELECT payload_json FROM agent_action WHERE workspace_id = ? AND id = 'act_ada'").get(workspaceId).payload_json);
  assert.equal(after.contactId, payload.contactId, 'an id is never rewritten');
  assert.equal(after.status, 'issued');
  assert.equal(after.kind, 'final');
  assert.equal(after.note, '[anonymisiert] anrufen, Adamant AG nicht', 'only the whole token in prose');
  store.close();
});

// --- K1 round 3, security review of the round 3 commits -------------------------------------------------

test('a notification about the person\'s document is swept with every string; another party\'s only for the email', async () => {
  const { setup: salesSetup } = await import('./support.mjs');
  const { ctx, store, workspaceId } = salesSetup();
  const lea = must(createContact(ctx, { kind: 'person', partyRole: 'customer', name: 'Lea Muster', email: 'lea@muster.example', idempotencyKey: 'c-lea' }), 'lea').contact.id;
  const doc = must(createDocument(ctx, { type: 'invoice', contactId: lea, lines: [{ description: 'x', unitPriceMinor: 1000 }], idempotencyKey: 'd-lea' }), 'doc').document.id;
  store.db.prepare("UPDATE document SET status = 'settled' WHERE workspace_id = ? AND id = ?").run(workspaceId, doc);
  const inbox = (id, kind, entityId, params) =>
    store.db
      .prepare(
        `INSERT INTO inbox_item (id, workspace_id, user_id, event, entity_kind, entity_id, summary_i18n_key, summary_params, created_at)
         VALUES (?, ?, 'user_1', 'document.issued', ?, ?, 'inbox.x', ?, '2026-07-01T00:00:00.000Z')`,
      )
      .run(id, workspaceId, kind, entityId, JSON.stringify(params));
  inbox('inb-doc', 'document', doc, { customer: 'Lea Muster', email: 'lea@muster.example' });
  inbox('inb-other', 'document', 'document_999', { customer: 'Lea Muster GmbH', note: 'an lea@muster.example weitergeleitet' });
  must(anonymiseContact(ctx, { contactId: lea, idempotencyKey: 'er-lea' }), 'erase');
  const params = (id) => JSON.parse(store.db.prepare('SELECT summary_params FROM inbox_item WHERE workspace_id = ? AND id = ?').get(workspaceId, id).summary_params);
  assert.deepEqual(params('inb-doc'), { customer: '[anonymisiert]', email: '[anonymisiert]' }, 'the reproduction: a notification about the person\'s invoice kept the name');
  const other = params('inb-other');
  assert.equal(other.customer, 'Lea Muster GmbH', 'an unlinked row is not swept by the name');
  assert.equal(other.note, 'an [anonymisiert] weitergeleitet', 'only the distinctive string (the email) reaches it');
  store.close();
});

test('a value that IS an erased string goes whatever its shape; a key naming the person too; an id stays', async () => {
  const { setup: salesSetup } = await import('./support.mjs');
  const { ctx, store, workspaceId } = salesSetup();
  const lea = must(createContact(ctx, { kind: 'person', partyRole: 'customer', name: 'Lea', email: 'lea@muster.example', idempotencyKey: 'c-lea2' }), 'lea').contact.id;
  const args = { contactId: lea, name: 'lea', byEmail: { 'lea@muster.example': 'ok' }, other: 'contact_12' };
  store.db
    .prepare(
      `INSERT INTO agent_call (id, workspace_id, turn_id, seq, verb, kind, args_json, mode, decision_reason, ok, duration_ms, at)
       VALUES ('call-lea', ?, 'turn-1', 1, 'update_contact', 'write', ?, 'executed', 'auto', 1, 1, '2026-07-01T00:00:00.000Z')`,
    )
    .run(workspaceId, JSON.stringify(args));
  must(anonymiseContact(ctx, { contactId: lea, idempotencyKey: 'er-lea2' }), 'erase');
  const after = JSON.parse(store.db.prepare("SELECT args_json FROM agent_call WHERE workspace_id = ? AND id = 'call-lea'").get(workspaceId).args_json);
  assert.equal(after.name, '[anonymisiert]', 'the reproduction: an enum-shaped value equal to the name escaped');
  assert.deepEqual(after.byEmail, { '[anonymisiert]': 'ok' }, 'a key naming the person is redacted');
  assert.equal(after.contactId, lea, 'an id is never rewritten');
  assert.equal(after.other, 'contact_12');
  store.close();
});

test('P7: the Vorschlag card figures (pin_json) lose the erased name and email', async () => {
  const { setup } = await import('./support.mjs');
  const { ctx, store, workspaceId } = setup();
  const c = must(createContact(ctx, { partyRole: 'customer', name: 'Probe Hugentobler', email: 'probe.hugentobler@example.test' }), 'contact').contact.id;
  const pin = JSON.stringify({ counterparty: 'Probe Hugentobler', recipient: 'probe.hugentobler@example.test', amountMinor: 100, currency: 'CHF' });
  store.db
    .prepare("INSERT INTO agent_action (id, workspace_id, actor, action_tool, payload_json, status, created_at, pin_digest, pin_json) VALUES ('aa1', ?, 'agent', 'send_invoice', '{}', 'executed', '2026-07-16', 'x', ?)")
    .run(workspaceId, pin);
  must(anonymiseContact(ctx, { contactId: c, idempotencyKey: 'an' }), 'anonymise');
  const after = store.db.prepare("SELECT pin_json FROM agent_action WHERE id = 'aa1'").get().pin_json;
  assert.ok(!after.includes('Hugentobler'), after);
  assert.ok(!after.includes('probe.hugentobler@example.test'), after);
  assert.equal(JSON.parse(after).amountMinor, 100, 'the figures stay; only the person goes');
  store.close();
});
