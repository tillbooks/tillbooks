// @ts-nocheck
// D343 (C00 §2d, Erasure): the book remembers whose record it was, and when. A reason that names only a record is found
// after the record was thrown away or given to somebody else, and nobody else's reason goes with it. The two guards at
// the end hold the writers and the ids: a new one that nobody thought of fails here. Invented data only.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { ACTIONS } from '../../dist/api/registry.js';
import { CUSTOMER_REASON, OVERRIDE_CUSTOMER } from '../../dist/api/customer-standing-inputs.js';
import { CUSTOMER_RECORDS, customerOfRecord } from '../../dist/core/sales/customerRecordWas.js';
import { world } from './customer-standing-support.mjs';

const T = (hour) => `2026-07-16T${String(hour).padStart(2, '0')}:00:00.000Z`;
const history = (w, id) => w.store.db.prepare('SELECT contact_id, until FROM customer_record_was WHERE workspace_id = ? AND record_id = ? ORDER BY until, rowid').all(w.workspaceId, id).map((r) => [r.contact_id, r.until]);

/** Every kind of record of a customer, made through its verb, with the two acts that can take it away. */
const RECORDS = {
  invoice: {
    make: (w, c) => w.must('create_document', w.doc('invoice', c)).document.id,
    move: (id, contactId) => ['update_document', { documentId: id, patch: { contactId } }],
    remove: (id) => ['transition_document', { documentId: id, to: 'cancelled' }],
    call: (id, more) => ['issue_invoice', { invoiceId: id, overrideCustomer: true, ...more }],
  },
  quote: {
    make: (w, c) => w.must('create_document', w.doc('quote', c)).document.id,
    move: (id, contactId) => ['document_edit', { documentId: id, ops: [{ op: 'set', fields: { contactId } }] }],
    remove: (id) => ['transition_document', { documentId: id, to: 'cancelled' }],
    call: (id, more) => ['quotes_send', { quoteId: id, overrideCustomer: true, ...more }],
  },
  order: {
    make: (w, c) => w.must('sales_order_create', { contactId: c, lines: [w.line()], idempotencyKey: w.key('so') }).salesOrder.id,
    move: (id, contactId) => ['sales_order_update', { salesOrderId: id, contactId }],
    call: (id, more) => ['sales_order_confirm', { salesOrderId: id, overrideCustomer: true, ...more }],
  },
  project: {
    make: (w, c) => w.must('project_create', { name: 'Umbau', contactId: c, idempotencyKey: w.key('p') }).project.id,
    move: (id, contactId) => ['project_update', { projectId: id, patch: { contactId } }],
    remove: (id) => ['project_delete', { projectId: id }],
    call: (id, more) => ['billing_generate_fixed_fee', { projectId: id, ...more }],
  },
  phase: {
    make: (w, c) => w.must('project_phase_add', { projectId: RECORDS.project.make(w, c), name: 'Entwurf', idempotencyKey: w.key('ph') }).phase.id,
    move: (id, contactId, w) => RECORDS.project.move(w.store.db.prepare('SELECT project_id AS id FROM project_phase WHERE id = ?').get(id).id, contactId),
    remove: (id) => ['project_phase_delete', { phaseId: id }],
    call: (id, more) => ['billing_generate_milestone', { phaseId: id, ...more }],
  },
  mandate: {
    make: (w, c) => w.must('retainer_create', { contactId: c, period: 'monthly', feeRappen: 200000, includedHours: 8, rollover: false, startsOn: '2026-07-01', taxCode: 'UST81', idempotencyKey: w.key('r') }).retainer.id,
    move: (id, contactId) => ['retainer_update', { retainerId: id, patch: { contactId } }],
    call: (id, more) => ['retainer_generate_invoice', { retainerId: id, periodKey: '2026-07', ...more }],
  },
  schedule: {
    make: (w, c) => w.must('create_recurring_schedule', { contactId: c, lines: [{ description: 'Gartenpflege', unitPriceMinor: 42000, taxCode: 'UST81' }], interval: 'monthly', anchorDate: '2026-08-01', idempotencyKey: w.key('s') }).schedule.id,
    move: (id, contactId) => ['update_recurring_schedule', { scheduleId: id, patch: { contactId } }],
    remove: (id) => ['delete_recurring_schedule', { scheduleId: id }],
    call: (id, more) => ['resume_recurring_schedule', { scheduleId: id, ...more }],
  },
};
const at = (w, hour, [verb, input]) => {
  const r = w.as('user_1', T(hour))(verb, { idempotencyKey: w.key('at'), ...input });
  assert.ok(r.ok, `${verb}: ${JSON.stringify(r)}`);
};
const recorded = (w, [verb, args], hour) => {
  const id = w.key('call');
  w.store.db
    .prepare("INSERT INTO agent_call (id, workspace_id, turn_id, seq, verb, kind, args_json, mode, decision_reason, ok, duration_ms, at) VALUES (?, ?, 'turn', 0, ?, 'write', ?, 'x', 'x', 0, 1, ?)")
    .run(id, w.workspaceId, verb, JSON.stringify(args), T(hour));
  w.store.db
    .prepare("INSERT INTO agent_action (id, workspace_id, actor, dial_capability, action_tool, payload_json, status, idempotency_key, created_at) VALUES (?, ?, 'agent', 'x', ?, ?, 'executed', ?, ?)")
    .run(id, w.workspaceId, verb, JSON.stringify(args), id, T(hour));
  return id;
};
const reasonsOf = (w, id) => [
  JSON.parse(w.store.db.prepare('SELECT args_json AS j FROM agent_call WHERE id = ?').get(id).j).overrideReason,
  JSON.parse(w.store.db.prepare('SELECT payload_json AS j FROM agent_action WHERE id = ?').get(id).j).overrideReason,
];
const erase = (w, contactId) => {
  // An erasure waits for open drafts and running work; what this suite asks is what it does with the words.
  w.store.db.prepare("UPDATE document SET status = 'cancelled' WHERE contact_id = ?").run(contactId);
  w.store.db.prepare("UPDATE sales_order SET status = 'cancelled' WHERE contact_id = ?").run(contactId);
  w.store.db.prepare("UPDATE retainer SET status = 'closed' WHERE contact_id = ?").run(contactId);
  w.store.db.prepare("UPDATE recurring_schedule SET status = 'ended' WHERE contact_id = ?").run(contactId);
  w.store.db.prepare("UPDATE project SET status = 'closed' WHERE contact_id = ?").run(contactId);
  w.must('contacts_anonymise', { contactId, idempotencyKey: w.key('e') });
};
const kept = (text) => [text, text];

