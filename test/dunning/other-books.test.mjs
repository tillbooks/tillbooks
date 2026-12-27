/**
 * D344 part 2: a second book in the same file, whose rows point at this book's invoices, runs, letters and records.
 * Nothing this book answers, books, takes back or erases may change through them, and no act here may touch them.
 *
 * Two identical worlds run one script. In one of them, before every act, each row of the tables this piece reads is
 * copied into the second book with other figures but the same references. Every answer has to stay the same.
 * SYNTHETIC BY CONSTRUCTION.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { book, must, FEE } from '../debtors/case-support.mjs';

const LEVELS = [{ daysOverdue: 5, feeMinor: FEE }, { daysOverdue: 10, feeMinor: 3000, showInterest: true }, { daysOverdue: 30, feeMinor: 4000 }];
const WORDS = 'liegt im Spital';
/** Typed here about one customer, and said there about another: an erasure must not take it out of the first one's copies. */
const ELSE = 'Bitte rufen Sie uns an.';

/** What the copy of a row says instead. Every reference (`document_id`, `run_id`, `held_back_id`, `item_id`) stays. */
const LIES = {
  invoice_due_extension: (r) => [{ ...r, seq: r.seq + 1, new_due_date: '2026-08-30', interest_day: 'original_day', reason: ELSE }],
  invoice_held_back: (r) => [
    { ...r, seq: r.seq + 1, amount_minor: 7, state: 'settled', outcome: 'accepted', note: ELSE, recorded_at: '2026-01-01T00:00:00.000Z' },
    { ...r, held_back_id: 'fremd', seq: r.seq + 1, amount_minor: 100000, state: 'open', outcome: null, settle_note: null },
  ],
  dunning_run_edit: (r) => [
    { ...r, seq: r.seq * 10 + 1, kind: 'level', old_value: '1', new_value: '3', reason: ELSE },
    { ...r, seq: r.seq * 10 + 2, kind: 'taken_out', old_value: `{"level":3,"feeMinor":9,"letterText":"${ELSE}"}`, new_value: null },
  ],
  dunning_item: (r) => [
    { ...r, level: 3, sent_at: '2026-06-09T12:00:00.000Z', fee_booked: 1, fee_minor: 9, taken_back_on: null, letter_text: ELSE },
    { ...r, level: 3, sent_at: null, send_error: null, fee_booked: 0, fee_minor: 9, taken_back_on: null, letter_text: ELSE },
    { ...r, level: 2, sent_at: null, send_error: 'dispatching', fee_booked: 0, fee_minor: 9, taken_back_on: '2026-06-09', letter_text: ELSE },
  ],
  dunning_credit: (r) => [r.kind === 'override' ? { ...r, override_mode: 'skip', override_reason: ELSE } : { ...r, asked_minor: 1, credit_minor: 9 }],
  dunning_posting: (r) => [{ ...r, posted_on: '2026-06-01', reason: ELSE }],
  document_revision: (r) => [r],
  payment_allocation: (r) => [r],
  idempotency: (r) => [r],
  agent_action: (r) => [r],
};

