/**
 * D344 part 2 (US-A15.33): the level, the fee or the text of ONE reminder, and one invoice or customer taken out,
 * while the run is a proposal.
 *
 * What must hold: what stands on the edited run is what is frozen, booked, printed, demanded and scanned, to the
 * Rappen; an issued letter is never edited; every change is kept with the old value; without an edit a letter is byte
 * for byte what it was; nothing is posted by an edit.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { getAction } from '../../dist/api/registry.js';
import { book, letterText, must, FEE } from '../debtors/case-support.mjs';

const GROSS = 108100;
const LEVELS = [
  { daysOverdue: 5, feeMinor: FEE },
  { daysOverdue: 15, feeMinor: 3000, minIntervalDays: 10, showInterest: true },
  { daysOverdue: 30, feeMinor: 5000, minIntervalDays: 10, showInterest: true },
];

/** Two customers, the first with two late invoices, and the day's proposal. */
function world({ levels = LEVELS } = {}) {
  const w = book();
  const north = w.customer('Nord');
  const south = w.customer('Sued');
  const a = w.invoice(north);
  const b = w.invoice(north, { netMinor: 50000 });
  const c = w.invoice(south);
  w.policy(levels);
  const run = must(w.act('propose_dunning_run'));
  return { w, north, south, a, b, c, runId: run.runId };
}
const edit = (w, input) => w.act('dunning_run_edit', input);
const issue = (w, runId) => w.act('issue_dunning_run', { runId, confirmed: true });
const itemOf = (run, documentId) => run.items.find((i) => i.documentId === documentId);
const feeEntry = (w, entryId) =>
  w.store.db
    .prepare(
      `SELECT a.number AS account, l.base_debit_minor AS debit, l.base_credit_minor AS credit
         FROM journal_line l JOIN account a ON a.id = l.account_id JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND e.id = ? ORDER BY a.number`,
    )
    .all(w.workspaceId, entryId);

