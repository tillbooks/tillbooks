// US-A11.24 (sales errors S4 and S10): the mail that was previewed is the mail that leaves. Subject, text and language of
// `dispatch_preview` reach the transport and the log; a text saved in between is noticed. All data invented.
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { createWorkspace, setCreditorProfile } from '../../dist/core/setup/index.js';
import { seedTaxCodes } from '../../dist/core/vat/index.js';
import { paperMailBody } from '../../dist/core/customization/paperMail.js';
import { PIN_FOR_VERB, pinFor } from '../../dist/core/agent/vorschlagPin.js';
import { getAction } from '../../dist/api/registry.js';

const AT = '2026-12-14T09:00:00.000Z';
const ok = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);
let n = 0;
const key = () => `m${(n += 1)}`;

function book({ lang = 'fr-CH', relay = () => ({ ok: true }) } = {}) {
  let now = AT;
  const clock = { now: () => now };
  const store = new SqliteStore({ clock: fixedClock(AT) });
  const sent = [];
  const deps = { store, clock, ids: systemIdGen, actor: 'user_1', emailRelay: { send: (m) => (sent.push(m), relay(m)) } };
  const workspaceId = createWorkspace(deps, { name: 'Atelier Feldmann GmbH' }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids: systemIdGen });
  const { db } = store;
  seedTaxCodes(ctx);
  db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll', vat_registered = 1, mwst_no = 'CHE-123.456.788 MWST', posting_auto_issue = 1 WHERE id = ?").run(workspaceId);
  setCreditorProfile(ctx, { creditorName: 'Atelier Feldmann GmbH', address: { street: 'Wiesenweg', buildingNo: '12', zip: '9999', town: 'Musterwil', country: 'CH' }, qrIban: 'CH4431999123000889012' });
  const contact = (id, name, email, l) =>
    db.prepare(
      `INSERT INTO contact (id, workspace_id, party_role, name, email, address_street, address_house_no, address_zip, address_city, address_country, default_currency, payment_terms_days, lang, created_at)
       VALUES (?, ?, 'customer', ?, ?, 'Musterstrasse', '5', '9998', 'Beispielen', 'CH', 'CHF', 30, ?, ?)`,
    ).run(id, workspaceId, name, email, l, AT);
  contact('ct_1', 'Fiktivglas AG', 'post@fiktivglas.example', lang);
  contact('ct_2', 'Musterholz AG', 'post@musterholz.example', 'de-CH');
  const run = (verb, input) => getAction(verb).run(deps, { workspaceId, ...input });
  const invoice = (contactId = 'ct_1') => {
    const id = ok(run('create_document', { type: 'invoice', contactId, currency: 'CHF', lines: [{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: key() })).document.id;
    ok(run('issue_invoice', { invoiceId: id, idempotencyKey: key() }));
    return id;
  };
  const logged = () => db.prepare('SELECT * FROM dispatches WHERE workspace_id = ? ORDER BY rowid').all(workspaceId);
  const save = (documentKind, locale, subject, body) => ok(run('dispatch_text_upsert', { documentKind, locale, subject, body }));
  return { ctx, db, deps, run, sent, invoice, logged, save, later: (at) => { now = at; } };
}
/** The words of a preview, of a mail and of a log row, in one shape. */
const ofPreview = (m) => [m.recipient, m.subject, m.body];
const ofMail = (m) => [m.to, m.subject, m.body];
const ofLog = (r) => [r.recipient_email, r.subject_resolved, r.body_resolved];

test('send_invoice mails the built-in text of the preview, in the language of the paper, and logs it', () => {
  const b = book();
  const id = b.invoice();
  const preview = ok(b.run('dispatch_preview', { documentKind: 'invoice', documentId: id }));
  const m = preview.messages[0];
  assert.deepEqual([m.locale, m.defaulted, m.subject], ['fr-CH', true, 'Facture R-2026-0001 de Atelier Feldmann GmbH']);
  assert.match(m.body, /^Bonjour Fiktivglas AG\n\nVous trouverez en annexe la facture R-2026-0001 de CHF 108\.10, payable au 13\.01\.2027\./);
  ok(b.run('send_invoice', { invoiceId: id, expectPreviewSha256: preview.previewSha256, idempotencyKey: key() }));
  assert.deepEqual(b.sent.map(ofMail), [ofPreview(m)]);
  const [row] = b.logged();
  assert.deepEqual([ofLog(row), row.locale, row.dispatch_text_defaulted, row.outcome], [ofPreview(m), 'fr-CH', 1, 'sent']);
});

test('an own subject and text leave as saved, filled in; the log says it was not the built-in one', () => {
  const b = book();
  b.save('invoice', 'fr-CH', 'Votre facture {{invoice_number}}', 'Chère équipe {{contact_name}}\nMontant: {{amount_total}}');
  b.save('invoice', 'de-CH', 'Falsche Sprache', 'Falsche Sprache');
  const id = b.invoice();
  ok(b.run('send_invoice', { invoiceId: id, idempotencyKey: key() }));
  assert.deepEqual(b.sent.map(ofMail), [['post@fiktivglas.example', 'Votre facture R-2026-0001', 'Chère équipe Fiktivglas AG\nMontant: CHF 108.10']]);
  assert.equal(b.logged()[0].dispatch_text_defaulted, 0);
});

test('mail and log keep the language the paper was issued in when the contact changes language', () => {
  const b = book();
  const id = b.invoice();
  b.db.prepare("UPDATE contact SET lang = 'it-CH' WHERE id = 'ct_1'").run();
  ok(b.run('send_invoice', { invoiceId: id, idempotencyKey: key() }));
  assert.match(b.sent[0].subject, /^Facture /);
  assert.equal(b.logged()[0].locale, 'fr-CH');
});

test('a paper in the fixed language of its template is mailed in that language', () => {
  const b = book();
  const t = ok(b.run('create_document_template', { documentKind: 'invoice', name: 'Fest', languageMode: 'fixed', fixedLocale: 'en', idempotencyKey: key() }));
  ok(b.run('set_default_document_template', { documentKind: 'invoice', templateId: t.template.templateId, idempotencyKey: key() }));
  const id = b.invoice();
  ok(b.run('send_invoice', { invoiceId: id, idempotencyKey: key() }));
  assert.match(b.sent[0].subject, /^Invoice R-2026-0001 from /);
  assert.equal(b.logged()[0].locale, 'en');
});

test('a text saved after the preview refuses the send, and nothing leaves', () => {
  const b = book();
  const id = b.invoice();
  const { previewSha256 } = ok(b.run('dispatch_preview', { documentKind: 'invoice', documentId: id }));
  b.save('invoice', 'fr-CH', 'Autre objet', 'Autre texte');
  const r = b.run('send_invoice', { invoiceId: id, expectPreviewSha256: previewSha256, idempotencyKey: key() });
  assert.deepEqual([r.ok, r.error], [false, 'preview_stale']);
  assert.equal(b.sent.length, 0);
  assert.equal(b.logged().length, 0);
});

test('a waiting proposal to send is pinned to the saved text of the recipient, no other language', () => {
  const b = book();
  const id = b.invoice();
  assert.ok(PIN_FOR_VERB.send_invoice.some((p) => p.record === 'mail_text_invoice'));
  const digest = () => JSON.stringify(pinFor(b.ctx, 'send_invoice', { invoiceId: id }));
  const before = digest();
  b.save('invoice', 'de-CH', 'Andere Sprache', 'Andere Sprache');
  assert.equal(digest(), before);
  b.save('invoice', 'fr-CH', 'Autre objet', 'Autre texte');
  assert.notEqual(digest(), before);
});

test('a mail that left while its records did not land is logged with the words it left with', () => {
  const b = book();
  const id = b.invoice();
  const k = key();
  b.db.exec("CREATE TRIGGER stop_log BEFORE INSERT ON dispatches BEGIN SELECT RAISE(ABORT, 'stopped'); END");
  assert.equal(b.run('send_invoice', { invoiceId: id, idempotencyKey: k }).ok, false);
  b.db.exec('DROP TRIGGER stop_log');
  b.save('invoice', 'fr-CH', 'Autre objet', 'Autre texte');
  ok(b.run('send_invoice', { invoiceId: id, idempotencyKey: k }));
  assert.equal(b.sent.length, 1);
  assert.deepEqual(ofLog(b.logged()[0]), ofMail(b.sent[0]));
  assert.match(b.sent[0].subject, /^Facture /);
});

test('a refused transport logs the words that did not leave; a cancelled invoice has none and is not sent', () => {
  const b = book({ relay: () => ({ ok: false, reason: 'relay_down' }) });
  const id = b.invoice();
  assert.equal(b.run('send_invoice', { invoiceId: id, idempotencyKey: key() }).error, 'email_send_failed');
  assert.deepEqual([ofLog(b.logged()[0]), b.logged()[0].outcome], [ofMail(b.sent[0]), 'failed']);
  ok(b.run('transition_document', { documentId: id, to: 'cancelled', idempotencyKey: key() }));
  assert.equal(b.run('send_invoice', { invoiceId: id, idempotencyKey: key() }).ok, false);
  assert.equal(b.sent.length, 1);
});

test('send_dunning_run mails each debtor the text of the preview, in that debtor\'s language', () => {
  const b = book();
  b.save('dunning_run', 'de-CH', 'Mahnung an {{contact_name}}', 'Offen: {{overdue_total}} zu {{invoice_numbers}}');
  b.invoice('ct_1');
  b.invoice('ct_2');
  b.later('2027-02-20T09:00:00.000Z');
  const { runId } = ok(b.run('propose_dunning_run', { idempotencyKey: key() }));
  ok(b.run('issue_dunning_run', { runId, confirmed: true, idempotencyKey: key() }));
  const preview = ok(b.run('dispatch_preview', { documentKind: 'dunning_run', runId }));
  assert.deepEqual(preview.messages.map((m) => [m.locale, m.defaulted]).sort(), [['de-CH', false], ['fr-CH', true]]);
  ok(b.run('send_dunning_run', { runId, confirmed: true, expectPreviewSha256: preview.previewSha256, idempotencyKey: key() }));
  const sort = (rows) => rows.sort((x, y) => (x[0] < y[0] ? -1 : 1));
  assert.deepEqual(sort(b.sent.map(ofMail)), sort(preview.messages.map(ofPreview)));
  assert.deepEqual(sort(b.logged().map(ofLog)), sort(preview.messages.map(ofPreview)));
  const german = b.sent.find((m) => m.to === 'post@musterholz.example');
  assert.deepEqual([german.subject, german.body], ['Mahnung an Musterholz AG', 'Offen: CHF 108.10 zu R-2026-0002']);
  assert.deepEqual(b.logged().map((r) => [r.contact_id, r.locale]).sort(), [['ct_1', 'fr-CH'], ['ct_2', 'de-CH']]);
});

test('the built-in subject of a reminder says which one it is, in the preview and in the mail', () => {
  const b = book();
  b.invoice('ct_2');
  const subjects = ['2027-02-20', '2027-04-20', '2027-06-20'].map((day) => {
    b.later(`${day}T09:00:00.000Z`);
    const { runId } = ok(b.run('propose_dunning_run', { idempotencyKey: key() }));
    ok(b.run('issue_dunning_run', { runId, confirmed: true, idempotencyKey: key() }));
    const [shown] = ok(b.run('dispatch_preview', { documentKind: 'dunning_run', runId })).messages;
    ok(b.run('send_dunning_run', { runId, confirmed: true, idempotencyKey: key() }));
    assert.equal(b.sent.at(-1).subject, shown.subject);
    return shown.subject;
  });
  assert.deepEqual(subjects, ['Zahlungserinnerung von Atelier Feldmann GmbH', '2. Mahnung von Atelier Feldmann GmbH', '3. und letzte Mahnung von Atelier Feldmann GmbH']);
});

test('the mails without a text of their own name their paper in its language', () => {
  const b = book();
  assert.equal(paperMailBody(b.ctx, 'de-CH', 'Lieferschein LS-1'), 'Guten Tag\n\nIm Anhang finden Sie: Lieferschein LS-1.\n\nFreundliche Grüsse\nAtelier Feldmann GmbH');
  assert.match(paperMailBody(b.ctx, 'fr-CH', 'X'), /^Bonjour\n\nVous trouverez en annexe : X\./);
  assert.match(paperMailBody(b.ctx, 'it-CH', 'X'), /^Buongiorno\n\nIn allegato trova: X\./);
  assert.match(paperMailBody(b.ctx, 'en', 'X'), /^Hello\n\nPlease find attached: X\./);
});
