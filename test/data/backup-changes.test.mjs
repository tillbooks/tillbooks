// G04 §0d (owner pick of 23.12.2026, backups C «Zeitlinie»): what changed since a backup, the days of the books, and a check
// that is remembered. Every name and figure is invented.
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { ACTS, NOT_COUNTED, toldUnder } from '../../dist/core/data/backupChanges.js';
import { snapshotTables } from '../../dist/core/data/portability.js';
import { fixture as oneBook, SCENARIOS, seatFor } from '../api/conformance-contract.mjs';

const ok = (r) => (assert.equal(r.ok, true, JSON.stringify(r).slice(0, 500)), r);

// Every book is closed after its test: left open, the file held over 7 GB and was killed for it beside other suites.
const books = [];
const fixture = () => {
  const fx = oneBook();
  books.push(fx.deps.store);
  return fx;
};
afterEach(() => {
  for (const store of books.splice(0)) store.close();
});

function book() {
  const fx = fixture();
  let n = 0;
  const as = (actor, workspaceId = fx.workspaceId) => (verb, input = {}) => {
    const key = getAction(verb).inputSchema.required?.includes('idempotencyKey') && input.idempotencyKey === undefined ? { idempotencyKey: `bc-${++n}` } : {};
    return getAction(verb).run({ ...fx.deps, actor }, { workspaceId, ...key, ...input });
  };
  const S = as('studio');
  const account = (number) => ok(S('list_accounts')).accounts.find((a) => a.number === number).id;
  const entry = (description, minor = 12345, more = {}) =>
    ok(S('post_entry', { date: '2026-06-30', source: 'manual', description, lines: [{ account: account('6500'), debit: minor }, { account: account('1020'), credit: minor }], ...more })).entryId;
  return { fx, as, S, entry, db: fx.deps.store.db };
}

test('one row per record, newest first, with its number, words, amount, who and when; the counts are those of all kinds', () => {
  const { S, entry } = book();
  entry('Vor der Sicherung');
  const { backupId } = ok(S('create_backup'));
  assert.deepEqual(ok(S('backup_changes', { backupId })).total, 0, 'nothing happened since');
  const id = entry('Büromaterial', 4590);
  const contact = ok(S('create_contact', { partyRole: 'customer', name: 'Beispiel Bau AG' })).contact.id;
  ok(S('update_contact', { contactId: contact, patch: { name: 'Beispiel Bau GmbH' } }));
  const seen = ok(S('backup_changes', { backupId }));
  assert.deepEqual([seen.counts.entry, seen.counts.contact, seen.total], [1, 1, 2]);
  const [who] = seen.changes.filter((c) => c.kind === 'contact');
  const [what] = seen.changes.filter((c) => c.kind === 'entry');
  assert.deepEqual([who.id, who.text, who.change], [contact, 'Beispiel Bau GmbH', 'new'], 'touched twice, listed once');
  assert.deepEqual([what.id, what.text, what.amountMinor, what.currency, what.change, what.actor], [id, 'Büromaterial', 4590, 'CHF', 'new', 'studio']);
  assert.ok(what.number);
  const only = ok(S('backup_changes', { backupId, kind: 'entry' }));
  assert.deepEqual([only.changes.length, only.matching, only.total], [1, 1, 2]);
  const page = (offset) => ok(S('backup_changes', { backupId, limit: 1, offset })).changes.map((c) => c.id);
  assert.deepEqual([...page(0), ...page(1)], seen.changes.map((c) => c.id));
  assert.deepEqual(page(2), []);
});

test('a record the backup holds in an older state is not called new', () => {
  const { S, entry } = book();
  const id = entry('Miete');
  const contact = ok(S('create_contact', { partyRole: 'vendor', name: 'Muster Logistik GmbH' })).contact.id;
  const { backupId } = ok(S('create_backup'));
  ok(S('update_contact', { contactId: contact, patch: { name: 'Muster Logistik AG' } }));
  ok(S('reverse_entry', { entryId: id, reason: 'doppelt' }));
  const { changes } = ok(S('backup_changes', { backupId }));
  assert.deepEqual(changes.filter((c) => c.id === contact).map((c) => [c.change, c.text]), [['changed', 'Muster Logistik AG']]);
  assert.ok(changes.some((c) => c.kind === 'entry' && c.change === 'new'), 'the reversal is new');
});

test('the comparison asks no clock: a day that stands still loses nothing', () => {
  const { S, entry, db } = book();
  entry('Davor');
  const { backupId } = ok(S('create_backup'));
  entry('Danach');
  // The fixture clock never moves: before, at and after the backup are the same instant.
  assert.equal(db.prepare('SELECT COUNT(DISTINCT created_at) AS n FROM journal_entry').get().n, 1);
  assert.deepEqual(ok(S('backup_changes', { backupId })).changes.map((c) => c.text), ['Danach']);
});

test('another company sees neither the backup nor the changes', () => {
  const { fx, S, as, entry } = book();
  const { backupId } = ok(S('create_backup'));
  const other = ok(getAction('create_workspace').run({ ...fx.deps, actor: 'studio' }, { name: 'Nachbar AG', legalForm: 'ag', baseCurrency: 'CHF', fiscalYearStart: '01-01', idempotencyKey: 'w2' })).workspaceId;
  const O = as('studio', other);
  assert.equal(O('backup_changes', { backupId }).error, 'backup_not_found');
  assert.equal(O('check_backup', { backupId }).error, 'backup_not_found');
  const theirs = ok(O('create_backup')).backupId;
  entry('Nur hier');
  assert.equal(ok(O('backup_changes', { backupId: theirs })).total, 0);
  assert.deepEqual(ok(O('list_backups', { days: 30 })).bookDays, []);
});

test('who may not read a kind of record gets its count and the missing right, never its name or figure', () => {
  const { S, as, entry } = book();
  const { backupId } = ok(S('create_backup'));
  entry('Lohn Januar', 999900);
  ok(S('create_contact', { partyRole: 'customer', name: 'Beispiel Bau AG' }));
  const { roleId } = ok(S('define_role', { name: 'Nur Sichern', capabilities: ['manage_data_export'] }));
  ok(S('invite_member', { email: 'erste@muster.example', role: 'viewer' }));
  const seat = S('list_members').members.find((m) => m.actorId === 'agent').memberId;
  ok(S('set_role', { memberId: seat, role: roleId }));
  const A = as('agent');
  const seen = ok(A('backup_changes', { backupId }));
  assert.ok(seen.counts.entry >= 1 && seen.counts.contact === 1);
  const of = (kind) => seen.changes.filter((c) => c.kind === kind).map((c) => [c.withheld, c.number, c.text, c.amountMinor]);
  assert.deepEqual([of('contact'), of('entry')], [[['read_master_data', null, null, null]], [['read_books', null, null, null]]]);
  assert.ok(!/Lohn Januar|Beispiel Bau|999900/.test(JSON.stringify(seen)));
  ok(S('set_role', { memberId: seat, role: 'viewer' }));
  assert.equal(A('backup_changes', { backupId }).error, 'permission_denied', 'and without the right to back up nothing at all');
  assert.equal(A('check_backup', { backupId }).error, 'permission_denied');
});

test('list_backups says how many entries were recorded per day, by the day of the act', () => {
  const { S, entry } = book();
  entry('Eins');
  entry('Zwei', 100, { date: '2026-01-31' });
  const seen = ok(S('list_backups', { days: 30 }));
  assert.deepEqual(seen.bookDays, [{ day: seen.today, entries: 2 }], 'the booking date does not move it');
  assert.equal(ok(S('list_backups')).bookDays, undefined);
  for (const days of [0, 401, 1.5, '30']) assert.equal(S('list_backups', { days }).ok, false);
});

test('a check is remembered on the backup, a damaged one included; the books and the file stay as they are', () => {
  const { S, db } = book();
  const { backupId, artifactRef } = ok(S('create_backup'));
  const row = () => ok(S('list_backups')).backups.find((b) => b.backupId === backupId);
  assert.equal(row().lastCheck, null);
  const entries = () => db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n;
  const before = entries();
  const first = ok(S('check_backup', { backupId, idempotencyKey: 'chk' }));
  assert.deepEqual([first.intact, first.finding, row().lastCheck.result, row().lastCheck.by], [true, 'intact', 'intact', 'studio']);
  writeFileSync(join(artifactRef, 'data.sqlite'), 'x');
  assert.equal(ok(S('check_backup', { backupId, idempotencyKey: 'chk' })).intact, true, 'the same key answers what it answered');
  const second = ok(S('check_backup', { backupId }));
  assert.deepEqual([second.intact, second.finding, row().lastCheck.result], [false, 'backup_corrupt', 'backup_corrupt']);
  rmSync(artifactRef, { recursive: true, force: true });
  assert.equal(ok(S('check_backup', { backupId })).reason, 'source_missing');
  assert.equal(entries(), before);
});

