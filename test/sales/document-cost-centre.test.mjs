// @ts-nocheck
/**
 * D346, A11 US-A11.33: the cost centre of a sale. On the document and on a line (the line wins), booked on the revenue leg
 * only, carried by every copy and by the Gutschrift, asked about when the company wants one. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { pinFor } from '../../dist/core/agent/vorschlagPin.js';
import { verifyPostedEntryIsOurs } from '../../dist/core/sales/invoice.js';
import { book } from './so-w0-support.mjs';

const said = (r) => (r.warnings ?? []).filter((x) => x.setting !== undefined);
const L = (more = {}) => ({ description: 'Regal', quantityMilli: 1000, unitPriceMinor: 25000, taxCode: 'UST81', ...more });

function world(settings = {}) {
  const w = book();
  const setting = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
  for (const [key, value] of Object.entries(settings)) setting(key, value);
  const cc = (code, name = code) => w.must('create_cost_center', { code, name }).costCenterId;
  const nord = cc('NORD', 'Filiale Nord');
  const sued = cc('SUED', 'Filiale Süd');
  const draft = (more = {}) => w.run('create_document', { type: 'invoice', contactId: w.contactId, lines: [L()], ...more, idempotencyKey: w.key('d') });
  const issue = (documentId, more = {}) => w.run('transition_document', { documentId, to: 'issued', ...more, idempotencyKey: w.key('is') });
  const read = (documentId) => w.must('get_document', { documentId });
  /** What the entry of a document books, by account number: [debit, credit, cost centre], the base amounts beside them. */
  const entry = (documentId, column = 'posted_entry_id') => {
    const { id } = w.store.db.prepare(`SELECT ${column} AS id FROM document WHERE id = ?`).get(documentId);
    return w.store.db
      .prepare('SELECT a.number AS n, l.debit_minor AS d, l.credit_minor AS c, l.cost_center_id AS cc FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY a.number, l.debit_minor, l.credit_minor')
      .all(id)
      .map((r) => [r.n, r.d, r.c, r.cc]);
  };
  return { w, setting, cc, nord, sued, draft, issue, read, entry };
}

test('the line wins over the document, the revenue leg carries it, 1100 and 2200 never do', () => {
  const o = world();
  const made = o.draft({ costCenterId: o.nord, lines: [L({ unitPriceMinor: 23000 }), L({ unitPriceMinor: 10000, costCenterId: o.sued })] });
  assert.deepEqual([made.document.costCenterId, made.lines[0].costCenterId, made.lines[1].costCenterId], [o.nord, undefined, o.sued]);
  assert.equal(o.issue(made.document.id).ok, true);
  assert.deepEqual(o.entry(made.document.id), [
    ['1100', 10810, 0, null],
    ['1100', 24863, 0, null],
    ['2200', 0, 810, null],
    ['2200', 0, 1863, null],
    ['3200', 0, 10000, o.sued],
    ['3200', 0, 23000, o.nord],
  ]);
});

test('an entry found under the key of an invoice is only taken for its own with the same cost centre on every line', () => {
  const o = world();
  const id = o.draft({ costCenterId: o.nord }).document.id;
  o.issue(id);
  const { posted_entry_id: entryId } = o.w.store.db.prepare('SELECT posted_entry_id FROM document WHERE id = ?').get(id);
  const { entry, lines } = o.w.must('get_entry', { entryId });
  const ours = (costCenter) => verifyPostedEntryIsOurs(o.w.ctx, entryId, {
    source: entry.source, date: entry.date, ref: entry.ref, currency: 'CHF', fxRate: null, rateScaled: null,
    lines: lines.map((l) => ({ account: l.account, debit: l.debit, credit: l.credit, ...(l.costCenter === null ? {} : { costCenter }) })),
    statedBases: lines.map((l) => l.baseDebit + l.baseCredit),
  });
  assert.equal(ours(o.nord), null);
  assert.match(String(ours(o.sued)), /^lines:/);
});

test('without one the answers and the entry carry nothing new', () => {
  const o = world();
  const id = o.draft().document.id;
  const issued = o.issue(id);
  assert.equal(JSON.stringify([issued, o.read(id)]).includes('ostCenter'), false);
  assert.deepEqual(o.entry(id).map((r) => r[3]), [null, null, null]);
  assert.deepEqual(said(issued), []);
});

test('an unknown, a foreign and an archived cost centre are refused at the write; what a draft already has stays writable', () => {
  const o = world();
  const theirs = book({ store: o.w.store, ids: o.w.ids, name: 'Zweites Buch AG' }).must('create_cost_center', { code: 'X', name: 'Fremd' }).costCenterId;
  o.w.must('archive_cost_center', { costCenterId: o.sued });
  for (const bad of ['cc_nichts', theirs, o.sued]) {
    const head = o.draft({ costCenterId: bad });
    assert.deepEqual([head.error, head.field, head.line], ['invalid_reference', 'costCenterId', undefined], bad);
    const line = o.draft({ lines: [L(), L({ costCenterId: bad })] });
    assert.deepEqual([line.error, line.field, line.line], ['invalid_reference', 'costCenterId', 2], bad);
  }
  assert.equal(o.draft({ costCenterId: 7 }).error, 'invalid_input');
  const { document, lines } = o.draft({ costCenterId: o.nord, lines: [L({ costCenterId: o.nord })] });
  for (const op of [{ op: 'set', fields: { costCenterId: theirs } }, { op: 'line_set', lineId: lines[0].id, fields: { costCenterId: theirs } }]) assert.equal(o.w.run('document_edit', { documentId: document.id, ops: [op] }).error, 'invalid_reference');
  o.w.must('archive_cost_center', { costCenterId: o.nord });
  assert.equal(o.w.run('document_edit', { documentId: document.id, ops: [{ op: 'line_set', lineId: lines[0].id, fields: { description: 'Regal gross' } }] }).ok, true);
  // The issue meets the ledger's own rule.
  o.setting('costing.archived_posting', 'refuse');
  assert.equal(o.issue(document.id).error, 'cost_center_archived');
  o.setting('costing.archived_posting', 'allow');
  assert.equal(o.issue(document.id).ok, true);
});

