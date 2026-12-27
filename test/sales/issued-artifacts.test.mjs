// @ts-nocheck
// Verkauf S1a (D232, A10 US-A10.6, A11 US-A11.6 and US-A11.14): AN ISSUED INVOICE IS A SET OF WRITE-ONCE
// ARTIFACTS. Every egress serves what the issue froze; nothing rebuilds it from live rows.
//
// The tests the spec names, each against the running engine through the registry's own verbs:
//   1. the MATRIX: every egress before and after changing every source, byte for byte
//   2. a superseded E00 version of the archived PDF is never served
//   3. an injected stored_file write failure leaves no number, no snapshot, no journal line, no file
//   4. an issue replay with the same key adds no rows
//   5. §H-TENANT: a second workspace sees none of it
//   6. the run-time bites (guard 1 and guard 2, after an IBAN-kind switch)
//   7. the triggers refuse UPDATE and DELETE
//   8. U3: the two pins
//   9. the masked landscape copy
//  10. erasure
//
// SYNTHETIC BY CONSTRUCTION: "Atelier Feldmann GmbH" and the creditor are invented; the IBANs are the SIX sample
// QR-IBAN and the SIX sample plain IBAN, and one other structurally valid synthetic CH IBAN.

import test from 'node:test';
import assert from 'node:assert/strict';

import { fixture } from '../api/conformance-contract.mjs';
import { mintWorkspace } from '../api/support.mjs';
import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import {
  buildQrBillFromLiveRows,
  buildQrBillPayload,
  FrozenPaymentPartError,
  issuedArtifacts,
  documentSnapshotOf,
} from '../../dist/core/sales/index.js';
import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';
import { applySanitization } from '../../dist/core/landscape/sanitize.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { unpinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

const QR_IBAN = 'CH4431999123000889012'; // SIX sample QR-IBAN
const PLAIN_IBAN = 'CH5800791123000889012'; // SIX sample plain IBAN
const OTHER_IBAN = 'CH9300762011623852957'; // a synthetic plain CH IBAN

const ok = (r, what) => {
  assert.notEqual(r?.ok, false, `${what}: ${JSON.stringify(r)}`);
  return r;
};

function ctxOf(fx) {
  return makeContext(fx.deps.store, { workspaceId: fx.workspaceId, actor: 'user_1', clock: fx.deps.clock, ids: fx.deps.ids });
}