for (const [name, record] of Object.entries(RECORDS)) {
  test(`${name}: given from one customer to another, each reason goes with its own customer only`, () => {
    for (const who of ['first', 'second']) {
      const w = world();
      const first = w.customer('Zita Baumgartner'), second = w.customer('Restaurant Lindenhof GmbH');
      const id = record.make(w, first);
      const about1 = recorded(w, record.call(id, { overrideReason: 'Zieht im Herbst aus' }), 8);
      const sameMoment = recorded(w, record.call(id, { overrideReason: 'Ruft am Montag an' }), 10);
      at(w, 10, record.move(id, second, w));
      const about2 = recorded(w, record.call(id, { overrideReason: 'Lindenhof zahlt bar' }), 12);
      assert.deepEqual(history(w, id), [[first, T(10)]]);
      assert.deepEqual([T(8), T(10), T(12)].map((t) => customerOfRecord(w.ctx, id, t)), [first, first, second]);
      erase(w, who === 'first' ? first : second);
      const gone = who === 'first' ? [about1, sameMoment] : [about2];
      for (const [row, text] of [[about1, 'Zieht im Herbst aus'], [sameMoment, 'Ruft am Montag an'], [about2, 'Lindenhof zahlt bar']]) {
        if (gone.includes(row)) assert.ok(reasonsOf(w, row).every((r) => r !== text), `${who}: ${text} stayed`);
        else assert.deepEqual(reasonsOf(w, row), kept(text), `${who}: ${text} went`);
      }
      assert.equal(w.count('SELECT COUNT(*) AS n FROM customer_record_was WHERE contact_id = ?', who === 'first' ? first : second), 0);
      w.store.close();
    }
  });
  if (record.remove === undefined) continue;
  test(`${name}: deleted, also after it went to another customer, both are still found`, () => {
    const w = world();
    const first = w.customer('Zita Baumgartner'), second = w.customer('Restaurant Lindenhof GmbH'), third = w.customer('Pension Seeblick');
    const id = record.make(w, first), other = record.make(w, third);
    const about1 = recorded(w, record.call(id, { overrideReason: 'Zieht im Herbst aus' }), 8);
    at(w, 10, record.move(id, second, w));
    const about2 = recorded(w, record.call(id, { overrideReason: 'Lindenhof zahlt bar' }), 12);
    at(w, 14, record.remove(id));
    const after = recorded(w, record.call(id, { overrideReason: 'Lindenhof hat angerufen' }), 16);
    const about3 = recorded(w, record.call(other, { overrideReason: 'Seeblick baut um' }), 9);
    at(w, 15, record.remove(other));
    assert.deepEqual(history(w, id), [[first, T(10)], [second, T(14)]]);
    erase(w, first);
    assert.ok(reasonsOf(w, about1).every((r) => r !== 'Zieht im Herbst aus'));
    assert.deepEqual([reasonsOf(w, about2), reasonsOf(w, after), reasonsOf(w, about3)], [kept('Lindenhof zahlt bar'), kept('Lindenhof hat angerufen'), kept('Seeblick baut um')]);
    erase(w, second);
    assert.ok([about2, after].every((row) => reasonsOf(w, row).every((r) => !r.startsWith('Lindenhof'))));
    assert.deepEqual(reasonsOf(w, about3), kept('Seeblick baut um'));
    assert.deepEqual(history(w, other), [[third, T(15)]]);
    w.store.close();
  });
}

