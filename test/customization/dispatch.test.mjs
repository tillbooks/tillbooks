/**
 * G05 §10, dispatch texts and the cross-document send log (spec §10.7 / §10.8).
 *
 * What this suite holds, in the spec's own order: the save-time `unknown_variable` refusal per
 * kind naming the valid set; the naturally-idempotent claim TESTED (a value-identical re-upsert
 * leaves the row byte-identical, `updated_at` included); the built-in default fallback (a preview
 * never fails for lack of a saved text, and says `defaulted`); the preview's per-recipient
 * cardinality (one message per debtor on a run) and the OWNING verbs' P9 flag names; the log rows
 * the three send verbs append (sent / degraded / failed / artifact_created), that an idempotent
 * retry appends NO second row, and that the run-level transport degradation is logged; §H-TENANT
 * on both new tables; the G00 saved-view seam on `list_dispatches`; and the P3-by-omission /
 * append-only guards asserted STRUCTURALLY over the module's own source, because the invariant
 * ("no path to A02/A14, no engine write mutates a `dispatches` row") is about what the code cannot
 * do, and the cheapest honest probe is that the code does not say it.
 *
 * That the mail which leaves is the previewed one is `mail-body.test.mjs` (US-A11.24).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { DISPATCH_VARIABLES } from '../../dist/core/customization/index.js';
import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace, recordingRelay } from '../api/support.mjs';

const call = (deps, name, input) => getAction(name).run(deps, input);

function must(res, what) {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

function world(key = 'dsp') {
  const deps = freshDeps();
  const ws = mintWorkspace(deps, 'Versand AG', `${key}-ws`);
  return { deps, ...ws };
}

/** An issued CHF invoice for a contact (optionally without an email), returning both ids. */
function issuedInvoice(deps, workspaceId, seed, { email = 'kunde@example.ch' } = {}) {
  must(call(deps, 'vat_seed_defaults', { workspaceId }), 'vat_seed_defaults');
  must(call(deps, 'set_vat_method', { workspaceId, vatMethod: 'effektiv', vatAccounting: 'soll' }), 'set_vat_method');
  must(
    call(deps, 'set_creditor_profile', {
      workspaceId,
      creditorName: 'Versand AG',
      address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' },
      qrIban: 'CH4431999123000889012',
    }),
    'set_creditor_profile',
  );
  const contact = must(
    call(deps, 'create_contact', {
      workspaceId,
      partyRole: 'customer',
      name: 'Muster GmbH',
      address: { street: 'Musterstrasse', houseNo: '5', zip: '3000', city: 'Bern', country: 'CH' },
      ...(email === null ? {} : { email }),
      idempotencyKey: `${seed}-contact`,
    }),
    'create_contact',
  ).contact.id;
  const doc = must(
    call(deps, 'create_document', {
      workspaceId,
      type: 'invoice',
      contactId: contact,
      currency: 'CHF',
      dueDate: '2026-08-15',
      lines: [{ description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }],
      idempotencyKey: `${seed}-doc`,
    }),
    'create_document',
  ).document.id;
  must(call(deps, 'issue_invoice', { workspaceId, invoiceId: doc, idempotencyKey: `${seed}-issue` }), 'issue_invoice');
  return { contactId: contact, invoiceId: doc };
}

function rows(deps, workspaceId) {
  return deps.store.db
    .prepare('SELECT * FROM dispatches WHERE workspace_id = ? ORDER BY rowid')
    .all(workspaceId);
}

// --- dispatch_text_upsert: the save-time control -------------------------------------------------

test('G05 §10: an unknown variable is refused at SAVE time, naming the offender and the valid set', () => {
  const { deps, workspaceId } = world('uv');
  for (const kind of ['invoice', 'quote', 'dunning_run']) {
    const res = call(deps, 'dispatch_text_upsert', {
      workspaceId,
      documentKind: kind,
      locale: 'de-CH',
      subject: 'Betreff {{not_a_variable}}',
      body: 'Text.',
    });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'unknown_variable');
    assert.equal(res.variable, 'not_a_variable');
    assert.deepEqual(res.valid, [...DISPATCH_VARIABLES[kind]], `${kind} names its own registry`);
  }
  // Nothing was written on any refusal.
  const n = deps.store.db.prepare('SELECT COUNT(*) AS n FROM dispatch_texts WHERE workspace_id = ?').get(workspaceId).n;
  assert.equal(n, 0);
});

