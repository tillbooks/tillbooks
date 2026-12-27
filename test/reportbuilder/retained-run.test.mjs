/**
 * F01 with E00 (OR 958f): a report run somebody asked to keep is linked to its file, locked for ten years from the
 * end of its financial year, and never answered as kept when it is not. Books from before the repair are mended once.
 * Synthetic by construction: invented companies, names and dates.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { getAction } from '../../dist/api/registry.js';
import { registerAccessGate } from '../../dist/core/access/accessGate.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { linkRetainedRuns } from '../../dist/core/files/retainedRunRepair.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';

// The repair of kept runs is generation 37. A fixed number: counted back from the newest generation, the book would
// already be past the repair as soon as another generation is added.
const BEFORE_THE_REPAIR = 36;

const must = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);

function book({ location = ':memory:', at = '2026-02-03T09:00:00.000Z' } = {}) {
  const w = { store: null, clock: fixedClock(at), ids: sequenceIdGen(), workspaceId: '' };
  w.store = new SqliteStore({ location, clock: w.clock });
  w.raw = (name, input) => getAction(name).run({ store: w.store, clock: w.clock, ids: w.ids, actor: 'studio' }, input);
  w.workspaceId = must(w.raw('create_workspace', { name: 'Tannhof Beispiel GmbH', idempotencyKey: 'ws' })).workspaceId;
  w.call = (name, input = {}) => w.raw(name, { workspaceId: w.workspaceId, ...input });
  let n = 0;
  w.report = (name = 'Offene Posten', source = 'ar_open_items', columns = ['customerName', 'openMinor']) => must(w.call('reports_save', { name, source, columns, format: 'pdf', idempotencyKey: `s${(n += 1)}` })).report.id;
  w.file = (id) => w.store.db.prepare('SELECT * FROM stored_file WHERE id = ?').get(id);
  w.attach = (name, entityId) => {
    const { id } = must(w.call('files_upload', { name, mime: 'text/plain', contentBase64: Buffer.from(name).toString('base64'), idempotencyKey: name })).file;
    must(w.call('files_link', { fileId: id, entityKind: 'report_run', entityId, idempotencyKey: `link-${name}` }));
    return id;
  };
  w.count = (table) => w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  return w;
}

test('a run that is kept is linked to its file and locked to the end of its financial year plus ten years', () => {
  const w = book();
  const reportId = w.report();
  const run = must(w.call('reports_run', { reportId, retain: true, idempotencyKey: 'r1' }));
  assert.deepEqual([run.retained, run.documentId !== null], [true, true]);
  const linked = must(w.call('files_list_linked', { entityKind: 'report_run', entityId: run.artifactRef })).files;
  assert.deepEqual(linked.map((f) => [f.id, f.retentionUntil, f.retentionLocked]), [[run.documentId, '2036-12-31', true]]);
  assert.equal(w.call('reports_delete', { reportId, idempotencyKey: 'd1' }).error, 'retention_locked');
  assert.equal(w.call('files_delete', { fileId: run.documentId, confirmed: true, idempotencyKey: 'd2' }).error, 'retention_locked');
  assert.equal(w.count('report_runs'), 1);
  // The same call again hands the first answer back and keeps nothing twice.
  assert.equal(must(w.call('reports_run', { reportId, retain: true, idempotencyKey: 'r1' })).documentId, run.documentId);
  assert.deepEqual([w.count('report_runs'), w.count('stored_file')], [1, 1]);
});

test('the financial year is the book\'s own, and the day is the book\'s day', () => {
  // 23:30 UTC on 31.12. is already the new year in Zurich.
  const w = book({ at: '2026-12-31T23:30:00.000Z' });
  const run = must(w.call('reports_run', { reportId: w.report(), retain: true, idempotencyKey: 'r1' }));
  assert.equal(w.file(run.documentId).retention_statutory_until, '2037-12-31');
});

test('the lock stands when the file is filed elsewhere afterwards, and ends with its term', () => {
  const w = book();
  const reportId = w.report();
  const run = must(w.call('reports_run', { reportId, retain: true, idempotencyKey: 'r1' }));
  const contact = must(w.call('create_contact', { partyRole: 'customer', name: 'Muster AG', idempotencyKey: 'c' })).contact.id;
  must(w.call('files_link', { fileId: run.documentId, entityKind: 'contact', entityId: contact, idempotencyKey: 'l' }));
  assert.equal(w.call('reports_delete', { reportId, idempotencyKey: 'd1' }).error, 'retention_locked');
  w.clock = fixedClock('2036-12-31T10:00:00.000Z');
  assert.equal(w.call('reports_delete', { reportId, idempotencyKey: 'd2' }).error, 'retention_locked');
  w.clock = fixedClock('2037-01-01T10:00:00.000Z');
  assert.equal(must(w.call('reports_delete', { reportId, idempotencyKey: 'd3' })).deleted, true);
});

test('a run nobody asked to keep, and a source that is no accounting record, lock nothing', () => {
  const w = book();
  const plain = w.report();
  const other = w.report('Kontakte', 'contacts', ['name']);
  assert.equal(must(w.call('reports_run', { reportId: plain, idempotencyKey: 'r1' })).retained, false);
  assert.equal(must(w.call('reports_run', { reportId: other, retain: true, idempotencyKey: 'r2' })).retained, false);
  for (const reportId of [plain, other]) assert.equal(must(w.call('reports_delete', { reportId, idempotencyKey: `d-${reportId}` })).deleted, true);
});

test('a long report name is kept like any other', () => {
  const w = book();
  const run = must(w.call('reports_run', { reportId: w.report('Offene Posten '.repeat(30).trim()), retain: true, idempotencyKey: 'r1' }));
  assert.equal(w.file(run.documentId).entity_id, run.artifactRef);
});

test('what cannot be kept is refused whole: no run, no file, no answer that says kept, and the key stays free', () => {
  for (const [table, act] of [['stored_file', 'BEFORE INSERT ON stored_file'], ['link', 'BEFORE UPDATE OF entity_kind ON stored_file']]) {
    const w = book();
    const reportId = w.report();
    w.store.db.exec(`CREATE TRIGGER broken ${act} BEGIN SELECT RAISE(ABORT, 'broken'); END`);
    const failed = w.call('reports_run', { reportId, retain: true, idempotencyKey: 'r1' });
    assert.deepEqual([failed.ok, failed.retained], [false, undefined], table);
    assert.deepEqual([w.count('report_runs'), w.count('report_run_artifact'), w.count('stored_file')], [0, 0, 0], table);
    w.store.db.exec('DROP TRIGGER broken');
    assert.equal(must(w.call('reports_run', { reportId, retain: true, idempotencyKey: 'r1' })).retained, true, table);
  }
});

test('a refusal of the file store refuses the run and names the reason', () => {
  const w = book();
  const reportId = w.report();
  // The run is gone by the time the file is linked, which is what the link met on every run before the repair.
  w.store.db.exec("CREATE TRIGGER lost AFTER INSERT ON report_runs BEGIN DELETE FROM report_runs WHERE id = NEW.id; END");
  const refused = w.call('reports_run', { reportId, retain: true, idempotencyKey: 'r1' });
  assert.deepEqual([refused.ok, refused.error, refused.reason], [false, 'report_not_retained', 'entity_not_found']);
  assert.deepEqual([w.count('report_runs'), w.count('stored_file')], [0, 0]);
  w.store.db.exec('DROP TRIGGER lost');
  assert.equal(must(w.call('reports_run', { reportId, retain: true, idempotencyKey: 'r1' })).retained, true, 'the key was not used up');
});

/** A book as the fault left it: the run knows its file, the file knows nothing of the run. */
const unlink = (db, id) => db.prepare('UPDATE stored_file SET entity_kind = NULL, entity_id = NULL, retention_until = NULL, retention_source = NULL, retention_statutory_until = NULL, linked_by = NULL, linked_by_seat = NULL WHERE id = ?').run(id);

