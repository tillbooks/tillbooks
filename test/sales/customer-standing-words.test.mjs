// @ts-nocheck
// D343 (C00 §2d, Erasure): the sentence decides, not the row. How a reason is cut into sentences, in which columns they are
// taken out, where they are only said, and what is nobody's sentence. The columns come from the schema. Invented data only.
import assert from 'node:assert/strict';
import test from 'node:test';

import { handleRest } from '../../dist/api/rest.js';
import { eraseStandingText } from '../../dist/core/sales/customerStandingErase.js';
import { sentencesOf, withoutSentences } from '../../dist/core/sales/typedWords.js';
import { COPIES, textColumnsOf } from '../../dist/core/sales/typedWordsColumns.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { world } from './customer-standing-support.mjs';

const S = 'Lebt seither allein mit Kindern';
const GONE = '[anonymisiert]';

test('a reason is cut where a sentence ends, never inside a date, an amount or an abbreviation', () => {
  for (const [text, parts] of [
    ['Zahlt seit Mai nicht mehr. Lebt allein!', ['Zahlt seit Mai nicht mehr. Lebt allein', 'Zahlt seit Mai nicht mehr', 'Lebt allein']],
    ['Zahlt seit 3. Mai 2026.', ['Zahlt seit 3. Mai 2026']],
    ['Schuldet Fr. 500.- seit Mai', ['Schuldet Fr. 500.- seit Mai']],
    ['Hat z. B. am 24.12. nichts bezahlt', ['Hat z. B. am 24.12. nichts bezahlt']],
    ['Haus Nr. 12. Dort wohnt niemand', ['Haus Nr. 12. Dort wohnt niemand', 'Haus Nr. 12', 'Dort wohnt niemand']],
    ['Bei Dr. Muster in Therapie? Ja', ['Bei Dr. Muster in Therapie? Ja', 'Bei Dr. Muster in Therapie']],
    ['- Tante zahlt\n- hat Krebs', ['Tante zahlt\n- hat Krebs', 'Tante zahlt', 'hat Krebs']],
    ['Skonto 8.1 %', ['Skonto 8.1 %']],
    ['«Hat Krebs»; sagt er.', ['Hat Krebs»; sagt er']],
    ['1. zahlt nie', ['zahlt nie']],
    ['Konkurs', []],
    ['', []],
  ]) assert.deepEqual(sentencesOf(text), parts, text);
});

test('a sentence is found in any case and with any space in it, and only as whole words', () => {
  const out = (text) => withoutSentences(text, [S, 'Zahlt nicht'], 'X');
  assert.equal(out(`«LEBT  SEITHER\nallein mit kindern», sagt er`), '«X», sagt er');
  assert.equal(out('Bezahlt nicht, zahlt nichts'), 'Bezahlt nicht, zahlt nichts');
  const typed = 'Sagt "nein"\nund\tlebt allein';
  const key = JSON.stringify(JSON.stringify({ note: `Er:\n${typed}` }));
  assert.equal(withoutSentences(key, [typed], 'X'), JSON.stringify(JSON.stringify({ note: 'Er:\nX' })), 'a call kept as text inside a text');
  assert.equal(withoutSentences('Hat Öl verschüttet', ['hat öl'], 'X'), 'X verschüttet');
});