test('G05 §10: credit_note has no dispatch text by design, and a bad locale is refused', () => {
  const { deps, workspaceId } = world('cn');
  const kind = call(deps, 'dispatch_text_upsert', {
    workspaceId,
    documentKind: 'credit_note',
    locale: 'de-CH',
    subject: 'S',
    body: 'B',
  });
  assert.equal(kind.ok, false);
  assert.equal(kind.error, 'unknown_document_kind');
  const locale = call(deps, 'dispatch_text_upsert', {
    workspaceId,
    documentKind: 'invoice',
    locale: 'de-DE',
    subject: 'S',
    body: 'B',
  });
  assert.equal(locale.ok, false);
  assert.equal(locale.error, 'invalid_locale');
});

test('G05 §10: a value-identical re-upsert is a FULL no-op (row byte-identical, updated_at included)', () => {
  const { deps, workspaceId } = world('noop');
  const input = {
    workspaceId,
    documentKind: 'invoice',
    locale: 'de-CH',
    subject: 'Rechnung {{invoice_number}}',
    body: 'Guten Tag {{contact_name}}',
  };
  must(call(deps, 'dispatch_text_upsert', input), 'first upsert');
  const before = deps.store.db.prepare('SELECT * FROM dispatch_texts WHERE workspace_id = ?').all(workspaceId);
  const second = must(call(deps, 'dispatch_text_upsert', input), 'second upsert');
  assert.equal(second.unchanged, true);
  const after = deps.store.db.prepare('SELECT * FROM dispatch_texts WHERE workspace_id = ?').all(workspaceId);
  assert.deepEqual(after, before, 'the value-identical re-upsert touched the row');

  // A CHANGED value re-asserts the slot (still one row) and moves updated_at.
  must(call(deps, 'dispatch_text_upsert', { ...input, body: 'Neuer Text {{contact_name}}' }), 'changed upsert');
  const changed = deps.store.db.prepare('SELECT * FROM dispatch_texts WHERE workspace_id = ?').all(workspaceId);
  assert.equal(changed.length, 1, 'the slot accumulated a second row');
  assert.equal(changed[0].body, 'Neuer Text {{contact_name}}');
});

// --- dispatch_preview: the pure read -------------------------------------------------------------

test('G05 §10: the sample preview resolves the saved text, and the built-in default when none is saved', () => {
  const { deps, workspaceId } = world('pv');
  const before = must(call(deps, 'dispatch_preview', { workspaceId, documentKind: 'invoice' }), 'default preview');
  assert.equal(before.sample, true);
  assert.equal(before.messages.length, 1);
  assert.equal(before.messages[0].defaulted, true, 'no saved text: the built-in default answers');
  assert.ok(before.messages[0].subject.length > 0);
  assert.ok(!before.messages[0].subject.includes('{{'), 'sample variables are filled');

  must(
    call(deps, 'dispatch_text_upsert', {
      workspaceId,
      documentKind: 'invoice',
      locale: 'de-CH',
      subject: 'Eigener Betreff {{invoice_number}}',
      body: 'Eigener Text {{contact_name}}',
    }),
    'upsert',
  );
  const after = must(call(deps, 'dispatch_preview', { workspaceId, documentKind: 'invoice' }), 'saved preview');
  assert.equal(after.messages[0].defaulted, false);
  assert.ok(after.messages[0].subject.startsWith('Eigener Betreff'));
});