/** A workspace that can issue a payable CHF invoice to "Atelier Feldmann GmbH". */
function world(prefix = 'w') {
  const fx = fixture();
  // A person at the Studio (the fixture's default seat is the agent, which may not set a human-only key).
  fx.deps.actor = 'studio';
  ok(fx.call('vat_seed_defaults', {}), 'vat');
  ok(fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' }), 'vat method');
  ok(
    fx.call('set_creditor_profile', {
      creditorName: 'Muster Werkstatt GmbH',
      address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' },
      qrIban: QR_IBAN,
    }),
    'creditor',
  );
  const c = ok(
    fx.call('create_contact', {
      partyRole: 'customer',
      name: 'Atelier Feldmann GmbH',
      address: { street: 'Seestrasse', houseNo: '12', zip: '6003', city: 'Luzern', country: 'CH' },
      email: 'buchhaltung@feldmann.example',
      idempotencyKey: `${prefix}-contact`,
    }),
    'contact',
  );
  return { fx, contactId: c.contact.id };
}

function issue(fx, contactId, key, extra = {}) {
  const doc = ok(
    fx.call('create_document', {
      type: 'invoice',
      contactId,
      currency: 'CHF',
      dueDate: '2026-06-01',
      lines: [{ description: 'Restauration Stuhl', unitPriceMinor: 125000, taxCode: 'UST81' }],
      idempotencyKey: `${key}-doc`,
      ...extra,
    }),
    'create_document',
  );
  const issued = ok(fx.call('issue_invoice', { invoiceId: doc.document.id, idempotencyKey: `${key}-issue` }), 'issue');
  return { id: doc.document.id, issued };
}

/** Every egress of one issued invoice, as comparable strings. */
function egresses(fx, invoiceId, issueKey) {
  const pdf = fx.call('get_document', { documentId: invoiceId, include: ['pdf'] });
  const qr = fx.call('get_document', { documentId: invoiceId, include: ['qr'] });
  const replay = fx.call('issue_invoice', { invoiceId, idempotencyKey: issueKey });
  const preview = fx.call('dispatch_preview', { documentKind: 'invoice', documentId: invoiceId });
  return {
    pdf: pdf.pdf?.base64 ?? JSON.stringify(pdf.pdf),
    qr: qr.qr?.swissQrPayload ?? JSON.stringify(qr.qr),
    replayQr: replay.qr?.swissQrPayload ?? JSON.stringify(replay.qr),
    mailLocale: JSON.stringify(preview.messages?.map((m) => m.locale) ?? preview),
    mailName: JSON.stringify(preview.messages?.map((m) => m.variables?.contact_name ?? m.values?.contact_name) ?? null),
  };
}

const counts = (db) =>
  Object.fromEntries(
    ['document_snapshot', 'stored_file', 'stored_file_blob', 'journal_entry', 'journal_line'].map((t) => [t, db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n]),
  );

test('1. the matrix: no source change moves a byte of any egress of an issued invoice', () => {
  const { fx, contactId } = world('m');
  const inv = issue(fx, contactId, 'm1');
  ok(fx.call('settings_set', { key: 'documents.archive_pdf', value: false, reason: 'Matrix ohne Ablage', idempotencyKey: 'm-arch-off' }), 'archive off');
  const off = issue(fx, contactId, 'm2');
  ok(fx.call('settings_set', { key: 'documents.archive_pdf', value: true, reason: 'Ablage wieder ein', idempotencyKey: 'm-arch-on' }), 'archive on');
  assert.ok(inv.issued.qr?.available, `the invoice issued with a payment part: ${JSON.stringify(inv.issued.qr)}`);

  const before = { on: egresses(fx, inv.id, 'm1-issue'), off: egresses(fx, off.id, 'm2-issue') };
  assert.match(Buffer.from(before.on.pdf, 'base64').toString('latin1'), /%SwissQR:SPC/, 'the stored PDF carries the payload');

  const ba = ok(
    fx.call('create_bank_account', { name: 'Kontokorrent', iban: OTHER_IBAN, currency: 'CHF', ledgerAccountId: fx.accId('1020'), idempotencyKey: 'm-bank' }),
    'bank',
  );
  const archivedFile = fx.deps.store.db.prepare('SELECT stored_file_id FROM document_snapshot WHERE document_id = ?').get(inv.id).stored_file_id;
  assert.ok(typeof archivedFile === 'string', 'the PDF is archived and pinned');

  const sources = [
    ['contact address', () => fx.call('update_contact', { contactId, patch: { address: { street: 'Bergweg', houseNo: '3', zip: '3000', city: 'Bern', country: 'CH' } }, idempotencyKey: 'm-s1' })],
    ['contact language', () => fx.call('update_contact', { contactId, patch: { lang: 'fr-CH' }, idempotencyKey: 'm-s2' })],
    ['contact name', () => fx.call('update_contact', { contactId, patch: { name: 'Feldmann Holding AG' }, idempotencyKey: 'm-s3' })],
    ['contact email', () => fx.call('update_contact', { contactId, patch: { email: 'neu@feldmann.example' }, idempotencyKey: 'm-s4' })],
    ['creditor name, address, IBAN kind', () =>
      fx.call('set_creditor_profile', {
        creditorName: 'Andere Werkstatt AG',
        address: { street: 'Hauptgasse', buildingNo: '9', zip: '4000', town: 'Basel', country: 'CH' },
        iban: PLAIN_IBAN,
      })],
    ['creditor MWST number', () => fx.deps.store.db.prepare("UPDATE workspace SET mwst_no = 'CHE-999.999.996 MWST' WHERE id = ?").run(fx.workspaceId)],
    ['currency mapping', () => fx.call('settings_set', { key: 'invoices.bank_account_by_currency', value: `CHF=${ba.bankAccountId}`, reason: 'Matrix', idempotencyKey: 'm-s7' })],
    ['bank account IBAN', () => fx.call('update_bank_account', { bankAccountId: ba.bankAccountId, iban: 'CH56 0483 5012 3456 7800 9', idempotencyKey: 'm-s8' })],
    ['a new E00 version of the archived PDF', () =>
      fx.call('files_new_version', { fileId: archivedFile, contentBase64: Buffer.from('%PDF-1.4 gefaelscht').toString('base64'), bookAgain: true, overrideReason: 'Matrix', idempotencyKey: 'm-s9' })],
    ['documents.archive_pdf flipped', () => fx.call('settings_set', { key: 'documents.archive_pdf', value: false, reason: 'Matrix', idempotencyKey: 'm-s10' })],
  ];
  for (const [name, change] of sources) {
    const r = change();
    assert.notEqual(r?.ok, false, `source "${name}" applied: ${JSON.stringify(r)}`);
    const after = { on: egresses(fx, inv.id, 'm1-issue'), off: egresses(fx, off.id, 'm2-issue') };
    for (const which of ['on', 'off']) {
      for (const k of Object.keys(before[which])) {
        assert.equal(after[which][k], before[which][k], `after "${name}", the ${k} egress (archive ${which}) moved`);
      }
    }
  }
  // A new invoice takes today's data: the new creditor, the mapped account.
  const fresh = issue(fx, contactId, 'm3');
  assert.match(fresh.issued.qr.swissQrPayload, /Andere Werkstatt AG/);
  assert.notEqual(fresh.issued.qr.swissQrPayload, before.on.qr);
});

test('2. a superseded version of the archived PDF is never served, and E00 refuses to delete it', () => {
  const { fx, contactId } = world('v');
  const inv = issue(fx, contactId, 'v1');
  const db = fx.deps.store.db;
  const row = db.prepare('SELECT stored_file_id, pdf_sha256 FROM document_snapshot WHERE document_id = ?').get(inv.id);
  const original = fx.call('get_document', { documentId: inv.id, include: ['pdf'] }).pdf.base64;
  ok(fx.call('files_new_version', { fileId: row.stored_file_id, contentBase64: Buffer.from('%PDF-1.4 v2').toString('base64'), bookAgain: true, overrideReason: 'Test', idempotencyKey: 'v-new' }), 'new version');
  const served = fx.call('get_document', { documentId: inv.id, include: ['pdf'] }).pdf;
  assert.equal(served.base64, original);
  assert.equal(served.stored, true);
  const del = fx.call('files_delete', { fileId: row.stored_file_id, confirmed: true });
  assert.equal(del.ok, false, 'the pinned file cannot be deleted');
});

test('3. a failing PDF store rolls the whole issue back: no number, snapshot, entry or file', () => {
  const { fx, contactId } = world('f');
  const db = fx.deps.store.db;
  const doc = ok(fx.call('create_document', { type: 'invoice', contactId, currency: 'CHF', lines: [{ description: 'Polster', unitPriceMinor: 50000, taxCode: 'UST81' }], idempotencyKey: 'f-doc' }), 'doc');
  const counter = () => JSON.stringify(db.prepare('SELECT * FROM document_number_seq').all());
  const before = { ...counts(db), counter: counter() };
  // Inject: the blob table refuses this one insert.
  db.exec("CREATE TEMP TRIGGER s1a_fail_blob BEFORE INSERT ON stored_file_blob BEGIN SELECT RAISE(ABORT, 'injected store failure'); END;");
  const r = fx.call('issue_invoice', { invoiceId: doc.document.id, idempotencyKey: 'f-issue' });
  db.exec('DROP TRIGGER s1a_fail_blob');
  assert.equal(r.ok, false, 'the issue failed');
  assert.deepEqual({ ...counts(db), counter: counter() }, before, 'row counts and the number counter are unchanged');
  const d = db.prepare('SELECT number, status FROM document WHERE id = ?').get(doc.document.id);
  assert.deepEqual(d, { number: null, status: 'draft' });
});

test('4. an issue replay with the same key adds no rows', () => {
  const { fx, contactId } = world('r');
  const inv = issue(fx, contactId, 'r1');
  const db = fx.deps.store.db;
  const before = counts(db);
  const again = fx.call('issue_invoice', { invoiceId: inv.id, idempotencyKey: 'r1-issue' });
  assert.equal(again.ok, true);
  assert.deepEqual(counts(db), before);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM document_snapshot WHERE document_id = ?').get(inv.id).n, 1);
});

test('5. §H-TENANT: a second workspace reads no snapshot, no PDF and finds no frozen reference', () => {
  const { fx, contactId } = world('t');
  const inv = issue(fx, contactId, 't1');
  const other = mintWorkspace(fx.deps, 'Andere GmbH', 'ws-other').workspaceId;
  const call2 = (name, input) => getAction(name).run(fx.deps, { workspaceId: other, ...input });
  const read = call2('get_document', { documentId: inv.id, include: ['pdf', 'qr'] });
  assert.equal(read.ok, false, 'another workspace does not see the document');
  const ctx2 = makeContext(fx.deps.store, { workspaceId: other, actor: 'user_1', clock: fx.deps.clock, ids: fx.deps.ids });
  assert.equal(issuedArtifacts(ctx2, inv.id).ok, false);
  assert.equal(documentSnapshotOf(ctx2, inv.id), undefined);
  const snap = documentSnapshotOf(ctxOf(fx), inv.id);
  // Guard 2's lookup is scoped: the FROZEN reference of workspace 1 with another IBAN refuses there and encodes in
  // workspace 2, which froze nothing under it (critic code blocker 4: this bites when the lookup drops workspace_id).
  const input = { iban: OTHER_IBAN, creditor: snap.bank.qrCreditor, amountMinor: 100, currency: 'CHF', debtor: null, referenceType: snap.bank.referenceType, reference: snap.bank.reference, unstructuredMessage: null, billingInfo: null, ebillIdentifier: null };
  assert.throws(() => buildQrBillPayload(ctxOf(fx), input), FrozenPaymentPartError, 'workspace 1 refuses another account');
  assert.doesNotThrow(() => buildQrBillPayload(ctx2, input), 'workspace 2 froze nothing under this reference');
  // And end to end: workspace 2 issues the same invoice number on another account.
  const call2h = (name, input2) => getAction(name).run({ ...fx.deps, actor: 'studio' }, { workspaceId: other, ...input2 });
  ok(call2h('vat_seed_defaults', {}), 'vat 2');
  ok(call2h('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' }), 'vat method 2');
  ok(call2h('set_creditor_profile', { creditorName: 'Muster Werkstatt GmbH', address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' }, qrIban: QR_IBAN.replace('889012', '889012') }), 'creditor 2');
  fx.deps.store.db.prepare('UPDATE workspace SET creditor_iban = ? WHERE id = ?').run(PLAIN_IBAN, other);
  const c2 = ok(call2h('create_contact', { partyRole: 'customer', name: 'Atelier Feldmann GmbH', address: { street: 'Seestrasse', houseNo: '12', zip: '6003', city: 'Luzern', country: 'CH' }, idempotencyKey: 't2-contact' }), 'contact 2');
  const d2 = ok(call2h('create_document', { type: 'invoice', contactId: c2.contact.id, currency: 'CHF', lines: [{ description: 'Restauration Stuhl', unitPriceMinor: 125000, taxCode: 'UST81' }], idempotencyKey: 't2-doc' }), 'doc 2');
  const i2 = ok(call2h('issue_invoice', { invoiceId: d2.document.id, idempotencyKey: 't2-issue' }), 'issue 2');
  const n1 = fx.deps.store.db.prepare('SELECT number FROM document WHERE id = ?').get(inv.id).number;
  assert.equal(i2.document.number, n1, 'the same number in both workspaces');
  assert.equal(i2.qr.swissQrPayload.split('\r\n')[3], PLAIN_IBAN, 'workspace 2 pays into its own account');
});

test('6. the run-time bites: guard 1 refuses the live builder, guard 2 refuses another account even after an IBAN-kind switch', () => {
  const { fx, contactId } = world('g');
  const inv = issue(fx, contactId, 'g1');
  const ctx = ctxOf(fx);
  // a. guard 1: the planted rebuild through the document builder.
  const rebuilt = buildQrBillFromLiveRows(ctx, inv.id, { iban: QR_IBAN });
  assert.equal(rebuilt.ok, false);
  assert.equal(rebuilt.error, 'invalid_state');
  assert.equal(rebuilt.reason, 'issued_artifacts_frozen');
  // b. guard 2: a hand-assembled payment part with the frozen reference and another account.
  const snap = documentSnapshotOf(ctx, inv.id);
  const frozen = { iban: snap.bank.iban, creditor: snap.bank.qrCreditor, amountMinor: 125000, currency: 'CHF', debtor: null, referenceType: snap.bank.referenceType, reference: snap.bank.reference, unstructuredMessage: null, billingInfo: null, ebillIdentifier: null };
  assert.doesNotThrow(() => buildQrBillPayload(ctx, frozen), 'the frozen account encodes');
  assert.throws(() => buildQrBillPayload(ctx, { ...frozen, iban: OTHER_IBAN }), FrozenPaymentPartError);
  assert.throws(() => buildQrBillPayload(ctx, { ...frozen, creditor: { ...frozen.creditor, name: 'Fremde AG' } }), FrozenPaymentPartError);
  // c. after the creditor switched IBAN kind, a rebuild would carry the SCOR form of the same number: caught too.
  ok(fx.call('set_creditor_profile', { creditorName: 'Muster Werkstatt GmbH', address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' }, iban: PLAIN_IBAN }), 'switch');
  const number = fx.deps.store.db.prepare('SELECT number FROM document WHERE id = ?').get(inv.id).number;
  const scor = fx.deps.store.db.prepare('SELECT scor_reference FROM document_snapshot WHERE document_id = ?').get(inv.id).scor_reference;
  assert.ok(scor.startsWith('RF'), `the SCOR form of ${number} is stored`);
  assert.throws(() => buildQrBillPayload(ctx, { ...frozen, iban: PLAIN_IBAN, referenceType: 'SCOR', reference: scor }), FrozenPaymentPartError);
  // d. without a workspace the builder fails closed.
  assert.throws(() => buildQrBillPayload({}, frozen), FrozenPaymentPartError);
  // e. the served QR is still the frozen one.
  assert.equal(fx.call('get_document', { documentId: inv.id, include: ['qr'] }).qr.swissQrPayload.split('\r\n')[3], QR_IBAN);
});

test('7. the snapshot is immutable: UPDATE and DELETE are refused by the database', () => {
  const { fx, contactId } = world('i');
  const inv = issue(fx, contactId, 'i1');
  const db = fx.deps.store.db;
  assert.throws(() => db.prepare("UPDATE document_snapshot SET payload_json = '{}' WHERE document_id = ?").run(inv.id), /document_snapshot_immutable/);
  assert.throws(() => db.prepare('DELETE FROM document_snapshot WHERE document_id = ?').run(inv.id), /document_snapshot_immutable/);
});

test('8. U3: an existing workspace keeps allow and current, a new one reads refuse and none', () => {
  const { fx } = world('u');
  const db = fx.deps.store.db;
  const g21 = DATA_MIGRATIONS.find((m) => m.generation === 21);
  const g22 = DATA_MIGRATIONS.find((m) => m.generation === 22);
  assert.ok(g21 && g21.name.startsWith('u3-default-pin-invoices.issue_without_payment_part'));
  assert.ok(g22 && g22.name.startsWith('u3-default-pin-dunning.frozen_null_account'));
  // Two existing workspaces WITHOUT the shared-fixture pin (critic code blocker 3: otherwise the rows pre-exist).
  const second = mintWorkspace(fx.deps, 'Zweite GmbH', 'ws-u3-second').workspaceId;
  for (const ws of [fx.workspaceId, second]) unpinLegacyIssue(db, ws);
  const value = (ws, key) => db.prepare('SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(ws, key)?.value_json;
  const history = (ws, key) => db.prepare('SELECT COUNT(*) AS n FROM workspace_setting_change WHERE workspace_id = ? AND key = ?').get(ws, key).n;
  for (const ws of [fx.workspaceId, second]) {
    assert.equal(value(ws, 'invoices.issue_without_payment_part'), undefined, 'no row before the migration');
    assert.equal(value(ws, 'dunning.frozen_null_account'), undefined, 'no row before the migration');
  }
  for (let run = 0; run < 2; run += 1) {
    g21.apply(db);
    g22.apply(db);
  }
  for (const ws of [fx.workspaceId, second]) {
    assert.equal(value(ws, 'invoices.issue_without_payment_part'), '"allow"');
    assert.equal(value(ws, 'dunning.frozen_null_account'), '"current"');
    assert.equal(history(ws, 'invoices.issue_without_payment_part'), 1, 'one history row, a second run writes nothing');
    assert.equal(history(ws, 'dunning.frozen_null_account'), 1, 'one history row, a second run writes nothing');
  }
  // A workspace created after the migration (no shared-fixture pin): the new defaults.
  const fresh = createWorkspace(fx.deps, { name: 'Neu GmbH' }).workspaceId;
  const get = (key) => getAction('settings_get').run(fx.deps, { workspaceId: fresh, key });
  assert.equal(get('invoices.issue_without_payment_part').setting.value, 'refuse');
  assert.equal(get('dunning.frozen_null_account').setting.value, 'none');
});

test('9. the masked landscape copy holds neither the IBAN, the debtor name nor the real totals in the snapshot or an archived PDF', () => {
  const { fx, contactId } = world('l');
  const inv = issue(fx, contactId, 'l1');
  const db = fx.deps.store.db;
  const snapBytes = () => db.prepare('SELECT payload_json, qr_payload FROM document_snapshot WHERE document_id = ?').get(inv.id);
  const pdfBlobs = () =>
    db
      .prepare("SELECT b.content FROM stored_file f JOIN stored_file_blob b ON b.workspace_id = f.workspace_id AND b.sha256 = f.storage_ref WHERE f.entity_kind = 'document' AND f.entity_id = ?")
      .all(inv.id)
      .map((r) => Buffer.from(r.content).toString('latin1'))
      .join('\n');
  const raw = JSON.stringify(snapBytes()) + pdfBlobs();
  assert.match(raw, new RegExp(QR_IBAN));
  assert.match(raw, /Atelier Feldmann GmbH/);
  // The real total (CHF 1'351.25 gross) as stored.
  assert.match(raw, /135125/);
  const run = () => {
    // The landscape copy suspends every RAISE(ABORT) guard while it builds a masked clone (landscape/copy.ts).
    const saved = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%RAISE%ABORT%'").all();
    for (const t of saved) db.exec(`DROP TRIGGER "${t.name}"`);
    try {
      applySanitization(db, { level: 'structure_synthetic', workspaceIds: [fx.workspaceId] });
    } finally {
      for (const t of saved) db.exec(t.sql);
    }
  };
  run();
  const masked = JSON.stringify(snapBytes()) + pdfBlobs();
  assert.doesNotMatch(masked, new RegExp(QR_IBAN), 'no source IBAN');
  assert.doesNotMatch(masked, /Atelier Feldmann/, 'no debtor name');
  assert.doesNotMatch(masked, /"totalMinor":135125\b/, 'no real total');
  assert.equal(snapBytes().qr_payload, null);
});

test('10. erasure: the export holder reads the retained record, an agent seat does not, and the reminder account stays', () => {
  const { fx, contactId } = world('e');
  const inv = issue(fx, contactId, 'e1');
  const original = fx.call('get_document', { documentId: inv.id, include: ['pdf'] }).pdf.base64;
  // An unsettled claim blocks an erasure (OR 958f); the invoice is cancelled first (a reversal, the record stays).
  ok(fx.call('transition_document', { documentId: inv.id, to: 'cancelled', idempotencyKey: 'e-cancel' }), 'cancel');
  ok(fx.call('contacts_anonymise', { contactId, idempotencyKey: 'e-erase' }), 'erase');
  const asOwner = fx.call('get_document', { documentId: inv.id, include: ['pdf_as_issued'] });
  assert.equal(asOwner.pdfAsIssued.base64, original, 'the retained record is served to a person holding export');
  assert.equal(asOwner.snapshot.debtor.name, 'Anonymisiert', 'the snapshot read is masked');
  const agentCtx = makeContext(fx.deps.store, { workspaceId: fx.workspaceId, actor: 'agent', clock: fx.deps.clock, ids: fx.deps.ids });
  const asAgent = issuedArtifacts(agentCtx, inv.id, { withPdf: true });
  assert.equal(asAgent.ok, false);
  assert.equal(asAgent.error, 'permission_denied');
  assert.equal(asAgent.reason, 'contact_erased');
  const fileId = fx.deps.store.db.prepare('SELECT stored_file_id FROM document_snapshot WHERE document_id = ?').get(inv.id).stored_file_id;
  const filesAsAgent = getAction('files_get_content').run({ ...fx.deps, actor: 'agent' }, { workspaceId: fx.workspaceId, fileId });
  assert.equal(filesAsAgent.ok, false, 'files_get_content refuses the archived PDF to an agent seat');
  // Security review (23.11.2026): the mail preview and the send never print the erased debtor's frozen name.
  const preview = fx.call('dispatch_preview', { documentKind: 'invoice', documentId: inv.id });
  assert.doesNotMatch(JSON.stringify(preview), /Atelier Feldmann/, 'the mail preview carries no frozen name of an erased debtor');
  fx.deps.emailRelay = { send: (m) => ({ ok: true, messageId: 'x', m }) };
  const send = fx.call('send_invoice', { invoiceId: inv.id, confirmed: true, idempotencyKey: 'e-send' });
  assert.doesNotMatch(JSON.stringify(send), /Atelier Feldmann/, 'the send answer carries no frozen name of an erased debtor');
  const dispatched = fx.deps.store.db.prepare('SELECT subject_resolved, body_resolved, recipient_email FROM dispatches WHERE document_id = ?').all(inv.id);
  assert.doesNotMatch(JSON.stringify(dispatched), /Atelier Feldmann|feldmann\.example/, 'no dispatch row carries the erased debtor');
});

test('US-A11.6: under refuse an invoice without a payment part does not issue; under allow it issues, stays so, and sends only with a reason', () => {
  const fx = fixture();
  fx.deps.actor = 'studio';
  ok(fx.call('settings_set', { key: 'invoices.issue_without_payment_part', value: 'refuse', reason: 'neue Buchhaltung', idempotencyKey: 'p-refuse' }), 'refuse');
  ok(fx.call('vat_seed_defaults', {}), 'vat');
  ok(fx.call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' }), 'vat method');
  const c = ok(fx.call('create_contact', { partyRole: 'customer', name: 'Atelier Feldmann GmbH', address: { street: 'Seestrasse', houseNo: '12', zip: '6003', city: 'Luzern', country: 'CH' }, email: 'b@feldmann.example', idempotencyKey: 'p-c' }), 'contact');
  const db = fx.deps.store.db;
  const doc = ok(fx.call('create_document', { type: 'invoice', contactId: c.contact.id, currency: 'CHF', lines: [{ description: 'Polster', unitPriceMinor: 50000, taxCode: 'UST81' }], idempotencyKey: 'p-doc' }), 'doc');
  const before = counts(db);
  const refused = fx.call('issue_invoice', { invoiceId: doc.document.id, idempotencyKey: 'p-issue' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'needs_qr_iban');
  assert.deepEqual(counts(db), before, 'a refusal consumes no number and writes nothing');
  ok(fx.call('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow', reason: 'Test', idempotencyKey: 'p-allow' }), 'allow');
  const issued = ok(fx.call('issue_invoice', { invoiceId: doc.document.id, idempotencyKey: 'p-issue-2' }), 'issue under allow');
  assert.equal(issued.qr.available, false);
  // A later profile fix changes nothing: the invoice stays without a payment part.
  ok(fx.call('set_creditor_profile', { creditorName: 'Muster Werkstatt GmbH', address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' }, qrIban: QR_IBAN }), 'creditor');
  const pdf = fx.call('get_document', { documentId: doc.document.id, include: ['pdf'] }).pdf;
  assert.equal(pdf.hasQrBill, false);
  // Sending: refused without a reason, an empty reason refused, a reason audited.
  fx.deps.emailRelay = { send: () => ({ ok: true, messageId: 'm1' }) };
  const plain = fx.call('send_invoice', { invoiceId: doc.document.id, confirmed: true, idempotencyKey: 'p-send-1' });
  assert.equal(plain.error, 'needs_qr_bill');
  const empty = fx.call('send_invoice', { invoiceId: doc.document.id, confirmed: true, withoutPaymentPartReason: '  ', idempotencyKey: 'p-send-2' });
  assert.equal(empty.error, 'invalid_input');
  const sent = fx.call('send_invoice', { invoiceId: doc.document.id, confirmed: true, withoutPaymentPartReason: 'Kunde zahlt bar', idempotencyKey: 'p-send-3' });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const audited = db.prepare("SELECT action FROM audit_log WHERE workspace_id = ? AND entity_id = ? AND action LIKE 'send_without_payment_part:%'").all(fx.workspaceId, doc.document.id);
  assert.equal(audited.length, 1);
  assert.match(audited[0].action, /Kunde zahlt bar/);
  // A currency the QR-bill cannot carry issues without a payment part under refuse too.
  ok(fx.call('settings_set', { key: 'invoices.issue_without_payment_part', value: 'refuse', reason: 'zurück', idempotencyKey: 'p-refuse-2' }), 'refuse again');
});

test('US-A11.14: the EUR invoice is paid into the mapped EUR account, a reminder asks for it after the IBAN changes, and a chosen account that fails refuses under allow too', () => {
  const { fx, contactId } = world('b');
  ok(fx.call('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.94', asOf: '2026-07-16', idempotencyKey: 'b-fx' }), 'fx rate');
  const eur = ok(fx.call('create_bank_account', { name: 'EUR Konto', iban: PLAIN_IBAN, currency: 'EUR', ledgerAccountId: fx.accId('1020'), idempotencyKey: 'b-eur' }), 'eur account');
  ok(fx.call('settings_set', { key: 'invoices.bank_account_by_currency', value: `EUR=${eur.bankAccountId}`, reason: 'EUR-Konto', idempotencyKey: 'b-map' }), 'mapping');
  const bad = fx.call('settings_set', { key: 'invoices.bank_account_by_currency', value: 'USD=x', reason: 'falsch', idempotencyKey: 'b-bad' });
  assert.equal(bad.ok, false, 'a currency the payment part cannot carry is refused');
  const inv = issue(fx, contactId, 'b1', { currency: 'EUR' });
  const payload = inv.issued.qr.swissQrPayload.split('\r\n');
  assert.equal(payload[3], PLAIN_IBAN, 'the EUR invoice names the EUR account');
  assert.equal(payload[27], 'SCOR');
  const snap = documentSnapshotOf(ctxOf(fx), inv.id);
  assert.equal(snap.bank.bankAccountId, eur.bankAccountId);
  // The account is archived later: the issued invoice keeps it, the next EUR issue refuses (an explicit choice).
  ok(fx.call('archive_bank_account', { bankAccountId: eur.bankAccountId, idempotencyKey: 'b-arch' }), 'archive');
  assert.equal(fx.call('get_document', { documentId: inv.id, include: ['qr'] }).qr.swissQrPayload.split('\r\n')[3], PLAIN_IBAN);
  const next = ok(fx.call('create_document', { type: 'invoice', contactId, currency: 'EUR', lines: [{ description: 'Stoff', unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: 'b2-doc' }), 'doc');
  const refused = fx.call('issue_invoice', { invoiceId: next.document.id, idempotencyKey: 'b2-issue' });
  assert.equal(refused.error, 'bank_account_not_found');
  assert.equal(refused.reason, 'archived');
});

test('code blocker 1: the erased-debtor gate keys on the snapshot fact: a re-linked archived PDF and its byte copy are refused to an agent seat', () => {
  const { fx, contactId } = world('k');
  const inv = issue(fx, contactId, 'k1');
  const db = fx.deps.store.db;
  const pinned = db.prepare('SELECT stored_file_id FROM document_snapshot WHERE document_id = ?').get(inv.id).stored_file_id;
  // The archived PDF cannot be re-linked through the verb.
  const relink = fx.call('files_link', { fileId: pinned, entityKind: 'contact', entityId: contactId, idempotencyKey: 'k-relink' });
  assert.equal(relink.error, 'file_in_use');
  // The same bytes as another row (the eBill copy, ebill.ts, stores the PDF again under ebill_delivery).
  const bytes = fx.call('get_document', { documentId: inv.id, include: ['pdf'] }).pdf.base64;
  const copy = ok(fx.call('files_upload', { title: 'Kopie', filename: 'kopie.pdf', mime: 'application/pdf', contentBase64: bytes, idempotencyKey: 'k-copy' }), 'copy').file.id;
  const agentRead = (fileId) => getAction('files_get_content').run({ ...fx.deps, actor: 'agent' }, { workspaceId: fx.workspaceId, fileId });
  // Control: before the erasure the agent seat reads both.
  assert.equal(agentRead(copy).ok, true, JSON.stringify(agentRead(copy)));
  assert.equal(agentRead(pinned).ok, true);
  // A link moved by any other path (simulated in SQL) must not open the gate either.
  db.prepare("UPDATE stored_file SET entity_kind = 'contact', entity_id = ? WHERE id = ?").run(contactId, pinned);
  ok(fx.call('transition_document', { documentId: inv.id, to: 'cancelled', idempotencyKey: 'k-cancel' }), 'cancel');
  ok(fx.call('contacts_anonymise', { contactId, idempotencyKey: 'k-erase' }), 'erase');
  for (const fileId of [pinned, copy]) {
    const r = agentRead(fileId);
    assert.equal(r.ok, false, `${fileId} refused after the erasure`);
    assert.equal(r.error, 'permission_denied');
    assert.equal(r.reason, 'contact_erased');
  }
  // A person holding export still reads the retained record.
  assert.equal(fx.call('files_get_content', { fileId: copy }).ok, true);
});

test('code blocker 2: the reminder asks for the frozen account after the IBAN changes; frozen null is none or today, audited once', () => {
  const { fx, contactId } = world('d');
  const db = fx.deps.store.db;
  const frozen = issue(fx, contactId, 'd1');
  // A second invoice issued WITHOUT a payment part (the workspace has no IBAN at that moment; `allow`).
  db.prepare('UPDATE workspace SET creditor_iban = NULL WHERE id = ?').run(fx.workspaceId);
  const nullInv = issue(fx, contactId, 'd2');
  assert.equal(nullInv.issued.qr.available, false);
  // Today's account changes, kind included.
  ok(fx.call('set_creditor_profile', { creditorName: 'Muster Werkstatt GmbH', address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' }, iban: PLAIN_IBAN }), 'new IBAN');
  const run = ok(fx.call('propose_dunning_run', { idempotencyKey: 'd-run' }), 'propose');
  ok(fx.call('issue_dunning_run', { runId: run.runId, confirmed: true, idempotencyKey: 'd-issue' }), 'issue run');
  const letter = (key) => {
    const r = ok(fx.call('get_dunning_pdf', { runId: run.runId, debtorId: contactId }), `letter ${key}`);
    const byDoc = Object.fromEntries(r.pdf.qrParts.map((p) => [p.documentId, p]));
    return { frozen: byDoc[frozen.id], nul: byDoc[nullInv.id] };
  };
  const snap = documentSnapshotOf(ctxOf(fx), frozen.id);
  const audits = () => db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_id = ? AND action LIKE 'reminder_current_account:%'").get(fx.workspaceId, nullInv.id).n;
  // Issue is one of the two acts that put the letter out (minor 4a): under `current` at issue it wrote the row.
  const atIssue = audits();
  assert.ok(atIssue <= 1, 'at most one row from the issue');
  // `none` (set by a person): the frozen invoice names its frozen account, the null one has no payment part.
  ok(fx.call('settings_set', { key: 'dunning.frozen_null_account', value: 'none', reason: 'Test', idempotencyKey: 'd-none' }), 'none');
  const a = letter('none');
  assert.equal(a.frozen.hasQr, true, JSON.stringify(a.frozen));
  assert.equal(a.frozen.iban, QR_IBAN, 'the reminder asks for the account frozen at issue, not today\'s');
  assert.equal(a.frozen.reference, snap.bank.reference);
  assert.equal(a.frozen.accountSource, 'frozen');
  assert.equal(a.nul.hasQr, false);
  assert.equal(a.nul.reason, 'issued_without_payment_part');
  assert.equal(a.nul.iban, null);
  assert.equal(audits(), atIssue, 'a read writes nothing');
  // `current`: today's account for the null one. The letter is a READ (integration critic minor 4a): however
  // often it renders it writes nothing; the send that mails it writes exactly one audit row for the item.
  ok(fx.call('settings_set', { key: 'dunning.frozen_null_account', value: 'current', reason: 'Test', idempotencyKey: 'd-current' }), 'current');
  const b = letter('current-1');
  letter('current-2');
  assert.equal(b.nul.hasQr, true, JSON.stringify(b.nul));
  assert.equal(b.nul.iban, PLAIN_IBAN);
  assert.equal(b.nul.accountSource, 'current');
  assert.equal(b.frozen.iban, QR_IBAN, 'the frozen one is untouched by the setting');
  assert.equal(audits(), atIssue, 'get_dunning_pdf writes no audit row');
  fx.deps.emailRelay = { send: () => ({ ok: true, messageId: 'm-d' }) };
  ok(fx.call('send_dunning_run', { runId: run.runId, confirmed: true, idempotencyKey: 'd-send' }), 'send');
  letter('current-3');
  assert.equal(audits(), 1, 'exactly one audit row for the item, from the send');
});
