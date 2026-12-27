/**
 * D236 Einkauf (slice D), ek-send-mail (US-D02.54): `po_mail` mails the FILED paper of the order's current state
 * (the order, an amendment, the Storno) through Verkauf's send seam, and never twice on a replayed key.
 *
 * Each test bites: the relay's call count, the dispatch rows and the order's mailed columns are read back, so a
 * missing guard (confirmation, idempotency, the attempt record, the filed bytes) turns the test red.
 * All fixtures are synthetic (invented names, example.invalid addresses).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace, recordingRelay } from '../api/support.mjs';

const call = (deps, name, input) => getAction(name).run(deps, input);

function must(res, what) {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

function seed(key, { email = 'einkauf@lieferant-muster.example' } = {}) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Mail Muster AG', `d236-mail-${key}`);
  const supplier = must(call(deps, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Schrauben Muster GmbH', ...(email ? { email } : {}), idempotencyKey: `${key}-v` }), 'vendor').contact.id;
  const po = must(call(deps, 'po_upsert', { workspaceId, supplierContactId: supplier, lines: [{ description: 'Schraube M4', qty: 10, unitPriceRappen: 25 }], idempotencyKey: `${key}-po` }), 'po_upsert').poId;
  return { deps, workspaceId, supplier, po };
}

const send = (s, key) => must(call(s.deps, 'po_send', { workspaceId: s.workspaceId, poId: s.po, idempotencyKey: key }), 'po_send');
const mail = (s, input) => call(s.deps, 'po_mail', { workspaceId: s.workspaceId, poId: s.po, confirmed: true, ...input });
const dispatches = (s) =>
  s.deps.store.db.prepare("SELECT outcome, degrade_reason AS reason, recipient_email AS email FROM dispatches WHERE workspace_id = ? AND document_kind = 'purchase_order' ORDER BY rowid").all(s.workspaceId);
const mailedCols = (s) => s.deps.store.db.prepare('SELECT mailed_at, mailed_to, mailed_file_id FROM purchase_order WHERE workspace_id = ? AND id = ?').get(s.workspaceId, s.po);

test('ek-send-mail: a sent order mails the PDF po_send filed, byte for byte, and records the send', () => {
  const s = seed('ok');
  const sent = send(s, 'ok-send');
  const relay = recordingRelay();
  s.deps.emailRelay = relay;
  const r = must(mail(s, { idempotencyKey: 'ok-1' }), 'po_mail');
  assert.equal(r.transmitted, true);
  assert.equal(r.document, 'order');
  assert.equal(r.fileId, sent.fileId, 'the paper that leaves is the one po_send filed');
  assert.equal(r.sentTo, 'einkauf@lieferant-muster.example');
  assert.equal(relay.sent.length, 1);
  const filed = must(call(s.deps, 'files_get_content', { workspaceId: s.workspaceId, fileId: sent.fileId }), 'files_get_content');
  assert.equal(relay.sent[0].pdfBase64, filed.contentBase64, 'the mailed bytes are the filed bytes');
  assert.match(relay.sent[0].subject, /^Bestellung /);
  assert.ok(relay.sent[0].body.includes(`Im Anhang finden Sie: ${relay.sent[0].subject}.`));
  assert.deepEqual(dispatches(s).map((d) => d.outcome), ['sent']);
  const cols = mailedCols(s);
  assert.equal(cols.mailed_to, 'einkauf@lieferant-muster.example');
  assert.equal(cols.mailed_file_id, sent.fileId);
  const got = must(call(s.deps, 'po_get', { workspaceId: s.workspaceId, poId: s.po }), 'po_get');
  assert.equal(got.po.mailedTo, 'einkauf@lieferant-muster.example');
});

test('ek-send-mail: a replayed key transmits nothing a second time and writes no second row', () => {
  const s = seed('idem');
  send(s, 'idem-send');
  const relay = recordingRelay();
  s.deps.emailRelay = relay;
  const a = must(mail(s, { idempotencyKey: 'idem-1' }), 'first');
  const b = must(mail(s, { idempotencyKey: 'idem-1' }), 'replay');
  assert.deepEqual(b, a);
  assert.equal(relay.sent.length, 1, 'one mail for one key');
  assert.equal(dispatches(s).length, 1, 'one dispatch row for one key');
  must(mail(s, { idempotencyKey: 'idem-2' }), 'a fresh key is a new, deliberate send');
  assert.equal(relay.sent.length, 2);
});

test('ek-send-mail: a transport that throws leaves send_outcome_unknown for that key, never a blind retry', () => {
  const s = seed('throw');
  send(s, 'throw-send');
  s.deps.emailRelay = { send() { throw new Error('relay hung up'); } };
  const thrown = mail(s, { idempotencyKey: 'throw-1' });
  assert.equal(thrown.ok, false, 'the throw guard answers a refusal');
  const relay = recordingRelay();
  s.deps.emailRelay = relay;
  const r = mail(s, { idempotencyKey: 'throw-1' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'send_outcome_unknown');
  assert.equal(relay.sent.length, 0, 'the unknown outcome is never retried under the same key');
  assert.equal(mailedCols(s).mailed_at, null);
});

test('ek-send-mail: a refusing relay clears the intent, the same key may try again', () => {
  const s = seed('refuse');
  send(s, 'refuse-send');
  s.deps.emailRelay = recordingRelay({ ok: false, reason: 'mailbox full' });
  const r = mail(s, { idempotencyKey: 'refuse-1' });
  assert.equal(r.error, 'email_send_failed');
  assert.equal(mailedCols(s).mailed_at, null);
  const relay = recordingRelay();
  s.deps.emailRelay = relay;
  must(mail(s, { idempotencyKey: 'refuse-1' }), 'the retry');
  assert.equal(relay.sent.length, 1);
  assert.deepEqual(dispatches(s).map((d) => d.outcome), ['failed', 'sent']);
});

test('ek-send-mail: P8, without confirmed and without the dial the call is needs_confirmation and mails nothing', () => {
  const s = seed('p8');
  send(s, 'p8-send');
  const relay = recordingRelay();
  s.deps.emailRelay = relay;
  const r = call(s.deps, 'po_mail', { workspaceId: s.workspaceId, poId: s.po, idempotencyKey: 'p8-1' });
  assert.equal(r.error, 'needs_confirmation');
  assert.equal(relay.sent.length, 0);
  assert.equal(dispatches(s).length, 0);
  assert.equal(mailedCols(s).mailed_at, null);
});

test('ek-send-mail: a draft is invalid_transition; no address is needs_supplier_email; no relay degrades honestly', () => {
  const draft = seed('draft');
  draft.deps.emailRelay = recordingRelay();
  assert.equal(mail(draft, { idempotencyKey: 'd-1' }).error, 'invalid_transition');

  const noMail = seed('nomail', { email: null });
  send(noMail, 'nm-send');
  noMail.deps.emailRelay = recordingRelay();
  assert.equal(mail(noMail, { idempotencyKey: 'nm-1' }).error, 'needs_supplier_email');
  assert.deepEqual(dispatches(noMail).map((d) => d.reason), ['needs_supplier_email']);

  const noRelay = seed('norelay');
  send(noRelay, 'nr-send');
  const r = mail(noRelay, { idempotencyKey: 'nr-1' });
  assert.equal(r.error, 'needs_email_config');
  assert.equal(r.transmitted, false);
  assert.equal(mailedCols(noRelay).mailed_at, null);
});

test('ek-send-mail (ek-po-cancel): a cancelled sent order mails its filed Storno; a cancelled draft has none', () => {
  const s = seed('storno');
  send(s, 'st-send');
  const cancelled = must(call(s.deps, 'po_cancel', { workspaceId: s.workspaceId, poId: s.po, reason: 'Lieferant liefert nicht', idempotencyKey: 'st-cancel' }), 'po_cancel');
  const relay = recordingRelay();
  s.deps.emailRelay = relay;
  const r = must(mail(s, { idempotencyKey: 'st-1' }), 'po_mail storno');
  assert.equal(r.document, 'storno');
  assert.equal(r.fileId, cancelled.stornoFileId, 'the Storno po_cancel filed is the one that leaves');
  assert.match(relay.sent[0].subject, /^Stornierung: Bestellung /);

  const d = seed('stdraft');
  call(d.deps, 'po_cancel', { workspaceId: d.workspaceId, poId: d.po, idempotencyKey: 'sd-cancel' });
  d.deps.emailRelay = recordingRelay();
  assert.equal(mail(d, { idempotencyKey: 'sd-1' }).error, 'invalid_transition');
});

test('ek-send-mail (ek-amd-notify): after an applied amendment the new revision is filed once and mailed', () => {
  const s = seed('amd');
  const sent = send(s, 'amd-send');
  const ws = s.workspaceId;
  const started = must(call(s.deps, 'po_revise', { workspaceId: ws, poId: s.po, idempotencyKey: 'amd-rev' }), 'po_revise');
  const lines = must(call(s.deps, 'po_get', { workspaceId: ws, poId: s.po }), 'po_get').lines;
  must(
    call(s.deps, 'po_amendment_update_lines', { workspaceId: ws, amendmentId: started.amendmentId, changes: [{ op: 'change', poLineId: lines[0].id, qty: 20 }], idempotencyKey: 'amd-upd' }),
    'po_amendment_update_lines',
  );
  must(call(s.deps, 'po_amendment_apply', { workspaceId: ws, amendmentId: started.amendmentId, idempotencyKey: 'amd-apply' }), 'po_amendment_apply');
  const relay = recordingRelay();
  s.deps.emailRelay = relay;
  const r = must(mail(s, { idempotencyKey: 'amd-1' }), 'po_mail amendment');
  assert.equal(r.document, 'amendment');
  assert.notEqual(r.fileId, sent.fileId, 'the amendment is its own filed paper');
  const name = s.deps.store.db.prepare('SELECT filename FROM stored_file WHERE workspace_id = ? AND id = ?').get(ws, r.fileId).filename;
  assert.match(name, /-rev2\.pdf$/);
  const again = must(mail(s, { idempotencyKey: 'amd-2' }), 'a second mail of the same revision');
  assert.equal(again.fileId, r.fileId, 'filed once: a second mail reuses the filed revision');
  const files = s.deps.store.db.prepare("SELECT COUNT(*) AS n FROM stored_file WHERE workspace_id = ? AND entity_kind = 'po' AND entity_id = ?").get(ws, s.po).n;
  assert.equal(files, 2, 'the order and its revision, nothing more');
});

test('ek-send-mail: §H-TENANT, another workspace cannot mail this order', () => {
  const s = seed('tenant');
  send(s, 't-send');
  const { workspaceId: other } = mintWorkspace(s.deps, 'Andere AG', 'd236-mail-other');
  s.deps.emailRelay = recordingRelay();
  const r = call(s.deps, 'po_mail', { workspaceId: other, poId: s.po, confirmed: true, idempotencyKey: 'x-1' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'not_found');
});
