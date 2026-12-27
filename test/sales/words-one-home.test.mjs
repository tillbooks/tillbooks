// @ts-nocheck
/**
 * A10 US-A10.33 and US-A10.34, C00 US-C00.9: THE WORDS OF A SAVED SET AND OF A CORRECTION STAND IN ONE PLACE. Synthetic data only.
 *
 * Each free text carries plain marker words, one per field, at its start, in its middle and at its end, around a line break and
 * a quote: a scan for the whole text would miss it in a JSON column. Every column of every table is read. The calls go through
 * the real doors (REST as the agent, `call_tool`, a rule), never through rows made by hand.
 *
 * For the non-author critic: put `currentWords` back into `documentView`, take a verb out of `WORDED_VERBS`, or leave one of the
 * two calls of `emptyStoredWords` in `lineSets.ts` out, and a case here must go red.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { book } from './so-w0-support.mjs';
import { ACTIONS } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { setCreditorProfile } from '../../dist/core/setup/index.js';

const line = { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' };
/** A text with its marker three times: `Qa…`, `Qb…`, `Qc…`. */
const text = (name) => `Qa${name} sagt "ja"\nund Qb${name}, danach\n"Qc${name}"`;

function world() {
  const w = book();
  w.must('settings_set', { key: 'documents.edit_after_issue', value: 'on', idempotencyKey: w.key('s') });
  // Invented towns, so an invoice carries its payment part.
  setCreditorProfile(w.ctx, { creditorName: 'Atelier Feldmann GmbH', address: { street: 'Wiesenweg', buildingNo: '12', zip: '9990', town: 'Oberlindau', country: 'CH' }, qrIban: 'CH4431999123000889012' });
  w.store.db.prepare("UPDATE contact SET address_street = 'Mühlegasse', address_house_no = '4', address_zip = '9991', address_city = 'Unterlindau', address_country = 'CH' WHERE id = ?").run(w.contactId);
  const base = { store: w.store, clock: w.ctx.clock, ids: w.ids };
  const seat = (actor) => (verb, input) => handleRest(verb, { ...input, workspaceId: w.workspaceId }, { ...base, actor }).body;
  const invoice = (contactId = w.contactId) => {
    const id = w.must('create_document', { type: 'invoice', contactId, lines: [line], title: 'Umbau', reference: 'PO 1', notes: 'Offen', idempotencyKey: w.key('d') }).document.id;
    w.must('issue_invoice', { invoiceId: id, idempotencyKey: w.key('i') });
    return id;
  };
  const correct = (documentId, name) => w.must('issued_document_edit', { fields: { title: text(`Titel${name}`), notes: text(`Notiz${name}`), reference: `Qa${name}Ref` }, reason: text(`Grund${name}`), documentId, idempotencyKey: w.key('e') });
  const other = w.must('create_contact', { partyRole: 'customer', name: 'Schreinerei Lindt', idempotencyKey: w.key('c') }).contact.id;
  const erase = (contactId = w.contactId) => {
    w.store.db.prepare("UPDATE document SET status = 'cancelled' WHERE contact_id = ?").run(contactId);
    return w.must('contacts_anonymise', { contactId, idempotencyKey: w.key('an') });
  };
  return { ...w, agent: seat('agent'), studio: seat('studio'), invoice, correct, other, erase };
}
const run = (w, r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);

/** Where a marker stands: `table.column`, with the verb of the row where it has one. */
function where(w, marker = 'Q[abc]') {
  const found = new Set();
  const { db } = w.store;
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
    for (const row of db.prepare(`SELECT * FROM "${name}"`).all()) {
      for (const [column, v] of Object.entries(row)) {
        if (new RegExp(marker, 'u').test(Buffer.isBuffer(v) ? v.toString('latin1') : String(v))) found.add([`${name}.${column}`, row.verb ?? row.action_tool].filter(Boolean).join(' '));
      }
    }
  }
  return [...found].sort();
}
const HOME = ['document_issued_change.new_value', 'document_issued_change.reason'];