test('G05 §10: a real-invoice preview fills the variables from the read model and mutates nothing', () => {
  const { deps, workspaceId } = world('pvi');
  const { contactId, invoiceId } = issuedInvoice(deps, workspaceId, 'pvi');
  must(
    call(deps, 'dispatch_text_upsert', {
      workspaceId,
      documentKind: 'invoice',
      locale: 'de-CH',
      subject: 'Rechnung {{invoice_number}} über {{amount_total}}',
      body: 'Guten Tag {{contact_name}}, fällig am {{due_date}}.',
    }),
    'upsert',
  );
  const snap = JSON.stringify(deps.store.db.prepare('SELECT * FROM dispatches').all());
  const res = must(
    call(deps, 'dispatch_preview', { workspaceId, documentKind: 'invoice', documentId: invoiceId }),
    'preview',
  );
  assert.equal(res.messages.length, 1);
  const msg = res.messages[0];
  assert.equal(msg.contactId, contactId);
  assert.equal(msg.recipient, 'kunde@example.ch');
  // CHF 1'000.00 net + 8.1% MWST = CHF 1'081.00, the read model's own already-computed total.
  assert.match(msg.subject, /^Rechnung R-\d{4}-\d+ über CHF 1'081\.00$/);
  assert.equal(msg.body, 'Guten Tag Muster GmbH, fällig am 15.08.2026.');
  assert.deepEqual(msg.flags, []);
  assert.equal(
    JSON.stringify(deps.store.db.prepare('SELECT * FROM dispatches').all()),
    snap,
    'the preview wrote a log row',
  );
});

test("G05 §10: a missing recipient email carries the OWNING verb's flag name, never a synonym", () => {
  const { deps, workspaceId } = world('flag');
  const { invoiceId } = issuedInvoice(deps, workspaceId, 'flag', { email: null });
  const res = must(
    call(deps, 'dispatch_preview', { workspaceId, documentKind: 'invoice', documentId: invoiceId }),
    'preview',
  );
  assert.deepEqual(res.messages[0].flags, ['needs_customer_email'], "A11's own P9 name");
});

test('G05 §10: a dunning-run preview yields one message per debtor, narrowable to one via contactId', () => {
  const { deps, workspaceId } = world('pvd');
  // Two overdue debtors, one run. The fixture clock is 2026-07-16; due 2026-06-01 is 45 days over.
  must(call(deps, 'vat_seed_defaults', { workspaceId }), 'vat');
  must(call(deps, 'set_vat_method', { workspaceId, vatMethod: 'effektiv', vatAccounting: 'soll' }), 'method');
  const debtor = (name, key) =>
    must(
      call(deps, 'create_contact', { workspaceId, partyRole: 'customer', name, email: `${key}@example.ch`, idempotencyKey: key }),
      'create_contact',
    ).contact.id;
  const a = debtor('Alpha AG', 'pvd-a');
  const b = debtor('Beta AG', 'pvd-b');
  for (const [contactId, key] of [
    [a, 'pvd-doc-a'],
    [b, 'pvd-doc-b'],
  ]) {
    const doc = must(
      call(deps, 'create_document', {
        workspaceId,
        type: 'invoice',
        contactId,
        currency: 'CHF',
        dueDate: '2026-06-01',
        lines: [{ description: 'Beratung', unitPriceMinor: 50000, taxCode: 'UST81' }],
        idempotencyKey: key,
      }),
      'create_document',
    ).document.id;
    must(call(deps, 'issue_invoice', { workspaceId, invoiceId: doc, idempotencyKey: `${key}-i` }), 'issue');
  }
  const runId = must(call(deps, 'propose_dunning_run', { workspaceId, idempotencyKey: 'pvd-run' }), 'propose').runId;
  const all = must(call(deps, 'dispatch_preview', { workspaceId, documentKind: 'dunning_run', runId }), 'preview');
  assert.equal(all.messages.length, 2, 'one message per debtor');
  assert.ok(all.messages.every((m) => m.subject.length > 0 && !m.subject.includes('{{')));
  const narrowed = must(
    call(deps, 'dispatch_preview', { workspaceId, documentKind: 'dunning_run', runId, contactId: b }),
    'narrowed preview',
  );
  assert.equal(narrowed.messages.length, 1);
  assert.equal(narrowed.messages[0].contactId, b);
});

// --- The send log: what the three send verbs append ----------------------------------------------

test('G05 §10: send_invoice logs ONE sent row in the same write, and a same-key retry never double-logs', () => {
  const { deps, workspaceId } = world('si');
  const { contactId, invoiceId } = issuedInvoice(deps, workspaceId, 'si');
  // The saved text drives the send (US-A11.24), and the log says what actually left.
  must(
    call(deps, 'dispatch_text_upsert', {
      workspaceId,
      documentKind: 'invoice',
      locale: 'de-CH',
      subject: 'Eigener Betreff {{invoice_number}}',
      body: 'Eigener Text',
    }),
    'upsert',
  );
  deps.emailRelay = recordingRelay();
  const input = { workspaceId, invoiceId, confirmed: true, idempotencyKey: 'si-send' };
  const first = must(call(deps, 'send_invoice', input), 'send_invoice');
  assert.equal(first.transmitted, true);
  const logged = rows(deps, workspaceId);
  assert.equal(logged.length, 1);
  assert.equal(logged[0].document_kind, 'invoice');
  assert.equal(logged[0].document_id, invoiceId);
  assert.equal(logged[0].contact_id, contactId);
  assert.equal(logged[0].recipient_email, 'kunde@example.ch');
  assert.equal(logged[0].channel, 'smtp');
  assert.equal(logged[0].outcome, 'sent');
  assert.equal(logged[0].dispatch_text_defaulted, 0);
  assert.equal(logged[0].subject_resolved, 'Eigener Betreff R-2026-0001');
  assert.equal(logged[0].body_resolved, 'Eigener Text');
  assert.deepEqual([deps.emailRelay.sent[0].subject, deps.emailRelay.sent[0].body], [logged[0].subject_resolved, logged[0].body_resolved], 'the row records what left');

  const replay = must(call(deps, 'send_invoice', input), 'replay');
  assert.deepEqual(replay, first, 'the replay returns the original result');
  assert.equal(rows(deps, workspaceId).length, 1, 'the retried send appended a second log row');
  assert.equal(deps.emailRelay.sent.length, 1, 'the retry transmitted');
});

test('G05 §10: a send_invoice with no transport logs a degraded row with the P9 reason, refusal unchanged', () => {
  const { deps, workspaceId } = world('deg');
  const { invoiceId } = issuedInvoice(deps, workspaceId, 'deg');
  const res = call(deps, 'send_invoice', { workspaceId, invoiceId, confirmed: true, idempotencyKey: 'deg-1' });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'needs_email_config');
  assert.equal(res.transmitted, false);
  const logged = rows(deps, workspaceId);
  assert.equal(logged.length, 1);
  assert.equal(logged[0].outcome, 'degraded');
  assert.equal(logged[0].degrade_reason, 'needs_email_config');
});