const FREE_TEXT = /(text|title|description|subject|body|message|memo|label|name|_json|payload|content|summary|error|detail|purpose|context|decision|warning)/;
/** Columns that read like free text and are searched, never written. A new one belongs here or into `COPIES`: decide which. */
// develop stands at 187 tables and 268 columns (8dc1b3c311). J02 US-J02.8 adds one table and two columns on top:
// stock_repeat.name and stock_repeat.description, the name and the booking text of a movement that repeats.
// Q04 (book generation 60) adds one table and two columns: employee_employment_entry.list_json and .changes_json. Both hold
// calendar dates only (employments.ts writes the list through datesOf and refuses a change that is no entered first day).
// The invoices and customers piece adds three tables and six columns on top (190 and 274 on its own base).
// J01 US-J01.16 adds one table and one column: lot.short_name, the short name of a lot (a name, not a remark). The lot's
// receipt remark is swept by its name, and the trail lot_field_change (old_value, new_value) stands in COPIES.
// G01 adds one table and two columns: automation_run.empty_json and cascade_json, the names of places a run found empty and the ids
// of the rules that fired before it. Neither holds what a person typed as a remark.
// A07 adds one table and two columns: vat_return_kept.answer_json and .refusal_message, the return as filed and the words of TILL's refusal.
// It is append-only and shows what was declared (with the note of an entered box, where one was typed), so it is searched and never written.
// G04 item 18 adds one table and six columns: restored_agent_power.was_json, settled_json and refused_json (the value of a setting or the
// ceiling of a rule, and the word of a refusal) and content_by on automation_rule, recurring_schedule and vorlage_schedule (one of four fixed words).
// H01 adds one table and one column: asset_plan.name, what a company means to buy (the name of a thing, not a remark about a customer).
// The year end package adds one table and two columns: opening_draft.lines_json (accounts and amounts) and .description
// (the text of the opening entry). The words of own checklist steps stand in COPIES.
// The papers between two companies of one group and the mailbox add three tables and five columns: ic_outbox.payload_json (the figures and
// line texts of an issued invoice, as the other book receives them), mail_connection.from_name and .username, and mail_connection_change.before_json
// and .after_json (the mailbox before and after, no word about a customer).
const KEPT_COUNT = { tables: 201, columns: 297 };

test('every column that could hold somebody\'s remark is swept or known to be searched only', () => {
  const w = world();
  const all = textColumnsOf(w.ctx);
  for (const [table, columns] of Object.entries(COPIES)) assert.deepEqual(columns.filter((c) => !all.find((t) => t.table === table).swept.includes(c)), [], table);
  const kept = all.flatMap(({ table, kept }) => kept.filter((c) => FREE_TEXT.test(c)).map((c) => `${table}.${c}`));
  assert.deepEqual(
    { tables: new Set(kept.map((c) => c.split('.')[0])).size, columns: kept.length },
    KEPT_COUNT,
    'a new text column: if a person or an agent can type a remark there, add it to COPIES in typedWordsColumns.ts; if not, set the count',
  );
});

/** Tables with one row per company, there from the start: a remark cannot be typed into them. */
const ONE_ROW = ['audit_head'];

/** A row in every table there is, with the sentence in every column of `textColumnsOf`. The checks on writing are off in this book, the refusals of a change are not. */
function everywhere(w, text, customer) {
  const db = w.store.db;
  db.pragma('foreign_keys = OFF');
  db.pragma('ignore_check_constraints = ON');
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%INSERT ON%'").all()) db.exec(`DROP TRIGGER "${name}"`);
  const put = [];
  const remark = `So: ${text}. (${w.workspaceId})`;
  for (const { table, swept, kept } of textColumnsOf(w.ctx)) {
    const says = [...swept, ...kept];
    const row = {};
    for (const c of db.prepare(`PRAGMA table_info("${table}")`).all()) {
      if (['workspace_id', 'from_workspace', 'to_workspace'].includes(c.name)) row[c.name] = w.workspaceId;
      else if (['contact_id', 'counterparty_id', 'debtor_id'].includes(c.name)) row[c.name] = customer;
      else if (says.includes(c.name)) row[c.name] = /json/.test(c.name) ? JSON.stringify({ x: remark }) : remark;
      else if (c.notnull === 1 || c.pk > 0) row[c.name] = /INT|REAL|NUM/i.test(c.type) ? 1000000 * Number(w.workspaceId.replace(/\D/g, '')) + put.length : /BLOB/i.test(c.type) ? Buffer.from('x') : `${table}~${w.workspaceId}`;
    }
    const names = Object.keys(row);
    const insert = db.prepare(`INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`);
    try {
      put.push({ table, swept, kept, row: insert.run(...Object.values(row)).lastInsertRowid });
    } catch (e) {
      // One row per company, and it is there already: the test names these tables.
      if (!String(e.code).startsWith('SQLITE_CONSTRAINT_')) throw e;
      put.push({ table, there: true });
    }
  }
  return put;
}
const cell = (w, table, column, row) => w.store.db.prepare(`SELECT "${column}" AS v FROM "${table}" WHERE rowid = ?`).get(row)?.v ?? '';