test('only the readers of a document lay the corrected words over it: a new caller is judged here', () => {
  const callers = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const at = join(dir, e.name);
      if (e.isDirectory()) walk(at);
      else if (e.name.endsWith('.ts')) {
        const code = readFileSync(at, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
        for (const m of code.matchAll(/(?<!function )\b(getDocumentNow|currentWords|currentWordsOfAll|afterIssueOf|issuedChangesOf|customerReferencesOf|correctedWordSql)\(/g)) callers.push(`${e.name} ${m[1]}`);
      }
    }
  };
  walk(new URL('../../src', import.meta.url).pathname);
  assert.deepEqual([...new Set(callers)].sort(), [
    'document.ts afterIssueOf', // getDocumentNow
    'document.ts currentWords', // getDocumentNow, and a duplicate, which is a document of its own
    'document.ts currentWordsOfAll', // list_documents
    'issueChecks.ts customerReferencesOf', // compares, answers the reference of the draft that is being issued
    'issuedChanges.ts currentWords',
    'issuedChanges.ts issuedChangesOf',
    'issuedDocumentEdit.ts currentWords', // what stands there before the change; the current paper, a read
    'issuedDocumentEdit.ts getDocumentNow', // its answer, never remembered
    'issuedDocumentEdit.ts issuedChangesOf',
    'papers.ts correctedWordSql', // the search
    'recurring.ts currentWords', // a Serie made from the invoice is a record of its own
    'registry.ts correctedWordSql', // the search
    'registry.ts getDocumentNow', // get_document
    'sameAsLast.ts currentWords', // compares two invoices of a Serie and keeps nothing
  ]);
});