test('G05 §10: a failed transport logs a failed row with the transport reason', () => {
  const { deps, workspaceId } = world('fail');
  const { invoiceId } = issuedInvoice(deps, workspaceId, 'fail');
  deps.emailRelay = recordingRelay({ ok: false, reason: 'smtp_down' });
  const res = call(deps, 'send_invoice', { workspaceId, invoiceId, confirmed: true, idempotencyKey: 'fail-1' });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'email_send_failed');
  const logged = rows(deps, workspaceId);
  assert.equal(logged.length, 1);
  assert.equal(logged[0].outcome, 'failed');
  assert.equal(logged[0].degrade_reason, 'smtp_down');
});

test('G05 §10: quotes_send logs artifact_only/artifact_created (the designed OSS completion), replay-safe', () => {
  const { deps, workspaceId } = world('qs');
  const contactId = must(
    call(deps, 'create_contact', { workspaceId, partyRole: 'customer', name: 'Offerte AG', idempotencyKey: 'qs-c' }),
    'create_contact',
  ).contact.id;
  const quoteId = must(
    call(deps, 'quotes_create', {
      workspaceId,
      contactId,
      validUntil: '2027-01-31',
      lines: [{ description: 'Leistung', unitPriceMinor: 20000 }],
      idempotencyKey: 'qs-q',
    }),
    'quotes_create',
  ).document.id;
  const input = { workspaceId, quoteId, idempotencyKey: 'qs-send' };
  const sent = must(call(deps, 'quotes_send', input), 'quotes_send');
  assert.equal(sent.transmitted, false);
  const logged = rows(deps, workspaceId);
  assert.equal(logged.length, 1);
  assert.equal(logged[0].document_kind, 'quote');
  assert.equal(logged[0].channel, 'artifact_only');
  assert.equal(logged[0].outcome, 'artifact_created');
  assert.equal(logged[0].contact_id, contactId);
  must(call(deps, 'quotes_send', input), 'replay');
  assert.equal(rows(deps, workspaceId).length, 1, 'the replay double-logged');
});