test('the same customer again, a repeated call and another book write no row', () => {
  const w = world();
  const c = w.customer(), d = w.customer('Pension Seeblick');
  const id = RECORDS.invoice.make(w, c);
  at(w, 9, RECORDS.invoice.move(id, c));
  assert.deepEqual(history(w, id), []);
  for (let i = 0; i < 2; i += 1) w.must('update_document', { documentId: id, patch: { contactId: d }, idempotencyKey: 'once' });
  assert.equal(history(w, id).length, 1);
  assert.equal(w.count('SELECT COUNT(*) AS n FROM customer_record_was WHERE workspace_id <> ?', w.workspaceId), 0);
  assert.equal(customerOfRecord({ ...w.ctx, workspaceId: 'ws_other' }, id, T(1)), undefined);
});

test('a refused change leaves no row: the note and the act stand or fall together', () => {
  const w = world();
  const c = w.customer(), blocked = w.customer('Pension Seeblick');
  w.block(blocked, 'all');
  for (const kind of ['invoice', 'quote', 'order']) {
    const id = RECORDS[kind].make(w, c);
    const [verb, input] = RECORDS[kind].move(id, blocked);
    assert.equal(w.run(verb, { ...input, idempotencyKey: w.key('no') }).error, 'customer_blocked');
    assert.deepEqual(history(w, id), []);
  }
});

test('a merge moves the rows to the survivor, and the erasure of the survivor finds them', () => {
  const w = world();
  const source = w.customer('Z. Baumgartner'), target = w.customer('Zita Baumgartner');
  const id = RECORDS.invoice.make(w, source);
  const row = recorded(w, RECORDS.invoice.call(id, { overrideReason: 'Zieht im Herbst aus' }), 8);
  at(w, 10, RECORDS.invoice.remove(id));
  w.must('contacts_merge', { sourceId: source, targetId: target, idempotencyKey: 'merge' });
  assert.deepEqual(history(w, id), [[target, T(10)]]);
  erase(w, target);
  assert.ok(reasonsOf(w, row).every((r) => r !== 'Zieht im Herbst aus'));
});

test('a copy that names two customers: what stands beside the other one stays, what stands beside both goes', () => {
  const w = world();
  const gone = w.customer('Zita Baumgartner'), stays = w.customer('Restaurant Lindenhof GmbH');
  const mine = RECORDS.invoice.make(w, gone), theirs = RECORDS.invoice.make(w, stays);
  const put = (json) => w.store.db.prepare("INSERT INTO idempotency (workspace_id, key, verb, result_json, created_at) VALUES (?, ?, 'x', ?, ?)").run(w.workspaceId, w.key('copy'), JSON.stringify(json), T(9)).lastInsertRowid;
  const read = (row) => JSON.parse(w.store.db.prepare('SELECT result_json AS j FROM idempotency WHERE rowid = ?').get(row).j);
  const list = put({ results: [{ contactId: gone, overrideReason: 'eins' }, { contactId: stays, overrideReason: 'zwei' }, { documentId: mine, reasons: [{ code: 'customer_blocked', reason: 'drei' }] }, { documentId: theirs, reasons: [{ code: 'customer_blocked', reason: 'vier' }] }] });
  // A draft of the erased customer that the call gives to another one: the reason is about the new customer.
  const moves = put({ documentId: mine, patch: { contactId: stays }, overrideReason: 'fünf' });
  const both = put({ documentIds: [mine, theirs], overrideReason: 'sechs' });
  erase(w, gone);
  const l = read(list).results;
  assert.deepEqual([l[1].overrideReason, l[3].reasons[0].reason, read(moves).overrideReason], ['zwei', 'vier', 'fünf']);
  assert.ok(l[0].overrideReason !== 'eins' && l[2].reasons[0].reason !== 'drei' && read(both).overrideReason !== 'sechs');
});

// --- the guards ---------------------------------------------------------------------------------------

