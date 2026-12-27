/**
 * Independent critic, round 2, on the repair of VAT benchmark error V7 (commits 896e271a4 and 6e3b758b1, story
 * US-A11.38): `src/core/sales/draftAccount.ts`, called by `buildInvoicePosting`.
 *
 * The tests named DEFECT are red on purpose: each states the figure worked out by hand and what the engine answers
 * instead. The tests named CONFIRMED are green and pin what the critic checked by running. PARENT pins a silent move
 * that is the same on the parent 011739a4d and outside what the repair claims.
 *
 * The root of DEFECT 1 to 3: `document_revision.state_json` is a whole state only now and then. Every other revision
 * stores what DIFFERS from the one before it (`{"diff":1,...}`, `documentRevisions.ts` `diffOf`): only the changed
 * lines, or none. `planDraftAccounts` reads each revision as if it held every line, so a revision that does not name
 * a line breaks that line's run.
 *
 * Invented data only: Velowerk Sihl (Saldosteuersatz, Reparatur 5,3 % on 3400 and 3600, Handel 2,1 % on 3200) does
 * not exist. A sale of 3'000.00 net at 8,1 % is 3'243.00 gross:
 *   as Reparatur: 3'243.00 x 5,3 % = 171.879, owed 171.88
 *   as Handel:    3'243.00 x 2,1 % =  68.103, owed  68.10
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { velowerk, H1 } from './velowerk-world.mjs';

const saldo = () => velowerk({}, { reparatur: ['3600'] });
const KEY = 'invoices.draft_account_change';

const tools = (w) => {
  const row = (id) => w.store.db.prepare('SELECT status, number, posted_entry_id AS e FROM document WHERE id = ?').get(id);
  /** The revenue lines of the booked entry as «number amount code», or null while nothing is booked. */
  const booked = (id) => (row(id).e === null ? null : w.journal(row(id).e).filter((l) => l.startsWith('3')));
  const lineIds = (id) => w.store.db.prepare('SELECT id FROM document_line WHERE document_id = ? ORDER BY position').all(id).map((l) => l.id);
  const revisions = (id) => w.store.db.prepare('SELECT act, state_json AS s FROM document_revision WHERE document_id = ? ORDER BY seq').all(id);
  const move = (from, to) => w.do('update_item', { itemId: w.item(from), patch: { revenueAccountId: w.acc(to) } });
  const note = (id, text = 'Danke für den Auftrag') => w.do('update_document', { documentId: id, patch: { notes: text } });
  /** The issue must stop: nothing may be booked in the other Tätigkeit unasked. */
  const mustAsk = (id, meant) => {
    const r = w.try('issue_invoice', { invoiceId: id });
    assert.equal(r.ok, false, `issued without a question, booked ${JSON.stringify(booked(id))}, owed ${r.ok ? w.payable(H1) : '-'} Rappen where the draft meant ${meant}`);
    assert.equal(r.error, 'draft_account_changed');
    assert.equal(row(id).status, 'draft');
    return r;
  };
  return { row, booked, lineIds, revisions, move, note, mustAsk };
};

// --- DEFECTS ------------------------------------------------------------------------------------------

test('DEFECT 1 (high): item moved, a note typed, then the quantity of that line changed (same line id, same item): issued as Handel without a word', () => {
  const w = saldo();
  const t = tools(w);
  const id = w.draft([['3400', 300_000], [null, 50_000]]);
  const [line] = t.lineIds(id);
  t.move('3400', '3200');
  t.note(id);
  w.do('document_edit', { documentId: id, ops: [{ op: 'line_set', lineId: line, fields: { quantityMilli: 2000 } }] });
  assert.equal(t.lineIds(id)[0], line, 'the line kept its id, it is the line of the draft');
  // The item has been on this line since the draft was created, before the move. By hand the draft means Reparatur:
  // 2 x 3'000.00 = 6'000.00 net, 6'486.00 gross, x 5,3 % = 343.758, owed 343.76 (plus the free line on the default
  // 3200: 540.50 x 2,1 % = 11.35). The engine issues the item line on 3200: 6'486.00 x 2,1 % = 136.21.
  // Why: the note's revision is {"diff":1,"document":{...}} and names no line, so the run of the line is taken to
  // start at the quantity edit, after the move.
  t.mustAsk(id, 34_376 + 1_135);
});