test('a rewrite that does not speak of it keeps it, null clears it, the history tells it and an undo brings it back', () => {
  const o = world();
  const { document, lines } = o.draft({ costCenterId: o.nord, lines: [L({ costCenterId: o.sued }), L()] });
  const id = document.id;
  const rewrite = (over) => o.w.must('update_document', { documentId: id, patch: { lines: lines.map((l, i) => ({ id: l.id, ...L(over[i]) })) }, idempotencyKey: o.w.key('u') });
  assert.deepEqual(rewrite([{ unitPriceMinor: 26000 }, {}]).lines.map((l) => l.costCenterId), [o.sued, undefined]);
  assert.deepEqual(rewrite([{ costCenterId: null }, { costCenterId: o.sued }]).lines.map((l) => l.costCenterId), [undefined, o.sued]);
  const cleared = o.w.must('document_edit', { documentId: id, ops: [{ op: 'set', fields: { costCenterId: null } }] });
  assert.equal('costCenterId' in cleared.document, false);
  const told = o.w.must('document_history', { documentId: id }).revisions.flatMap((r) => r.changes);
  assert.deepEqual(told.filter((c) => c.field === 'costCenterId').map((c) => [c.what, c.before, c.after]), [
    ['field', o.nord, null],
    ['line_changed', o.sued, null],
    ['line_changed', null, o.sued],
  ]);
  assert.equal(o.w.must('document_undo', { documentId: id, revisionId: cleared.revisionId, idempotencyKey: 'undo' }).document.costCenterId, o.nord);
});

test('conversion, duplicate, a revised quote and a Serie carry both, an archived one included', () => {
  const o = world();
  const both = (r) => [r.document.costCenterId, r.lines[0].costCenterId, r.lines[1].costCenterId];
  const want = [o.nord, o.sued, undefined];
  const quote = o.draft({ type: 'quote', costCenterId: o.nord, lines: [L({ costCenterId: o.sued }), L()] }).document.id;
  o.w.must('archive_cost_center', { costCenterId: o.sued });
  o.w.must('transition_document', { documentId: quote, to: 'issued', idempotencyKey: 'q1' });
  o.w.must('transition_document', { documentId: quote, to: 'sent', idempotencyKey: 'q2' });
  const again = o.w.must('quotes_revise', { quoteId: quote, idempotencyKey: 'qr' });
  assert.deepEqual(both(o.read((again.quote ?? again.document).id)), want);
  const copy = o.w.must('duplicate_document', { documentId: quote, idempotencyKey: 'dup' });
  assert.deepEqual(both(copy), want);
  o.w.must('unarchive_cost_center', { costCenterId: o.sued });
  const invoice = o.draft({ costCenterId: o.nord, lines: [L({ costCenterId: o.sued }), L()] }).document.id;
  const serie = o.w.must('create_recurring_schedule', { templateDocumentId: invoice, interval: 'monthly', anchorDate: '2026-07-01', idempotencyKey: 'rs' });
  assert.equal(serie.ok, true);
  o.w.must('run_due_recurring', { idempotencyKey: 'tick' });
  const billed = o.w.store.db.prepare("SELECT id FROM document WHERE type = 'invoice' AND id <> ? ORDER BY rowid").all(invoice);
  assert.ok(billed.length > 0);
  // A Serie has lines only: the document's cost centre stands on the line.
  assert.deepEqual(both(o.read(billed[0].id)), [undefined, o.sued, o.nord]);
  const bad = o.w.run('create_recurring_schedule', { contactId: o.w.contactId, lines: [L({ costCenterId: 'cc_nichts' })], interval: 'monthly', anchorDate: '2026-08-01', idempotencyKey: 'rs2' });
  assert.deepEqual([bad.error, bad.field], ['invalid_reference', 'lines[1].costCenterId']);
});

test('a Serie holds its cost centre: it is not deleted, the archive names it, and a replacement reaches its lines', () => {
  const o = world();
  const serie = (more) => o.w.must('create_recurring_schedule', { contactId: o.w.contactId, lines: [L({ costCenterId: o.sued }), L({ description: `Montage ${o.sued}` }), L({ costCenterId: o.nord })], interval: 'monthly', anchorDate: '2026-09-01', ...more });
  serie({ idempotencyKey: 's1' });
  const other = book({ name: 'Zweite GmbH', store: o.w.store, ids: o.w.ids });
  o.w.store.db.prepare('INSERT INTO recurring_schedule SELECT ?, ?, * FROM (SELECT ' + o.w.store.db.prepare("SELECT group_concat(name) FROM pragma_table_info('recurring_schedule') WHERE name NOT IN ('id', 'workspace_id')").pluck().get() + ' FROM recurring_schedule)').run('foreign', other.workspaceId);
  const lines = (id) => JSON.parse(o.w.store.db.prepare(id === undefined ? "SELECT lines_json FROM recurring_schedule WHERE id <> 'foreign'" : 'SELECT lines_json FROM recurring_schedule WHERE id = ?').pluck().get(...(id === undefined ? [] : [id])));
  const before = lines();
  const no = o.w.run('delete_cost_center', { costCenterId: o.sued });
  assert.deepEqual([no.error, no.uses], ['cost_center_in_use', [{ table: 'recurring_schedule', column: 'lines_json', count: 1 }]]);
  const west = o.cc('WEST');
  const done = o.w.must('archive_cost_center', { costCenterId: o.sued, replaceWithCostCenterId: west });
  assert.deepEqual([done.moved, done.stillNamedBy], [[{ kind: 'recurring_schedule', count: 1 }], []]);
  assert.deepEqual(lines(), before.map((l) => (l.costCenterId === o.sued ? { ...l, costCenterId: west } : l)), 'nothing else of the lines moved');
  assert.deepEqual(lines('foreign'), before, 'another company keeps its own');
  assert.deepEqual(o.w.must('archive_cost_center', { costCenterId: o.nord }).stillNamedBy, [{ kind: 'recurring_schedule', count: 1 }]);
});

