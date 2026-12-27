// @ts-nocheck
/**
 * A10 US-A10.31: a draft's version is a stored counter, a save writes the difference, an act may name the version it
 * was decided on, and a line verb refuses what it does not know. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from './so-w0-support.mjs';
import { transitionDocument } from '../../dist/core/sales/index.js';

const LINES = [
  { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' },
  { description: 'Reise', quantityMilli: 2000, unitPriceMinor: 5000, taxCode: 'UST81' },
  { description: 'Material', quantityMilli: 3000, unitPriceMinor: 700, taxCode: 'UST81' },
];
const draft = (w, type = 'invoice', lines = LINES) => w.must('create_document', { type, contactId: w.contactId, currency: 'CHF', lines, idempotencyKey: w.key('cd') });
const read = (w, documentId) => w.must('get_document', { documentId });
const version = (w, documentId) => read(w, documentId).document.draftVersion;
const own = ({ id, itemId, description, quantityMilli, unitPriceMinor, taxCode }) => ({ id, itemId, description, quantityMilli, unitPriceMinor, taxCode });
const save = (w, documentId, lines) => w.must('update_document', { documentId, patch: { lines }, idempotencyKey: w.key('u') });

test('one act is one version, whatever it writes; an act that writes nothing is none; an undo is one more', () => {
  const w = book();
  const d = draft(w);
  const id = d.document.id;
  assert.equal(d.document.draftVersion, 1);
  const edit = w.must('document_edit', { documentId: id, ops: [{ op: 'set', fields: { title: 'Werkstatt' } }, { op: 'line_set', lineId: d.lines[0].id, fields: { quantityMilli: 4000 } }, { op: 'part_add', part: { kind: 'text', body: 'Danke' } }], idempotencyKey: 'e1' });
  assert.equal(edit.document.draftVersion, 2);
  const same = save(w, id, read(w, id).lines.map(own));
  assert.equal(same.document.draftVersion, 2, 'the same lines again');
  const undo = w.must('document_undo', { documentId: id, revisionId: edit.revisionId, idempotencyKey: 'un' });
  assert.equal(undo.document.draftVersion, 3);
  const redo = w.must('document_undo', { documentId: id, revisionId: undo.revisionId, idempotencyKey: 're' });
  assert.equal(redo.document.draftVersion, 4);
  assert.equal(w.must('update_document', { documentId: id, patch: { notes: 'intern' }, idempotencyKey: 'n' }).document.draftVersion, 5);
  assert.equal(w.must('update_document', { documentId: id, patch: { notes: 'intern' }, idempotencyKey: 'n' }).document.draftVersion, 5, 'a replay answers the first result');
  assert.equal(version(w, id), 5);
  const preview = w.must('document_edit', { documentId: id, ops: [{ op: 'set', fields: { title: 'Anders' } }], preview: true });
  assert.equal(preview.document.draftVersion, 5, 'a preview stores nothing');
  assert.equal(version(w, id), 5);
});

test('a refused act raises nothing', () => {
  const w = book();
  const id = draft(w).document.id;
  assert.equal(w.run('document_edit', { documentId: id, ops: [{ op: 'set', fields: { title: 'A' } }, { op: 'line_remove', lineId: 'docline_weg' }], idempotencyKey: 'x' }).ok, false);
  assert.equal(version(w, id), 1);
  assert.equal(read(w, id).document.title, null);
});

test('a quote counts through quotes_update, its texts alone too', () => {
  const w = book();
  const q = w.must('quotes_create', { contactId: w.contactId, lines: [LINES[0]], idempotencyKey: 'q' });
  const quoteId = q.quoteId ?? q.document?.id ?? q.quote?.id;
  w.must('quotes_update', { quoteId, patch: { intro: 'Guten Tag' }, idempotencyKey: 'q1' });
  assert.equal(version(w, quoteId), 2);
  w.must('quotes_update', { quoteId, patch: { intro: 'Grüezi', lines: [LINES[0], LINES[1]] }, idempotencyKey: 'q2' });
  assert.equal(version(w, quoteId), 3, 'header and lines are one act');
  assert.equal(w.run('quotes_send', { quoteId, expectVersion: 2, idempotencyKey: 's' }).error, 'draft_changed');
  assert.equal(read(w, quoteId).document.status, 'draft');
  assert.equal(w.must('quotes_send', { quoteId, expectVersion: 3, idempotencyKey: 's' }).ok, true, 'the refusal was not kept under the key');
});

test('a merged customer and a merged deal write the draft, so they raise it', () => {
  const w = book();
  const old = w.must('create_contact', { partyRole: 'customer', name: 'Doppelt GmbH', idempotencyKey: 'c' }).contact.id;
  const id = w.must('create_document', { type: 'invoice', contactId: old, lines: [LINES[0]], idempotencyKey: 'cd' }).document.id;
  const issued = w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: [LINES[0]], idempotencyKey: 'cd2' }).document.id;
  w.must('contacts_merge', { sourceId: old, targetId: w.contactId, idempotencyKey: 'm' });
  assert.equal(version(w, id), 2);
  assert.equal(version(w, issued), 1, 'the survivor\u2019s own drafts are untouched');
});

test('a save writes the difference: an unchanged line is not written, not even its row is replaced', () => {
  const w = book();
  const d = draft(w);
  const id = d.document.id;
  const rows = () => Object.fromEntries(w.store.db.prepare('SELECT rowid AS r, * FROM document_line WHERE document_id = ?').all(id).map((r) => [r.id, r]));
  w.store.db.exec('CREATE TEMP TABLE seen (op TEXT, id TEXT)');
  for (const [op, ref] of [['INSERT', 'NEW'], ['UPDATE', 'NEW'], ['DELETE', 'OLD']]) w.store.db.exec(`CREATE TEMP TRIGGER t_${op} AFTER ${op} ON document_line BEGIN INSERT INTO seen VALUES ('${op}', ${ref}.id); END`);
  const seen = () => {
    const out = w.store.db.prepare('SELECT op, id FROM seen ORDER BY rowid').all();
    w.store.db.exec('DELETE FROM seen');
    return out;
  };
  const before = rows();
  const [a, b, c] = d.lines;
  save(w, id, [own(a), { ...own(b), quantityMilli: 2500 }, own(c)]);
  assert.deepEqual(seen(), [{ op: 'UPDATE', id: b.id }]);
  assert.deepEqual(rows()[a.id], before[a.id]);
  save(w, id, [own(a), own(c)]);
  assert.deepEqual(seen(), [{ op: 'DELETE', id: b.id }, { op: 'UPDATE', id: c.id }], 'the line behind it moves up');
  save(w, id, [own(c), own(a), { description: 'Neu', unitPriceMinor: 100, taxCode: 'UST81' }]);
  const last = seen();
  assert.deepEqual(last.map((x) => x.op).sort(), ['INSERT', 'UPDATE', 'UPDATE']);
  assert.equal(rows()[a.id].r, before[a.id].r);
  // Lines sent without an id: the ones whose article and words are stored are those lines.
  save(w, id, [{ ...own(c), id: undefined }, { ...own(a), id: undefined }]);
  assert.deepEqual(seen().map((x) => x.op), ['DELETE']);
  assert.deepEqual(read(w, id).lines.map((l) => l.id), [c.id, a.id]);
});

test('an issue names the version it was decided on: an older one is refused and nothing is booked', () => {
  const w = book();
  const d = draft(w);
  const id = d.document.id;
  const seen = version(w, id);
  w.must('document_edit', { documentId: id, ops: [{ op: 'line_set', lineId: d.lines[0].id, fields: { unitPriceMinor: 20000 } }], idempotencyKey: 'agent' });
  const entries = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(w.workspaceId).n;
  const n = entries();
  for (const [verb, input] of [['issue_invoice', { invoiceId: id }], ['transition_document', { documentId: id, to: 'issued' }], ['transition_document', { documentId: id, to: 'cancelled' }]]) {
    const r = w.run(verb, { ...input, expectVersion: seen, idempotencyKey: 'iss' });
    assert.deepEqual([r.error, r.expected, r.draftVersion], ['draft_changed', 1, 2], verb);
  }
  assert.equal(w.run('issue_invoice', { invoiceId: id, expectVersion: '2', idempotencyKey: 'iss' }).error, 'invalid_input');
  assert.deepEqual([entries(), read(w, id).document.status, read(w, id).document.number], [n, 'draft', null]);
  const ok = w.must('issue_invoice', { invoiceId: id, expectVersion: 2, idempotencyKey: 'iss' });
  assert.equal(ok.document.status, 'issued');
  assert.equal(ok.document.draftVersion, null, 'an issued document is no draft');
  assert.equal(ok.document.subtotalMinor, 20000 + 10000 + 2100);
  assert.equal(w.must('issue_invoice', { invoiceId: id, expectVersion: 2, idempotencyKey: 'iss' }).document.number, ok.document.number);
  // Without a stated version the issue acts on what is stored, as before.
  const plain = draft(w).document.id;
  assert.equal(w.must('issue_invoice', { invoiceId: plain, idempotencyKey: 'p' }).document.status, 'issued');
});

test('the version is judged again under the write lock: a write between the read and the issue is seen', () => {
  const w = book();
  const d = draft(w);
  const id = d.document.id;
  let armed = true;
  const store = new Proxy(w.store, {
    get(target, key) {
      if (key === 'tx' && armed) {
        return (fn) => {
          armed = false;
          w.must('update_document', { documentId: id, patch: { notes: 'inzwischen' }, idempotencyKey: 'mid' });
          return target.tx(fn);
        };
      }
      const v = Reflect.get(target, key, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  const r = transitionDocument({ ...w.ctx, store }, { documentId: id, to: 'issued', expectVersion: 1 });
  assert.equal(r.error, 'draft_changed', JSON.stringify(r));
  assert.equal(read(w, id).document.status, 'draft');
});

test('a credit note takes the version too', () => {
  const w = book();
  const inv = draft(w).document.id;
  w.must('issue_invoice', { invoiceId: inv, idempotencyKey: 'i' });
  const cn = w.must('create_credit_note', { fromInvoiceId: inv, reason: 'Kulanz', idempotencyKey: 'c' });
  const creditNoteId = cn.document?.id ?? cn.creditNoteId;
  w.must('update_document', { documentId: creditNoteId, patch: { notes: 'geprüft' }, idempotencyKey: 'n' });
  assert.equal(w.run('issue_credit_note', { creditNoteId, expectVersion: 1, idempotencyKey: 'g' }).error, 'draft_changed');
  assert.equal(w.must('issue_credit_note', { creditNoteId, expectVersion: 2, idempotencyKey: 'g' }).document.status, 'issued');
});

test('a line verb refuses a field it does not have, and names the closest one', () => {
  const w = book();
  const d = draft(w);
  const documentId = d.document.id;
  const [a] = d.lines;
  const cases = [
    ['document_edit', { documentId, ops: [{ op: 'line_remove', lineId: a.id, line_id: a.id }] }, 'invalid_input', 'ops.line_id'],
    ['document_edit', { documentId, ops: [{ op: 'line_set', lineId: a.id, fields: { qty: 1 } }] }, 'invalid_input', 'fields.qty'],
    ['document_edit', { documentId, ops: [{ op: 'set', fields: { title: 'x' } }], expect: 1 }, 'unknown_field', 'expect'],
    ['document_item_changes_apply', { documentId, version: '1', lineIDs: [a.id] }, 'unknown_field', 'lineIDs'],
    ['update_document', { documentId, patch: { lines: [{ ...own(a), qantityMilli: 5000 }] } }, 'unknown_field', 'patch.lines[0].qantityMilli'], // US-A11.39: the verb now answers the door's own path and names the setting
    ['quotes_update', { quoteId: documentId, patch: { lines: [{ description: 'x', price: 1 }] } }, 'unknown_field', 'patch.lines[0].price'],
  ];
  for (const [verb, input, error, field] of cases) {
    const r = w.run(verb, { ...input, idempotencyKey: w.key('k') });
    assert.deepEqual([r.error, r.field], [error, field], `${verb}: ${JSON.stringify(r)}`);
  }
  assert.equal(version(w, documentId), 1);
  // What a read answered may come back unchanged.
  assert.equal(w.run('update_document', { documentId, patch: { lines: read(w, documentId).lines }, idempotencyKey: 'rt' }).ok, true);
});

test('item changes: lineIds takes exactly those lines; an unknown id is refused; under refresh every take is audited', () => {
  const w = book();
  w.must('settings_set', { key: 'masterdata.drafts', value: 'refresh', idempotencyKey: 's' });
  const item = (name) => w.must('create_item', { name, defaultUnitPriceMinor: 10000, defaultTaxCode: 'UST81', idempotencyKey: name }).item.id;
  const [a, b] = [item('Hocker'), item('Tisch')];
  const documentId = draft(w, 'order', [{ itemId: a, fillFromItem: true }, { itemId: b, fillFromItem: true }]).document.id;
  for (const x of [a, b]) w.must('update_item', { itemId: x, patch: { defaultUnitPriceMinor: 13000 }, idempotencyKey: `up-${x}` });
  const hint = w.must('document_item_changes', { documentId });
  assert.equal(hint.draftVersion, 1);
  assert.ok(hint.version.startsWith('1.'));
  const take = (extra) => w.run('document_item_changes_apply', { documentId, version: hint.version, ...extra, idempotencyKey: w.key('t') });
  assert.equal(take({ lineIds: ['docline_weg'] }).error, 'line_id_unknown');
  assert.equal(take({ lineIds: 'alle' }).error, 'invalid_input');
  const second = hint.changes[1].lineId;
  assert.equal(take({ lineIds: [second], positions: [1] }).error, 'invalid_input');
  const r = take({ lineIds: [second], positions: [2] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.applied.map((x) => x.lineId), [second]);
  assert.equal(r.draftVersion, 2);
  assert.deepEqual(read(w, documentId).lines.map((l) => l.unitPriceMinor), [10000, 13000]);
  const audit = w.store.db.prepare("SELECT entity_id, action, actor FROM audit_log WHERE workspace_id = ? AND entity_kind = 'document_line'").all(w.workspaceId);
  assert.deepEqual(audit, [{ entity_id: second, action: `item change: unitPriceMinor 10000 -> 13000 (document ${documentId}, position 2)`, actor: w.ctx.actor }]);
});