test('the sentence stands in every column of every table: it goes, or it stays unchanged and is said', () => {
  const w = world();
  const other = world({ store: w.store, ids: w.ids });
  const gone = w.customer('Zita Baumgartner');
  w.block(gone, 'all', S);
  const put = [everywhere(w, S, gone), everywhere(other, S, 'contact_none')];
  assert.deepEqual(put.map((rows) => rows.filter((t) => t.there).map((t) => t.table)), [ONE_ROW, ONE_ROW]);
  const [mine, theirs] = put.map((rows) => rows.filter((t) => !t.there));
  const before = theirs.map((t) => [...t.swept, ...t.kept].map((c) => cell(w, t.table, c, t.row)));
  const audit = JSON.stringify(w.store.db.prepare('SELECT * FROM audit_log ORDER BY rowid').all());
  const left = w.store.tx(() => eraseStandingText(w.ctx, [gone], GONE))();
  const said = new Map(left.map((l) => [`${l.table}.${l.columns[0]}`, l]));
  let went = 0;
  const ofCompany = new Map(textColumnsOf(w.ctx).map((t) => [t.table, t.ofCompany]));
  for (const { table, swept, kept, row } of mine) {
    for (const c of [...swept, ...kept]) {
      const stands = cell(w, table, c, row).includes('seither');
      // Counted, because taking the words out of an item writes the old ones into its history.
      const { n } = w.store.db.prepare(`SELECT COUNT(*) AS n FROM "${table}" WHERE ${ofCompany.get(table)} AND "${c}" LIKE '%seither allein%'`).get(w.workspaceId);
      assert.equal(said.get(`${table}.${c}`)?.rows ?? 0, n, `${table}.${c}: what stays is what the answer says`);
      // These rows only told whose a record was; they go last.
      if (kept.includes(c) && table !== 'customer_record_was') assert.ok(stands, `${table}.${c} was written`);
      if (!stands) went += 1;
    }
  }
  assert.ok(went > 100, `${went} columns swept`);
  const why = (key) => said.get(key)?.reason;
  assert.deepEqual([why('document.notes'), why('deal_history.to_value'), why('item_history.reason'), why('contact.name'), why('audit_log.action')], ['OR958f', 'not_a_remark', 'append_only_history', 'not_a_remark', 'append_only_history']);
  assert.deepEqual(theirs.map((t) => [...t.swept, ...t.kept].map((c) => cell(w, t.table, c, t.row))), before, 'the other company keeps every word');
  assert.equal(JSON.stringify(w.store.db.prepare('SELECT * FROM audit_log ORDER BY rowid').all()), audit);
});

const erase = (w, contactId) => {
  w.store.db.prepare("UPDATE document SET status = 'cancelled' WHERE contact_id = ? AND status = 'draft'").run(contactId);
  return w.must('contacts_anonymise', { contactId, idempotencyKey: w.key('e') });
};
const activity = (w, contactId, body) => w.must('contacts_log_activity', { contactId, kind: 'note', body, idempotencyKey: w.key('act') });
const bodies = (w, contactId) => w.rows.notes(contactId).map((n) => n.body);