function planter(w, other) {
  const db = w.store.db;
  let n = 0;
  const seen = new Set();
  const insert = (table, row) => {
    const names = Object.keys(row);
    try {
      db.prepare(`INSERT OR IGNORE INTO "${table}" (${names.map((c) => `"${c}"`).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...Object.values(row));
    } catch (error) {
      throw new Error(`${table}: ${error.message}`);
    }
  };
  const theirs = (row, id = `fremd_${(n += 1)}`) => ({ ...row, workspace_id: other.workspaceId, ...('id' in row ? { id } : {}) });
  return ({ last = false } = {}) => {
    for (const [table, lies] of Object.entries(LIES)) {
      for (const row of db.prepare(`SELECT * FROM "${table}" WHERE workspace_id = ?`).all(w.workspaceId)) {
        const was = `${table} ${JSON.stringify(row)}`;
        if (seen.has(was)) continue;
        seen.add(was);
        for (const lie of lies(row)) insert(table, theirs(lie));
      }
    }
    // The invoices of this book, reversed in the other one, and at the end the fees still standing (an entry is reversed
    // once in the whole file); and that book's history says what never happened here.
    for (const { entry, date } of db.prepare("SELECT id AS entry, date FROM journal_entry WHERE workspace_id = ? AND status = 'posted'").all(w.workspaceId)) {
      if (seen.has(entry) || (!last && db.prepare('SELECT 1 FROM dunning_run WHERE fee_entry_id = ?').get(entry) !== undefined)) continue;
      seen.add(entry);
      insert('journal_entry', { ...theirs(db.prepare('SELECT * FROM journal_entry WHERE id = ?').get(entry)), date, reverses_entry_id: entry, idempotency_key: `fremd-${n}` });
    }
    const says = (entity_kind, entity_id, actions) => {
      if (seen.has(`${entity_kind} ${entity_id}`)) return;
      seen.add(`${entity_kind} ${entity_id}`);
      const row = db.prepare('SELECT * FROM audit_log WHERE workspace_id = ? LIMIT 1').get(w.workspaceId);
      for (const action of actions) insert('audit_log', { ...theirs(row), entity_kind, entity_id, action });
    };
    for (const { id } of db.prepare('SELECT id FROM dunning_run WHERE workspace_id = ?').all(w.workspaceId)) says('dunning_run', id, ['fee_reverse', 'discard', 'send', 'issue']);
    for (const { id, letter } of db.prepare("SELECT i.id, r.status <> 'proposed' AS letter FROM dunning_item i JOIN dunning_run r ON r.id = i.run_id WHERE i.workspace_id = ?").all(w.workspaceId)) {
      says('dunning_item', id, ['refreeze_without_fee', 'refreeze_without_fee_redated', 'posted', 'posted_despite_changes', 'delivered_after_posting', 'letter_taken_back_more_time']);
      if (letter !== 1 || seen.has(`letter ${id}`)) continue;
      seen.add(`letter ${id}`);
      insert('dunning_posting', { ...theirs({ id }), run_id: db.prepare('SELECT run_id AS run FROM dunning_item WHERE id = ?').get(id).run, item_id: id, posted_on: '2026-06-02', recorded_by: 'studio', recorded_at: '2026-06-02T12:00:00.000Z', reason: ELSE });
    }
    // Every item of this book, paid in the other one; every credit note of this book, booked in the other one too.
    const payment = db.prepare('SELECT * FROM payment WHERE workspace_id = ? LIMIT 1').get(w.workspaceId);
    const allocation = db.prepare('SELECT * FROM payment_allocation WHERE workspace_id = ? LIMIT 1').get(w.workspaceId);
    for (const { id } of db.prepare('SELECT id FROM dunning_item WHERE workspace_id = ?').all(w.workspaceId)) {
      if (payment === undefined || seen.has(id)) continue;
      seen.add(id);
      const paid = { ...theirs(payment), idempotency_key: `fremd-${n}` };
      insert('payment', paid);
      insert('payment_allocation', { ...theirs(allocation), payment_id: paid.id, target_kind: 'dunning_fee', target_id: id });
      const invoiced = theirs({ ...payment, idempotency_key: `fremd-b${n}` });
      insert('payment', invoiced);
      insert('payment_allocation', { ...theirs(allocation), payment_id: invoiced.id, target_kind: 'document', target_id: db.prepare('SELECT document_id AS d FROM dunning_item WHERE id = ?').get(id).d });
    }
    for (const invoice of db.prepare("SELECT * FROM document WHERE workspace_id = ? AND type = 'invoice' AND posted_entry_id IS NOT NULL").all(w.workspaceId)) {
      if (seen.has(invoice.id)) continue;
      seen.add(invoice.id);
      const entry = theirs(db.prepare('SELECT * FROM journal_entry WHERE id = ?').get(invoice.posted_entry_id));
      insert('journal_entry', { ...entry, idempotency_key: `fremd-${n}` });
      insert('document', { ...theirs(invoice), type: 'credit_note', number: `GU-${n}`, credited_document_id: invoice.id, posted_entry_id: entry.id });
    }
  };
}

function script(planted, path = 'sent') {
  const w = book();
  const other = book({ shared: { store: w.store, clock: w.clock, deps: w.deps }, name: 'Zweitbetrieb GmbH' });
  const { db } = w.store;
  const plant = planted ? planter(w, other) : () => {};
  const theirRows = () =>
    w.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
      .filter(({ name }) => w.store.db.prepare(`SELECT 1 FROM pragma_table_info('${name}') WHERE name = 'workspace_id'`).get() !== undefined)
      .map(({ name }) => [name, JSON.stringify(w.store.db.prepare(`SELECT * FROM "${name}" WHERE workspace_id = ?`).all(other.workspaceId))]);
  const log = [];
  const say = (name, answer) => {
    const { hash: _h, ...rest } = answer;
    log.push([name, JSON.parse(JSON.stringify(rest))]);
    return answer;
  };
  let runId;
  const docs = {};
  const people = {};
  const reads = () => {
    say('open items', w.call('list_open_items'));
    say('open items, earlier', w.call('list_open_items', { asOf: '2026-06-10' }));
    say('held back', w.call('list_held_back', { state: 'all' }));
    say('attention', w.call('attention_list'));
    for (const id of Object.values(docs)) say('due days', w.call('list_invoice_due_extensions', { documentId: id }));
    if (runId !== undefined) say('run', w.call('get_dunning_run', { runId }));
    const own = (table) => db.prepare(`SELECT * FROM "${table}" WHERE workspace_id = ? ORDER BY rowid`).all(w.workspaceId).map(({ id: _id, ...row }) => row);
    say('rows', Object.fromEntries(['dunning_run', 'dunning_item', 'dunning_run_edit', 'dunning_credit', 'invoice_due_extension', 'invoice_held_back'].map((t) => [t, own(t)])));
  };
  const act = (verb, input) => {
    plant();
    const before = theirRows();
    const answer = say(verb, w.act(verb, input));
    assert.deepEqual(theirRows().filter(([, rows], i) => rows !== before[i][1]).map(([name]) => name), [], `${verb} wrote into the other book`);
    plant();
    reads();
    return answer;
  };

  w.policy(LEVELS);
  other.policy(LEVELS);
  w.set('dunning.allow_level_skip', true);
  w.set('dunning.held_back', 'leave_out');
  for (const name of ['Nord', 'Ost', 'West', 'Sued']) people[name] = w.customer(name);
  for (const [key, name] of [['nord', 'Nord'], ['nord2', 'Nord'], ['ost', 'Ost'], ['west', 'West'], ['sued', 'Sued']]) docs[key] = w.invoice(people[name]);
  w.pay(people.West, docs.west, 8100, '2026-06-10');

  must(act('extend_invoice_due_date', { documentId: docs.nord2, newDueDate: '2026-06-03', reason: WORDS }));
  must(act('extend_invoice_due_date', { documentId: docs.nord2, newDueDate: '2026-06-04' }));
  // Credited the day before the rest is held back: it takes nothing off the amount accepted later.
  w.at('2026-06-09');
  const { document: credit } = must(w.act('create_credit_note', { fromInvoiceId: docs.ost, mode: 'partial', amountMinor: 5000 }));
  must(w.act('issue_credit_note', { creditNoteId: credit.id }));
  w.at('2026-06-10');
  const { heldBackId } = must(act('record_held_back', { documentId: docs.ost, amountMinor: 108100 - 5405, reasonCode: 'quality', note: WORDS })).heldBack;
  must(act('record_held_back', { heldBackId, followUpOn: '2026-06-10' }));
  ({ runId } = must(act('propose_dunning_run', { netCredits: 'warn', overrideReason: WORDS })));
  must(act('dunning_run_edit', { runId, documentId: docs.nord, feeMinor: 700, reason: WORDS }));
  must(act('dunning_run_edit', { runId, debtorId: people.Nord, letterText: `${WORDS}.` }));
  must(act('dunning_run_exclude', { runId, documentId: docs.west }));
  must(act('dunning_run_exclude', { runId, documentId: docs.sued }));
  must(act('dunning_run_exclude', { runId, documentId: docs.west, putBack: true }));
  must(act('dunning_run_edit', { runId, documentId: docs.west, feeMinor: 0 }));
  must(act('dunning_run_edit', { runId, debtorId: people.West, letterText: ELSE }));
  if (path === 'fees recovered') {
    // A closed month and an invoice paid since the proposal: its line goes, and the fees of the rest are booked later.
    w.pay(people.West, docs.west, 100000, '2026-06-10');
    must(w.act('lock_period', { period: '2026-06', kind: 'hard' }));
    assert.deepEqual(must(act('issue_dunning_run', { runId, confirmed: true })).droppedSettled, [docs.west]);
    must(w.act('unlock_period', { period: '2026-06' }));
    must(act('issue_dunning_run', { runId, confirmed: true }));
    w.ties('2026-06-10');
    return { w, other, log, docs, people, runId, heldBackId };
  }
  if (path === 'fees left off') {
    // A closed month: no fee is booked at the issue, and the letters taken back later leave none to book.
    must(w.act('lock_period', { period: '2026-06', kind: 'hard' }));
    must(act('issue_dunning_run', { runId, confirmed: true }));
    must(w.act('unlock_period', { period: '2026-06' }));
    w.at('2026-06-11');
    for (const key of ['nord', 'west']) must(act('extend_invoice_due_date', { documentId: docs[key], newDueDate: '2026-06-20' }));
    assert.ok(must(act('send_dunning_run', { runId, confirmed: true })).takenBack.length > 0);
    say('recover', w.act('issue_dunning_run', { runId, confirmed: true }));
    reads();
    return { w, other, log, docs, people, runId, heldBackId };
  }
  must(act('issue_dunning_run', { runId, confirmed: true }));
  w.at('2026-06-11');
  // Its fee stands on every letter, so the send can take none back: the answer names what a person does.
  if (path === 'fees reversed') {
    must(act('extend_invoice_due_date', { documentId: docs.nord, newDueDate: '2026-06-20', reason: WORDS }));
    w.deps.emailRelay = { send: () => ({ ok: true, messageId: 'm' }) };
    const [letter] = db.prepare('SELECT debtor_id AS debtor FROM dunning_item WHERE workspace_id = ? AND run_id = ? AND document_id = ?').all(w.workspaceId, runId, docs.west);
    must(act('mark_dunning_letter_posted', { runId, debtorId: letter.debtor, postedOn: '2026-06-11' }));
    must(act('dunning_fee_reverse', { runId, reason: WORDS }));
    must(act('send_dunning_run', { runId, confirmed: true }));
    must(act('propose_dunning_run', {}));
    w.ties('2026-06-11');
    return { w, other, log, docs, people, runId, heldBackId };
  }
  must(act('extend_invoice_due_date', { documentId: docs.nord, newDueDate: '2026-06-20', reason: WORDS }));
  must(act('extend_invoice_due_date', { documentId: docs.west, newDueDate: '2026-06-22' }));
  must(act('settle_held_back', { heldBackId, outcome: 'accepted', note: WORDS }));
  must(act('extend_invoice_due_date', { documentId: docs.west, takeBack: true }));
  w.deps.emailRelay = { send: () => ({ ok: true, messageId: 'm' }) };
  assert.equal(must(act('send_dunning_run', { runId, confirmed: true })).takenBack.length, 1);
  w.at('2026-06-26');
  const next = must(act('propose_dunning_run', {}));
  must(act('dunning_run_edit', { runId: next.runId, documentId: docs.nord, level: 2, reason: WORDS }));
  must(act('issue_dunning_run', { runId: next.runId, confirmed: true }));
  say('next run', w.call('get_dunning_run', { runId: next.runId }));
  for (const key of ['nord', 'nord2']) w.pay(people.Nord, docs[key], 108100, '2026-06-26');
  if (planted) {
    // Their answer about our person carries the words we typed about somebody else.
    const kept = db.prepare('SELECT * FROM idempotency WHERE workspace_id = ? LIMIT 1').get(w.workspaceId);
    const row = { ...kept, workspace_id: other.workspaceId, key: 'fremd', verb: 'dunning_run_edit', result_json: JSON.stringify({ ok: true, debtorId: people.Nord, letterText: ELSE }) };
    db.prepare(`INSERT INTO idempotency (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
  }
  must(act('contacts_anonymise', { contactId: people.Nord, confirmed: true, reason: 'Gesuch' }));
  plant({ last: true });
  reads();
  say('next run', w.call('get_dunning_run', { runId: next.runId }));
  say('kept answers', { rows: w.store.db.prepare('SELECT verb, key, result_json FROM idempotency WHERE workspace_id = ? ORDER BY rowid').all(w.workspaceId) });
  assert.ok(JSON.stringify(log.at(-1)).includes(ELSE), 'the words about another customer stay');
  w.ties('2026-06-26');
  return { w, other, log, docs, people, runId, heldBackId };
}

for (const path of ['sent', 'fees reversed', 'fees left off', 'fees recovered']) test(`rows of another book that point at this one change no answer, no figure and no erasure here: ${path}`, () => {
  const [alone, beside] = [script(false, path), script(true, path)];
  assert.equal(beside.log.length, alone.log.length);
  for (const [i, entry] of alone.log.entries()) assert.equal(JSON.stringify(beside.log[i]), JSON.stringify(entry), `answer ${i}, ${entry[0]}`);
});

test('another book that says a run and an invoice were a person\'s takes no word out of this one at the erasure', () => {
  const kept = (planted) => {
    const w = book();
    const other = book({ shared: { store: w.store, clock: w.clock, deps: w.deps }, name: 'Zweitbetrieb GmbH' });
    const { db } = w.store;
    w.policy(LEVELS);
    const [nord, west] = [w.customer('Nord'), w.customer('West')];
    const doc = w.invoice(west);
    must(w.act('extend_invoice_due_date', { documentId: doc, newDueDate: '2026-06-02', reason: 'Umzug des Betriebs' }));
    const settled = w.invoice(nord, { dueDate: '2026-12-01' });
    w.pay(nord, settled, 108100, '2026-06-10');
    const { heldBackId } = must(w.act('record_held_back', { documentId: doc, amountMinor: 100, reasonCode: 'quality', note: 'Kratzer am Gehäuse' })).heldBack;
    const { runId } = must(w.act('propose_dunning_run', { netCredits: 'warn', overrideReason: 'Gutschrift noch nicht geprüft' }));
    must(w.act('dunning_run_edit', { runId, documentId: doc, feeMinor: 700, reason: 'Kulanz im Juni' }));
    must(w.act('dunning_run_edit', { runId, debtorId: west, letterText: ELSE }));
    if (planted) {
      let n = 0;
      const insert = (table, row) => {
        const full = { id: `fremd_${(n += 1)}`, ...row, workspace_id: other.workspaceId };
        if (table === 'idempotency') delete full.id;
        db.prepare(`INSERT INTO "${table}" (${Object.keys(full).join(', ')}) VALUES (${Object.keys(full).map(() => '?').join(', ')})`).run(...Object.values(full));
        return full.id;
      };
      const copy = (table, where, ...p) => {
        const { id: _id, ...row } = db.prepare(`SELECT * FROM "${table}" WHERE ${where}`).get(...p);
        return row;
      };
      // Their invoice of our person, with our run, our record and our words on it.
      const theirs = insert('document', { ...copy('document', 'id = ?', doc), contact_id: nord, number: 'F-1', posted_entry_id: null });
      insert('dunning_item', { ...copy('dunning_item', 'run_id = ?', runId), debtor_id: nord, document_id: theirs });
      insert('dunning_item', { ...copy('dunning_item', 'run_id = ?', runId), debtor_id: nord, document_id: settled });
      insert('dunning_run_edit', { ...copy('dunning_run_edit', 'run_id = ?', runId), seq: 90, document_id: theirs });
      insert('dunning_credit', { ...copy('dunning_credit', 'run_id = ?', runId), kind: 'left_out', debtor_id: nord, currency: 'CHF', asked_minor: 1, credit_minor: 1, prepaid_minor: 0, document_ids: JSON.stringify([doc, theirs]) });
      insert('invoice_held_back', { ...copy('invoice_held_back', 'held_back_id = ?', heldBackId), seq: 90, document_id: theirs });
      insert('document_revision', { document_id: doc, seq: 90, act: 'edit', state_json: '{}', at: '2099-01-01T00:00:00.000Z', changes_json: JSON.stringify([{ field: 'contactId', before: nord, after: west }]) });
      insert('idempotency', { ...copy('idempotency', "verb LIKE '%dunning_run' LIMIT 1"), key: 'fremd-1', result_json: JSON.stringify({ ok: true, runId, items: [{ documentId: theirs, debtorId: nord }] }) });
      insert('idempotency', { ...copy('idempotency', "verb LIKE '%document' LIMIT 1"), key: 'fremd-2', result_json: JSON.stringify({ ok: true, document: { id: heldBackId, contactId: nord } }) });
    }
    must(w.act('contacts_anonymise', { contactId: nord, confirmed: true, reason: 'Gesuch' }));
    // An agent, who may not read the words of an erased customer.
    const run = must(getAction('get_dunning_run').run({ ...w.deps, actor: 'agent' }, { workspaceId: w.workspaceId, runId }));
    assert.equal(run.netCreditsOverride.reason, 'Gutschrift noch nicht geprüft');
    return JSON.parse(JSON.stringify({
      run: { ...run, hash: undefined },
      kept: db.prepare('SELECT verb, key, result_json FROM idempotency WHERE workspace_id = ? ORDER BY rowid').all(w.workspaceId),
    }));
  };
  const [alone, beside] = [kept(false), kept(true)];
  assert.deepEqual(beside, alone);
  for (const words of ['Umzug des Betriebs', 'Kratzer am Gehäuse', 'Gutschrift noch nicht geprüft', 'Kulanz im Juni', ELSE]) assert.ok(JSON.stringify(alone).includes(words), words);
});

test('the other book sees nothing of this one through its own rows', () => {
  const { other, docs, runId, heldBackId } = script(true);
  assert.deepEqual(must(other.call('list_held_back', { state: 'all' })).heldBack, []);
  for (const documentId of Object.values(docs)) {
    assert.equal(other.call('list_invoice_due_extensions', { documentId }).error, 'not_found');
    assert.equal(other.act('extend_invoice_due_date', { documentId, newDueDate: '2026-07-20' }).error, 'not_found');
    assert.equal(other.act('record_held_back', { documentId, amountMinor: 100, reasonCode: 'quality' }).error, 'not_found');
  }
  assert.equal(other.act('settle_held_back', { heldBackId, outcome: 'paid' }).error, 'not_found');
  assert.equal(other.act('record_held_back', { heldBackId, note: 'x' }).error, 'not_found');
  for (const [verb, input] of [
    ['get_dunning_run', {}], ['dunning_run_edit', { documentId: docs.west, feeMinor: 1 }], ['dunning_run_exclude', { documentId: docs.west }],
    ['issue_dunning_run', { confirmed: true }], ['send_dunning_run', { confirmed: true }], ['dunning_fee_reverse', {}],
  ]) assert.equal(other.act(verb, { runId, ...input }).error, 'not_found', verb);
  const seen = JSON.stringify([other.call('list_open_items'), other.call('attention_list'), other.act('propose_dunning_run')]);
  for (const name of ['Nord', 'Ost', 'West', 'Sued']) assert.ok(!seen.includes(`Beispielkunde ${name}`), name);
});