test('what was deleted since is said from the backup, and a draft whose lines changed is changed', () => {
  const { S, fx, entry } = book();
  const line = (n) => fx.accId(n);
  const draft = (description) => ok(S('save_draft', { date: '2026-06-30', source: 'manual', description, lines: [{ account: line('6500'), debit: 700 }, { account: line('1020'), credit: 700 }] })).entryId;
  const lost = draft('Entwurf weg');
  const kept = draft('Entwurf bleibt');
  entry('Gebucht');
  const { backupId } = ok(S('create_backup'));
  ok(S('delete_draft', { entryId: lost }));
  fx.deps.store.db.prepare('UPDATE journal_line SET debit_minor = CASE WHEN debit_minor > 0 THEN 900 ELSE 0 END, credit_minor = CASE WHEN credit_minor > 0 THEN 900 ELSE 0 END WHERE entry_id = ?').run(kept);
  const seen = ok(S('backup_changes', { backupId, kind: 'entry' })).changes;
  assert.deepEqual(seen.map((c) => [c.id, c.change, c.text, c.amountMinor]).sort(), [[lost, 'gone', 'Entwurf weg', 700], [kept, 'changed', 'Entwurf bleibt', 900]].sort());
});

test('work outside the named kinds is counted under its area, one row for all of it, and names nothing', async () => {
  const fx = fixture();
  const S = (name, input = {}) => getAction(name).run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...input });
  const { backupId } = ok(S('create_backup', { idempotencyKey: 'areas' }));
  ok(S('create_account', { number: '6512', name: 'Porto Ausland', type: 'expense', idempotencyKey: 'acc' }));
  ok(S('settings_set', { key: 'documents.restore_numbers', value: 'after_source', idempotencyKey: 'set' }));
  const seen = ok(S('backup_changes', { backupId }));
  assert.deepEqual([seen.counts.books, seen.counts.setting], [1, 1]);
  assert.deepEqual(seen.changes.map((c) => [c.kind, c.count, c.record, c.id, c.actor, c.text]).sort(), [['books', 1, null, null, null, null], ['setting', 1, null, null, null, null]]);
  assert.doesNotMatch(JSON.stringify(seen), /restore_numbers|Porto/);
  assert.equal(seen.matching, 2);
  assert.equal(ok(S('backup_changes', { backupId, kind: 'books' })).matching, 1);
});

/** Tables that are told as «other» on purpose: no better word for them. */
const NO_BETTER_WORD = ['agent_action', 'approval_decision', 'approval_request', 'approval_task', 'custom_field_value', 'item_block_override', 'item_category', 'item_substitute', 'move_record', 'vorschlag_receipt_holders'];

test('GUARD: every table a backup carries is told under a kind or left out with a reason', () => {
  const { db } = book();
  const tables = snapshotTables(db);
  assert.deepEqual(Object.keys(NOT_COUNTED).filter((t) => !tables.includes(t)), [], 'NOT_COUNTED names a table no backup carries');
  for (const [table, reason] of Object.entries(NOT_COUNTED)) assert.ok(reason.length > 10, `${table}: say why it is left out`);
  assert.deepEqual(tables.filter((t) => toldUnder(t) === 'other'), NO_BETTER_WORD, 'a new table: give it an area in AREAS (src/core/data/backupChanges.ts), a line in NOT_COUNTED with its reason, or add it here');
});

test('a snapshot that was changed after it was written is refused, never compared', () => {
  const { S, entry } = book();
  entry('Eins');
  const { backupId, artifactRef } = ok(S('create_backup'));
  const path = join(artifactRef, 'data.sqlite');
  const bytes = readFileSync(path);
  bytes[bytes.length - 1] ^= 1;
  writeFileSync(path, bytes);
  const said = S('backup_changes', { backupId });
  assert.deepEqual([said.error, said.reason], ['backup_corrupt', 'checksum_mismatch']);
});

test('an export and a damaged file are refused as what they are, and nothing is written', () => {
  const { S, entry, db } = book();
  entry('Eins');
  const size = () => db.prepare('SELECT total_changes() AS n').get().n;
  const before = size();
  const { backupId: exported } = ok(S('export_workspace'));
  assert.equal(S('backup_changes', { backupId: exported }).error, 'restore_source_not_backup');
  const { backupId, artifactRef } = ok(S('create_backup'));
  const settled = size();
  assert.ok(settled > before);
  ok(S('backup_changes', { backupId }));
  assert.equal(size(), settled);
  writeFileSync(join(artifactRef, 'data.sqlite'), 'x');
  assert.equal(S('backup_changes', { backupId }).error, 'backup_corrupt');
  rmSync(artifactRef, { recursive: true, force: true });
  assert.equal(S('backup_changes', { backupId }).error, 'backup_corrupt');
});

/** Changes the backup's own file the way `edit` says and makes its checksum fit again: an older or a foreign file. */
function reshape(db, { backupId, artifactRef }, edit) {
  const path = join(artifactRef, 'data.sqlite');
  const file = new Database(path);
  file.pragma('foreign_keys = OFF');
  edit(file);
  file.pragma('wal_checkpoint(TRUNCATE)');
  file.pragma('journal_mode = DELETE');
  file.close();
  db.prepare('UPDATE backups SET sha256 = ? WHERE id = ?').run(createHash('sha256').update(readFileSync(path)).digest('hex'), backupId);
}

test('a set whose contents changed is the record that is named, not the item inside it', async () => {
  const fx = fixture();
  const S = (name, input = {}) => getAction(name).run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...input });
  const input = await SCENARIOS.item_components_set(fx);
  const { backupId } = ok(S('create_backup', { idempotencyKey: 'set' }));
  ok(await getAction('item_components_set').run(seatFor(fx, 'item_components_set'), input));
  const part = fx.deps.store.db.prepare('SELECT set_item_id AS owner, component_item_id AS inside FROM item_component').get();
  assert.notEqual(part.owner, part.inside);
  assert.deepEqual(ok(S('backup_changes', { backupId })).changes.map((c) => [c.kind, c.id]), [['item', part.owner]]);
});

test('what a clock or a second storing of the same moves is no change', () => {
  const { S, db } = book();
  const contactId = ok(S('create_contact', { partyRole: 'customer', name: 'Beispiel Bau AG' })).contact.id;
  ok(S('project_create', { name: 'Neubau Seestrasse', contactId }));
  const { backupId } = ok(S('create_backup'));
  const rules = db.prepare('UPDATE automation_rule SET last_fired_at = ?').run('2027-01-01T00:00:00Z').changes;
  assert.ok(rules > 0, 'the book has built-in rules');
  assert.ok(db.prepare('UPDATE project SET updated_at = ?').run('2027-01-01T00:00:00Z').changes > 0);
  assert.equal(ok(S('backup_changes', { backupId })).total, 0);
});

test('a backup of an earlier generation is compared over what both know, and names a record without the column it lacks', () => {
  const { S, db } = book();
  const contact = ok(S('create_contact', { partyRole: 'vendor', name: 'Muster Logistik GmbH' })).contact.id;
  const item = ok(S('create_item', { name: 'Rosenschere', type: 'product', defaultUnitPriceMinor: 2900 })).item.id;
  const backup = ok(S('create_backup'));
  reshape(db, backup, (file) => {
    file.exec('ALTER TABLE document RENAME COLUMN origin TO origin_of_then');
    file.exec('PRAGMA legacy_alter_table = ON; ALTER TABLE item RENAME COLUMN item_sku TO sku_of_then');
  });
  ok(S('update_contact', { contactId: contact, patch: { name: 'Muster Logistik AG' } }));
  db.pragma('foreign_keys = OFF');
  db.prepare('DELETE FROM item WHERE id = ?').run(item);
  db.pragma('foreign_keys = ON');
  const seen = ok(S('backup_changes', { backupId: backup.backupId })).changes.filter((c) => c.record === 'contact' || c.record === 'item');
  assert.deepEqual(seen.map((c) => [c.record, c.change, c.text]).sort(), [['contact', 'changed', 'Muster Logistik AG'], ['item', 'gone', 'Rosenschere']]);
});

test('a file of another company is refused, never compared', () => {
  const { S, db } = book();
  const backup = ok(S('create_backup'));
  reshape(db, backup, (file) => file.prepare("UPDATE workspace SET id = 'another'").run());
  const said = S('backup_changes', { backupId: backup.backupId });
  assert.deepEqual([said.error, said.reason], ['backup_corrupt', 'other_workspace']);
});