test('an issued line, a name, an account and another customer\'s longer reason are no copy of a sentence', () => {
  const w = world();
  const gone = w.customer('Zita Baumgartner'), stays = w.customer('Restaurant Lindenhof GmbH');
  const lines = ['Miete Mai 2026', 'Gravur auf Wunsch', 'Tisch - seit Mai geliefert'].map((description) => w.line(1000, { description }));
  const documentId = w.must('create_document', w.doc('invoice', stays, { lines })).document.id;
  w.must('issue_invoice', { invoiceId: documentId, idempotencyKey: w.key('issue') });
  w.block(stays, 'orders', 'Zahlt nicht, seit Mai');
  for (const why of ['Zahlt seit 3. Mai 2026.', 'Haftet nicht mehr:\nRestaurant Lindenhof GmbH', 'Zahlt nicht. Verluste aus Forderungen.', 'Umzug im Mai. Auf Wunsch.', 'Schuldet Fr. 500.- seit Mai']) w.block(gone, 'all', why);
  const rows = () => ['document_line', 'account'].map((t) => w.store.db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all());
  const before = rows();
  erase(w, gone);
  assert.deepEqual(rows(), before);
  assert.equal(w.store.db.prepare('SELECT name FROM contact WHERE id = ?').get(stays).name, 'Restaurant Lindenhof GmbH');
  assert.equal(w.store.db.prepare('SELECT block_reason AS r FROM contact_standing WHERE contact_id = ?').get(stays).r, 'Zahlt nicht, seit Mai');
});

test('a short sentence stays in a note about somebody else and goes where nobody can say whose it is; a longer one goes from both', () => {
  const w = world();
  const gone = w.customer('Zita Baumgartner'), stays = w.customer('Restaurant Lindenhof GmbH');
  w.block(gone, 'all', `Hat Krebs. ${S}.`);
  activity(w, stays, 'Hat Krebs, sagt die Bank');
  activity(w, stays, `Wie bei der anderen: ${S}`);
  const task = w.must('tasks_create', { title: 'Hat Krebs, nachfragen', assigneeUserId: 'studio', idempotencyKey: w.key('t') }).task.id;
  erase(w, gone);
  assert.deepEqual(bodies(w, stays).slice(-2), ['Hat Krebs, sagt die Bank', `Wie bei der anderen: ${GONE}`]);
  assert.equal(w.store.db.prepare('SELECT title FROM task WHERE id = ?').get(task).title, `${GONE}, nachfragen`);
});

test('inside a longer reason about somebody else a sentence is theirs too: their words and their notes stay', () => {
  const w = world();
  const gone = w.customer('Zita Baumgartner'), stays = w.customer('Restaurant Lindenhof GmbH');
  w.block(gone, 'all', S);
  w.block(stays, 'all', `${S}, wie wir hören`);
  activity(w, stays, `Nachgefragt: ${S}`);
  erase(w, gone);
  assert.equal(w.store.db.prepare('SELECT block_reason AS r FROM contact_standing WHERE contact_id = ?').get(stays).r, `${S}, wie wir hören`);
  assert.equal(bodies(w, stays).at(-1), `Nachgefragt: ${S}`);
});

test('a waiting Vorschlag that lost a word of what it would write is void; one that lost only the agent\'s note still waits', () => {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps);
  let keys = 0;
  const as = (actor) => (name, input) => handleRest(name, { workspaceId, idempotencyKey: `k${(keys += 1)}`, ...input }, { ...deps, actor }).body;
  const person = as('studio');
  const customer = (name) => person('create_contact', { partyRole: 'customer', name }).contact.id;
  const gone = customer('Zita Baumgartner'), stays = customer('Restaurant Lindenhof GmbH');
  assert.ok(person('contacts_set_standing', { contactId: gone, blockScope: 'all', blockReason: S }).ok);
  const ask = (extra) => {
    const invoiceId = person('create_document', { type: 'invoice', contactId: stays, lines: [{ description: 'Tisch', quantityMilli: 1000, unitPriceMinor: 1000 }] }).document.id;
    const r = as('agent')('issue_invoice', { invoiceId, ...extra });
    assert.equal(r.drafted, true, JSON.stringify(r));
    return r.actionId;
  };
  const noted = ask({ agentReason: `Anders als bei ihr: ${S}` });
  const writes = ask({ overrideCustomer: true, overrideReason: 'Bezahlt immer pünktlich' });
  const db = deps.store.db;
  const payload = JSON.parse(db.prepare('SELECT payload_json AS p FROM agent_action WHERE id = ?').get(writes).p);
  db.prepare('UPDATE agent_action SET payload_json = ? WHERE id = ?').run(JSON.stringify({ ...payload, letter: `Siehe: ${S}` }), writes);
  assert.ok(person('contacts_anonymise', { contactId: gone }).ok);
  const row = (id) => db.prepare('SELECT status, payload_json AS p FROM agent_action WHERE id = ?').get(id);
  assert.deepEqual([row(noted).status, row(writes).status], ['pending', 'stale']);
  assert.doesNotMatch(row(noted).p + row(writes).p, /seither/);
  assert.equal(person('approve_drafted_action', { actionId: writes }).ok, false);
  assert.equal(person('approve_drafted_action', { actionId: noted }).ok, true);
});