test('whatever is done with a corrected invoice, no answer that is stored holds a corrected word', () => {
  const takes = (a, field) => a.inputSchema?.properties?.[field] !== undefined;
  const writes = ACTIONS.filter((a) => a.kind === 'write' && (takes(a, 'documentId') || takes(a, 'invoiceId') || takes(a, 'fromInvoiceId') || takes(a, 'allocations')) && a.name !== 'issued_document_edit' && a.name !== 'duplicate_document' && a.name !== 'create_recurring_schedule');
  assert.ok(writes.length >= 15, `${writes.length} write verbs take a document`);
  const more = {
    transition_document: { to: 'cancelled' },
    create_credit_note: { mode: 'full' },
    record_payment: { direction: 'incoming', intent: 'post_payment', amountMinor: 5405, date: '2026-07-16', bankAccountId: 'BANK', counterpartyKind: 'customer', counterpartyId: 'KUNDE' },
  };
  const own = (w, input = {}) => ({
    ...input,
    ...(input.bankAccountId === undefined ? {} : { bankAccountId: w.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1020'").get(w.workspaceId).id, counterpartyId: w.contactId }),
  });
  const answered = [];
  for (const a of writes) {
    const w = world();
    const id = w.invoice();
    w.correct(id, 'X');
    assert.deepEqual(where(w), HOME, 'the correction itself');
    let r;
    try {
      r = w.run(a.name, { ...(takes(a, 'documentId') ? { documentId: id } : {}), ...(takes(a, 'invoiceId') ? { invoiceId: id } : {}), ...(takes(a, 'fromInvoiceId') ? { fromInvoiceId: id } : {}), ...(takes(a, 'allocations') ? { allocations: [{ documentId: id, amountMinor: 5405 }] } : {}), ...own(w, more[a.name]), ...(takes(a, 'idempotencyKey') ? { idempotencyKey: 'k' } : {}) });
    } catch {
      continue; // an input of its own: refused before anything is stored
    }
    if (r?.ok === true) answered.push(a.name);
    assert.deepEqual(where(w), HOME, a.name);
  }
  // Refused verbs prove nothing: these must have been carried out.
  for (const verb of ['transition_document', 'create_credit_note', 'ebill_prepare', 'record_payment']) assert.ok(answered.includes(verb), `${verb} in ${answered.join(', ')}`);
});

test('the reader gets the current words, a cancellation answers the issued ones, and a repeated call answers today', () => {
  const w = world();
  const id = w.invoice();
  const input = { documentId: id, fields: { notes: 'Eins' }, idempotencyKey: 'one' };
  const first = w.must('issued_document_edit', input);
  assert.deepEqual([first.document.notes, first.changed, first.afterIssue.issued.notes], ['Eins', ['notes'], 'Offen']);
  assert.deepEqual(w.must('issued_document_edit', input), first, 'the same call, the same answer');
  assert.equal(w.must('get_document', { documentId: id }).document.notes, 'Eins');
  assert.equal(w.must('list_documents', {}).documents[0].notes, 'Eins');
  const cancelled = w.must('transition_document', { documentId: id, to: 'cancelled', idempotencyKey: 'x' });
  assert.deepEqual([cancelled.document.notes, cancelled.document.status, cancelled.afterIssue], ['Offen', 'cancelled', undefined]);
});

test('an agent, by every door: its record keeps ids, codes, numbers and the length of a text', () => {
  const w = world();
  const id = w.invoice();
  const fields = { notes: text('Agent') };
  const rows = [{ ...line, description: text('Zeile') }, { kind: 'text', body: text('Text') }];
  const direct = run(w, w.agent('issued_document_edit', { fields, reason: text('Grund'), documentId: id, idempotencyKey: 'a1' }));
  w.agent('call_tool', { name: 'issued_document_edit', args: { fields, documentId: id, idempotencyKey: 'a2' } });
  w.agent('call_tool', { name: 'call_tool', args: { name: 'line_set_save', args: { rows, name: text('Name') } } });
  w.agent('explain_permission', { verb: 'issued_document_edit', input: { fields, documentId: id } });
  run(w, w.agent('line_set_save', { name: text('Name'), rows, contactId: w.contactId, idempotencyKey: 'a3' }));
  w.agent('line_set_save', { name: text('Weg'), rows, lineSetId: 'lineset_none' });
  w.agent('issued_document_edit', { fields: { notes: 'QaEinwort' }, documentId: id, idempotencyKey: 'a6' });
  assert.equal(where(w, 'Q[abc]').filter((at) => at.startsWith('agent_call.')).length, 0, where(w).join('\n'));
  const calls = w.store.db.prepare("SELECT args_json AS a FROM agent_call WHERE verb = 'issued_document_edit' LIMIT 1").get();
  assert.deepEqual(JSON.parse(calls.a), { fields: { notes: { omitted: true, bytes: Buffer.byteLength(fields.notes) } }, reason: { omitted: true, bytes: Buffer.byteLength(text('Grund')) }, documentId: id, idempotencyKey: 'a1', workspaceId: w.workspaceId });
  const saved = JSON.parse(w.store.db.prepare("SELECT args_json AS a FROM agent_call WHERE verb = 'line_set_save' LIMIT 1").get().a);
  assert.deepEqual([saved.rows[0].unitPriceMinor, saved.rows[0].taxCode, saved.rows[1].kind, saved.contactId], [5000, 'UST81', 'text', w.contactId]);

  // The proposal holds the words until it is decided, and its answer after that; the erasure empties both.
  assert.equal(direct.drafted, true);
  const second = run(w, w.agent('issued_document_edit', { documentId: id, fields: { title: text('Zwei') }, idempotencyKey: 'a4' }));
  run(w, w.studio('reject_drafted_action', { actionId: second.actionId, reason: text('Nein') }));
  const waits = run(w, w.agent('issued_document_edit', { documentId: id, fields: { title: text('Drei') }, idempotencyKey: 'a5' }));
  run(w, w.studio('approve_drafted_action', { actionId: direct.actionId }));
  const theirs = w.invoice(w.other);
  run(w, w.agent('issued_document_edit', { documentId: theirs, fields: { title: 'Balkon' }, idempotencyKey: 'a7' }));
  // The owner's sentence, kept with the decision (`decided_on_owner_word`).
  w.store.db.prepare('UPDATE agent_action SET history_json = ? WHERE id = ?').run(JSON.stringify([{ event: 'decided_on_owner_word', at: '2026-07-16', quote: text('Wort'), reason: text('Weil') }]), direct.actionId);
  assert.ok(where(w).some((at) => at.startsWith('agent_action.payload_json')) && where(w).some((at) => at.startsWith('agent_action.result_json')));
  w.erase();
  assert.deepEqual(where(w).filter((at) => at !== 'agent_call.args_json reject_drafted_action'), []);
  assert.equal(w.studio('approve_drafted_action', { actionId: waits.actionId }).ok, false, 'nothing to write any more');
  assert.equal(w.studio('list_drafted_actions', {}).ok, true);
  assert.deepEqual(JSON.parse(w.store.db.prepare('SELECT history_json AS h FROM agent_action WHERE id = ?').get(direct.actionId).h), [{ event: 'decided_on_owner_word', at: '2026-07-16' }], 'what was decided stays');
  assert.ok(w.store.db.prepare("SELECT payload_json AS p FROM agent_action WHERE payload_json LIKE '%Balkon%'").get(), "the other customer's proposal stays");
});

test('a set of a customer: erased, deleted, given to everybody, given to another, made for everybody first, merged', () => {
  const rows = [{ ...line, description: text('Zeile') }];
  const save = (w, over) => run(w, w.agent('line_set_save', { name: text('Name'), rows, idempotencyKey: w.key('s'), ...over }));
  const approved = (w, r) => (r.drafted === true ? run(w, w.studio('approve_drafted_action', { actionId: r.actionId })).result : r);
  const gone = {
    erased: (w, id) => id,
    deleted: (w, id) => run(w, w.studio('line_set_delete', { lineSetId: id })),
    'given to everybody': (w, id) => run(w, w.studio('line_set_save', { lineSetId: id, contactId: null, name: 'Allgemein', rows: [line] })),
    'given to another': (w, id) => run(w, w.studio('line_set_save', { lineSetId: id, contactId: w.other, name: 'Anders', rows: [line] })),
  };
  for (const [how, act] of Object.entries(gone)) {
    for (const first of ['for the customer', 'for everybody']) {
      const w = world();
      const made = approved(w, save(w, first === 'for the customer' ? { contactId: w.contactId } : {}));
      assert.equal(typeof made.lineSetId, 'string');
      if (first === 'for everybody') run(w, w.studio('line_set_save', { lineSetId: made.lineSetId, contactId: w.contactId }));
      approved(w, save(w, { lineSetId: made.lineSetId, name: text('Neu') }));
      assert.notDeepEqual(where(w), [], 'the words are there before');
      act(w, made.lineSetId);
      w.erase();
      assert.deepEqual(where(w), [], `${first}, ${how}`);
    }
  }
  const w = world();
  const kept = run(w, w.agent('line_set_save', { name: text('Name'), rows, contactId: w.contactId, idempotencyKey: 'm' }));
  w.correct(w.invoice(), 'Alt');
  assert.ok(kept.ok);
  w.must('contacts_merge', { sourceId: w.contactId, targetId: w.other, idempotencyKey: 'mg' });
  w.erase(w.other);
  assert.deepEqual(where(w), [], 'the words under the old record go with the one that stayed');
});

test('a set saved from an order or an invoice: what stayed behind is remembered by its id, its words are read', () => {
  const w = world();
  const charge = { description: text('Versand'), quantityMilli: 1000, unitPriceMinor: 900, ancillary: true };
  const order = w.must('sales_order_create', { contactId: w.contactId, lines: [line], idempotencyKey: 'o' });
  const salesOrderId = order.salesOrder.id;
  const first = order.lines[0].id;
  w.must('sales_order_update', { salesOrderId, lines: [{ soLineId: first, ...line }, charge] });
  const lines = w.must('sales_order_get', { salesOrderId }).lines;
  const chargeId = lines[1].id;
  const save = { name: 'Dach', contactId: w.contactId, from: { salesOrderId }, idempotencyKey: 's' };
  assert.deepEqual(w.must('line_set_save', save).left, [{ what: 'charge_line', id: chargeId, description: charge.description }]);
  const alone = w.run('line_set_save', { name: 'Nur Versand', from: { salesOrderId, soLineIds: [chargeId] }, idempotencyKey: 'n' });
  assert.deepEqual([alone.error, alone.left?.[0]?.description], ['invalid_input', charge.description], 'a refusal says it too');
  const remembered = () => w.store.db.prepare("SELECT result_json AS r FROM idempotency WHERE verb = 'line_set_save'").all().map((r) => JSON.parse(r.r));
  assert.deepEqual(remembered().map(({ ok, lineSetId, left, ...more }) => [ok, typeof lineSetId, left, more]), [[true, 'string', [{ what: 'charge_line', id: chargeId }], {}]]);
  w.must('sales_order_update', { salesOrderId, lines: [{ soLineId: lines[0].id, ...line }, { soLineId: chargeId, ...charge, description: 'Versand' }] });
  // An update writes the rows of an order anew, so the row of then is gone, and its words with it.
  assert.deepEqual(w.must('line_set_save', save).left, [{ what: 'charge_line', id: chargeId, description: null }]);
  w.must('sales_order_cancel', { salesOrderId, idempotencyKey: 'x' });
  w.erase();
  assert.deepEqual(where(w), []);
});

test('a repeated save answers which set it was, also when it is gone', () => {
  const w = world();
  const input = { name: 'Dach', contactId: w.contactId, rows: [line], idempotencyKey: 's' };
  const first = w.must('line_set_save', input);
  assert.equal(first.lineSetId, first.lineSet.id);
  assert.deepEqual(w.must('line_set_save', input), first);
  w.must('line_set_delete', { lineSetId: first.lineSetId, idempotencyKey: 'x' });
  assert.deepEqual(w.must('line_set_save', input), { ok: true, lineSetId: first.lineSetId, lineSet: null, left: [] });
  assert.equal(w.must('line_sets_list', {}).lineSets.length, 0, 'nothing is written again');
  w.erase();
  assert.equal(w.run('line_set_save', { ...input, idempotencyKey: 'y' }).error, 'contact_erased');
});

test("another customer's draft that was given the set stays as it is, and so does the record about it", () => {
  const w = world();
  const set = w.must('line_set_save', { name: 'Dach', contactId: w.contactId, rows: [line], idempotencyKey: 's' }).lineSetId;
  const mine = w.must('line_set_save', { name: 'Eigenes', contactId: w.other, rows: [line], idempotencyKey: 'o' }).lineSetId;
  const theirs = w.must('create_document', { type: 'invoice', contactId: w.other, lines: [], idempotencyKey: 'b' }).document.id;
  const issued = w.invoice(w.other);
  w.correct(issued, 'B');
  run(w, w.agent('document_edit', { documentId: theirs, ops: [{ op: 'saved_lines_add', lineSetId: set }, { op: 'line_add', line: { ...line, unitPriceMinor: 999900 } }, { op: 'set', fields: { notes: 'Notiz an B' } }], idempotencyKey: 'e' }));
  const about = () => ['agent_call', 'agent_action', 'idempotency', 'document_line', 'document_revision', 'document_issued_change', 'line_set'].map((t) => w.store.db.prepare(`SELECT * FROM ${t}`).all().filter((r) => [theirs, issued, mine].some((id) => JSON.stringify(r).includes(id))));
  const before = about();
  assert.ok(before[0].some((r) => r.args_json.includes('999900')), 'the call is there');
  w.must('line_set_delete', { lineSetId: set });
  assert.deepEqual(about(), before);
  w.must('line_set_save', { name: 'Zwei', contactId: w.contactId, rows: [line], idempotencyKey: 's2' });
  w.erase();
  assert.deepEqual(about(), before);
});

test('a rule that corrects a word: its run log is emptied with the customer, a failed run too', () => {
  const w = world();
  w.must('create_automation_rule', { name: 'r', trigger: { event: 'invoice.issued' }, action: { tool: 'issued_document_edit', inputTemplate: { documentId: '{{input.invoiceId}}', fields: { notes: 'QaRegel {{input.invoiceId}}' } } }, enabled: true, idempotencyKey: 'r' });
  w.invoice();
  const theirs = w.invoice(w.other);
  const runs = () => w.store.db.prepare("SELECT event_ref AS ref, status, action_input AS input FROM automation_run WHERE action_tool = 'issued_document_edit' ORDER BY rowid").all();
  assert.equal(runs().length, 2);
  assert.ok(runs().every((r) => r.input.includes('QaRegel')));
  w.erase();
  assert.deepEqual(runs().map((r) => [r.input.includes('QaRegel'), r.input.includes(theirs)]), [[false, false], [true, true]], "the other customer's run stays; the rule's own template is the company's");
});

test('a rule that failed without naming the invoice: found by the invoice it fired on', () => {
  const w = world();
  w.must('create_automation_rule', { name: 'r', trigger: { event: 'invoice.issued' }, action: { tool: 'issued_document_edit', inputTemplate: { documentId: 'keine', fields: { notes: 'QaRegel' } } }, enabled: true, idempotencyKey: 'r' });
  w.invoice();
  const log = () => where(w).filter((at) => at.startsWith('automation_run.'));
  assert.deepEqual(log(), ['automation_run.action_input issued_document_edit']);
  w.erase();
  assert.deepEqual(log(), []);
});

test('a rule that changes a set: its run log is emptied when the set leaves the customer', () => {
  for (const leave of [(w, id) => w.must('line_set_delete', { lineSetId: id }), (w, id) => w.must('line_set_save', { lineSetId: id, contactId: null, name: 'Allgemein', rows: [line] })]) {
    const w = world();
    const id = w.must('line_set_save', { name: 'Dach', contactId: w.contactId, rows: [line], idempotencyKey: 's' }).lineSetId;
    w.must('create_automation_rule', { name: 'r', trigger: { event: 'invoice.issued' }, action: { tool: 'line_set_save', inputTemplate: { lineSetId: id, name: 'QaRegel' } }, enabled: true, idempotencyKey: 'r' });
    w.invoice(w.other);
    // The rule itself, and the answer to whoever made it, are the company's own words.
    const stored = () => where(w).filter((at) => !/automation_rule/.test(at));
    assert.deepEqual(stored(), ['automation_run.action_input line_set_save', 'line_set.name']);
    leave(w, id);
    assert.deepEqual(stored(), []);
  }
});

// The longest note the door takes (`mcp.text_max_length`, 20000 by default since the text limit landed on develop).
test('a note as long as the door takes changes nothing about the erasure', () => {
  const w = world();
  const id = w.invoice();
  w.must('issued_document_edit', { documentId: id, fields: { notes: `Qa ${'Wort '.repeat(3990)}` }, idempotencyKey: 'l' });
  run(w, w.agent('issued_document_edit', { documentId: id, fields: { notes: `Qb ${'Wort '.repeat(3990)}` }, idempotencyKey: 'm' }));
  w.erase();
  assert.deepEqual(where(w), []);
});