test('a role that blocks the list of a kind gets its count alone, although it holds the right', () => {
  const { S, as, entry } = book();
  ok(S('settings_set', { key: 'access.action_rights', value: 'on' }));
  const { backupId } = ok(S('create_backup'));
  entry('Lohn Januar', 999900);
  ok(S('create_contact', { partyRole: 'customer', name: 'Beispiel Bau AG' }));
  const { roleId } = ok(S('define_role', { name: 'Ohne Journal', capabilities: ['manage_data_export', 'read_books', 'read_master_data'] }));
  ok(S('set_role_action_rights', { roleId, blocked: ['list_journal', 'get_entry'] }));
  ok(S('invite_member', { email: 'erste@muster.example', role: 'viewer' }));
  const seat = S('list_members').members.find((m) => m.actorId === 'agent').memberId;
  ok(S('set_role', { memberId: seat, role: roleId }));
  const { changes } = ok(as('agent')('backup_changes', { backupId }));
  assert.deepEqual(changes.filter((c) => c.kind === 'entry').map((c) => [c.withheld, c.text, c.amountMinor, c.actor]), [['read_books', null, null, null]]);
  assert.deepEqual(changes.filter((c) => c.kind === 'contact').map((c) => [c.withheld, c.text]), [[undefined, 'Beispiel Bau AG']]);
});

test('a draft is no entry of its day', () => {
  const { S, fx, entry } = book();
  entry('Gebucht');
  ok(S('save_draft', { date: '2026-06-30', source: 'manual', description: 'Entwurf', lines: [{ account: fx.accId('6500'), debit: 700 }, { account: fx.accId('1020'), credit: 700 }] }));
  assert.deepEqual(ok(S('list_backups', { days: 30 })).bookDays.map((d) => d.entries), [1]);
});

test('refusals: a wrong kind, page or id', () => {
  const { S } = book();
  const { backupId } = ok(S('create_backup'));
  for (const bad of [{ kind: 'x' }, { limit: 0 }, { limit: 2001 }, { offset: -1 }]) assert.equal(S('backup_changes', { backupId, ...bad }).ok, false, JSON.stringify(bad));
  assert.equal(S('backup_changes', { backupId: 'nope' }).error, 'backup_not_found');
});

// --- A posted entry that differs (spec §0d, paper backups-comparison.md) ------------------------------------------------

/** Changes the books past TILL's own rules, as a damaged or edited file would be. */
function past(db, act) {
  const triggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('journal_entry', 'journal_line', 'journal_entry_number', 'journal_line_project', 'settlement_event')").all();
  for (const { name } of triggers) db.exec(`DROP TRIGGER "${name}"`);
  db.pragma('foreign_keys = OFF');
  act(db);
  db.pragma('foreign_keys = ON');
  for (const { sql } of triggers) db.exec(sql);
}
const linesOf = (db, entryId) => db.prepare('SELECT id, debit_minor AS debit FROM journal_line WHERE entry_id = ? ORDER BY debit_minor DESC').all(entryId);

const DAMAGE = [
  ['an amount', (db, id, [a]) => db.prepare('UPDATE journal_line SET debit_minor = 5490, base_debit_minor = 5490 WHERE id = ?').run(a.id), [['line', 'changed', 'debit_minor', 4590, 5490, '6500'], ['line', 'changed', 'base_debit_minor', 4590, 5490, '6500']]],
  ['an account nobody has', (db, id, [a]) => db.prepare("UPDATE journal_line SET account_id = 'nowhere' WHERE id = ?").run(a.id), [['line', 'changed', 'account_id', '6500', 'nowhere', '6500']]],
  ['a line removed', (db, id, [a]) => db.prepare('DELETE FROM journal_line WHERE id = ?').run(a.id), [['line', 'missing', undefined, undefined, undefined, '6500']]],
  ['a line added', (db, id, [a]) => db.prepare("INSERT INTO journal_line (id, entry_id, account_id, debit_minor, credit_minor, currency) SELECT 'extra', entry_id, account_id, 100, 0, currency FROM journal_line WHERE id = ?").run(a.id), [['line', 'added', undefined, undefined, undefined, '6500']]],
  ['the date', (db, id) => db.prepare("UPDATE journal_entry SET date = '2026-07-01' WHERE id = ?").run(id), [['entry', 'changed', 'date', '2026-06-30', '2026-07-01', undefined]]],
  ['its key', (db, id) => db.prepare("UPDATE journal_entry SET idempotency_key = 'other' WHERE id = ?").run(id), undefined],
  ['made a draft', (db, id) => db.prepare("UPDATE journal_entry SET status = 'draft' WHERE id = ?").run(id), [['entry', 'changed', 'status', 'posted', 'draft', undefined]]],
  ['the entry removed', (db, id) => (db.prepare('DELETE FROM journal_line WHERE entry_id = ?').run(id), db.prepare('DELETE FROM journal_entry WHERE id = ?').run(id)), [['entry', 'missing', undefined, undefined, undefined, undefined]]],
  ['its number', (db, id) => db.prepare("UPDATE journal_entry_number SET display = 'X-9' WHERE entry_id = ?").run(id), undefined],
  ['its number removed', (db, id) => db.prepare('DELETE FROM journal_entry_number WHERE entry_id = ?').run(id), undefined],
];
for (const [what, act, expected] of DAMAGE) {
  test(`a posted entry changed past the rules is named, never told as a change: ${what}`, () => {
    const { S, entry, db } = book();
    entry('Unberührt');
    const id = entry('Büromaterial', 4590);
    const { backupId } = ok(S('create_backup'));
    past(db, () => act(db, id, linesOf(db, id)));
    const seen = ok(S('backup_changes', { backupId }));
    assert.deepEqual([seen.total, seen.changes.length, seen.counts.entry, seen.counts.books], [0, 0, 0, 0], 'no change anybody made');
    assert.equal(seen.postedDiffer.total, 1);
    const [one] = seen.postedDiffer.entries;
    assert.deepEqual([one.entryId, one.date, one.text, one.amountMinor, one.currency, one.more], [id, '2026-06-30', 'Büromaterial', 4590, 'CHF', 0]);
    assert.ok(one.number);
    assert.ok(one.differences.length > 0);
    if (expected !== undefined) assert.deepEqual(one.differences.map((d) => [d.part, d.what, d.column, d.backup, d.now, d.account]), expected);
  });
}