test('DEFECT 1b (high): item moved, then only notes are typed until the history stores a whole state again: issued as Handel without a word', () => {
  const w = saldo();
  const t = tools(w);
  const id = w.draft([['3400', 300_000]]);
  t.move('3400', '3200');
  // Nothing of the line is touched. Each note is its own revision (a diff); once the diffs weigh as much as the last
  // whole state, the next revision is a whole one again (observed: the 24th). The walk takes that one as the moment
  // the item was put on the line.
  // The issue comes straight after that whole state (one note more and the walk falls back to «inferred» and asks:
  // whether the move is seen depends on how many notes were typed).
  const whole = () => t.revisions(id).slice(1).at(-1)?.s.startsWith('{"diff":') === false;
  for (let n = 0; n < 60 && !whole(); n += 1) t.note(id, `Notiz ${n}`);
  assert.ok(whole(), 'a whole state was stored again after the create');
  // By hand: the draft means Reparatur, 3'243.00 x 5,3 % = 171.88. The engine books 3200, 68.10.
  t.mustAsk(id, 17_188);
});

test('DEFECT 2 (high): item moved, then update_document sends the lines again without ids and with another quantity: the line gets a new id and is issued as Handel without a word', () => {
  const w = saldo();
  const t = tools(w);
  const id = w.draft([['3400', 300_000]]);
  const [was] = t.lineIds(id);
  t.move('3400', '3200');
  // The whole-document patch every caller without line ids sends (an agent, REST, an import script).
  w.do('update_document', { documentId: id, patch: { lines: [{ description: 'Arbeit', quantityMilli: 2000, unitPriceMinor: 300_000, taxCode: 'UST81', itemId: w.item('3400') }] } });
  assert.notEqual(t.lineIds(id)[0], was, 'the rewrite gave the line a new id');
  // By hand: 6'486.00 gross as Reparatur = 343.76. The engine: 136.21 as Handel. The first repair (896e271a4) asked
  // here (it read the draft's creation day); the second one lost it.
  t.mustAsk(id, 34_376);
});

test('DEFECT 2b (medium): a line removed before the move and brought back by document_undo after it is issued as Handel without a word', () => {
  const w = saldo();
  const t = tools(w);
  const id = w.draft([['3400', 300_000], [null, 50_000]]);
  const [line] = t.lineIds(id);
  w.do('document_edit', { documentId: id, ops: [{ op: 'line_remove', lineId: line }] });
  t.move('3400', '3200');
  const removal = w.do('document_history', { documentId: id }).undoable;
  w.do('document_undo', { documentId: id, revisionId: removal });
  assert.equal(t.lineIds(id)[0], line, 'the undo brought the same line back');
  // The undo puts back what was written before the move: 3'243.00 x 5,3 % = 171.88 (+ 11.35 for the free line).
  t.mustAsk(id, 17_188 + 1_135);
});

test('DEFECT 3 (medium): setting keep, one note typed after the move: the account is on record, yet the issue calls it inferred and stops', () => {
  const w = saldo();
  const t = tools(w);
  w.do('settings_set', { key: KEY, value: 'keep' });
  const id = w.draft([['3400', 300_000]]);
  t.move('3400', '3200');
  t.note(id);
  const r = w.try('issue_invoice', { invoiceId: id });
  // US-A11.38: «inferred» is «a draft that was saved again with no revision on record (from before revisions were
  // kept)», and `keep` «asks only where it is inferred». This draft has its create revision with the line and the
  // item on it. Expected: issued on 3400, 171.88, no question (so an unattended issue under `keep` goes through).
  assert.equal(r.ok, true, `refused ${r.error} with ${JSON.stringify(r.lines)}`);
  assert.deepEqual(t.booked(id), ['3400 -300000 UST81']);
  assert.equal(w.payable(H1), 17_188);
});

test('DEFECT 3b (medium): an item put on the draft after it moved, then a note: the issue asks about a line written after the move and names an account it never had', () => {
  const w = saldo();
  const t = tools(w);
  const id = w.draft([[null, 50_000]]);
  const item = w.item('3400');
  t.move('3400', '3200');
  w.do('document_edit', { documentId: id, ops: [{ op: 'line_add', line: { description: 'Velo', quantityMilli: 1000, unitPriceMinor: 300_000, taxCode: 'UST81', itemId: item } }] });
  t.note(id);
  const r = w.try('issue_invoice', { invoiceId: id });
  // US-A11.38: «A line written after the item moved has nothing to ask.» Without the note this draft is issued at
  // once (the author's changed test in critic-draft-account.test.mjs). By hand: both lines Handel,
  // (500.00 + 3'000.00) x 1,081 = 3'783.50, x 2,1 % = 79.45.
  assert.equal(r.ok, true, `refused ${r.error} with ${JSON.stringify(r.lines)}`);
  assert.deepEqual(t.booked(id), ['3200 -50000 UST81', '3200 -300000 UST81']);
  assert.equal(w.payable(H1), 7_945);
});