const STORES = {
  'a planned change': ['pending_change', (cc) => ({ patch: { lines: [L({ costCenterId: cc, unitPriceMinor: 30000 })] }, effectiveFrom: '2026-07-15' })],
  'the lines for the next invoice only': ['next_only', (cc) => ({ nextOnly: [L({ description: 'Einrichtung', costCenterId: cc }), L({ description: `Anfahrt ${cc}` })] })],
  'the full price an introductory price keeps for later': ['pending_change', () => ({ introductory: { periods: 1, lines: [{ ...L({ unitPriceMinor: 5000 }), id: null }] } })],
};
for (const [where, [column, patch]] of Object.entries(STORES)) test(`${where} of a Serie holds its cost centre too, and a replacement reaches it`, () => {
  const o = world();
  const start = where.startsWith('the full price') ? o.sued : undefined;
  const { schedule } = o.w.must('create_recurring_schedule', { contactId: o.w.contactId, lines: [L({ costCenterId: start })], interval: 'weekly', anchorDate: '2026-07-08', autoIssue: true, idempotencyKey: 's1' });
  o.w.must('update_recurring_schedule', { scheduleId: schedule.id, patch: {}, ...patch(o.sued), idempotencyKey: 'p1' });
  const stored = () => o.w.store.db.prepare(`SELECT lines_json, ${column} AS held FROM recurring_schedule`).get();
  const before = stored();
  assert.ok(before.held.includes(o.sued) && !before.lines_json.includes(o.sued), 'the case is what it says');

  const no = o.w.run('delete_cost_center', { costCenterId: o.sued });
  assert.deepEqual([no.error, no.uses], ['cost_center_in_use', [{ table: 'recurring_schedule', column, count: 1 }]]);
  assert.deepEqual(o.w.must('archive_cost_center', { costCenterId: o.sued }).stillNamedBy, [{ kind: 'recurring_schedule', count: 1 }]);
  const west = o.cc('WEST');
  const done = o.w.must('archive_cost_center', { costCenterId: o.sued, replaceWithCostCenterId: west });
  assert.deepEqual([done.moved, done.stillNamedBy], [[{ kind: 'recurring_schedule', count: 1 }], []]);
  assert.deepEqual(stored(), { ...before, held: before.held.replaceAll(`"costCenterId":"${o.sued}"`, `"costCenterId":"${west}"`) }, 'nothing else moved');
  o.w.must('delete_cost_center', { costCenterId: o.sued });
  // Two weeks are due: both are billed, and the line that named the old cost centre books the new one.
  o.w.must('run_due_recurring', { idempotencyKey: 'tick' });
  const billed = o.w.store.db.prepare("SELECT d.id, d.status, l.cost_center_id AS cc FROM document d JOIN document_line l ON l.document_id = d.id ORDER BY d.rowid, l.position").all();
  assert.deepEqual([new Set(billed.map((r) => r.id)).size, billed.every((r) => r.status === 'issued'), billed.filter((r) => r.cc !== null).map((r) => r.cc)], [2, true, [west]]);
});

/**
 * What another process writes to a Serie while a run bills its first period: after the draft stands, before the period is settled.
 * Earlier, inside the create, the run makes nothing (US-A12.10, `serie_changed`; test/recurring/one-off-book.test.mjs).
 */
function meanwhile(o, change, stands = "type = 'invoice'") {
  const { store } = o.w;
  const tx = store.tx;
  let done = false;
  store.tx = function (fn) {
    if (!done && !store.db.inTransaction && store.db.prepare(`SELECT COUNT(*) FROM document WHERE ${stands}`).pluck().get() === 1) {
      done = true;
      if (typeof change === 'function') change();
      else store.db.exec(change);
    }
    return tx.call(store, fn);
  };
  o.w.must('run_due_recurring', { idempotencyKey: 'tick' });
  store.tx = tx;
  assert.equal(done, true, 'the case is what it says');
}

/** What another process or a person writes in the gap between the transaction that makes the first draft and the next one. */
function afterFirstDraft(o, sql) {
  const { store } = o.w;
  const tx = store.tx;
  let depth = 0;
  let done = false;
  store.tx = function (...args) {
    depth += 1;
    let result;
    try {
      result = tx.apply(store, args);
    } finally {
      depth -= 1;
    }
    if (depth === 0 && !done && store.db.prepare('SELECT COUNT(*) FROM document').pluck().get() === 1) {
      done = true;
      store.db.exec(sql);
    }
    return result;
  };
  o.entered = () => done;
}

