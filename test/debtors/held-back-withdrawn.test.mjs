/**
 * A16 (26.12.2026): a held back note taken back. `settle_held_back { outcome: 'withdrawn' }` ends a note that was noted
 * by mistake, or that the customer no longer holds back; `record_held_back { reopen: true }` is its way back.
 *
 * What must hold: nothing is deleted or rewritten (the note and its taking back are rows of their own, and the audit trail
 * names both), a repeated call writes no second row, another book's note is not reachable, nothing is booked, and no
 * reader of an ended note counts a taken back one as accepted, credited or written off.
 * SYNTHETIC BY CONSTRUCTION: invented names and amounts.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { registerAccessGate } from '../../dist/core/access/accessGate.js';
import { getAction } from '../../dist/api/registry.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';
import { book, must } from './case-support.mjs';

const HELD = 8100;
const rowsOf = (w) => w.store.db.prepare('SELECT rowid AS rid, * FROM invoice_held_back WHERE workspace_id = ? ORDER BY rowid').all(w.workspaceId);
const audits = (w, doc) => w.store.db.prepare("SELECT action FROM audit_log WHERE workspace_id = ? AND entity_kind = 'document' AND entity_id = ? AND action LIKE 'held_back_%' ORDER BY rowid").all(w.workspaceId, doc).map((r) => r.action);

function world() {
  const w = book();
  const customer = w.customer('Nord');
  const doc = w.invoice(customer);
  const { heldBack } = must(w.act('record_held_back', { documentId: doc, amountMinor: HELD, reasonCode: 'quality' }));
  return { w, customer, doc, id: heldBack.heldBackId };
}

test('taken back: one more row, the first row as it was, nothing booked, and the trail names both', () => {
  const { w, doc, id } = world();
  const [entries, first] = [w.entries(), JSON.stringify(rowsOf(w))];
  const open = w.item(doc).openMinor;
  const back = must(w.act('settle_held_back', { heldBackId: id, outcome: 'withdrawn' })).heldBack;
  assert.deepEqual([back.state, back.outcome, back.standingMinor, back.amountMinor], ['settled', 'withdrawn', 0, HELD]);
  const rows = rowsOf(w);
  assert.equal(rows.length, 2, 'the note and its taking back');
  assert.equal(JSON.stringify(rows.slice(0, 1)), first, 'the note itself is not rewritten');
  assert.deepEqual([rows[1].held_back_id, rows[1].seq, rows[1].state, rows[1].outcome, rows[1].amount_minor], [id, 2, 'settled', 'withdrawn', HELD]);
  assert.deepEqual(audits(w, doc), ['held_back_recorded', 'held_back_withdrawn']);
  assert.equal(w.entries(), entries, 'no journal entry');
  assert.deepEqual([w.item(doc).heldBackMinor, w.item(doc).openMinor], [0, open], 'nothing is held back, and the invoice is as open as before');
  w.ties('2026-06-10');
  assert.deepEqual(must(w.call('list_held_back', { documentId: doc })).heldBack, [], 'no open note any more');
  assert.deepEqual(must(w.call('list_held_back', { documentId: doc, state: 'settled' })).heldBack.map((h) => h.outcome), ['withdrawn'], 'and it stays on record');
});

test('the rows cannot be rewritten or deleted, by anybody', () => {
  const { w, id } = world();
  must(w.act('settle_held_back', { heldBackId: id, outcome: 'withdrawn' }));
  assert.throws(() => w.store.db.prepare("UPDATE invoice_held_back SET outcome = 'paid' WHERE held_back_id = ?").run(id), /append-only/);
  assert.throws(() => w.store.db.prepare('DELETE FROM invoice_held_back WHERE held_back_id = ?').run(id), /append-only/);
  assert.equal(rowsOf(w).length, 2);
});

test('the same call twice writes one row and answers the same; a second taking back is refused and writes nothing', () => {
  const { w, doc, id } = world();
  const call = () => w.call('settle_held_back', { heldBackId: id, outcome: 'withdrawn', idempotencyKey: 'same-key' });
  const first = must(call());
  const [rows, trail] = [JSON.stringify(rowsOf(w)), audits(w, doc)];
  assert.deepEqual(must(call()), first, 'the replay answers what the first call answered');
  assert.equal(JSON.stringify(rowsOf(w)), rows, 'and writes no row');
  assert.deepEqual(audits(w, doc), trail, 'and no audit row');
  assert.equal(w.act('settle_held_back', { heldBackId: id, outcome: 'withdrawn' }).error, 'already_settled');
  assert.equal(JSON.stringify(rowsOf(w)), rows);
});

test('another book cannot take the note back, see it or reopen it, and nothing is written there or here', () => {
  const { w, id } = world();
  const other = book({ shared: w, name: 'Nachbar GmbH' });
  const all = () => JSON.stringify(w.store.db.prepare('SELECT rowid AS rid, * FROM invoice_held_back ORDER BY rowid').all());
  const before = all();
  assert.equal(other.act('settle_held_back', { heldBackId: id, outcome: 'withdrawn' }).error, 'not_found');
  assert.equal(other.act('record_held_back', { heldBackId: id, reopen: true }).error, 'not_found');
  assert.deepEqual(must(other.call('list_held_back', { state: 'all' })).heldBack, []);
  assert.equal(all(), before);
  must(w.act('settle_held_back', { heldBackId: id, outcome: 'withdrawn' }));
  assert.deepEqual(must(other.call('list_held_back', { state: 'all' })).heldBack, [], 'still nothing of it in the other book');
});

test('the way back: reopened, the note counts again with what it said, as a third row', () => {
  const { w, doc, id } = world();
  must(w.act('settle_held_back', { heldBackId: id, outcome: 'withdrawn' }));
  const again = must(w.act('record_held_back', { heldBackId: id, reopen: true })).heldBack;
  assert.deepEqual([again.state, again.outcome, again.amountMinor, again.reasonCode, again.standingMinor], ['open', null, HELD, 'quality', HELD]);
  assert.equal(w.item(doc).heldBackMinor, HELD);
  assert.deepEqual(rowsOf(w).map((r) => [r.seq, r.state, r.outcome]), [[1, 'open', null], [2, 'settled', 'withdrawn'], [3, 'open', null]]);
  assert.deepEqual(audits(w, doc), ['held_back_recorded', 'held_back_withdrawn', 'held_back_reopened']);
});

test('a taken back note is not an accepted one: Pendenzen does not show it and a reminder run asks for the invoice again', () => {
  const { w, customer, doc, id } = world();
  w.set('dunning.held_back', 'leave_out');
  w.policy([{ daysOverdue: 5 }, { daysOverdue: 20 }, { daysOverdue: 30 }]);
  w.pay(customer, doc, 100000, '2026-06-10');
  assert.equal(must(w.act('propose_dunning_run')).runId, null, 'while only the held back part is open the invoice is left out');
  must(w.act('settle_held_back', { heldBackId: id, outcome: 'withdrawn' }));
  w.at('2026-06-11');
  assert.deepEqual(must(w.act('propose_dunning_run')).items.map((i) => [i.documentId, i.overdueMinor]), [[doc, HELD]], 'taken back, it is reminded like any other');
  const queues = must(w.call('attention_list')).items.filter((i) => i.queueId === 'held_back_accepted' || i.queueId === 'held_back_due');
  assert.deepEqual(queues, []);
});

test('an unknown outcome is refused, and the list of outcomes names withdrawn', () => {
  const { w, id } = world();
  const refused = w.act('settle_held_back', { heldBackId: id, outcome: 'deleted' });
  assert.equal(refused.error, 'invalid_input');
  assert.ok(refused.allowed.includes('withdrawn'));
  assert.ok(getAction('settle_held_back').inputSchema.properties.outcome.enum.includes('withdrawn'));
});

test('generation 71: a book from before it opens with every note, rowid, index and trigger as it was, and takes a note back', () => {
  const STEP = DATA_MIGRATIONS.find((m) => m.name.startsWith('a16-held-back-taken-back'));
  const dir = mkdtempSync(join(tmpdir(), 'till-held-back-69-'));
  const file = join(dir, 'till.db');
  const clock = fixedClock('2026-06-10T12:00:00.000Z');
  try {
    let store = new SqliteStore({ location: file, clock });
    const deps = { store, clock, ids: sequenceIdGen(), actor: 'studio' };
    const w = book({ shared: { store, clock, deps } });
    const doc = w.invoice(w.customer('Alt'));
    const first = must(w.act('record_held_back', { documentId: doc, amountMinor: HELD, reasonCode: 'quality' })).heldBack.heldBackId;
    const second = must(w.act('record_held_back', { documentId: doc, amountMinor: 1000, reasonCode: 'quality' })).heldBack.heldBackId;
    must(w.act('settle_held_back', { heldBackId: second, outcome: 'accepted' }));
    store.close();

    const raw = new Database(file);
    registerAccessGate(raw);
    const T = 'invoice_held_back';
    const sql = raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(T).sql;
    const attachedSql = raw.prepare("SELECT sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL").all(T);
    const old = sql.replace(", 'withdrawn'", '');
    assert.notEqual(old, sql, 'the fixture really is the old shape');
    raw.pragma('foreign_keys = OFF');
    raw.exec(`ALTER TABLE ${T} RENAME TO ${T}_new`);
    raw.exec(old);
    const columns = raw.pragma(`table_info(${T})`).map((c) => c.name).join(', ');
    raw.exec(`INSERT INTO ${T} (rowid, ${columns}) SELECT rowid * 10, ${columns} FROM ${T}_new`); // gaps, so a rebuild that renumbers shows
    raw.exec(`DROP TABLE ${T}_new`);
    for (const o of attachedSql) raw.exec(o.sql);
    raw.pragma(`user_version = ${STEP.generation - 1}`);
    assert.throws(() => raw.prepare(`INSERT INTO ${T} SELECT 'x', workspace_id, held_back_id, 9, document_id, amount_minor, reason_code, note, assignee_user_id, follow_up_on, 'settled', 'withdrawn', NULL, recorded_on, recorded_by, recorded_at FROM ${T} LIMIT 1`).run(), /CHECK/);
    const before = raw.prepare(`SELECT rowid AS rid, * FROM ${T} ORDER BY rowid`).all();
    const attachedOf = (db) => db.prepare("SELECT type, name FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY name").all(T);
    const attached = attachedOf(raw);
    assert.equal(before.length, 3);
    raw.close();

    store = new SqliteStore({ location: file, clock });
    assert.equal(store.db.pragma('user_version', { simple: true }), SCHEMA_GENERATION);
    assert.ok(SCHEMA_GENERATION >= STEP.generation, 'an older build is kept out');
    assert.deepEqual(store.db.prepare(`SELECT rowid AS rid, * FROM ${T} ORDER BY rowid`).all(), before);
    assert.deepEqual(attachedOf(store.db), attached);
    assert.deepEqual(store.db.pragma('foreign_key_check'), []);
    const run = (verb, input) => getAction(verb).run({ ...deps, store }, { workspaceId: w.workspaceId, ...input });
    const back = must(run('settle_held_back', { heldBackId: first, outcome: 'withdrawn', idempotencyKey: 'after-69' })).heldBack;
    assert.equal(back.outcome, 'withdrawn');
    assert.throws(() => store.db.prepare(`DELETE FROM ${T}`).run(), /append-only/);
    store.close();
    // Opened again, nothing is rebuilt a second time.
    store = new SqliteStore({ location: file, clock });
    assert.equal(store.db.prepare(`SELECT COUNT(*) AS n FROM ${T}`).get().n, 4);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