test('G05 §10: send_dunning_run logs one row per debtor when sent, and one degraded row when no transport exists', () => {
  const { deps, workspaceId } = world('sdr');
  const { invoiceId } = issuedInvoice(deps, workspaceId, 'sdr');
  // Make it overdue by re-dating: cheaper than a second fixture; the run derives from the OP list.
  deps.store.db
    .prepare('UPDATE document SET due_date = ? WHERE workspace_id = ? AND id = ?')
    .run('2026-06-01', workspaceId, invoiceId);
  const runId = must(call(deps, 'propose_dunning_run', { workspaceId, idempotencyKey: 'sdr-p' }), 'propose').runId;
  must(call(deps, 'issue_dunning_run', { workspaceId, runId, confirmed: true, idempotencyKey: 'sdr-i' }), 'issue');

  // No transport: the run-level degradation is one log row with the verb's own reason.
  const degraded = call(deps, 'send_dunning_run', { workspaceId, runId, confirmed: true, idempotencyKey: 'sdr-s1' });
  assert.equal(degraded.ok, false);
  assert.equal(degraded.error, 'needs_email_config');
  let logged = rows(deps, workspaceId).filter((r) => r.document_kind === 'dunning_run');
  assert.equal(logged.length, 1);
  assert.equal(logged[0].outcome, 'degraded');
  assert.equal(logged[0].degrade_reason, 'needs_email_config');
  assert.equal(logged[0].dunning_run_id, runId);

  // With a transport, the debtor's letter goes and the sent row carries the letter's own subject.
  deps.emailRelay = recordingRelay();
  const sent = must(call(deps, 'send_dunning_run', { workspaceId, runId, confirmed: true, idempotencyKey: 'sdr-s2' }), 'send');
  assert.equal(sent.transmitted, 1);
  logged = rows(deps, workspaceId).filter((r) => r.document_kind === 'dunning_run' && r.outcome === 'sent');
  assert.equal(logged.length, 1);
  assert.equal(logged[0].recipient_email, 'kunde@example.ch');
  assert.equal(logged[0].subject_resolved, deps.emailRelay.sent[0].subject);

  // The same-key replay of the fully sent run appends nothing.
  must(call(deps, 'send_dunning_run', { workspaceId, runId, confirmed: true, idempotencyKey: 'sdr-s2' }), 'replay');
  assert.equal(
    rows(deps, workspaceId).filter((r) => r.document_kind === 'dunning_run').length,
    2,
    'the replay double-logged',
  );
});

// --- list_dispatches: the Protokoll read model ---------------------------------------------------

test('G05 §10: list_dispatches filters by outcome and kind, returns the saved texts, and applies a saved view', () => {
  const { deps, workspaceId } = world('ls');
  const contactId = must(
    call(deps, 'create_contact', { workspaceId, partyRole: 'customer', name: 'Liste AG', idempotencyKey: 'ls-c' }),
    'create_contact',
  ).contact.id;
  const quoteId = must(
    call(deps, 'quotes_create', {
      workspaceId,
      contactId,
      validUntil: '2027-01-31',
      lines: [{ description: 'Leistung', unitPriceMinor: 20000 }],
      idempotencyKey: 'ls-q',
    }),
    'quotes_create',
  ).document.id;
  must(call(deps, 'quotes_send', { workspaceId, quoteId, idempotencyKey: 'ls-send' }), 'quotes_send');
  must(
    call(deps, 'dispatch_text_upsert', { workspaceId, documentKind: 'quote', locale: 'en', subject: 'Quote {{quote_number}}', body: 'Hello {{contact_name}}' }),
    'upsert',
  );

  const all = must(call(deps, 'list_dispatches', { workspaceId }), 'list');
  assert.equal(all.dispatches.length, 1);
  assert.equal(all.dispatches[0].outcome, 'artifact_created');
  // The row says who and what in words: the contact's name and the number the send assigned.
  const number = deps.store.db.prepare('SELECT number FROM document WHERE workspace_id = ? AND id = ?').get(workspaceId, quoteId).number;
  assert.match(number, /\S/);
  assert.equal(all.dispatches[0].contactName, 'Liste AG');
  assert.equal(all.dispatches[0].documentNumber, number);
  assert.equal(all.dispatches[0].dunningRunDate, null);
  assert.equal(all.texts.length, 1, 'the saved slots ride the same read (the §10.5 list shape)');

  const none = must(call(deps, 'list_dispatches', { workspaceId, outcome: 'failed' }), 'filtered');
  assert.equal(none.dispatches.length, 0);
  const badOutcome = call(deps, 'list_dispatches', { workspaceId, outcome: 'exploded' });
  assert.equal(badOutcome.ok, false);

  // The G00 seam, both halves: the stored filter applies, an explicit filter wins over it.
  const viewId = must(
    call(deps, 'create_saved_view', {
      workspaceId,
      entityKind: 'dispatch',
      name: 'Nur Fehlgeschlagene',
      filters: { outcome: 'failed' },
      idempotencyKey: 'ls-view',
    }),
    'create_saved_view',
  ).savedView.viewId;
  const viewed = must(call(deps, 'list_dispatches', { workspaceId, savedViewId: viewId }), 'via view');
  assert.equal(viewed.dispatches.length, 0, 'the stored outcome filter applied');
  const overridden = must(
    call(deps, 'list_dispatches', { workspaceId, savedViewId: viewId, outcome: 'artifact_created' }),
    'explicit over view',
  );
  assert.equal(overridden.dispatches.length, 1, 'the explicit filter won');
});