test('a cost centre replaced while the tick bills: the lines for one invoice only are not billed a second time', () => {
  const o = world();
  const west = o.cc('WEST');
  const { schedule } = o.w.must('create_recurring_schedule', { contactId: o.w.contactId, lines: [L()], interval: 'monthly', anchorDate: '2026-07-01', autoIssue: true, idempotencyKey: 's1' });
  o.w.must('update_recurring_schedule', { scheduleId: schedule.id, patch: {}, nextOnly: [L({ description: 'Einrichtung', costCenterId: o.sued })], idempotencyKey: 'p1' });
  // What another process does between the draft and the settled period.
  afterFirstDraft(o, `UPDATE recurring_schedule SET next_only = replace(next_only, '${o.sued}', '${west}'); UPDATE cost_center SET archived = 1 WHERE id = '${o.sued}'`);
  o.w.must('run_due_recurring', { idempotencyKey: 'tick' });
  assert.equal(o.w.store.db.prepare("SELECT COUNT(*) FROM document_line WHERE description = 'Einrichtung'").pluck().get(), 1);
  assert.equal(o.w.store.db.prepare('SELECT next_only FROM recurring_schedule').pluck().get(), null);
});

test('another whole run between the issue and its settling: every week is billed once and counted once', () => {
  const o = world();
  o.w.must('create_recurring_schedule', { contactId: o.w.contactId, lines: [L()], interval: 'weekly', anchorDate: '2026-07-01', autoIssue: true, maxOccurrences: 5, idempotencyKey: 's1' });
  meanwhile(o, () => o.w.must('run_due_recurring', { idempotencyKey: 'the other run' }), "status = 'issued'");
  assert.equal(o.w.store.db.prepare('SELECT COUNT(*) FROM document').pluck().get(), 3);
  const kept = o.w.store.db.prepare('SELECT next_run_date AS next, occurrences_done AS done FROM recurring_schedule').get();
  assert.deepEqual([kept.next, kept.done], ['2026-07-22', 3], 'counted twice, a Serie of five would end early');
});

for (const [what, change, left] of [
  ['another cost centre for a line', (o) => `replace(next_only, '${o.sued}', '${o.nord}')`, []],
  ['a line without its cost centre', () => "json_remove(next_only, '$[0].costCenterId')", []],
  ['one more line', () => "json_insert(next_only, '$[#]', json('{\"id\":\"rtline_x\",\"description\":\"Nachtrag\",\"unitPriceMinor\":5000,\"quantityMilli\":1000,\"taxCode\":\"UST81\"}'))", ['Nachtrag']],
]) test(`${what}, entered while the tick bills: the line that went with the draft is billed once on its cost centre, only a line added since waits`, () => {
  const o = world();
  const { schedule } = o.w.must('create_recurring_schedule', { contactId: o.w.contactId, lines: [L()], interval: 'monthly', anchorDate: '2026-07-01', autoIssue: true, idempotencyKey: 's1' });
  o.w.must('update_recurring_schedule', { scheduleId: schedule.id, patch: {}, nextOnly: [L({ description: 'Einrichtung', costCenterId: o.sued })], idempotencyKey: 'p1' });
  const kept = () => o.w.store.db.prepare('SELECT next_only FROM recurring_schedule').pluck().get();
  assert.notEqual(o.w.store.db.prepare(`SELECT ${change(o)} FROM recurring_schedule`).pluck().get(), kept(), 'the case is what it says');
  afterFirstDraft(o, `UPDATE recurring_schedule SET next_only = ${change(o)}`);
  o.w.must('run_due_recurring', { idempotencyKey: 'tick' });
  assert.equal(o.entered(), true);
  assert.deepEqual(o.w.store.db.prepare("SELECT d.status, l.cost_center_id AS cc FROM document_line l JOIN document d ON d.id = l.document_id WHERE l.description = 'Einrichtung'").all(), [{ status: 'issued', cc: o.sued }]);
  assert.deepEqual((JSON.parse(kept()) ?? []).map((l) => l.description), left);
});

test('a Serie changed inside the act that makes the draft: nothing is made, and the next run bills it as it stands then, once', () => {
  const o = world();
  const { schedule } = o.w.must('create_recurring_schedule', { contactId: o.w.contactId, lines: [L()], interval: 'monthly', anchorDate: '2026-07-01', autoIssue: true, idempotencyKey: 's1' });
  o.w.must('update_recurring_schedule', { scheduleId: schedule.id, patch: {}, nextOnly: [L({ description: 'Einrichtung', costCenterId: o.sued })], idempotencyKey: 'p1' });
  o.w.store.db.exec(`CREATE TEMP TRIGGER other_process AFTER INSERT ON document BEGIN UPDATE recurring_schedule SET next_only = replace(next_only, '${o.sued}', '${o.nord}'); END`);
  o.w.must('run_due_recurring', { idempotencyKey: 'tick' });
  const billed = () => o.w.store.db.prepare("SELECT l.cost_center_id AS cc FROM document_line l WHERE l.description = 'Einrichtung'").pluck().all();
  assert.deepEqual([billed(), o.w.store.db.prepare('SELECT COUNT(*) FROM document').pluck().get()], [[], 0]);
  o.w.store.db.exec(`DROP TRIGGER other_process; UPDATE recurring_schedule SET next_only = replace(next_only, '${o.sued}', '${o.nord}')`);
  o.w.must('run_due_recurring', { idempotencyKey: 'tick2' });
  assert.deepEqual(billed(), [o.nord]);
  assert.equal(o.w.store.db.prepare('SELECT next_only FROM recurring_schedule').pluck().get(), null);
});