test('a book from before is mended once on opening: linked, locked by its own day, audited; what a person did stays', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-retained-'));
  const location = join(dir, 'till.db');
  try {
    const w = book({ location, at: '2025-11-03T09:00:00.000Z' });
    const ids = ['a', 'b', 'c', 'd'].map((k) => {
      const reportId = w.report(`Bericht ${k}`);
      return { reportId, ...must(w.call('reports_run', { reportId, retain: true, idempotencyKey: `r-${k}` })) };
    });
    const [plain, moved, longer, gone] = ids;
    const contact = must(w.call('create_contact', { partyRole: 'customer', name: 'Muster AG', idempotencyKey: 'c' })).contact.id;
    w.store.close();

    const raw = new Database(location);
    registerAccessGate(raw);
    raw.pragma('foreign_keys = OFF');
    for (const r of ids) unlink(raw, r.documentId);
    raw.prepare("UPDATE stored_file SET entity_kind = 'contact', entity_id = ? WHERE id = ?").run(contact, moved.documentId);
    raw.prepare("UPDATE stored_file SET retention_until = '2050-01-01', retention_source = 'manual' WHERE id = ?").run(longer.documentId);
    raw.prepare('DELETE FROM stored_file WHERE id = ?').run(gone.documentId);
    raw.pragma(`user_version = ${BEFORE_THE_REPAIR}`);
    raw.close();

    w.clock = fixedClock('2026-12-22T09:00:00.000Z');
    w.store = new SqliteStore({ location, clock: w.clock });
    const seen = (r) => {
      const f = w.file(r.documentId);
      return [f.entity_kind, f.entity_id, f.retention_until, f.retention_source, f.retention_statutory_until];
    };
    assert.deepEqual(seen(plain), ['report_run', plain.artifactRef, '2035-12-31', 'statutory_auto', '2035-12-31']);
    assert.deepEqual(seen(moved), ['contact', contact, '2035-12-31', 'statutory_auto', '2035-12-31'], 'a person filed it elsewhere: it stays there, and is kept');
    assert.deepEqual(seen(longer), ['report_run', longer.artifactRef, '2050-01-01', 'manual', '2035-12-31']);
    for (const r of [plain, moved, longer]) assert.equal(w.call('reports_delete', { reportId: r.reportId, idempotencyKey: `d-${r.reportId}` }).error, 'retention_locked');
    assert.equal(must(w.call('reports_delete', { reportId: gone.reportId, idempotencyKey: 'd-gone' })).deleted, true, 'a file erased before is not made up');
    const audits = () => w.store.db.prepare("SELECT entity_id, actor FROM audit_log WHERE action = 'file_retention' ORDER BY entity_id").all();
    assert.deepEqual(audits().map((a) => ({ ...a })), [plain, moved, longer].map((r) => ({ entity_id: r.documentId, actor: 'system' })).sort((a, b) => a.entity_id.localeCompare(b.entity_id)));
    assert.equal(must(w.call('get_audit_log')).chainVerified, true);

    assert.equal(linkRetainedRuns(w.store.db), 0, 'a second run changes nothing');
    assert.equal(audits().length, 3);
    w.store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A book of before the repair, reopened by it: `spoil(raw, runs)` writes what was in the file. */
function reopened(names, spoil, { at = '2025-11-03T09:00:00.000Z' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'till-retained-'));
  const location = join(dir, 'till.db');
  const w = book({ location, at });
  const runs = names.map((k) => {
    const reportId = w.report(`Bericht ${k}`);
    return { reportId, ...must(w.call('reports_run', { reportId, retain: true, idempotencyKey: `r-${k}` })) };
  });
  w.close = () => (w.store.close(), rmSync(dir, { recursive: true, force: true }));
  const extra = spoil.before?.(w, runs);
  w.store.close();
  const raw = new Database(location);
  registerAccessGate(raw);
  raw.pragma('foreign_keys = OFF');
  for (const r of runs) unlink(raw, r.documentId);
  spoil.raw?.(raw, runs, extra);
  raw.pragma(`user_version = ${BEFORE_THE_REPAIR}`);
  raw.close();
  w.clock = fixedClock('2026-12-22T09:00:00.000Z');
  w.store = new SqliteStore({ location, clock: w.clock });
  return { w, runs, extra };
}
const datesOf = (w, id) => [w.file(id).entity_id, w.file(id).retention_statutory_until];

test('what a person filed on a kept run is kept with it, in a new book and in one from before; the list and the delete agree', () => {
  const { w, runs, extra } = reopened(['a'], {
    before: (book, [run]) => book.attach('notiz.txt', run.artifactRef),
    raw: (db, _runs, note) => db.prepare('UPDATE stored_file SET retention_until = NULL, retention_source = NULL, retention_statutory_until = NULL WHERE id = ?').run(note),
  });
  const fresh = w.attach('spaeter.txt', runs[0].artifactRef);
  for (const id of [extra, fresh]) {
    const seen = must(w.call('files_list_linked', { entityKind: 'report_run', entityId: runs[0].artifactRef })).files.find((f) => f.id === id);
    assert.deepEqual([seen.retentionUntil, seen.retentionLocked], ['2035-12-31', true]);
    assert.equal(w.call('files_delete', { fileId: id, confirmed: true, idempotencyKey: `x-${id}` }).error, 'retention_locked');
  }
  w.close();
});

test('a file on a run that was only downloaded stays free', () => {
  const w = book();
  const reportId = w.report();
  const run = must(w.call('reports_run', { reportId, idempotencyKey: 'r1' }));
  const id = w.attach('n.txt', run.artifactRef);
  assert.equal(w.file(id).retention_statutory_until, null);
  assert.equal(must(w.call('files_delete', { fileId: id, confirmed: true, idempotencyKey: 'nd' })).ok, true);
});

test('[§H-TENANT] the repair reads a run and its file in one company only', () => {
  const { w, runs, extra } = reopened(['a'], {
    before: (book) => {
      const other = must(book.raw('create_workspace', { name: 'Zweithof Beispiel GmbH', idempotencyKey: 'ws2' })).workspaceId;
      return must(book.raw('files_upload', { workspaceId: other, name: 'fremd.txt', mime: 'text/plain', contentBase64: 'eA==', idempotencyKey: 'f' })).file.id;
    },
    raw: (db, [run], foreign) => db.prepare('UPDATE report_runs SET document_id = ? WHERE id = ?').run(foreign, run.artifactRef),
  });
  assert.deepEqual(datesOf(w, extra), [null, null]);
  assert.deepEqual(datesOf(w, runs[0].documentId), [null, null]);
  assert.equal(w.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'file_retention'").get().n, 0, 'and nothing is said to have changed');
  w.close();
});

test('an older version only gets its date, and a later statutory date stays', () => {
  const { w, runs, extra } = reopened(['a', 'b'], {
    before: (book, [run]) => must(book.call('files_new_version', { fileId: run.documentId, name: 'v2.txt', mime: 'text/plain', contentBase64: 'eA==', idempotencyKey: 'v2' })).file.id,
    raw: (db, [, b], v2) => {
      unlink(db, v2);
      db.prepare("UPDATE stored_file SET retention_until = '2044-12-31', retention_statutory_until = '2044-12-31', retention_source = 'statutory_auto' WHERE id = ?").run(b.documentId);
    },
  });
  assert.deepEqual([datesOf(w, runs[0].documentId), datesOf(w, extra)], [[null, '2035-12-31'], [null, null]]);
  assert.deepEqual(datesOf(w, runs[1].documentId), [runs[1].artifactRef, '2044-12-31']);
  w.close();
});

test('a book opens whatever one row says, and the other rows are mended', () => {
  const day = reopened(['a', 'b'], { raw: (db, [a]) => db.prepare("UPDATE report_runs SET ran_at = '0000-00-00' WHERE id = ?").run(a.artifactRef) });
  assert.deepEqual(day.runs.map((r) => datesOf(day.w, r.documentId)[1]), [null, '2035-12-31']);
  day.w.close();
  const year = reopened(['a'], { raw: (db) => db.prepare("UPDATE workspace SET fiscal_year_start = 'garbage'").run() });
  assert.deepEqual(datesOf(year.w, year.runs[0].documentId), [null, null]);
  year.w.close();
});

for (const early of [0, 1]) test(`a file that stands on two kept runs gets the longest date, in one step (the earlier run is number ${early + 1})`, () => {
  const { w, runs } = reopened(['a', 'b'], {
    raw: (db, [a, b]) => {
      db.prepare("UPDATE report_runs SET ran_at = '2024-05-02T08:00:00.000Z' WHERE id = ?").run([a, b][early].artifactRef);
      const file = db.prepare("UPDATE stored_file SET entity_kind = 'report_run', entity_id = ? WHERE id = ?");
      file.run(b.artifactRef, a.documentId);
      file.run(a.artifactRef, b.documentId);
    },
  });
  assert.deepEqual(runs.map((r) => datesOf(w, r.documentId)), [[runs[1].artifactRef, '2035-12-31'], [runs[0].artifactRef, '2035-12-31']]);
  const audits = w.store.db.prepare("SELECT entity_id AS id FROM audit_log WHERE action = 'file_retention' ORDER BY entity_id").all().map((x) => x.id);
  assert.deepEqual(audits, runs.map((r) => r.documentId).sort());
  w.close();
});

test('a run whose company is gone, and a file table of before the dates, are left alone', () => {
  const { w, runs } = reopened(['a'], { raw: (db) => db.prepare("UPDATE report_runs SET workspace_id = 'ws_weg'").run() && db.prepare("UPDATE stored_file SET workspace_id = 'ws_weg'").run() });
  assert.deepEqual(datesOf(w, runs[0].documentId), [null, null]);
  w.close();
  const old = new Database(':memory:');
  old.exec('CREATE TABLE stored_file (id TEXT)');
  assert.equal(linkRetainedRuns(old), 0);
  old.close();
});

test('a report too large to be filed is refused by name; the emoji at the cut of a long name stays whole', () => {
  const w = book();
  const run = must(w.call('reports_run', { reportId: w.report(`${'x'.repeat(199)}😀 Ende`), retain: true, idempotencyKey: 'r1' }));
  assert.equal(w.file(run.documentId).title?.includes('\uFFFD') ?? false, false);
  // The refusal of the upload itself: the row it would replay is another company's word for the same key.
  const reportId = w.report('Gross');
  const store = w.store;
  const real = store.rememberIdempotent.bind(store);
  store.rememberIdempotent = (ws, key, verb, fn, ...rest) => (verb === 'files_upload' ? { ok: false, error: 'file_too_large', max: 1, useLane: 'files_upload_begin' } : real(ws, key, verb, fn, ...rest));
  const refused = w.call('reports_run', { reportId, retain: true, idempotencyKey: 'r2' });
  store.rememberIdempotent = real;
  assert.deepEqual([refused.error, refused.reason, refused.useLane, refused.max], ['report_not_retained', 'file_too_large', undefined, 1]);
  assert.equal(w.count('report_runs'), 1);
});

test('the run and the date of its file come from one reading of the clock', () => {
  const w = book();
  const reportId = w.report();
  let n = 0;
  w.clock = { now: () => ((n += 1) === 1 ? '2026-12-31T22:59:59.999Z' : '2026-12-31T23:00:00.001Z') };
  const run = must(w.call('reports_run', { reportId, retain: true, idempotencyKey: 'r1' }));
  const ranAt = w.store.db.prepare('SELECT ran_at FROM report_runs WHERE id = ?').get(run.artifactRef).ran_at;
  assert.deepEqual([ranAt, w.file(run.documentId).retention_statutory_until], ['2026-12-31T22:59:59.999Z', '2036-12-31']);
});