test('lines of an entry held in another order are the same entry', () => {
  const { S, entry, db } = book();
  const id = entry('Miete');
  const { backupId } = ok(S('create_backup'));
  past(db, () => {
    const rows = db.prepare('SELECT * FROM journal_line WHERE entry_id = ? ORDER BY rowid DESC').all(id);
    db.prepare('DELETE FROM journal_line WHERE entry_id = ?').run(id);
    const names = Object.keys(rows[0]);
    for (const r of rows) db.prepare(`INSERT INTO journal_line (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...names.map((n) => r[n]));
  });
  const seen = ok(S('backup_changes', { backupId }));
  assert.deepEqual([seen.total, seen.postedDiffer], [0, { total: 0, entries: [] }]);
});

test('a number and a project given to a posted entry later are no difference; the project is work and counts under the books', () => {
  const { S, entry, db, fx } = book();
  const id = entry('Beratung');
  past(db, () => db.prepare('DELETE FROM journal_entry_number WHERE entry_id = ?').run(id));
  const contactId = ok(S('create_contact', { partyRole: 'customer', name: 'Beispiel Bau AG' })).contact.id;
  ok(S('project_create', { contactId, name: 'Umbau' }));
  const { backupId } = ok(S('create_backup'));
  const projectId = db.prepare('SELECT id FROM project').get().id;
  db.prepare("INSERT INTO journal_entry_number (id, workspace_id, entry_id, series, number, display, origin, assigned_at) VALUES ('n1', ?, ?, 's', 77, 'N-77', 'assigned', '2026-07-01T00:00:00.000Z')").run(fx.workspaceId, id);
  const [line] = linesOf(db, id);
  db.prepare("INSERT INTO journal_line_project (workspace_id, line_id, project_id, source, created_at, actor) VALUES (?, ?, ?, 'vendor_bill', '2026-07-01T00:00:00.000Z', 'studio')").run(fx.workspaceId, line.id, projectId);
  const seen = ok(S('backup_changes', { backupId }));
  assert.deepEqual([seen.postedDiffer.total, seen.counts.entry, seen.counts.books, seen.total], [0, 0, 1, 1]);
  const { backupId: later } = ok(S('create_backup'));
  past(db, () => db.prepare('DELETE FROM journal_line_project WHERE line_id = ?').run(line.id));
  const gone = ok(S('backup_changes', { backupId: later }));
  assert.deepEqual([gone.total, gone.postedDiffer.entries.map((e) => e.differences.map((d) => [d.part, d.what, d.id]))], [0, [[['project', 'missing', line.id]]]]);
});

test('many differing entries: the total is true, the newest fifty are written out, each with its first ten differences', () => {
  const { S, entry, db } = book();
  const ids = Array.from({ length: 53 }, (_, i) => entry(`Posten ${i}`, 1000 + i));
  const { backupId } = ok(S('create_backup'));
  past(db, () => {
    db.exec('UPDATE journal_line SET debit_minor = debit_minor + 1, credit_minor = credit_minor + 1, base_debit_minor = 7, base_credit_minor = 7, currency = \'EUR\', fx_rate = \'2\', supply_date = \'2026-01-01\'');
  });
  const { postedDiffer } = ok(S('backup_changes', { backupId }));
  assert.deepEqual([postedDiffer.total, postedDiffer.entries.length, postedDiffer.entries[0].differences.length, postedDiffer.entries[0].more], [ids.length, 50, 10, 4]);
});

test('who may not read the books, or whose role blocks the journal, gets the count of differing entries and the missing right', () => {
  const { S, as, entry, db } = book();
  ok(S('settings_set', { key: 'access.action_rights', value: 'on' }));
  const id = entry('Geheimer Lohn', 777700);
  const { backupId } = ok(S('create_backup'));
  past(db, () => db.prepare('UPDATE journal_line SET debit_minor = 1 WHERE entry_id = ? AND debit_minor > 0').run(id));
  ok(S('invite_member', { email: 'erste@muster.example', role: 'viewer' }));
  const seat = S('list_members').members.find((m) => m.actorId === 'agent').memberId;
  const { roleId: none } = ok(S('define_role', { name: 'Nur Sichern', capabilities: ['manage_data_export'] }));
  const { roleId: blocked } = ok(S('define_role', { name: 'Ohne Buchung', capabilities: ['manage_data_export', 'read_books'] }));
  const { roleId: reads } = ok(S('define_role', { name: 'Liest', capabilities: ['manage_data_export', 'read_books'] }));
  ok(S('set_role_action_rights', { roleId: blocked, blocked: ['get_entry'] }));
  for (const role of [none, blocked]) {
    ok(S('set_role', { memberId: seat, role }));
    const seen = ok(as('agent')('backup_changes', { backupId }));
    assert.deepEqual(seen.postedDiffer, { total: 1, entries: [], withheld: 'read_books' });
    assert.ok(!/Geheimer Lohn|777700/.test(JSON.stringify(seen)));
  }
  ok(S('set_role', { memberId: seat, role: reads }));
  assert.equal(ok(as('agent')('backup_changes', { backupId })).postedDiffer.entries[0].text, 'Geheimer Lohn');
});

test('the text of a settlement booking stays kept from the agent, in the list and in what differs, also when today`s books no longer know who paid', () => {
  const { S, as, entry, db, fx } = book();
  const settle = (entryId, n) => {
    const names = db.pragma('table_info(settlement_event)').filter((c) => c.notnull === 1 && c.dflt_value === null).map((c) => c.name);
    const given = { id: `ev-${n}`, workspace_id: fx.workspaceId, entry_id: entryId };
    const cols = [...new Set([...names, 'entry_id', 'id'])];
    const value = (c) => given[c] ?? (/minor|_at_ms|count|seq|version/.test(c) ? 1 : c === 'currency' ? 'CHF' : `${c}-${n}`);
    db.pragma('foreign_keys = OFF');
    db.pragma('ignore_check_constraints = ON');
    db.prepare(`INSERT INTO settlement_event (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map(value));
    db.pragma('ignore_check_constraints = OFF');
    db.pragma('foreign_keys = ON');
  };
  const missing = entry('Kauf - Mara Beispiel');
  const reworded = entry('Kauf - Reto Beispiel');
  // Settled only after the backup: today's books alone know who paid it.
  const since = entry('Kauf - Vera Beispiel');
  settle(missing, 1);
  settle(reworded, 2);
  const { backupId } = ok(S('create_backup'));
  const later = entry('Kauf - Lena Beispiel');
  settle(later, 3);
  settle(since, 4);
  past(db, () => {
    db.prepare('DELETE FROM settlement_event WHERE entry_id IN (?, ?)').run(missing, reworded);
    db.prepare('DELETE FROM journal_line WHERE entry_id = ?').run(missing);
    db.prepare('DELETE FROM journal_entry_number WHERE entry_id = ?').run(missing);
    db.prepare('DELETE FROM journal_entry WHERE id = ?').run(missing);
    db.prepare("UPDATE journal_entry SET description = 'Kauf - Nora Beispiel' WHERE id = ?").run(reworded);
    db.prepare("UPDATE journal_entry SET description = 'Kauf - Olga Beispiel' WHERE id = ?").run(since);
  });
  const agent = ok(as('agent')('backup_changes', { backupId }));
  assert.ok(!/Mara|Reto|Lena|Nora|Vera|Olga/.test(JSON.stringify(agent)), 'no name anywhere');
  assert.deepEqual([agent.postedDiffer.total, agent.postedDiffer.entries.map((e) => e.textHidden)], [3, [true, true, true]]);
  assert.ok(agent.postedDiffer.entries.some((e) => e.differences.some((d) => d.column === 'description' && d.textHidden && d.backup === null && d.now === null)));
  const person = JSON.stringify(ok(S('backup_changes', { backupId })));
  for (const name of ['Mara', 'Reto', 'Lena', 'Nora', 'Vera', 'Olga']) assert.ok(person.includes(name), name);
});

test('a record saved again unchanged is no change: an entry draft, a bill draft, a sales order', () => {
  const { S, db } = book();
  const account = (number) => ok(S('list_accounts')).accounts.find((a) => a.number === number).id;
  const lines = [{ account: account('6500'), debit: 700 }, { account: account('1020'), credit: 700 }];
  const draft = ok(S('save_draft', { date: '2026-06-30', source: 'manual', description: 'Entwurf', lines }));
  const { backupId } = ok(S('create_backup'));
  const before = db.prepare('SELECT id FROM journal_line WHERE entry_id = ?').pluck().all(draft.entryId);
  ok(S('save_draft', { entryId: draft.entryId, date: '2026-06-30', source: 'manual', description: 'Entwurf', lines }));
  assert.notDeepEqual(db.prepare('SELECT id FROM journal_line WHERE entry_id = ?').pluck().all(draft.entryId), before, 'the save writes its lines anew');
  assert.equal(ok(S('backup_changes', { backupId })).total, 0);
  ok(S('save_draft', { entryId: draft.entryId, date: '2026-06-30', source: 'manual', description: 'Entwurf', lines: [{ account: account('6500'), debit: 800 }, { account: account('1020'), credit: 800 }] }));
  assert.deepEqual(ok(S('backup_changes', { backupId })).changes.map((c) => [c.kind, c.change, c.id]), [['entry', 'changed', draft.entryId]]);
});

test('a column a newer TILL added counts on a record that is not posted once somebody filled it, and never on a posted entry', () => {
  const { S, entry, db } = book();
  entry('Gebucht');
  const contact = ok(S('create_contact', { partyRole: 'customer', name: 'Beispiel Bau AG' })).contact.id;
  const { backupId } = ok(S('create_backup'));
  db.exec("ALTER TABLE contact ADD COLUMN till_test_new TEXT DEFAULT 'x'");
  db.exec('ALTER TABLE journal_entry ADD COLUMN till_test_new TEXT');
  assert.equal(ok(S('backup_changes', { backupId })).total, 0, 'the default is nobody\'s work');
  db.prepare("UPDATE contact SET till_test_new = 'y' WHERE id = ?").run(contact);
  past(db, () => db.exec("UPDATE journal_entry SET till_test_new = 'stamped'"));
  const seen = ok(S('backup_changes', { backupId }));
  assert.deepEqual([seen.changes.map((c) => [c.kind, c.change]), seen.postedDiffer.total], [[['contact', 'changed']], 0]);
});

test('a part whose record is nowhere is counted under its kind and names nothing', () => {
  const { S, db, fx } = book();
  const { backupId } = ok(S('create_backup'));
  db.pragma('foreign_keys = OFF');
  db.prepare("INSERT INTO item_unit (id, workspace_id, item_id, unit, num, den, created_at) VALUES ('u1', ?, 'nowhere', 'Karton', 12, 1, '2026-07-01T00:00:00.000Z')").run(fx.workspaceId);
  db.pragma('foreign_keys = ON');
  const seen = ok(S('backup_changes', { backupId }));
  assert.deepEqual([seen.counts.item, seen.total, seen.changes.map((c) => [c.kind, c.record, c.id, c.count])], [1, 1, [['item', null, null, 1]]]);
});

test('list_backups says what this TILL can restore and what is unsaved since the newest way back, whatever it filters', () => {
  const { S, entry, db } = book();
  entry('Davor');
  assert.deepEqual(ok(S('list_backups')).unsaved, { entries: 1, since: null });
  const { backupId } = ok(S('create_backup'));
  ok(S('export_workspace'));
  const { created_at: at } = db.prepare('SELECT created_at FROM backups WHERE id = ?').get(backupId);
  const rows = ok(S('list_backups')).backups;
  assert.deepEqual(rows.map((b) => [b.kind, b.restorable]), [['export', false], ['backup', true]]);
  const later = entry('Danach');
  past(db, () => db.prepare("UPDATE journal_entry SET created_at = '2999-01-01T00:00:00.000Z' WHERE id = ?").run(later));
  assert.deepEqual(ok(S('list_backups', { kind: 'export' })).unsaved, { entries: 1, since: at });
  db.prepare('UPDATE backups SET schema_version = schema_version - 1 WHERE id = ?').run(backupId);
  assert.equal(ok(S('list_backups', { kind: 'backup' })).backups[0].restorable, false);
});

test('verify_backup answers the path as the history spells it', () => {
  const { S, fx } = book();
  const { artifactRef } = ok(S('create_backup'));
  const read = getAction('verify_backup').run({ ...fx.deps, actor: 'studio' }, { source: `${artifactRef}/../${artifactRef.split('/').at(-1)}/` });
  assert.equal(ok(read).source, artifactRef);
  assert.equal(ok(S('list_backups')).backups[0].artifactRef, artifactRef);
});

test('who and when come from this company`s own log and from the record`s own acts', () => {
  const { S, db, fx } = book();
  const { backupId } = ok(S('create_backup'));
  const id = ok(S('create_contact', { partyRole: 'customer', name: 'Beispiel Bau AG' })).contact.id;
  const other = ok(S('create_contact', { partyRole: 'customer', name: 'Muster Handel AG' })).contact.id;
  const log = (workspaceId, entity, actor, at) => {
    const names = db.pragma('table_info(audit_log)').filter((c) => c.notnull === 1 && c.dflt_value === null && c.pk === 0).map((c) => c.name);
    const given = { workspace_id: workspaceId, entity_id: entity, actor, at };
    const cols = [...new Set([...names, ...Object.keys(given)])].filter((c) => c !== 'id');
    db.pragma('foreign_keys = OFF');
    const seq = db.prepare('SELECT COUNT(*) FROM audit_log').pluck().get() + 1000;
    const pk = db.pragma('table_info(audit_log)').some((c) => c.name === 'id' && c.type === 'TEXT') ? ['id'] : [];
    db.prepare(`INSERT INTO audit_log (${[...pk, ...cols].join(', ')}) VALUES (${[...pk, ...cols].map(() => '?').join(', ')})`).run(...pk.map(() => `a-${seq}`), ...cols.map((c) => given[c] ?? (/seq/.test(c) ? seq : `x${seq}`)));
    db.pragma('foreign_keys = ON');
  };
  log('ws_other', id, 'fremd', '2999-01-01T00:00:00.000Z');
  log(fx.workspaceId, other, 'zweite', '2998-01-01T00:00:00.000Z');
  const by = Object.fromEntries(ok(S('backup_changes', { backupId, kind: 'contact' })).changes.map((c) => [c.id, [c.actor, c.at]]));
  assert.deepEqual(by[other], ['zweite', '2998-01-01T00:00:00.000Z']);
  assert.notEqual(by[id][0], 'fremd', 'an act of another company is none here');
  assert.ok(by[id][1] < '2900', by[id][1]);
});

test('a record and its part that both changed are one change; who stored it last and when a job ran are none', () => {
  const { S, db, fx } = book();
  const item = ok(S('create_item', { name: 'Schraube', defaultUnitPriceMinor: 100 }));
  const itemId = item.item?.id ?? item.itemId;
  const { backupId } = ok(S('create_backup'));
  db.prepare("INSERT INTO item_unit (id, workspace_id, item_id, unit, num, den, created_at) VALUES ('u1', ?, ?, 'Karton', 12, 1, '2026-07-01T00:00:00.000Z')").run(fx.workspaceId, itemId);
  assert.deepEqual(ok(S('backup_changes', { backupId })).changes.map((c) => [c.kind, c.change, c.id]), [['item', 'changed', itemId]]);
  db.prepare("UPDATE item SET name = 'Schraube M4' WHERE id = ?").run(itemId);
  const both = ok(S('backup_changes', { backupId }));
  assert.deepEqual([both.counts.item, both.total], [1, 1]);
  const { backupId: later } = ok(S('create_backup'));
  for (const table of ['item', 'contact', 'automation_rule', 'recurring_schedule']) {
    const cols = db.pragma(`table_info(${table})`).map((c) => c.name).filter((c) => /^(updated_by|updated_at|last_run_at)$/.test(c));
    if (cols.length > 0) db.exec(`UPDATE ${table} SET ${cols.map((c) => `${c} = 'zzz'`).join(', ')}`);
  }
  assert.equal(ok(S('backup_changes', { backupId: later })).total, 0);
});

test('§H-TENANT: an entry of another company that was edited past the engine is no finding here, and its words stand nowhere', () => {
  const { S, as, entry, db } = book();
  entry('Miete');
  const other = ok(S('create_workspace', { name: 'Nachbar AG' })).workspaceId;
  const O = as('studio', other);
  const acc = (number) => ok(O('list_accounts')).accounts.find((a) => a.number === number).id;
  const theirs = ok(O('post_entry', { date: '2026-06-30', source: 'manual', description: 'Nur beim Nachbarn', lines: [{ account: acc('6500'), debit: 700 }, { account: acc('1020'), credit: 700 }] })).entryId;
  const { backupId } = ok(S('create_backup'));
  const { backupId: backupOfOther } = ok(O('create_backup'));
  past(db, () => db.prepare('UPDATE journal_line SET debit_minor = debit_minor * 2 WHERE entry_id = ? AND debit_minor > 0').run(theirs));
  const here = ok(S('backup_changes', { backupId }));
  assert.deepEqual([here.total, here.postedDiffer.total], [0, 0]);
  assert.ok(!JSON.stringify(here).includes('Nachbar'));
  assert.deepEqual(ok(O('backup_changes', { backupId: backupOfOther })).postedDiffer.entries.map((e) => e.entryId), [theirs]);
  assert.equal(S('backup_changes', { backupId: backupOfOther }).error, 'backup_not_found');
});

/** Writes a row with the columns that must hold something; the rest is as the schema has it. */
const putter = (db) => (table, given) => {
  const must = db.pragma(`table_info("${table}")`).filter((c) => c.notnull === 1 && c.dflt_value === null).map((c) => c.name);
  const there = db.pragma(`table_info("${table}")`).map((c) => c.name);
  const cols = [...new Set([...must, ...Object.keys(given)])].filter((c) => there.includes(c));
  db.prepare(`INSERT INTO "${table}" (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => given[c] ?? (/minor|seq|milli|_booked|bound/.test(c) ? 1 : `${c}-${given.id ?? 'x'}`)));
};

/** The fixture's clock, one second later at every reading and further when a test says so. */
function ticking(fx) {
  let at = Date.parse('2026-07-16T08:00:00.000Z');
  fx.deps.clock.now = () => new Date((at += 1000)).toISOString();
  return { days: (n) => (at += n * 86_400_000) };
}

test('when and who come from one act since the backup: never the day a record was created, never whoever created it', () => {
  const { S, as, db, fx } = book();
  const time = ticking(fx);
  const vendor = ok(S('create_contact', { partyRole: 'vendor', name: 'Muster Logistik GmbH' })).contact.id;
  const contact = ok(S('create_contact', { partyRole: 'customer', name: 'Beispiel Bau AG' })).contact.id;
  const item = ok(S('create_item', { name: 'Schraube', defaultUnitPriceMinor: 100 })).item.id;
  const order = ok(S('po_upsert', { supplierContactId: vendor, lines: [{ description: 'Papier', qty: 2, unitPriceRappen: 1000 }] }));
  const orderId = order.purchaseOrder?.id ?? order.poId ?? order.id;
  const invoice = ok(S('create_document', { type: 'invoice', contactId: contact, lines: [{ description: 'Beratung', unitPriceMinor: 15000 }] })).document.id;
  time.days(3);
  const { backupId } = ok(S('create_backup'));
  time.days(5);
  const A = as('agent');
  ok(S('update_contact', { contactId: contact, patch: { name: 'Beispiel Bau GmbH' } }));
  ok(A('update_item', { itemId: item, patch: { name: 'Schraube M4' } }));
  ok(A('po_upsert', { poId: orderId, id: orderId, purchaseOrderId: orderId, supplierContactId: vendor, lines: [{ description: 'Papier', qty: 3, unitPriceRappen: 1000 }] }));
  ok(A('update_document', { documentId: invoice, patch: { notes: 'Neu' } }));
  const fresh = ok(A('create_contact', { partyRole: 'customer', name: 'Neue Kundin AG' })).contact.id;
  const { takenAt, changes } = ok(S('backup_changes', { backupId }));
  const of = (id) => changes.find((c) => c.id === id);
  for (const c of changes) assert.ok(c.at === null || c.at > takenAt, `${c.kind} ${c.change} at ${c.at}, the backup is of ${takenAt}`);
  assert.deepEqual([of(contact).change, of(contact).at, of(contact).actor], ['changed', null, null], 'the books keep no act of it: nothing is made up');
  assert.deepEqual([of(item).change, of(item).actor], ['changed', 'agent']);
  assert.ok(of(item).at > takenAt);
  assert.deepEqual([of(orderId).change, of(orderId).at === db.prepare('SELECT updated_at FROM purchase_order WHERE id = ?').pluck().get(orderId)], ['changed', true]);
  assert.notEqual(of(orderId).actor, 'studio', 'whoever created it is not whoever changed it');
  assert.deepEqual([of(invoice).change, of(invoice).actor], ['changed', 'agent']);
  assert.deepEqual([of(fresh).change, of(fresh).at === db.prepare('SELECT created_at FROM contact WHERE id = ?').pluck().get(fresh)], ['new', true]);
});

test('of several acts the latest counts, with its own person; an act before the backup is none', () => {
  const { S, db, fx } = book();
  const time = ticking(fx);
  const vendor = ok(S('create_contact', { partyRole: 'vendor', name: 'Muster Logistik GmbH' })).contact.id;
  const bill = ok(S('create_vendor_bill', { vendorId: vendor, billDate: '2026-06-01', dueDate: '2026-07-01', vendorReference: 'A1', amountMinor: 3000, currency: 'CHF', expenseAccountId: fx.accId('6500') })).vendorBillId;
  const act = (entity, actor, at) =>
    getAction('get_audit_log') && db.prepare("INSERT INTO audit_log (id, workspace_id, entity_kind, entity_id, action, actor, at, prev_hash, hash) VALUES (?, ?, 'vendor_bill', ?, 'tested', ?, ?, 'p', ?)").run(`a-${at}`, fx.workspaceId, entity, actor, at, `h-${at}`);
  act(bill, 'vorher', '2026-07-16T09:00:00.000Z');
  time.days(3);
  const { backupId } = ok(S('create_backup'));
  const seen = () => {
    const c = ok(S('backup_changes', { backupId })).changes.find((x) => x.id === bill);
    return [c.at, c.actor];
  };
  past(db, () => db.prepare("UPDATE vendor_bill SET vendor_reference = 'A2' WHERE id = ?").run(bill));
  assert.deepEqual(seen(), [null, null], 'the act of the log is older than the backup');
  past(db, () => db.prepare("UPDATE vendor_bill SET held_at = '2026-07-22T10:00:00.000Z', held_by = 'zweite' WHERE id = ?").run(bill));
  assert.deepEqual(seen(), ['2026-07-22T10:00:00.000Z', 'zweite']);
  act(bill, 'dritte', '2026-07-21T10:00:00.000Z');
  assert.deepEqual(seen(), ['2026-07-22T10:00:00.000Z', 'zweite'], 'an older act of the log does not win');
  act(bill, 'vierte', '2026-07-23T10:00:00.000Z');
  assert.deepEqual(seen(), ['2026-07-23T10:00:00.000Z', 'vierte']);
  past(db, () => db.prepare("UPDATE vendor_bill SET posted_at = '2026-07-24T10:00:00.000Z' WHERE id = ?").run(bill));
  assert.deepEqual(seen(), ['2026-07-24T10:00:00.000Z', null], 'the latest act names nobody, so nobody is named');
});

test('a payment run is told in its own currency', async () => {
  const fx = fixture();
  const input = await SCENARIOS.create_payment_batch(fx);
  const S = (name, more = {}) => getAction(name).run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...more });
  const { backupId } = ok(S('create_backup', { idempotencyKey: 'eur' }));
  ok(getAction('create_payment_batch').run(seatFor(fx, 'create_payment_batch'), { workspaceId: fx.workspaceId, ...input }));
  const db = fx.deps.store.db;
  const run = () => ok(S('backup_changes', { backupId })).changes.filter((c) => c.record === 'payment_batch').map((c) => c.currency);
  assert.deepEqual(run(), ['CHF']);
  past(db, () => db.exec("UPDATE payment_batch_item SET currency = 'EUR'"));
  assert.deepEqual(run(), ['EUR']);
});

test('changed and changed back is no change, although the draft counts its savings', () => {
  const { S, db } = book();
  const contact = ok(S('create_contact', { partyRole: 'customer', name: 'Beispiel Bau AG' })).contact.id;
  const id = ok(S('create_document', { type: 'invoice', contactId: contact, lines: [{ description: 'Beratung', unitPriceMinor: 15000 }] })).document.id;
  const { backupId } = ok(S('create_backup'));
  const version = () => db.prepare('SELECT draft_version FROM document WHERE id = ?').pluck().get(id);
  const before = version();
  ok(S('update_document', { documentId: id, patch: { notes: 'Neu' } }));
  assert.equal(ok(S('backup_changes', { backupId })).total, 1);
  ok(S('update_document', { documentId: id, patch: { notes: null } }));
  assert.notEqual(version(), before);
  assert.equal(ok(S('backup_changes', { backupId })).total, 0);
});

test('bytes in a posted entry, as a damaged file has them, are named like any other difference', () => {
  const { S, entry, db } = book();
  const id = entry('Büromaterial', 4590);
  const { backupId } = ok(S('create_backup'));
  past(db, () => db.prepare("UPDATE journal_entry SET description = x'00ff41' WHERE id = ?").run(id));
  const { postedDiffer } = ok(S('backup_changes', { backupId }));
  assert.deepEqual(postedDiffer.entries.map((e) => [e.entryId, e.differences.map((d) => [d.column, d.backup, d.now])]), [[id, [['description', 'Büromaterial', '00FF41']]]]);
});

test('an entry without a line that is gone is named too', () => {
  const { S, entry, db } = book();
  const id = entry('Büromaterial', 4590);
  past(db, () => db.prepare('DELETE FROM journal_line WHERE entry_id = ?').run(id));
  const { backupId } = ok(S('create_backup'));
  past(db, () => (db.prepare('DELETE FROM journal_entry_number WHERE entry_id = ?').run(id), db.prepare('DELETE FROM journal_entry WHERE id = ?').run(id)));
  assert.deepEqual(ok(S('backup_changes', { backupId })).postedDiffer.entries.map((e) => e.entryId), [id]);
});

test('an area says how many changes it stands for, and a time a reading moves is none', () => {
  const { S, db, fx } = book();
  const { backupId } = ok(S('create_backup'));
  for (const [number, name] of [['6512', 'Porto Ausland'], ['6513', 'Porto Inland'], ['6514', 'Kurier']]) ok(S('create_account', { number, name, type: 'expense' }));
  assert.deepEqual(ok(S('backup_changes', { backupId })).changes.map((c) => [c.kind, c.count]), [['books', 3]]);
  const moved = [['saved_reports', 'last_run_at'], ['portal_grant', 'last_resolved_at'], ['managed_connection', 'last_sync_at']];
  db.pragma('foreign_keys = OFF');
  for (const [table] of moved) putter(db)(table, { workspace_id: fx.workspaceId });
  const { backupId: later } = ok(S('create_backup'));
  for (const [table, column] of moved) assert.equal(db.prepare(`UPDATE "${table}" SET "${column}" = '2999-01-01T00:00:00.000Z'`).run().changes, 1);
  assert.equal(ok(S('backup_changes', { backupId: later })).total, 0);
});

test('parts written anew with new ids are the same parts, whatever names them; a new column somebody filled on one is a change', () => {
  const { S, db, fx } = book();
  const contact = ok(S('create_contact', { partyRole: 'customer', name: 'Beispiel Bau AG' })).contact.id;
  const id = ok(S('create_document', { type: 'invoice', contactId: contact, lines: [{ description: 'Beratung', unitPriceMinor: 15000 }] })).document.id;
  const line = db.prepare('SELECT id FROM document_line WHERE document_id = ?').pluck().get(id);
  db.pragma('foreign_keys = OFF');
  const put = putter(db);
  const ws = { workspace_id: fx.workspaceId };
  put('document_part', { ...ws, id: 'part-1', document_id: id, kind: 'subtotal', place: 'lines', after_line_id: line });
  const { backupId } = ok(S('create_backup'));
  db.exec("UPDATE document_line SET id = 'line-2' WHERE id = '" + line + "'");
  db.exec("UPDATE document_part SET id = 'part-2', after_line_id = 'line-2' WHERE id = 'part-1'");
  assert.equal(ok(S('backup_changes', { backupId })).total, 0, 'the same parts');
  db.exec('ALTER TABLE document_line ADD COLUMN till_test_new TEXT');
  assert.equal(ok(S('backup_changes', { backupId })).total, 0);
  db.exec("UPDATE document_line SET till_test_new = 'y'");
  assert.deepEqual(ok(S('backup_changes', { backupId })).changes.map((c) => [c.kind, c.change, c.id]), [['document', 'changed', id]]);
});

test('the way back and what is unsaved: a failed backup is none, a draft is no entry, an export saves nothing', () => {
  const { S, fx, entry, db } = book();
  const time = ticking(fx);
  entry('Davor');
  const { backupId } = ok(S('create_backup'));
  time.days(1);
  entry('Danach');
  ok(S('save_draft', { date: '2026-06-30', source: 'manual', description: 'Entwurf', lines: [{ account: fx.accId('6500'), debit: 700 }, { account: fx.accId('1020'), credit: 700 }] }));
  ok(S('export_workspace'));
  assert.equal(ok(S('list_backups')).unsaved.entries, 1);
  db.prepare("UPDATE backups SET status = 'failed' WHERE id = ?").run(backupId);
  const { backups, unsaved } = ok(S('list_backups'));
  assert.deepEqual([backups.find((b) => b.backupId === backupId).restorable, unsaved], [false, { entries: 2, since: null }]);
});

/** What the list says of one record: how it changed, when and who. */
const told = (S, backupId, id) => {
  const c = ok(S('backup_changes', { backupId, limit: 2000 })).changes.find((x) => x.id === id);
  return c && [c.change, c.at, c.actor];
};
/** An act of the log, as a verb writes it. */
const logged = (db, workspaceId, kind, id, action, actor, at) =>
  db.prepare('INSERT INTO audit_log (id, workspace_id, entity_kind, entity_id, action, actor, at, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(`${kind}-${action}-${at}`, workspaceId, kind, id, action, actor, at, `${kind}-${action}-${at}`);

test('a record that is gone names only who took it away, never who held it before', () => {
  const { S, as, db, fx } = book();
  const time = ticking(fx);
  const vendor = ok(S('create_contact', { partyRole: 'vendor', name: 'Muster Logistik GmbH' })).contact.id;
  const order = ok(S('po_upsert', { supplierContactId: vendor, lines: [{ description: 'Papier', qty: 2, unitPriceRappen: 1000 }] }));
  const orderId = order.purchaseOrder?.id ?? order.poId ?? order.id;
  const item = ok(S('create_item', { name: 'Schraube', defaultUnitPriceMinor: 100 })).item.id;
  const { backupId } = ok(S('create_backup'));
  time.days(2);
  logged(db, fx.workspaceId, 'purchase_order', orderId, 'hold', 'agent', '2026-07-18T10:00:00.000Z');
  ok(as('agent')('update_item', { itemId: item, patch: { name: 'Schraube M4' } }));
  time.days(5);
  past(db, () => {
    db.prepare('DELETE FROM po_line WHERE po_id = ?').run(orderId);
    db.prepare('DELETE FROM purchase_order WHERE id = ?').run(orderId);
  });
  ok(S('delete_item', { itemId: item }));
  assert.deepEqual(told(S, backupId, orderId), ['gone', null, null], 'the hold is not the deletion');
  const [change, at, actor] = told(S, backupId, item);
  assert.deepEqual([change, actor], ['gone', 'studio']);
  assert.ok(at > '2026-07-22', at);
  logged(db, fx.workspaceId, 'purchase_order', orderId, 'delete', 'zweite', '2026-07-23T10:00:00.000Z');
  assert.deepEqual(told(S, backupId, orderId), ['gone', '2026-07-23T10:00:00.000Z', 'zweite']);
});

test('an act on a part of a record is one of the record, and one the log keeps for another record is not', () => {
  const { S, db, fx } = book();
  const time = ticking(fx);
  const item = ok(S('create_item', { name: 'Schraube', defaultUnitPriceMinor: 100 })).item.id;
  const contact = ok(S('create_contact', { partyRole: 'vendor', name: 'Muster Logistik GmbH' })).contact.id;
  const { backupId } = ok(S('create_backup'));
  time.days(2);
  ok(S('update_item', { itemId: item, patch: { name: 'Schraube M4' } }));
  const put = putter(db);
  past(db, () => put('item_site', { id: 'site1', workspace_id: fx.workspaceId, item_id: item, warehouse_id: 'w1', created_at: '2026-07-22T10:00:00.000Z', updated_at: '2026-07-22T10:00:00.000Z', updated_by: 'agent' }));
  assert.deepEqual(told(S, backupId, item), ['changed', '2026-07-22T10:00:00.000Z', 'agent']);
  ok(S('update_contact', { contactId: contact, patch: { name: 'Muster Transport GmbH' } }));
  logged(db, fx.workspaceId, 'supplier_order_minimum', contact, 'delete', 'agent', '2026-07-22T10:00:00.000Z');
  assert.deepEqual(told(S, backupId, contact), ['changed', null, null], 'the order minimum is told under purchase');
  logged(db, fx.workspaceId, 'contact', contact, 'contact_merge', 'agent', '2026-07-23T10:00:00.000Z');
  assert.deepEqual(told(S, backupId, contact), ['changed', '2026-07-23T10:00:00.000Z', 'agent']);
  // Two acts in one moment: the one written last. One that names nobody takes the person of the other.
  logged(db, fx.workspaceId, 'file_link', contact, 'link', 'dritte', '2026-07-23T10:00:00.000Z');
  assert.equal(told(S, backupId, contact)[2], 'dritte');
  logged(db, fx.workspaceId, 'contact_tag', contact, 'tag', null, '2026-07-24T10:00:00.000Z');
  logged(db, fx.workspaceId, 'contact_note', contact, 'note', null, '2026-07-25T10:00:00.000Z');
  assert.deepEqual(told(S, backupId, contact), ['changed', '2026-07-25T10:00:00.000Z', null]);
  logged(db, fx.workspaceId, 'contact_merge', contact, 'merge', 'vierte', '2026-07-26T10:00:00.000Z');
  logged(db, fx.workspaceId, 'contact_seen', contact, 'seen', null, '2026-07-26T10:00:00.000Z');
  assert.deepEqual(told(S, backupId, contact), ['changed', '2026-07-26T10:00:00.000Z', 'vierte']);
  // An area has days that something ends on: they are no act.
  past(db, () => put('portal_grant', { id: 'pg1', workspace_id: fx.workspaceId, contact_id: contact, created_at: '2026-07-22T10:00:00.000Z', updated_at: '2026-07-22T10:00:00.000Z', expires_at: '2027-07-22T10:00:00.000Z' }));
  assert.equal(ok(S('backup_changes', { backupId, kind: 'sales' })).changes[0].at, '2026-07-22T10:00:00.000Z');
});

test('the log`s own words: a part and an uncounted kind are acts of the record, and a line taken out is no deletion', () => {
  const { S, db, fx } = book();
  const time = ticking(fx);
  const item = ok(S('create_item', { name: 'Schraube', defaultUnitPriceMinor: 100 })).item.id;
  const vendor = ok(S('create_contact', { partyRole: 'vendor', name: 'Muster Logistik GmbH' })).contact.id;
  const order = ok(S('po_upsert', { supplierContactId: vendor, lines: [{ description: 'Papier', qty: 2, unitPriceRappen: 1000 }] }));
  const orderId = order.purchaseOrder?.id ?? order.poId ?? order.id;
  past(db, () => putter(db)('bank_txn', { id: 'line1', workspace_id: fx.workspaceId, created_at: '2026-07-01T10:00:00.000Z' }));
  const { backupId } = ok(S('create_backup'));
  time.days(2);
  ok(S('update_item', { itemId: item, patch: { name: 'Schraube M4' } }));
  logged(db, fx.workspaceId, 'item_component', item, 'set_components', 'agent', '2026-07-24T10:00:00.000Z');
  assert.deepEqual(told(S, backupId, item), ['changed', '2026-07-24T10:00:00.000Z', 'agent'], 'what an item is made of is part of it');
  logged(db, fx.workspaceId, 'item_history', item, 'note', 'dritte', '2026-07-25T10:00:00.000Z');
  assert.deepEqual(told(S, backupId, item), ['changed', '2026-07-25T10:00:00.000Z', 'dritte'], 'a kind that is told nowhere else stays with the record');
  const customer = ok(S('create_contact', { partyRole: 'customer', name: 'Beispiel Bau AG' })).contact.id;
  const sales = ok(S('sales_order_create', { contactId: customer, lines: [{ description: 'Papier', quantityMilli: 1000, unitPriceMinor: 1000 }] }));
  const salesId = sales.salesOrderId ?? sales.salesOrder?.id ?? sales.id;
  db.prepare("DELETE FROM audit_log WHERE entity_id = ?").run(salesId);
  assert.equal(told(S, backupId, salesId)[2], 'studio', 'whoever made a new order stands in the order itself');
  past(db, () => {
    db.prepare('DELETE FROM po_line WHERE po_id = ?').run(orderId);
    db.prepare('DELETE FROM purchase_order WHERE id = ?').run(orderId);
  });
  logged(db, fx.workspaceId, 'purchase_order', orderId, 'line_delete', 'agent', '2026-07-23T10:00:00.000Z');
  assert.deepEqual(told(S, backupId, orderId), ['gone', null, null]);
  logged(db, fx.workspaceId, 'purchase_order', orderId, 'order_delete', 'zweite', '2026-07-24T10:00:00.000Z');
  assert.deepEqual(told(S, backupId, orderId), ['gone', '2026-07-24T10:00:00.000Z', 'zweite']);
  logged(db, fx.workspaceId, 'purchase_order', orderId, 'order_deleted', 'dritte', '2026-07-25T10:00:00.000Z');
  assert.deepEqual(told(S, backupId, orderId), ['gone', '2026-07-25T10:00:00.000Z', 'dritte']);
  // A bank line that was discarded is ignored and stays: whoever did that did not take it away.
  logged(db, fx.workspaceId, 'bank_txn', 'line1', 'discard', 'agent', '2026-07-23T11:00:00.000Z');
  past(db, () => db.prepare("DELETE FROM bank_txn WHERE id = 'line1'").run());
  assert.deepEqual(told(S, backupId, 'line1'), ['gone', null, null]);
});

test('every table that keeps an act beside a record is asked, for this company alone, and none is missing', () => {
  const { S, db, fx } = book();
  const put = putter(db);
  // What is gone took no act of another sort with it: a status it had after the backup is not who deleted it.
  past(db, () => put('document', { id: 'weg', workspace_id: fx.workspaceId, type: 'invoice', status: 'draft' }));
  const { backupId } = ok(S('create_backup'));
  past(db, () => {
    put('document_status_history', { id: 'weg-1', workspace_id: fx.workspaceId, document_id: 'weg', at: '2998-01-01T00:00:00.000Z', actor: 'hier' });
    db.prepare("DELETE FROM document WHERE id = 'weg'").run();
  });
  assert.deepEqual(told(S, backupId, 'weg'), ['gone', null, null]);
  db.pragma('ignore_check_constraints = ON');
  const NAMED = { document: { type: 'invoice', status: 'draft' }, item: {}, vendor_bill: {}, bank_txn: {}, purchase_order: {}, payment_batch: {}, project: {} };
  assert.deepEqual(Object.values(ACTS).flat().map(([kept]) => kept).sort(), ['bank_line_decision', 'document_revision', 'document_status_history', 'item_history', 'payment_status_report', 'po_version', 'project_budget_change', 'project_reopen_log', 'vendor_bill_correction']);
  for (const [table, given] of Object.entries(NAMED))
    for (const [kept, record, at, actor] of ACTS[table]) {
      const id = `${table}-${kept}`;
      past(db, () => {
        put(table, { id, workspace_id: fx.workspaceId, ...given });
        put(kept, { id: `${id}-1`, workspace_id: fx.workspaceId, [record]: id, [at]: '2998-01-01T00:00:00.000Z', [actor]: 'davor', seq: 900, superseded_at: '2998-01-01T00:00:00.000Z' });
        put(kept, { id: `${id}-3`, workspace_id: fx.workspaceId, [record]: id, [at]: '2998-01-01T00:00:00.000Z', [actor]: 'hier', seq: 901 });
        put(kept, { id: `${id}-2`, workspace_id: 'ws_other', [record]: id, [at]: '2999-01-01T00:00:00.000Z', [actor]: 'fremd' });
      });
      assert.deepEqual(told(S, backupId, id), ['new', '2998-01-01T00:00:00.000Z', 'hier'], kept);
    }
  // The traces are counted nowhere, so one that names a record has to be asked here.
  const missing = [];
  for (const { name: table } of db.pragma('table_list').filter((t) => t.type === 'table' && toldUnder(t.name) === null)) {
    const columns = db.pragma(`table_info("${table}")`).map((c) => c.name);
    if (!columns.includes('at') || !columns.includes('actor')) continue;
    const names = [...db.pragma(`foreign_key_list("${table}")`).map((f) => f.table), ...columns.filter((c) => c.endsWith('_id')).map((c) => c.slice(0, -3))];
    for (const record of new Set(names)) if (record in NAMED && !ACTS[record].some(([kept]) => kept === table)) missing.push(`${table} -> ${record}`);
  }
  assert.deepEqual(missing, []);
});

test('§H-TENANT: the place of a text part is read from this company\'s lines alone, never from a line of another company', async () => {
  // A part says where it stands by the place of the line it points at. That place was read by the line's id alone, so a
  // part pointing at ANOTHER company's line at the same place read as unchanged. No verb writes such a pointer; the test
  // plants one by hand, the way a damaged file could hold it. Every name and figure is invented.
  const { createWorkspace } = await import('../../dist/core/setup/index.js');
  const { fx, S, db } = book();
  const contact = ok(S('create_contact', { partyRole: 'customer', name: 'Beispiel Bau AG' })).contact.id;
  const doc = ok(S('create_document', { type: 'invoice', contactId: contact, lines: [{ description: 'Beratung', unitPriceMinor: 100000 }, { description: 'Reise', unitPriceMinor: 5000 }] })).document.id;
  const [first] = db.prepare('SELECT * FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position').all(fx.workspaceId, doc);
  db.prepare("INSERT INTO document_part (id, workspace_id, document_id, kind, place, after_line_id, seq, body, created_at) VALUES ('part_hinweis', ?, ?, 'text', 'lines', ?, 0, 'Hinweis', '2026-06-01T00:00:00.000Z')").run(fx.workspaceId, doc, first.id);
  const { backupId } = ok(S('create_backup'));
  assert.equal(ok(S('backup_changes', { backupId })).total, 0, 'nothing happened since');

  const other = createWorkspace(fx.deps, { name: 'Malerei Seeblick GmbH' }).workspaceId;
  const insert = (table, row) => db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map((c) => `@${c}`).join(', ')})`).run(row);
  insert('document', { ...db.prepare('SELECT * FROM document WHERE id = ?').get(doc), id: 'doc_fremd', workspace_id: other, number: null });
  insert('document_line', { ...first, id: 'line_fremd', workspace_id: other, document_id: 'doc_fremd', position: first.position });
  db.prepare("UPDATE document_part SET after_line_id = 'line_fremd' WHERE id = 'part_hinweis'").run();

  const seen = ok(S('backup_changes', { backupId }));
  assert.deepEqual(seen.changes.map((c) => [c.kind, c.id]), [['document', doc]], 'the part no longer stands below a line of this company, so the document changed');
  assert.match(readFileSync(new URL('../../src/core/data/backupChanges.ts', import.meta.url), 'utf8'), /FROM document_line l WHERE l\.id = r\.after_line_id AND l\.workspace_id = r\.workspace_id/);
});

test('§H-TENANT: a part that names another company\'s record tells nothing of that record', async () => {
  // A line whose document is another company's (planted by hand: no verb writes it) is a part without a record here. The
  // foreign document's id and its times were told before, because the record was looked up by its id alone.
  const { createWorkspace } = await import('../../dist/core/setup/index.js');
  const { fx, S, db } = book();
  const contact = ok(S('create_contact', { partyRole: 'customer', name: 'Beispiel Bau AG' })).contact.id;
  const doc = ok(S('create_document', { type: 'invoice', contactId: contact, lines: [{ description: 'Beratung', unitPriceMinor: 100000 }, { description: 'Reise', unitPriceMinor: 5000 }] })).document.id;
  const { backupId } = ok(S('create_backup'));
  const other = createWorkspace(fx.deps, { name: 'Malerei Seeblick GmbH' }).workspaceId;
  const row = { ...db.prepare('SELECT * FROM document WHERE id = ?').get(doc), id: 'doc_fremd', workspace_id: other, number: null, created_at: '2099-01-01T00:00:00.000Z' };
  db.prepare(`INSERT INTO document (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map((c) => `@${c}`).join(', ')})`).run(row);
  const line = db.prepare('SELECT id FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position DESC').get(fx.workspaceId, doc).id;
  db.prepare("UPDATE document_line SET document_id = 'doc_fremd' WHERE id = ?").run(line);
  const seen = ok(S('backup_changes', { backupId }));
  assert.equal(JSON.stringify(seen).includes('doc_fremd'), false, 'the foreign record is not named');
  assert.equal(JSON.stringify(seen).includes('2099-01-01'), false, 'and neither is its time');
  assert.deepEqual(seen.changes.map((c) => [c.kind, c.record, c.id, c.count, c.at]), [['document', null, null, 1, null]], 'the line is counted as one change of a document that is not named');
});

test('§H-TENANT: a payment run is told in the currency of its own company\'s items', async () => {
  const { createWorkspace } = await import('../../dist/core/setup/index.js');
  const fx = fixture();
  const input = await SCENARIOS.create_payment_batch(fx);
  const S = (name, more = {}) => getAction(name).run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...more });
  const { backupId } = ok(S('create_backup', { idempotencyKey: 'fremd' }));
  ok(getAction('create_payment_batch').run(seatFor(fx, 'create_payment_batch'), { workspaceId: fx.workspaceId, ...input }));
  const db = fx.deps.store.db;
  const other = createWorkspace(fx.deps, { name: 'Malerei Seeblick GmbH' }).workspaceId;
  // An item of ANOTHER company on this company's run, planted by hand, in a currency that sorts first.
  const item = { ...db.prepare('SELECT * FROM payment_batch_item WHERE workspace_id = ?').get(fx.workspaceId), id: 'pbi_fremd', workspace_id: other, currency: 'AAA' };
  db.prepare(`INSERT INTO payment_batch_item (${Object.keys(item).join(', ')}) VALUES (${Object.keys(item).map((c) => `@${c}`).join(', ')})`).run(item);
  assert.deepEqual(ok(S('backup_changes', { backupId })).changes.filter((c) => c.record === 'payment_batch').map((c) => c.currency), ['CHF']);
});