test('a planned change is read again when its day comes: a cost centre replaced meanwhile does not come back, a change taken back does not apply', () => {
  for (const [other, wanted, left] of [
    [(o, west) => `UPDATE recurring_schedule SET pending_change = replace(pending_change, '${o.sued}', '${west}'); UPDATE cost_center SET archived = 1 WHERE id = '${o.sued}';`, (west) => [30000, west], 1],
    [() => 'UPDATE recurring_schedule SET pending_change = NULL;', () => [25000, null], 0],
  ]) {
    const o = world();
    const west = o.cc('WEST');
    const { schedule } = o.w.must('create_recurring_schedule', { contactId: o.w.contactId, lines: [L()], interval: 'weekly', anchorDate: '2026-07-08', autoIssue: true, idempotencyKey: 's1' });
    o.w.must('update_recurring_schedule', { scheduleId: schedule.id, patch: { lines: [L({ costCenterId: o.sued, unitPriceMinor: 30000 })] }, effectiveFrom: '2026-07-15', idempotencyKey: 'p1' });
    // The first week is billed while another process changes what the second week starts with.
    afterFirstDraft(o, `${other(o, west)}`);
    o.w.must('run_due_recurring', { idempotencyKey: 'tick' });
    const billed = o.w.store.db.prepare('SELECT l.unit_price_minor AS price, l.cost_center_id AS cc FROM document d JOIN document_line l ON l.document_id = d.id ORDER BY d.rowid').all().map((r) => [r.price, r.cc]);
    assert.deepEqual(billed, [[25000, null], wanted(west)]);
    const [line] = JSON.parse(o.w.store.db.prepare('SELECT lines_json FROM recurring_schedule').pluck().get());
    assert.deepEqual([line.unitPriceMinor, line.costCenterId ?? null], wanted(west), 'the Serie keeps the same');
    assert.equal(o.w.store.db.prepare("SELECT COUNT(*) FROM audit_log WHERE action = 'recurring_pending_change_applied'").pluck().get(), left);
  }
});

for (const [what, next, days] of [
  ['and nothing more', 'NULL', [30, 14, 14]],
  ['and a person planned the next one, of the days only', `'{"effectiveFrom":"2026-07-15","dueDays":5}'`, [30, 14, 5]],
]) test(`a planned change another process applied while the tick bills, ${what}: the later weeks are billed on the new terms`, () => {
  const o = world();
  const { schedule } = o.w.must('create_recurring_schedule', { contactId: o.w.contactId, lines: [L()], interval: 'weekly', anchorDate: '2026-07-01', dueDays: 30, notes: 'alt', autoIssue: true, idempotencyKey: 's1' });
  o.w.must('update_recurring_schedule', { scheduleId: schedule.id, patch: { lines: [L({ unitPriceMinor: 30000, costCenterId: o.sued, discount: { percentBp: 1000 } })], dueDays: 14, notes: 'neu' }, effectiveFrom: '2026-07-08', idempotencyKey: 'p1' });
  afterFirstDraft(o, `UPDATE recurring_schedule SET lines_json = json_extract(pending_change, '$.lines'), due_days = 14, notes = 'neu', pending_change = ${next}`);
  o.w.must('run_due_recurring', { idempotencyKey: 'tick' });
  const billed = o.w.store.db.prepare("SELECT d.issue_date AS day, d.due_date AS due, d.notes, l.line_total_minor AS net, l.cost_center_id AS cc FROM document d JOIN document_line l ON l.document_id = d.id ORDER BY d.rowid").all();
  const late = billed.map((r) => (Date.parse(r.due) - Date.parse(r.day)) / 86_400_000);
  assert.deepEqual(billed.map((r) => [r.net, r.cc, r.notes]), [[25000, null, 'alt'], [27000, o.sued, 'neu'], [27000, o.sued, 'neu']]);
  assert.deepEqual(late, days);
  const kept = o.w.store.db.prepare('SELECT lines_json, notes, due_days AS d FROM recurring_schedule').get();
  assert.deepEqual([JSON.parse(kept.lines_json)[0].unitPriceMinor, kept.notes, kept.d], [30000, 'neu', days[2]]);
});

const LINES = (price) => `'[{"description":"Regal","quantityMilli":1000,"unitPriceMinor":${price},"taxCode":"UST81"}]'`;
const PLAN = (day, price) => `'{"effectiveFrom":"${day}","lines":' || ${LINES(price)} || '}'`;
/** What a person changes while the first of three weeks is billed, and how the rest is billed: [customer, currency, price, day]. */
const MEANWHILE = {
  'another customer and price': [(o) => `contact_id = '${o.other}', lines_json = ${LINES(11000)}`, (o) => [[o.other, 'CHF', 11000], [o.other, 'CHF', 11000]], '2026-07-22'],
  'another currency and price': [() => `currency = 'EUR', lines_json = ${LINES(23000)}`, (o) => [[o.w.contactId, 'EUR', 23000], [o.w.contactId, 'EUR', 23000]], '2026-07-22'],
  'the same, and the plan taken back': [(o) => `contact_id = '${o.other}', currency = 'EUR', lines_json = ${LINES(23000)}, pending_change = NULL`, (o) => [[o.other, 'EUR', 23000], [o.other, 'EUR', 23000]], '2026-07-22', '2026-07-08'],
  'a price planned for the third week': [() => `pending_change = ${PLAN('2026-07-15', 40000)}`, (o) => [[o.w.contactId, 'CHF', 25000], [o.w.contactId, 'CHF', 40000]], '2026-07-22'],
  'a plan moved to an earlier week': [() => `pending_change = ${PLAN('2026-07-08', 30000)}`, (o) => [[o.w.contactId, 'CHF', 30000], [o.w.contactId, 'CHF', 30000]], '2026-07-22', '2026-07-15'],
  'monthly from now on': [() => "interval = 'monthly', next_run_date = '2026-08-01'", () => [], '2026-08-01'],
  'every second week from now on': [() => "interval_count = 2, next_run_date = '2026-07-29'", () => [], '2026-07-29'],
  'a pause': [() => "status = 'paused'", () => [], '2026-07-08'],
};
for (const [what, [change, rest, cursor, planned]] of Object.entries(MEANWHILE)) test(`${what}, entered while the first week is billed: every later week is billed on the Serie as it stands, whole`, () => {
  const o = world();
  o.other = o.w.must('create_contact', { name: 'Garage Muster', partyRole: 'customer', idempotencyKey: 'c2' }).contact.id;
  const { schedule } = o.w.must('create_recurring_schedule', { contactId: o.w.contactId, lines: [L()], interval: 'weekly', anchorDate: '2026-07-01', idempotencyKey: 's1' });
  if (planned !== undefined) o.w.must('update_recurring_schedule', { scheduleId: schedule.id, patch: { lines: [L({ unitPriceMinor: 30000 })] }, effectiveFrom: planned, idempotencyKey: 'p1' });
  afterFirstDraft(o, `UPDATE recurring_schedule SET ${change(o)}`);
  o.w.must('run_due_recurring', { idempotencyKey: 'tick' });
  const billed = o.w.store.db.prepare('SELECT d.contact_id AS who, d.currency AS cur, l.unit_price_minor AS price FROM document d JOIN document_line l ON l.document_id = d.id ORDER BY d.rowid').all();
  assert.deepEqual(billed.map((r) => [r.who, r.cur ?? 'CHF', r.price]), [[o.w.contactId, 'CHF', 25000], ...rest(o)]);
  const kept = o.w.store.db.prepare('SELECT next_run_date AS next, occurrences_done AS done FROM recurring_schedule').get();
  assert.deepEqual([kept.next, kept.done], [cursor, billed.length], 'the cursor stays where the person set it, and every billed week is counted');
});