// --- CONFIRMED ----------------------------------------------------------------------------------------

test('CONFIRMED: the quantity of the line changed straight after the move (no revision in between) still asks, on record', () => {
  const w = saldo();
  const t = tools(w);
  const id = w.draft([['3400', 300_000]]);
  const [line] = t.lineIds(id);
  t.move('3400', '3200');
  w.do('document_edit', { documentId: id, ops: [{ op: 'line_set', lineId: line, fields: { quantityMilli: 2000 } }] });
  const r = t.mustAsk(id, 34_376);
  assert.deepEqual(r.lines, [{ position: 1, draftAccount: '3400', itemAccount: '3200', draftActivity: 'Reparatur', itemActivity: 'Handel' }]);
});

test('CONFIRMED: no revision is written before the first change, and a draft nobody changed asks on record', () => {
  const w = saldo();
  const t = tools(w);
  const id = w.draft([['3400', 300_000]]);
  t.move('3400', '3200');
  assert.deepEqual(t.revisions(id), []);
  assert.equal(t.mustAsk(id, 17_188).lines[0].inferred, undefined);
  t.note(id);
  assert.deepEqual(t.revisions(id).map((r) => [r.act, r.s.startsWith('{"diff":')]), [['create', false], ['update', true]]);
});

test('CONFIRMED: a revision that cannot be read never throws and never lets the issue through: it asks', () => {
  // Changed by the author of the rebuilt V7, 26.12.2026 (paper «V7 again», the account stands on the line): no revision
  // is read any more, so nothing is inferred.
  const w = saldo();
  const t = tools(w);
  const id = w.draft([['3400', 300_000]]);
  t.move('3400', '3200');
  t.note(id);
  for (const broken of ['{"lines":7', '{"lines":7}', 'null', '[]', '{"lines":[null,{"id":3}]}']) {
    w.store.db.prepare('UPDATE document_revision SET state_json = ? WHERE document_id = ?').run(broken, id);
    assert.equal(t.mustAsk(id, 17_188).lines[0].inferred, undefined, broken);
  }
});

test('CONFIRMED (changed, see inside): the item moved BEFORE the draft, at the same clock reading as its creation: nothing to ask', () => {
  const w = saldo();
  const t = tools(w);
  w.item('3400');
  t.move('3400', '3200');
  // The world ticks one second per call: take it back so the draft is created at the instant of the move.
  w.now = new Date(Date.parse(w.now) - 1000).toISOString();
  const id = w.draft([['3400', 300_000]]);
  // The draft was written when the item was already Handel; `at >= moment` reads the tie as a move after it. In
  // production this needs both acts in one millisecond. Not marked inferred.
  // Changed by the author of the rebuilt V7, 26.12.2026 (paper «V7 again», the account stands on the line): no clock is
  // compared, so the question too many is gone.
  w.do('issue_invoice', { invoiceId: id });
  assert.deepEqual(t.booked(id), ['3200 -300000 UST81']);
});

test('PARENT (repaired since, see inside): the default revenue account is changed after the draft: an item without its own account asks', () => {
  const w = saldo();
  const t = tools(w);
  const item = w.do('create_item', { name: 'Schlauch ohne Konto', defaultUnitPriceMinor: 100000, defaultTaxCode: 'UST81' }).item.id;
  const id = w.do('create_document', { type: 'invoice', contactId: w.customer, supplyDate: '2026-05-17', lines: [{ description: 'Schlauch', quantityMilli: 1000, unitPriceMinor: 300_000, taxCode: 'UST81', itemId: item }] }).document.id;
  w.do('settings_set', { key: 'invoices.default_revenue_account', value: '3400' });
  // Changed by the author of the rebuilt V7, 26.12.2026 (paper «V7 again», the account stands on the line): the stamp
  // holds the default of its day, so the change is asked about (`invoices.draft_account_default_change` = ask).
  // Written while the default was 3200 (Handel, 68.10); issued without a word it was 171.88.
  t.mustAsk(id, 6_810);
  w.do('issue_invoice', { invoiceId: id, draftAccount: 'keep' });
  assert.deepEqual(t.booked(id), ['3200 -300000 UST81']);
  assert.equal(w.payable(H1), 6_810);
});