test('a stuck run of an automation that lost a word is closed, and a Vorschlag whose act already ran keeps its state', () => {
  const w = world();
  const gone = w.customer('Zita Baumgartner');
  w.block(gone, 'all', S);
  const db = w.store.db;
  const put = (table, row) => {
    db.pragma('foreign_keys = OFF');
    db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
  };
  const at = '2026-07-16T08:00:00.000Z';
  const input = JSON.stringify({ title: `Nachfragen: ${S}` });
  for (const status of ['running', 'ok']) put('automation_run', { id: `run_${status}`, workspace_id: w.workspaceId, rule_id: 'rule', trigger_event: 'x', event_ref: `x:${status}`, status, action_tool: 'tasks_create', action_input: input, actor: 'user_1', started_at: at });
  for (const committed of [null, at]) put('agent_action', { id: `act_${committed}`, workspace_id: w.workspaceId, actor: 'agent', action_tool: 'tasks_create', payload_json: input, status: 'pending', idempotency_key: `a${committed}`, created_at: at, committed_at: committed });
  erase(w, gone);
  const runs = db.prepare('SELECT status, error_code AS e, action_input AS i FROM automation_run ORDER BY id DESC').all();
  assert.deepEqual(runs.map((r) => [r.status, r.e]), [['failed', 'words_erased'], ['ok', null]]);
  assert.doesNotMatch(JSON.stringify(runs), /seither/);
  assert.equal(w.as('user_1')('retry_automation_run', { runId: 'run_running', idempotencyKey: 'again' }).error, 'run_not_stuck');
  assert.deepEqual(db.prepare('SELECT status FROM agent_action ORDER BY committed_at').all().map((r) => r.status), ['stale', 'pending']);
});

test('120 different reasons are no more than SQLite takes', () => {
  const w = world();
  const gone = w.customer('Zita Baumgartner');
  const numbers = ['eins', 'zwei', 'drei', 'vier', 'fünf', 'sechs', 'sieben', 'acht', 'neun', 'zehn', 'elf'];
  const reasons = Array.from({ length: 120 }, (_, i) => `Sonderfall${i} ${numbers[i % 11]} bei der Tante`);
  for (const why of reasons) w.block(gone, 'all', why);
  const task = w.must('tasks_create', { title: `Nachfragen: ${reasons[7]}`, assigneeUserId: 'studio', idempotencyKey: w.key('t') }).task.id;
  erase(w, gone);
  assert.equal(w.store.db.prepare('SELECT title FROM task WHERE id = ?').get(task).title, `Nachfragen: ${GONE}`);
});

test('the answer of the erasure names where the sentence stays, never the words, and the audit chain holds', () => {
  const w = world();
  const gone = w.customer('Zita Baumgartner'), stays = w.customer('Restaurant Lindenhof GmbH');
  w.block(gone, 'all', S);
  w.must('create_document', w.doc('invoice', stays, { notes: `Wie bei ihr: ${S}` }));
  const answer = erase(w, gone);
  assert.deepEqual(answer.typedWordsLeft, [{ table: 'document', columns: ['notes'], rows: 1, reason: 'OR958f' }]);
  assert.doesNotMatch(JSON.stringify(answer), /seither/);
  assert.equal(w.must('get_audit_log', {}).chainVerified, true);
});