test('H-TENANT: dispatch texts and log rows are invisible across the workspace boundary', () => {
  const { deps, workspaceId } = world('t1');
  const other = mintWorkspace(deps, 'Fremd AG', 't2-ws').workspaceId;
  must(
    call(deps, 'dispatch_text_upsert', { workspaceId, documentKind: 'invoice', locale: 'de-CH', subject: 'S', body: 'B' }),
    'upsert',
  );
  const contactId = must(
    call(deps, 'create_contact', { workspaceId, partyRole: 'customer', name: 'Grenze AG', idempotencyKey: 't1-c' }),
    'create_contact',
  ).contact.id;
  const quoteId = must(
    call(deps, 'quotes_create', {
      workspaceId,
      contactId,
      validUntil: '2027-01-31',
      lines: [{ description: 'Leistung', unitPriceMinor: 20000 }],
      idempotencyKey: 't1-q',
    }),
    'quotes_create',
  ).document.id;
  must(call(deps, 'quotes_send', { workspaceId, quoteId, idempotencyKey: 't1-send' }), 'quotes_send');

  const foreign = must(call(deps, 'list_dispatches', { workspaceId: other }), 'foreign list');
  assert.equal(foreign.dispatches.length, 0);
  // The resolved words are tenant-bound too: a row of the other company that points at this company's contact and
  // document (forced by hand, no verb writes one) lists without a name and without a number.
  deps.store.db
    .prepare(
      `INSERT INTO dispatches (id, workspace_id, document_kind, document_id, contact_id, channel, locale, subject_resolved, body_resolved, outcome, actor, sent_at)
       VALUES ('dsp_forced', ?, 'quote', ?, ?, 'artifact_only', 'de-CH', '', '', 'artifact_created', 'studio', '2026-07-16T00:00:00.000Z')`,
    )
    .run(other, quoteId, contactId);
  const forced = must(call(deps, 'list_dispatches', { workspaceId: other }), 'forced list').dispatches[0];
  assert.equal(forced.dispatchId, 'dsp_forced');
  assert.equal(forced.contactName, null);
  assert.equal(forced.documentNumber, null);
  assert.equal(foreign.texts.length, 0);
});

// --- dispatch_text_reset: back to the built-in default ------------------------------------------

const textRows = (deps, workspaceId) =>
  deps.store.db
    .prepare('SELECT * FROM dispatch_texts WHERE workspace_id = ? ORDER BY document_kind, locale')
    .all(workspaceId);

