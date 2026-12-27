/**
 * G05 x A24: a preview never says more about a document than the document's own read would.
 *
 * `dispatch_preview` and `preview_document_template` open with `read_master_data` (they describe the workspace's texts
 * and templates), yet given a document they answered its number, its amount and, for a template, the whole invoice as a
 * PDF. A seat without the document's own right now gets the sample or nothing, `withheld` naming the right, and one and
 * the same answer for a document that exists, one of another company and one that never was. MCP and REST both.
 * Synthetic data only ("Atelier Feldmann GmbH").
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

/** @type {[string, (deps: any, verb: string, input: any) => any][]} */
const DOORS = [
  ['MCP', (deps, verb, input) => JSON.parse(/** @type {any} */ (callTool(deps, verb, input)).content[0].text)],
  ['REST', (deps, verb, input) => handleRest(verb, input, deps).body],
];

/** @param {any} deps @param {string} verb @param {any} input */
function must(deps, verb, input) {
  const r = /** @type {any} */ (getAction(verb)?.run(deps, input));
  assert.equal(r?.ok, true, `${verb}: ${JSON.stringify(r)}`);
  return r;
}

/** One company with an issued invoice, an issued credit note, an offer and an issued dunning run; the agent's seat holds `capabilities`. */
function company(/** @type {any} */ owner, /** @type {string} */ tag, /** @type {string[]} */ capabilities) {
  const { workspaceId } = mintWorkspace(owner, 'Atelier Feldmann GmbH', `pvr-ws-${tag}`);
  const run = (/** @type {string} */ verb, /** @type {any} */ input) => must(owner, verb, { workspaceId, ...input });
  run('vat_seed_defaults', {});
  run('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  run('set_creditor_profile', {
    creditorName: 'Atelier Feldmann GmbH',
    address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' },
    qrIban: 'CH4431999123000889012',
  });
  const address = { street: 'Musterstrasse', houseNo: '5', zip: '3000', city: 'Bern', country: 'CH' };
  const contactId = run('create_contact', { partyRole: 'customer', name: 'Muster AG', email: 'kunde@example.ch', address, idempotencyKey: `c-${tag}` }).contact.id;
  const lines = [{ description: 'Beratung', unitPriceMinor: 731900, taxCode: 'UST81' }];
  const invoice = run('create_document', { type: 'invoice', contactId, currency: 'CHF', dueDate: '2026-06-01', lines, idempotencyKey: `i-${tag}` }).document.id;
  run('issue_invoice', { invoiceId: invoice, idempotencyKey: `ii-${tag}` });
  const quote = run('quotes_create', { contactId, validUntil: '2027-01-31', lines, idempotencyKey: `q-${tag}` }).document.id;
  run('quotes_send', { quoteId: quote, idempotencyKey: `qs-${tag}` });
  const dunning = run('propose_dunning_run', { idempotencyKey: `d-${tag}` }).runId;
  run('issue_dunning_run', { runId: dunning, confirmed: true, idempotencyKey: `di-${tag}` });
  const second = run('create_document', { type: 'invoice', contactId, currency: 'CHF', dueDate: '2026-09-01', lines, idempotencyKey: `i2-${tag}` }).document.id;
  run('issue_invoice', { invoiceId: second, idempotencyKey: `ii2-${tag}` });
  const credit = run('create_credit_note', { fromInvoiceId: second, mode: 'partial', lines: [{ position: 1, quantityMilli: 500 }], idempotencyKey: `cn-${tag}` });
  const creditNote = (credit.creditNote ?? credit.document).id;
  run('issue_credit_note', { creditNoteId: creditNote, idempotencyKey: `cni-${tag}` });
  /** @type {Record<string, string>} */
  const templates = {};
  for (const documentKind of ['invoice', 'credit_note', 'quote', 'dunning_run', 'order_confirmation', 'delivery_note']) {
    templates[documentKind] = run('create_document_template', { documentKind, name: `Vorlage ${documentKind}`, idempotencyKey: `t-${documentKind}-${tag}` }).template.templateId;
  }
  const role = run('define_role', { name: `Rolle ${tag}`, capabilities, idempotencyKey: `r-${tag}` });
  run('invite_member', { email: `${tag}@feldmann.example`, role: role.roleId, idempotencyKey: `m-${tag}` });
  const seat = run('list_members', {}).members.find((/** @type {any} */ m) => m.actorId === 'agent');
  run('set_role', { memberId: seat.memberId, role: role.roleId });
  const number = (/** @type {string} */ id) => owner.store.db.prepare('SELECT number FROM document WHERE workspace_id = ? AND id = ?').get(workspaceId, id).number;
  return { workspaceId, contactId, ids: { invoice, quote, dunning_run: dunning, credit_note: creditNote }, numbers: { invoice: number(invoice), quote: number(quote), second: number(second), credit_note: number(creditNote) }, templates };
}