for (const [what, change, rest] of [
  ['the plan and the customer', (o) => `contact_id = '${o.other}', currency = 'EUR', lines_json = ${LINES(23000)}, pending_change = NULL`, (o) => [[o.other, 'EUR', 23000], [o.other, 'EUR', 23000]]],
  ['a pause', () => "status = 'paused'", () => []],
  ['another cadence', () => "interval = 'monthly', next_run_date = '2026-08-01'", () => []],
]) test(`${what}, entered between the look at a week and its planned change: the change is judged on the Serie as it stands`, () => {
  const o = world();
  o.other = o.w.must('create_contact', { name: 'Garage Muster', partyRole: 'customer', idempotencyKey: 'c2' }).contact.id;
  const { schedule } = o.w.must('create_recurring_schedule', { contactId: o.w.contactId, lines: [L()], interval: 'weekly', anchorDate: '2026-07-01', idempotencyKey: 's1' });
  o.w.must('update_recurring_schedule', { scheduleId: schedule.id, patch: { lines: [L({ unitPriceMinor: 30000 })] }, effectiveFrom: '2026-07-08', idempotencyKey: 'p1' });
  // The first transaction after the first week has settled is the one that applies the planned change.
  const { store } = o.w;
  const tx = store.tx;
  let entered = false;
  store.tx = function (fn) {
    if (!entered && store.db.prepare('SELECT occurrences_done FROM recurring_schedule').pluck().get() === 1) {
      entered = true;
      store.db.exec(`UPDATE recurring_schedule SET ${change(o)}`);
    }
    return tx.call(store, fn);
  };
  o.w.must('run_due_recurring', { idempotencyKey: 'tick' });
  store.tx = tx;
  assert.equal(entered, true, 'the case is what it says');
  const billed = store.db.prepare('SELECT d.contact_id AS who, d.currency AS cur, l.unit_price_minor AS price FROM document d JOIN document_line l ON l.document_id = d.id ORDER BY d.rowid').all();
  assert.deepEqual(billed.map((r) => [r.who, r.cur ?? 'CHF', r.price]), [[o.w.contactId, 'CHF', 25000], ...rest(o)]);
});

test('a Serie changed while another one is billed bills its first week as it stands', () => {
  const o = world();
  for (const key of ['a', 'b']) o.w.must('create_recurring_schedule', { contactId: o.w.contactId, name: key, lines: [L({ description: key })], interval: 'monthly', anchorDate: '2026-07-01', idempotencyKey: key });
  afterFirstDraft(o, `UPDATE recurring_schedule SET currency = 'EUR', lines_json = ${LINES(23000)} WHERE next_run_date = '2026-07-01' AND id <> (SELECT id FROM recurring_schedule ORDER BY created_at, id LIMIT 1)`);
  o.w.must('run_due_recurring', { idempotencyKey: 'tick' });
  const billed = o.w.store.db.prepare('SELECT d.currency AS cur, l.unit_price_minor AS price FROM document d JOIN document_line l ON l.document_id = d.id ORDER BY d.rowid').all();
  assert.deepEqual(billed.map((r) => [r.cur ?? 'CHF', r.price]), [['CHF', 25000], ['EUR', 23000]]);
});

test('an approval holds the cost centre and the discount: a change of either on the document or a line is another content', () => {
  const o = world();
  const id = o.draft({ costCenterId: o.nord, lines: [L({ costCenterId: o.sued, discount: { percentBp: 1000 } })] }).document.id;
  const pin = () => pinFor(o.w.ctx, 'issue_invoice', { invoiceId: id }).digest;
  const first = pin();
  const line = o.read(id).lines[0].id;
  const seen = [first];
  for (const op of [
    { op: 'line_set', lineId: line, fields: { costCenterId: o.nord } }, { op: 'line_set', lineId: line, fields: { costCenterId: null } },
    { op: 'line_set', lineId: line, fields: { discount: { percentBp: 2000 } } }, { op: 'line_set', lineId: line, fields: { discount: null } }, { op: 'set', fields: { costCenterId: o.sued } },
  ]) {
    const { revisionId } = o.w.must('document_edit', { documentId: id, ops: [op] });
    seen.push(pin());
    o.w.must('document_undo', { documentId: id, revisionId });
    assert.equal(pin(), first, 'taken back, it is what was approved');
  }
  assert.equal(new Set(seen).size, seen.length);
});