test('G05 §10: dispatch_text_reset deletes the saved slot, and the preview falls back to the built-in default', () => {
  const { deps, workspaceId } = world('rs');
  const saved = must(
    call(deps, 'dispatch_text_upsert', {
      workspaceId,
      documentKind: 'invoice',
      locale: 'de-CH',
      subject: 'Eigener Betreff {{invoice_number}}',
      body: 'Eigener Text {{contact_name}}',
    }),
    'upsert',
  );
  // A second slot that must survive the reset of the first one.
  must(
    call(deps, 'dispatch_text_upsert', { workspaceId, documentKind: 'invoice', locale: 'en', subject: 'Own', body: 'Own text' }),
    'upsert en',
  );
  const before = must(call(deps, 'dispatch_preview', { workspaceId, documentKind: 'invoice', locale: 'de-CH' }), 'preview');
  assert.equal(before.messages[0].defaulted, false);

  const reset = must(call(deps, 'dispatch_text_reset', { workspaceId, documentKind: 'invoice', locale: 'de-CH' }), 'reset');
  assert.equal(reset.removedDispatchTextId, saved.dispatchText.dispatchTextId);
  assert.equal(reset.defaulted, true);
  assert.equal(reset.unchanged, undefined);

  const left = textRows(deps, workspaceId);
  assert.deepEqual(left.map((r) => `${r.document_kind}/${r.locale}`), ['invoice/en'], 'only the named slot is deleted');
  const after = must(call(deps, 'dispatch_preview', { workspaceId, documentKind: 'invoice', locale: 'de-CH' }), 'preview');
  assert.equal(after.messages[0].defaulted, true, 'the slot resolves to the built-in default again');
  assert.match(after.messages[0].subject, /^Rechnung R-2026-0001 von /);
  const listed = must(call(deps, 'list_dispatches', { workspaceId }), 'list');
  assert.deepEqual(listed.texts.map((x) => x.locale), ['en']);
});

test('G05 §10: dispatch_text_reset is naturally idempotent: an unsaved slot answers ok, unchanged, and writes nothing', () => {
  const { deps, workspaceId } = world('rsi');
  must(
    call(deps, 'dispatch_text_upsert', { workspaceId, documentKind: 'quote', locale: 'fr-CH', subject: 'Offre', body: 'Texte' }),
    'upsert',
  );
  const input = { workspaceId, documentKind: 'dunning_run', locale: 'it-CH' };
  const snapshot = JSON.stringify(textRows(deps, workspaceId));
  const first = must(call(deps, 'dispatch_text_reset', input), 'reset unsaved');
  assert.equal(first.unchanged, true);
  assert.equal(first.defaulted, true);
  assert.equal(JSON.stringify(textRows(deps, workspaceId)), snapshot, 'an unsaved-slot reset touched a row');
  // A double delivery of a REAL reset: the second call finds the slot already unsaved.
  must(call(deps, 'dispatch_text_reset', { workspaceId, documentKind: 'quote', locale: 'fr-CH' }), 'reset');
  const again = must(call(deps, 'dispatch_text_reset', { workspaceId, documentKind: 'quote', locale: 'fr-CH' }), 'reset again');
  assert.equal(again.unchanged, true);
  assert.deepEqual(textRows(deps, workspaceId), []);
});

test('G05 §10: dispatch_text_reset refuses a bad kind and a bad locale with the save verb\'s own codes', () => {
  const { deps, workspaceId } = world('rsv');
  must(
    call(deps, 'dispatch_text_upsert', { workspaceId, documentKind: 'invoice', locale: 'de-CH', subject: 'S', body: 'B' }),
    'upsert',
  );
  const kind = call(deps, 'dispatch_text_reset', { workspaceId, documentKind: 'credit_note', locale: 'de-CH' });
  assert.equal(kind.ok, false);
  assert.equal(kind.error, 'unknown_document_kind');
  const locale = call(deps, 'dispatch_text_reset', { workspaceId, documentKind: 'invoice', locale: 'de-DE' });
  assert.equal(locale.ok, false);
  assert.equal(locale.error, 'invalid_locale');
  assert.equal(textRows(deps, workspaceId).length, 1, 'a refused reset deleted a row');
});