test('a waived and a lowered fee: the letter, the payment part, the entry and the open item agree to the Rappen', () => {
  const { w, north, south, a, b, c, runId } = world();
  const before = w.entries();
  assert.equal(must(edit(w, { runId, documentId: a, feeMinor: 0, reason: 'Kulanz' })).changed, true);
  must(edit(w, { runId, documentId: b, feeMinor: 777 }));
  assert.equal(w.entries(), before, 'an edit posts nothing');
  const issued = must(issue(w, runId));
  assert.deepEqual([a, b, c].map((d) => itemOf(issued, d).demandedFeeMinor), [0, 777, FEE]);

  const lines = feeEntry(w, issued.feeEntryId);
  assert.equal(lines.find((l) => l.account === '1100').debit, 777 + FEE, 'the entry carries exactly the demanded fees');
  assert.equal(lines.reduce((s, l) => s + l.debit - l.credit, 0), 0);
  assert.ok(lines.some((l) => l.account.startsWith('22') && l.credit > 0), 'the VAT of the fee is in it (D69)');
  assert.deepEqual([a, b, c].map((d) => w.item(d).dunningFeeMinor), [0, 777, FEE]);
  const { pdf } = must(w.call('get_dunning_pdf', { runId, debtorId: north }));
  assert.deepEqual(new Map(pdf.qrParts.map((p) => [p.documentId, p.amountMinor])), new Map([[a, GROSS], [b, 54050 + 777]]));
  const letter = letterText(w, runId, north);
  assert.match(letter, /Mahngeb\xfchr: .*7\.77/);
  assert.match(letter, /1'629\.27|1.?629\.27/, 'the total the letter asks for: 1081.00 + 540.50 + 7.77');
  assert.match(letterText(w, runId, south), /Mahngeb\xfchr: .*20\.00/);
  w.ties('2026-06-10');
});

test('a higher fee only when the setting allows it, and then it books', () => {
  const { w, a, runId } = world();
  const refused = edit(w, { runId, documentId: a, feeMinor: FEE + 1 });
  assert.deepEqual([refused.error, refused.levelFeeMinor, refused.setting], ['fee_above_level', FEE, 'dunning.allow_higher_fee']);
  w.set('dunning.allow_higher_fee', true);
  must(edit(w, { runId, documentId: a, feeMinor: 4000 }));
  assert.equal(itemOf(must(issue(w, runId)), a).demandedFeeMinor, 4000);
  w.ties('2026-06-10');
});

test('the level: the next one only, never one already issued; with the setting a first letter may begin higher', () => {
  const { w, a, b, runId, north } = world();
  const refused = edit(w, { runId, documentId: a, level: 2 });
  assert.deepEqual([refused.error, refused.nextLevel, refused.setting], ['level_skip_not_allowed', 1, 'dunning.allow_level_skip']);
  w.set('dunning.allow_level_skip', true);
  const edited = must(edit(w, { runId, documentId: a, level: 2 }));
  assert.deepEqual([itemOf(edited, a).level, itemOf(edited, a).feeMinor], [2, 3000], 'a new level brings its own fee');
  const issued = must(issue(w, runId));
  assert.deepEqual([itemOf(issued, a).level, itemOf(issued, a).demandedFeeMinor, itemOf(issued, a).interestMinor], [2, 3000, null]);
  assert.match(letterText(w, runId, north), /2\. Mahnung/);

  // The other invoice of the customer went out at level 1 and climbs as usual; the skipped level never comes back.
  w.at('2026-06-21');
  const next = must(w.act('propose_dunning_run'));
  assert.equal(itemOf(next, b).level, 2);
  assert.equal(itemOf(next, a), undefined, 'level 3 waits for its days');
  assert.equal(edit(w, { runId: next.runId, documentId: b, level: 1 }).error, 'level_already_issued');
  w.at('2026-07-02');
  const third = must(w.act('propose_dunning_run'));
  assert.equal(itemOf(third, a).level, 3);
  // The first letter this customer had for it was the level 2 one: the interest note counts from its deadline.
  assert.equal(itemOf(third, a).interestFrom, '2026-06-21');
  assert.ok(itemOf(third, a).interestMinor > 0);
});

test('a skipped level still waits the spacing to the letter before it', () => {
  const { w, a, runId } = world({ levels: [LEVELS[0], { ...LEVELS[1], minIntervalDays: 3 }, { ...LEVELS[2], minIntervalDays: 10 }] });
  w.set('dunning.allow_level_skip', true);
  must(issue(w, runId));
  w.at('2026-06-16');
  const run = must(w.act('propose_dunning_run'));
  assert.equal(itemOf(run, a).level, 2);
  const refused = edit(w, { runId: run.runId, documentId: a, level: 3 });
  assert.deepEqual([refused.error, refused.minIntervalDays, refused.previousLetterOn], ['level_too_soon', 10, '2026-06-10']);
});

test('a level another run issued meanwhile drops as stale, an edit does not carry it through', () => {
  const { w, a, runId } = world();
  must(edit(w, { runId, documentId: a, feeMinor: 0 }));
  w.at('2026-06-11');
  const other = must(w.act('propose_dunning_run'));
  must(issue(w, other.runId));
  const refused = issue(w, runId);
  assert.equal(refused.error, 'nothing_to_issue');
  assert.ok(refused.droppedStale.includes(a));
});

test('the edits stand when the open amount shrinks before the issue; a paid invoice still drops', () => {
  const { w, north, a, b, runId } = world();
  must(edit(w, { runId, documentId: a, feeMinor: 500 }));
  must(edit(w, { runId, debtorId: north, letterText: 'Wie besprochen.' }));
  w.pay(north, a, 100000, '2026-06-10');
  w.pay(north, b, 54050, '2026-06-10');
  const issued = must(issue(w, runId));
  assert.deepEqual([itemOf(issued, a).overdueMinor, itemOf(issued, a).demandedFeeMinor], [8100, 500]);
  assert.equal(itemOf(issued, b), undefined);
  assert.match(letterText(w, runId, north), /Wie besprochen\./);
  w.ties('2026-06-10');
});

test('the text: in this customer\'s letter only, wrapped, kept with its old value, and the other letters byte for byte as before', () => {
  const plain = world();
  must(issue(plain.w, plain.runId));
  const untouched = letterText(plain.w, plain.runId, plain.south);

  const { w, north, south, a, b, runId } = world();
  const long = 'Unsere Buchhaltung ist über die Festtage geschlossen, deshalb nehmen wir deinen Anruf erst im neuen Jahr wieder entgegen und danken dir für dein Verständnis.';
  const run = must(edit(w, { runId, debtorId: north, letterText: `${long}\nOffen: €` }));
  assert.equal(run.debtors.find((d) => d.debtorId === north).letterText, `${long}\nOffen: €`);
  assert.equal(run.debtors.find((d) => d.debtorId === south).letterText, null);
  must(edit(w, { runId, debtorId: north, letterText: `${long}\nOffen: € 5` }));
  assert.equal(must(edit(w, { runId, debtorId: north, letterText: `${long}\nOffen: € 5` })).changed, false);
  const rows = w.store.db.prepare("SELECT document_id, old_value, new_value FROM dunning_run_edit WHERE kind = 'text' ORDER BY seq").all();
  assert.equal(rows.length, 4, 'one row per invoice of the letter and change');
  assert.equal(rows[2].old_value, `${long}\nOffen: €`);
  must(issue(w, runId));
  const letter = letterText(w, runId, north);
  assert.match(letter, /\(Unsere Buchhaltung ist \xfcber die Festtage geschlossen/);
  assert.match(letter, /Offen: \x80 5/, 'the euro sign as the byte the font reads');
  assert.ok(letter.indexOf('Unsere Buchhaltung') < letter.indexOf('Rechnung R-'), 'before the invoices');
  assert.equal(letterText(w, runId, south).replace(/R-\d+-\d+/g, ''), untouched.replace(/R-\d+-\d+/g, ''));
  assert.ok([a, b].every((d) => itemOf(must(w.call('get_dunning_run', { runId })), d)));
});

test('a letter with a text and many invoices goes on on a second page, every line inside the sheet', () => {
  const w = book();
  const customer = w.customer('Viel');
  for (let i = 0; i < 24; i += 1) w.invoice(customer, { netMinor: 10000 + i });
  w.policy(LEVELS);
  const run = must(w.act('propose_dunning_run'));
  must(edit(w, { runId: run.runId, debtorId: customer, letterText: 'Zeile eins\nZeile zwei' }));
  must(issue(w, run.runId));
  const { pdf } = must(w.call('get_dunning_pdf', { runId: run.runId, debtorId: customer }));
  assert.equal(pdf.pages, 2 + 24, 'two pages of letter, one per invoice');
  const heights = [...letterText(w, run.runId, customer).matchAll(/ 60 (-?[\d.]+) Td/g)].map((m) => Number(m[1]));
  assert.ok(Math.min(...heights) >= 50, `lowest line at ${Math.min(...heights)}`);
});

test('a text the letter cannot print is refused and names the characters', () => {
  const { w, north, runId } = world();
  const refused = edit(w, { runId, debtorId: north, letterText: 'Grüsse 🙂 Dvořák □' });
  assert.equal(refused.error, 'text_not_printable');
  assert.deepEqual([...refused.characters].sort(), ['ř', '□', '🙂'].sort());
  assert.equal(edit(w, { runId, debtorId: north, letterText: 'x'.repeat(601) }).maxLength, 600);
  assert.equal(edit(w, { runId, debtorId: north, letterText: 'x\n'.repeat(11) + 'x' }).maxLines, 10);
  assert.equal(w.count('dunning_run_edit'), 0);
});

test('taken out: no letter and no fee in this run, back in with what it had, and proposed again on another day', () => {
  const { w, north, south, a, b, c, runId } = world();
  must(edit(w, { runId, documentId: a, feeMinor: 900 }));
  must(edit(w, { runId, debtorId: north, letterText: 'Danke.' }));
  const before = must(w.act('get_dunning_run', { runId }));
  const out = must(w.act('dunning_run_exclude', { runId, debtorId: north, reason: 'in Klärung' }));
  assert.deepEqual(out.items.map((i) => i.documentId), [c]);
  assert.deepEqual(out.takenOut.map((o) => [o.documentId, o.debtorId]).sort(), [[a, north], [b, north]].sort());
  // What each line said stays with it, so the run's own list can still say how late and how much.
  const was = new Map(before.items.map((i) => [i.documentId, i]));
  for (const o of out.takenOut) assert.deepEqual([o.currency, o.overdueMinor, o.daysOverdue, o.dueDate], [was.get(o.documentId).currency, was.get(o.documentId).overdueMinor, was.get(o.documentId).daysOverdue, was.get(o.documentId).dueDate]);
  // Proposing the day again answers the run as it stands.
  assert.deepEqual(must(w.act('propose_dunning_run')).items.map((i) => i.documentId), [c]);

  const back = must(w.act('dunning_run_exclude', { runId, documentId: a, putBack: true }));
  assert.deepEqual([itemOf(back, a).feeMinor, itemOf(back, a).level], [900, 1]);
  assert.equal(back.debtors.find((d) => d.debtorId === north).letterText, 'Danke.');
  assert.deepEqual(back.takenOut.map((o) => o.documentId), [b]);
  assert.equal(w.act('dunning_run_exclude', { runId, documentId: a, putBack: true }).error, 'not_found');

  const issued = must(issue(w, runId));
  assert.equal(issued.items.length, 2);
  assert.equal(feeEntry(w, issued.feeEntryId).find((l) => l.account === '1100').debit, 900 + FEE);
  assert.equal(w.item(b).dunningFeeMinor, 0);
  assert.equal(w.item(b).dunningLevel, 0);
  w.at('2026-06-11');
  assert.deepEqual(must(w.act('propose_dunning_run')).items.map((i) => [i.documentId, i.level, i.feeMinor]), [[b, 1, FEE]], 'from the policy, without the edits');
  void south;
  w.ties('2026-06-11');
});

test('put back after a credit note for a part of it: the line asks what is still open, not the invoice as it was', () => {
  const { w, a, runId } = world();
  must(w.act('dunning_run_exclude', { runId, documentId: a }));
  const made = must(w.act('create_credit_note', { fromInvoiceId: a, mode: 'partial', amountMinor: 30000 }));
  must(w.act('issue_credit_note', { creditNoteId: made.creditNoteId ?? made.document.id }));
  assert.deepEqual([w.item(a).openMinor, w.item(a).creditedOpenMinor], [GROSS, 32430], 'the credit stands beside the open amount');
  must(w.act('dunning_run_exclude', { runId, documentId: a, putBack: true }));
  const kept = w.store.db.prepare('SELECT overdue_minor AS n FROM dunning_item WHERE run_id = ? AND document_id = ?').get(runId, a).n;
  assert.equal(kept, GROSS - 32430, '1081.00 less the credit of 324.30');
});

test('an invoice paid or given more time meanwhile is not put back; a run with everything taken out does not issue', () => {
  const { w, north, south, a, b, c, runId } = world();
  must(w.act('dunning_run_exclude', { runId, debtorId: north }));
  must(w.act('dunning_run_exclude', { runId, debtorId: south }));
  assert.deepEqual([issue(w, runId).error, issue(w, runId).reason], ['nothing_to_issue', 'every_proposed_item_is_taken_out']);
  w.pay(south, c, GROSS, '2026-06-10');
  must(w.act('extend_invoice_due_date', { documentId: a, newDueDate: '2026-06-30' }));
  assert.equal(w.act('dunning_run_exclude', { runId, documentId: c, putBack: true }).error, 'not_to_be_reminded_any_more');
  assert.deepEqual(w.act('dunning_run_exclude', { runId, debtorId: north, putBack: true }).documentIds, [a]);
  must(w.act('dunning_run_exclude', { runId, documentId: b, putBack: true }));
  must(issue(w, runId));
});

test('an issued letter is never edited; a discarded run drops the edits and keeps their record', () => {
  const { w, north, a, runId } = world();
  must(edit(w, { runId, documentId: a, feeMinor: 0 }));
  must(w.act('discard_dunning_run', { runId }));
  assert.equal(w.count('dunning_run_edit', 'run_id = ?', runId), 1);
  const again = must(w.act('propose_dunning_run'));
  assert.equal(itemOf(again, a).feeMinor, FEE);
  must(issue(w, again.runId));
  for (const input of [{ documentId: a, feeMinor: 0 }, { documentId: a, level: 1 }, { debtorId: north, letterText: 'Spät' }]) {
    assert.equal(edit(w, { runId: again.runId, ...input }).error, 'invalid_transition');
  }
  assert.equal(w.act('dunning_run_exclude', { runId: again.runId, documentId: a }).error, 'invalid_transition');
});

test('the inputs that name nothing, or two things, are refused', () => {
  const { w, north, a, runId } = world();
  const bad = (input) => assert.equal(edit(w, { runId, ...input }).error, 'invalid_input', JSON.stringify(input));
  bad({});
  bad({ documentId: a });
  bad({ documentId: a, debtorId: north, feeMinor: 0 });
  bad({ documentId: a, letterText: 'x' });
  bad({ debtorId: north, feeMinor: 0 });
  bad({ documentId: a, level: 4 });
  bad({ documentId: a, feeMinor: -1 });
  bad({ documentId: a, feeMinor: 1.5 });
  assert.equal(edit(w, { runId, documentId: 'doc_missing', feeMinor: 0 }).error, 'not_found');
  assert.equal(w.count('dunning_run_edit'), 0);
});

test('a fee needs the base currency and a level that books one', () => {
  const w = book();
  const customer = w.customer('Ausland');
  const chf = w.invoice(customer);
  w.policy([{ daysOverdue: 5 }, { daysOverdue: 10 }, { daysOverdue: 20 }]);
  const run = must(w.act('propose_dunning_run'));
  assert.equal(edit(w, { runId: run.runId, documentId: chf, feeMinor: 100 }).error, 'needs_fee_income_account');
});

test('a level that stopped booking its fee before the issue demands none', () => {
  const { w, north, a, runId } = world();
  w.policy([{ daysOverdue: 5 }, LEVELS[1], LEVELS[2]]);
  const issued = must(issue(w, runId));
  assert.deepEqual([itemOf(issued, a).demandedFeeMinor, issued.feeEntryId], [0, null]);
  assert.doesNotMatch(letterText(w, runId, north), /Mahngeb\xfchr:/);
});

test('idempotent on rows, append-only, and another workspace sees nothing', () => {
  const { w, a, runId } = world();
  const input = { runId, documentId: a, feeMinor: 0, idempotencyKey: 'once' };
  const first = must(w.call('dunning_run_edit', input));
  must(edit(w, { runId, documentId: a, feeMinor: 100 }));
  assert.deepEqual(w.call('dunning_run_edit', input), first, 'the replay answers, and does not set the fee back');
  assert.equal(itemOf(must(w.call('get_dunning_run', { runId })), a).feeMinor, 100);
  assert.equal(w.count('dunning_run_edit'), 2);
  assert.throws(() => w.store.db.prepare("UPDATE dunning_run_edit SET reason = 'x'").run(), /append-only/);
  assert.throws(() => w.store.db.prepare('DELETE FROM dunning_run_edit').run(), /append-only/);
  const audit = w.store.db.prepare("SELECT action FROM audit_log WHERE workspace_id = ? AND action LIKE 'reminder_fee%' ORDER BY rowid").all(w.workspaceId);
  const { number } = w.store.db.prepare('SELECT number FROM document WHERE id = ?').get(a);
  assert.deepEqual(audit.map((r) => r.action), [`reminder_fee: ${number} ${FEE} to 0`, `reminder_fee: ${number} 0 to 100`], 'by its number, never by an internal id');
  const other = book({ shared: w, name: 'Fremdbuch AG' });
  assert.equal(other.act('dunning_run_edit', { runId, documentId: a, feeMinor: 0 }).error, 'not_found');
  assert.equal(other.act('dunning_run_exclude', { runId, documentId: a }).error, 'not_found');
});

test('an approved issue covers the edited values: a change after the agent asked makes the approval ask again', () => {
  const { w, north, a, runId } = world();
  const agent = { ...w.deps, actor: 'agent' };
  for (const [n, change] of [{ documentId: a, feeMinor: 0 }, { debtorId: north, letterText: 'Neu' }].entries()) {
    const asked = handleRest('issue_dunning_run', { workspaceId: w.workspaceId, runId, confirmed: true, idempotencyKey: `ask-${n}` }, agent).body;
    assert.equal(asked.drafted, true, JSON.stringify(asked));
    must(edit(w, { runId, ...change }));
    const decided = getAction('approve_drafted_action').run(w.deps, { workspaceId: w.workspaceId, actionId: asked.actionId });
    assert.equal(decided.error, 'vorschlag_stale', JSON.stringify(decided));
  }
});