const TABLES = '(?:document|sales_order|sales_agreement|project|project_phase|retainer|recurring_schedule)';
/** What takes a customer away from a record: a delete, or a write of its contact. */
const WRITERS = [
  new RegExp(`DELETE FROM ${TABLES}\\b`),
  new RegExp(`UPDATE ${TABLES}\\b(?:(?!WHERE)[^\`;])*\\bcontact_id = `),
  /sets\.push\('contact_id = \?'\)/,
  /\bcolumns\.contact_id = /,
  /\bdeleteDraftRow\(ctx, 'document'/,
  /\b(?:tryMove|move)(?:Document)?Status\(ctx, \{(?:(?!\n\s*\}\);)[^;])*\bset: \{[^}]*\bcontact_id: /,
];

test('every place that deletes such a record or changes its customer says so first', () => {
  const files = readdirSync('src', { recursive: true }).filter((f) => f.endsWith('.ts')).map((f) => join('src', f));
  const bare = [];
  let seen = 0;
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const pattern of WRITERS) {
      for (const hit of text.matchAll(new RegExp(pattern, 'g'))) {
        const line = text.slice(0, hit.index).split('\n').length;
        seen += 1;
        // The call stands right before the write, or (an order's header) right before the writer that takes the columns.
        const before = text.split('\n').slice(Math.max(0, line - 12), line).join('\n');
        const header = pattern.source.includes('columns') && /customerLeavesRecord\([^\n]*\n\s*writeHeader\(/.test(text);
        if (!before.includes('customerLeavesRecord(ctx, ') && !header) bare.push(`${file}:${line} ${hit[0].replace(/\s+/g, ' ').slice(0, 60)}`);
      }
    }
  }
  assert.ok(seen >= 10, `the patterns still find the writers (${seen})`);
  assert.deepEqual(bare, [], 'call customerLeavesRecord(ctx, kind, id, next) before the write, in its transaction');
});

/** Every id a verb takes beside a customer reason: the record it names, or why it says nothing about whose it is. */
const IDS = {
  contactId: 'contact',
  documentId: 'document', correctsDocumentId: 'document', invoiceId: 'document', quoteId: 'document',
  salesOrderId: 'sales_order', agreementId: 'sales_agreement', projectId: 'project', phaseId: 'project_phase', retainerId: 'retainer',
};
const BESIDE = {
  workspaceId: 'the book',
  timeEntryIds: 'the call has to name contactId',
  dealId: 'the customer of a new quote is contactId; the deal only links it',
  soLineId: 'a line, beside its order or document', agreementLineId: 'a line, beside agreementId', lineId: 'a line, beside documentId', partId: 'a part, beside documentId', id: 'a line, beside its document',
  itemId: 'an article', costCenterId: 'a cost centre', sourceTextId: 'a text of the library', filledAccountId: 'an account, on a line', priceRowId: 'a price, on a line',
  lineSetId: 'a saved set of lines, its lines are copied into the document beside it; that document says whose the reason is',
  registerId: 'a till; a sale on account names contactId', idCopyFileId: 'a file, beside the sale', beneficialOwnerFileId: 'a file, beside the sale',
};
const idsIn = (schema, out = new Map()) => {
  for (const [key, s] of Object.entries(schema?.properties ?? {})) {
    if (/^id$|Ids?$/.test(key)) out.set(key, true);
    idsIn(s, out);
    idsIn(s?.items, out);
  }
  idsOf(schema?.items, out);
  return out;
};
const idsOf = (schema, out) => (schema === undefined ? out : idsIn(schema, out));

test('every id a verb takes beside a customer reason is a record the book remembers, or known to name nobody', () => {
  const verbs = ACTIONS.filter((a) => Object.values(a.inputSchema?.properties ?? {}).some((p) => p === CUSTOMER_REASON || p === OVERRIDE_CUSTOMER));
  assert.ok(verbs.length >= 23, `${verbs.length} verbs`);
  const unknown = [];
  const used = new Set();
  for (const verb of verbs) {
    const ids = [...idsIn(verb.inputSchema).keys()];
    for (const id of ids) {
      used.add(id);
      if (IDS[id] === undefined && BESIDE[id] === undefined) unknown.push(`${verb.name}.${id}`);
    }
    assert.ok(ids.some((id) => IDS[id] !== undefined), `${verb.name} names a customer or a record of one`);
    if (ids.includes('timeEntryIds')) assert.ok(verb.inputSchema.required.includes('contactId'));
  }
  assert.deepEqual(unknown, [], 'say in IDS which record it is (customerRecordWas.ts knows it), or in BESIDE why it names nobody');
  assert.deepEqual(Object.keys({ ...IDS, ...BESIDE }).filter((id) => !used.has(id)), [], 'no entry that no verb takes');
  for (const kind of Object.values(IDS)) assert.ok(kind === 'contact' || CUSTOMER_RECORDS.includes(kind), kind);
});