/** What the entry books on the revenue account: [debit, credit, cost centre], smallest amount first. */
const revenue = (rows) => rows.filter((r) => r[0] === '3200').map(([, d, c, cc]) => [d, c, cc]).sort((a, b) => a[0] + a[1] - b[0] - b[1]);

test('a discount and a cost centre on one line: a rewrite keeps both, the preview is the entry, a part of it goes back on the same cost centre', () => {
  const o = world({ 'documents.price_change_reason': 'reason', 'invoices.cost_centre_required': 'refuse' });
  // 250.00 less 10 % is 225.00; 2 x 100.00 less 10.00 is 190.00.
  const lines = [L({ discount: { percentBp: 1000 } }), L({ unitPriceMinor: 10000, quantityMilli: 2000, costCenterId: o.sued, discount: { amountMinor: 1000 } })];
  const id = o.draft({ costCenterId: o.nord, lines }).document.id;
  const kept = (r) => r.lines.map((l) => [l.costCenterId, l.discountMinor, l.lineTotalMinor]);
  const want = [[undefined, 2500, 22500], [o.sued, 1000, 19000]];
  assert.deepEqual(kept(o.read(id)), want);
  // A caller that knows neither field sends the lines back by id.
  const silent = o.read(id).lines.map((l) => ({ id: l.id, description: `${l.description} neu`, quantityMilli: l.quantityMilli, unitPriceMinor: l.unitPriceMinor, taxCode: l.taxCode }));
  assert.deepEqual(kept(o.w.must('update_document', { documentId: id, patch: { lines: silent }, idempotencyKey: 'u' })), want);
  // One act changes the one and leaves the other; an undo brings the discount back and the cost centre with it.
  const second = o.read(id).lines[1].id;
  const { revisionId } = o.w.must('document_edit', { documentId: id, ops: [{ op: 'line_set', lineId: second, fields: { discount: { percentBp: 5000 } } }] });
  assert.deepEqual(kept(o.read(id))[1], [o.sued, 10000, 10000]);
  o.w.must('document_undo', { documentId: id, revisionId });
  assert.deepEqual(kept(o.read(id)), want);

  const shown = o.w.must('issue_preview', { documentId: id });
  assert.deepEqual([shown.issuable, shown.refusals, said(shown)], [true, [], []], 'a discount is no changed price');
  assert.deepEqual(revenue(shown.entry.lines.map((l) => [l.accountNumber, l.debit, l.credit, l.costCenter])), [[0, 19000, o.sued], [0, 22500, o.nord]]);
  assert.equal(o.issue(id).ok, true);
  assert.deepEqual(revenue(o.entry(id)), [[0, 19000, o.sued], [0, 22500, o.nord]]);

  // One of the two pieces: 100.00 less its half of the 10.00.
  const credit = o.w.must('create_credit_note', { fromInvoiceId: id, mode: 'partial', lines: [{ position: 2, quantityMilli: 1000 }], idempotencyKey: 'c' });
  assert.equal(o.issue(credit.document.id).ok, true);
  assert.deepEqual(revenue(o.entry(credit.document.id)), [[9500, 0, o.sued]]);
});

test('a Serie made of an invoice bills its discount on its cost centre, and one-off lines with both are billed once', () => {
  const o = world();
  const invoice = o.draft({ costCenterId: o.nord, lines: [L({ discount: { percentBp: 1000 } })] }).document.id;
  const { schedule } = o.w.must('create_recurring_schedule', { templateDocumentId: invoice, interval: 'weekly', anchorDate: '2026-07-08', autoIssue: true, idempotencyKey: 's' });
  o.w.must('update_recurring_schedule', { scheduleId: schedule.id, patch: {}, nextOnly: [L({ description: 'Einrichtung', unitPriceMinor: 10000, costCenterId: o.sued, discount: { amountMinor: 1000 } })], idempotencyKey: 'n' });
  const west = o.cc('WEST');
  assert.deepEqual(o.w.must('archive_cost_center', { costCenterId: o.sued, replaceWithCostCenterId: west }).stillNamedBy, []);
  o.w.must('run_due_recurring', { idempotencyKey: 'tick' });
  const billed = o.w.store.db.prepare("SELECT id FROM document WHERE type = 'invoice' AND id <> ? ORDER BY rowid").pluck().all(invoice);
  assert.deepEqual(billed.map((id) => revenue(o.entry(id))), [[[0, 9000, west], [0, 22500, o.nord]], [[0, 22500, o.nord]]]);
});

test('converting a quote into an invoice keeps both', () => {
  const o = world();
  const quote = o.draft({ type: 'quote', costCenterId: o.nord, lines: [L({ costCenterId: o.sued }), L()] }).document.id;
  for (const to of ['issued', 'sent', 'accepted']) o.w.must('transition_document', { documentId: quote, to, idempotencyKey: to });
  const invoice = o.w.must('convert_document', { documentId: quote, toType: 'invoice', idempotencyKey: 'conv' });
  assert.deepEqual([invoice.document.costCenterId, ...invoice.lines.map((l) => l.costCenterId)], [o.nord, o.sued, undefined]);
});