function world(/** @type {Record<string, string[]>} */ seats) {
  const owner = { ...freshDeps(), actor: 'studio' };
  const c = Object.fromEntries(Object.entries(seats).map(([tag, caps]) => [tag, company(owner, tag, caps)]));
  return { owner, seat: { ...owner, actor: 'agent' }, c };
}

/** @param {string} kind @param {string} id */
const named = (kind, id) => (kind === 'dunning_run' ? { documentKind: kind, runId: id } : { documentKind: kind, documentId: id });
const MASTER = ['read_master_data'];
const SALES = ['read_master_data', 'read_sales'];
const pdfText = (/** @type {any} */ r) => Buffer.from(r.pdf.base64, 'base64').toString('latin1');

for (const [name, door] of DOORS) {
  test(`${name}: dispatch_preview without the document's right names the right and nothing else`, () => {
    const { owner, seat, c } = world({ a: MASTER, b: MASTER });
    const { workspaceId, ids, contactId } = c.a;
    for (const kind of /** @type {const} */ (['invoice', 'quote', 'dunning_run'])) {
      const closed = door(seat, 'dispatch_preview', { workspaceId, ...named(kind, ids[kind]) });
      assert.deepEqual(closed, { ok: true, messages: [], sample: false, withheld: 'read_sales' }, kind);
      // One answer for a document that is not there, one of another company, one of another kind and a narrowed run.
      const others = [named(kind, 'gibt_es_nicht'), named(kind, c.b.ids[kind]), named(kind, ids.credit_note), { ...named(kind, ids[kind]), contactId }];
      for (const input of others) assert.deepEqual(door(seat, 'dispatch_preview', { workspaceId, ...input }), closed, `${kind}: ${JSON.stringify(input)}`);
      // The owner of the right still sees the real message.
      const open = door(owner, 'dispatch_preview', { workspaceId, ...named(kind, ids[kind]) });
      assert.equal('withheld' in open, false, kind);
      assert.equal(open.messages.length, 1, kind);
      assert.match(open.messages[0].subject + open.messages[0].body, /\S/);
    }
  });

  test(`${name}: dispatch_preview with read_sales resolves the document; another company's stays not_found`, () => {
    const { seat, c } = world({ a: SALES, b: SALES });
    const { workspaceId, ids, numbers } = c.a;
    const invoice = door(seat, 'dispatch_preview', { workspaceId, ...named('invoice', ids.invoice) });
    assert.equal('withheld' in invoice, false);
    assert.match(invoice.messages[0].subject, new RegExp(numbers.invoice));
    assert.match(door(seat, 'dispatch_preview', { workspaceId, ...named('quote', ids.quote) }).messages[0].subject, new RegExp(numbers.quote));
    assert.equal(door(seat, 'dispatch_preview', { workspaceId, ...named('dunning_run', ids.dunning_run) }).messages[0].recipient, 'kunde@example.ch');
    for (const kind of /** @type {const} */ (['invoice', 'quote', 'dunning_run'])) assert.equal(door(seat, 'dispatch_preview', { workspaceId, ...named(kind, c.b.ids[kind]) }).error, 'not_found', kind);
  });

  test(`${name}: H-TENANT: the right held in one company opens no preview in another`, () => {
    const { seat, c } = world({ a: SALES, b: MASTER });
    assert.equal(door(seat, 'dispatch_preview', { workspaceId: c.a.workspaceId, ...named('invoice', c.a.ids.invoice) }).withheld, undefined);
    assert.equal(door(seat, 'dispatch_preview', { workspaceId: c.b.workspaceId, ...named('invoice', c.b.ids.invoice) }).withheld, 'read_sales');
    const there = door(seat, 'preview_document_template', { workspaceId: c.b.workspaceId, templateId: c.b.templates.invoice });
    assert.deepEqual([there.sample, there.withheld, there.sourceDocumentId], [true, 'read_sales', null]);
  });

  test(`${name}: the sample preview (no document named) stays open to every reader of the texts`, () => {
    const { seat, c } = world({ a: MASTER });
    for (const documentKind of ['invoice', 'quote', 'dunning_run']) {
      const r = door(seat, 'dispatch_preview', { workspaceId: c.a.workspaceId, documentKind });
      assert.deepEqual([r.ok, r.sample, r.withheld, r.messages.length], [true, true, undefined, 1], documentKind);
    }
  });

  test(`${name}: preview_document_template without the right renders the sample, never a real document`, () => {
    const { seat, c } = world({ a: MASTER, b: MASTER });
    const { workspaceId, ids, numbers, templates } = c.a;
    for (const kind of /** @type {const} */ (['invoice', 'credit_note', 'dunning_run'])) {
      const auto = door(seat, 'preview_document_template', { workspaceId, templateId: templates[kind] });
      assert.deepEqual([auto.ok, auto.sample, auto.sourceDocumentId, auto.withheld], [true, true, null, 'read_sales'], kind);
      assert.match(pdfText(auto), /MUSTER/);
      assert.doesNotMatch(pdfText(auto), new RegExp(Object.values(numbers).join('|')));
      if (kind === 'dunning_run') continue;
      for (const sampleDocumentId of [ids[kind], c.b.ids[kind], 'gibt_es_nicht']) assert.deepEqual(door(seat, 'preview_document_template', { workspaceId, templateId: templates[kind], sampleDocumentId }), auto, `${kind}: ${sampleDocumentId}`);
    }
    // These kinds only ever render the sample, so nothing is held back.
    for (const kind of ['quote', 'order_confirmation', 'delivery_note']) assert.equal(door(seat, 'preview_document_template', { workspaceId, templateId: templates[kind] }).withheld, undefined, kind);
  });

  test(`${name}: preview_document_template with read_sales renders the real document`, () => {
    const { seat, c } = world({ a: SALES });
    const { workspaceId, ids, templates } = c.a;
    for (const kind of /** @type {const} */ (['invoice', 'credit_note'])) {
      const r = door(seat, 'preview_document_template', { workspaceId, templateId: templates[kind], sampleDocumentId: ids[kind] });
      assert.deepEqual([r.ok, r.sample, r.sourceDocumentId, r.withheld], [true, false, ids[kind], undefined], `${kind} ${JSON.stringify(r).slice(0, 200)}`);
    }
    const run = door(seat, 'preview_document_template', { workspaceId, templateId: templates.dunning_run });
    assert.deepEqual([run.sample, run.sourceDocumentId, run.withheld], [false, ids.dunning_run, undefined]);
  });

  test(`${name}: nobody's sending changes: a sender who may not read still drafts, and a digest survives an approver who may not read`, () => {
    const sender = ['read_master_data', 'send'];
    const { owner, seat, c } = world({ a: sender, b: [...sender, 'read_sales'] });
    const send = (/** @type {any} */ w, /** @type {any} */ extra) => ({ workspaceId: w.workspaceId, invoiceId: w.ids.invoice, idempotencyKey: `pvr-send-${name}`, ...extra });
    const approve = (/** @type {any} */ w, /** @type {any} */ drafted) => {
      assert.equal(drafted.drafted, true, JSON.stringify(drafted));
      return door(owner, 'approve_drafted_action', { workspaceId: w.workspaceId, actionId: drafted.actionId });
    };
    // Without a mail server the send itself answers needs_email_config: the digest check let it through.
    const blind = door(seat, 'dispatch_preview', { workspaceId: c.a.workspaceId, ...named('invoice', c.a.ids.invoice) });
    assert.equal('previewSha256' in blind, false, 'nothing was shown, so there is no receipt');
    assert.equal(approve(c.a, door(seat, 'send_invoice', send(c.a, {}))).error, 'needs_email_config');
    // Seen by the owner, checked by a seat that may send but not read.
    const seen = door(owner, 'dispatch_preview', { workspaceId: c.a.workspaceId, ...named('invoice', c.a.ids.invoice) }).previewSha256;
    const run = (/** @type {string} */ digest) => /** @type {any} */ (getAction('send_invoice')?.run(seat, send(c.a, { idempotencyKey: `pvr-direct-${name}-${digest.slice(0, 8)}`, confirmed: true, expectPreviewSha256: digest })));
    assert.equal(run(seen).error, 'needs_email_config');
    const wrong = run('0'.repeat(64));
    assert.equal(wrong.error, 'preview_stale');
    assert.doesNotMatch(JSON.stringify(wrong), new RegExp(c.a.numbers.invoice), 'the refusal carries nothing of the document');
    // The receipt covers the address: a seat that may not read cannot send the seen mail somewhere else.
    const elsewhere = /** @type {any} */ (getAction('send_invoice')?.run(seat, send(c.a, { idempotencyKey: `pvr-else-${name}`, confirmed: true, email: 'fremd@example.ch', expectPreviewSha256: seen })));
    assert.equal(elsewhere.error, 'preview_stale');
    // The reader's own path, unchanged.
    const read = door(seat, 'dispatch_preview', { workspaceId: c.b.workspaceId, ...named('invoice', c.b.ids.invoice) });
    assert.equal(approve(c.b, door(seat, 'send_invoice', send(c.b, { expectPreviewSha256: read.previewSha256 }))).error, 'needs_email_config');
  });
}