test('H-TENANT: dispatch_text_reset in one workspace never deletes the same slot of another', () => {
  const { deps, workspaceId } = world('rst1');
  const other = mintWorkspace(deps, 'Fremd AG', 'rst2-ws').workspaceId;
  for (const ws of [workspaceId, other]) {
    must(
      call(deps, 'dispatch_text_upsert', { workspaceId: ws, documentKind: 'invoice', locale: 'de-CH', subject: 'S', body: 'B' }),
      'upsert',
    );
  }
  must(call(deps, 'dispatch_text_reset', { workspaceId, documentKind: 'invoice', locale: 'de-CH' }), 'reset');
  assert.equal(textRows(deps, workspaceId).length, 0);
  assert.equal(textRows(deps, other).length, 1, 'the reset crossed the workspace boundary');
});

test('G05 §10 A24: without manage_dispatch_texts the reset refuses before any delete, on the registry and the REST twin', () => {
  const { deps, workspaceId } = world('rsp');
  must(
    call(deps, 'dispatch_text_upsert', { workspaceId, documentKind: 'invoice', locale: 'de-CH', subject: 'S', body: 'B' }),
    'upsert',
  );
  // Provision the workspace (the first invite flips it) and narrow the calling actor to viewer.
  must(call({ ...deps, actor: 'studio' }, 'invite_member', { workspaceId, email: 'leser@muster.ch', role: 'viewer', idempotencyKey: 'rsp-inv' }), 'invite');
  const seat = must(call(deps, 'list_members', { workspaceId }), 'members').members.find((m) => m.actorId === 'agent');
  assert.ok(seat !== undefined, 'the provisioning flip did not seat the agent');
  must(call({ ...deps, actor: 'studio' }, 'set_role', { workspaceId, memberId: seat.memberId, role: 'viewer' }), 'set_role');
  const me = must(call(deps, 'whoami', { workspaceId }), 'whoami');
  assert.equal(me.capabilities.includes('manage_dispatch_texts'), false, 'viewer must not hold the gate');

  const input = { workspaceId, documentKind: 'invoice', locale: 'de-CH' };
  const denied = call(deps, 'dispatch_text_reset', input);
  assert.equal(denied.ok, false);
  assert.equal(denied.error, 'permission_denied');
  const viaRest = handleRest('dispatch_text_reset', input, deps);
  assert.equal(viaRest.body.error, 'permission_denied');
  assert.equal(textRows(deps, workspaceId).length, 1, 'a refused reset deleted the slot');
});

// --- Structural guards: P3 by omission, append-only ----------------------------------------------

const DISPATCH_SRC = readFileSync(
  fileURLToPath(new URL('../../src/core/customization/dispatch.ts', import.meta.url)),
  'utf8',
);

test('G05 §10: no path from the dispatch module to A02/A14 (P3 by omission, spec §10.7)', () => {
  assert.ok(!/from '\.\.\/ledger\//.test(DISPATCH_SRC), 'dispatch.ts imports from the ledger');
  assert.ok(!/from '\.\.\/payments\//.test(DISPATCH_SRC), 'dispatch.ts imports from payments');
  assert.ok(!DISPATCH_SRC.includes('postEntry'), 'dispatch.ts names the posting door');
});

test('G05 §10: the engine never UPDATEs or DELETEs a dispatches row (append-only through the verbs)', () => {
  // The WHOLE engine source is swept, not just this module: any UPDATE/DELETE naming the table
  // would be the drift. C00's anonymise redaction is C00-owned and carved out below, exactly its one
  // statement (spec §0 item 8, landed with K1).
  const root = fileURLToPath(new URL('../../src/core/', import.meta.url));
  const offenders = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.ts')) {
        const src = readFileSync(path, 'utf8');
        // K1 (US-C00.9): C00's erasure is the one carve-out, exactly ONE redacting UPDATE statement in
        // contactMerge.ts (recipient address blanked, the person's strings out of subject and body) and no
        // DELETE. A second statement there, or any statement anywhere else, is still the drift.
        const updates = src.match(/UPDATE\s+dispatches\b/gi)?.length ?? 0;
        const deletes = /DELETE\s+FROM\s+dispatches\b/i.test(src);
        const isErasure = path.endsWith(join('sales', 'contactMerge.ts'));
        if (deletes || (isErasure ? updates > 1 : updates > 0)) offenders.push(path);
      }
    }
  };
  walk(root);
  assert.deepEqual(offenders, [], 'an engine module mutates the append-only send log');
});