for (const mode of ['full', 'partial', 'amount']) test(`a Gutschrift (${mode}) books the cost centre its invoice booked, archived since or not, and it cannot be changed on it`, () => {
  const o = world({ 'costing.archived_posting': 'refuse' });
  const invoice = o.draft({ costCenterId: o.nord, lines: [L({ quantityMilli: 2000 }), L({ unitPriceMinor: 10000, costCenterId: o.sued })] }).document.id;
  o.w.must('transition_document', { documentId: invoice, to: 'issued', idempotencyKey: 'i' });
  o.w.must('archive_cost_center', { costCenterId: o.sued });
  const pick = { full: { mode: 'full' }, partial: { mode: 'partial', lines: [{ position: 1, quantityMilli: 1000 }, { position: 2 }] }, amount: { mode: 'partial', amountMinor: 60000 } }[mode];
  const credit = o.w.must('create_credit_note', { fromInvoiceId: invoice, ...pick, idempotencyKey: 'c' });
  assert.deepEqual([credit.document.costCenterId, ...credit.lines.map((l) => l.costCenterId)], [o.nord, undefined, o.sued]);
  assert.equal(o.w.run('update_document', { documentId: credit.document.id, patch: { costCenterId: o.sued }, idempotencyKey: 'u' }).error, 'credit_note_lines_derived');
  const issued = o.issue(credit.document.id);
  assert.equal(issued.ok, true, JSON.stringify(issued));
  const booked = o.entry(credit.document.id);
  assert.deepEqual(booked.filter((r) => r[3] !== null).map((r) => [r[0], r[2], r[3]]).sort((a, b) => (a[2] < b[2] ? -1 : 1)), [['3200', 0, o.nord], ['3200', 0, o.sued]].sort((a, b) => (a[2] < b[2] ? -1 : 1)));
  assert.equal(booked.filter((r) => r[0] !== '3200').every((r) => r[3] === null), true);
  if (mode !== 'partial') {
    // Full and full by amount: the pair closes per cost centre.
    const net = {};
    for (const [n, d, c, cc] of [...o.entry(invoice), ...booked]) net[`${n} ${cc}`] = (net[`${n} ${cc}`] ?? 0) + d - c;
    assert.deepEqual(Object.values(net).filter((v) => v !== 0), []);
  }
});

test('cancelling mirrors the cost centre', () => {
  const o = world();
  const id = o.draft({ costCenterId: o.nord }).document.id;
  o.w.must('transition_document', { documentId: id, to: 'issued', idempotencyKey: 'i' });
  o.w.must('transition_document', { documentId: id, to: 'cancelled', idempotencyKey: 'x' });
  const rows = o.w.store.db.prepare("SELECT l.debit_minor AS d, l.credit_minor AS c FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND l.cost_center_id = ? ORDER BY e.rowid").all(o.w.workspaceId, o.nord);
  assert.deepEqual(rows.map((r) => [r.d, r.c]), [[0, 25000], [25000, 0]]);
});

test('invoices.cost_centre_required: warn names the lines, reason takes one, refuse takes none, a free line is not asked', () => {
  const o = world({ 'invoices.cost_centre_required': 'warn' });
  const lines = [L({ costCenterId: 'here' }), L(), L({ unitPriceMinor: 0 })].map((l) => (l.costCenterId === 'here' ? { ...l, costCenterId: o.nord } : l));
  const told = o.issue(o.draft({ lines }).document.id);
  assert.deepEqual(said(told), [{ code: 'cost_centre_missing', setting: 'invoices.cost_centre_required', field: 'costCenterId', positions: [2], count: 1 }]);
  assert.deepEqual(said(o.issue(o.draft({ lines, costCenterId: o.sued }).document.id)), []);
  o.setting('invoices.cost_centre_required', 'reason');
  const id = o.draft({ lines }).document.id;
  assert.deepEqual([o.issue(id).error, o.issue(id, { overrideReason: 'Neue Filiale, Kostenstelle folgt' }).ok], ['cost_centre_missing', true]);
  o.setting('invoices.cost_centre_required', 'refuse');
  const last = o.draft({ lines }).document.id;
  assert.equal(o.issue(last, { overrideReason: 'Trotzdem' }).error, 'cost_centre_missing');
  assert.equal(o.read(last).document.number, null);
});

test('a sales order holds no cost centre, so the one of the quote is asked for again at the issue, never passed in silence', () => {
  const o = world({ 'invoices.cost_centre_required': 'refuse' });
  const { id: quoteId } = o.draft({ type: 'quote', costCenterId: o.nord, lines: [L(), L({ costCenterId: o.sued })] }).document;
  o.w.must('quotes_send', { quoteId, idempotencyKey: 'qs' });
  o.w.must('quotes_accept', { quoteId, actor: 'Studio', idempotencyKey: 'qa' });
  const order = o.w.must('sales_order_from_quote', { quoteId, idempotencyKey: 'so' }).salesOrder.id;
  o.w.must('sales_order_confirm', { salesOrderId: order, idempotencyKey: 'soc' });
  const { invoiceId } = o.w.must('sales_order_invoice', { salesOrderId: order, idempotencyKey: 'soi' });
  const refused = o.issue(invoiceId);
  assert.deepEqual([refused.ok, refused.error, refused.positions, refused.overrideWith], [false, 'cost_centre_missing', [1, 2], undefined]);
  assert.equal(o.issue(invoiceId, { overrideReason: 'eilig' }).error, 'cost_centre_missing');
  o.w.must('document_edit', { documentId: invoiceId, ops: [{ op: 'set', fields: { costCenterId: o.nord } }] });
  assert.equal(o.issue(invoiceId).ok, true);
  assert.deepEqual(o.entry(invoiceId).filter((l) => l[0] === '3200').map((l) => l[3]), [o.nord, o.nord]);
});
