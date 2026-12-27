// @ts-nocheck
/**
 * «Diese Kosten haben keine MWST» (`vat_no_code_state`, gap chk-no-code), on a book invented here. What must hold: nothing is
 * concluded from earlier bookings, a word answers for exactly what it names, income is never answered, nothing is booked,
 * and it comes back in one act.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { world, camt, importLines, must, refused, secondWorkspace, rowCounts } from '../banking/bank-inbox-support.mjs';
import { bookBankLine, importCamt, reopenBankLine } from '../../dist/core/banking/index.js';
import { postEntry, reverseEntry, saveDraft } from '../../dist/core/ledger/index.js';
import { configureVat } from '../../dist/core/vat/index.js';
import { bankPayeeOf, entriesMissingCode, statedPayeeOf } from '../../dist/core/vat/missingCode.js';
import { listVatNoCode, stateVatNoCode } from '../../dist/core/vat/noCode.js';
import { reviewChecks, approveEntries } from '../../dist/core/review/index.js';
import { world as paidWorld } from './paid-world.mjs';
import { handleRest } from '../../dist/api/rest.js';
import { evaluateCheck } from '../../dist/core/checklists/checks.js';
import { getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { fixedClock } from '../../dist/core/clock.js';
import { settingsSet } from '../../dist/core/settings/settings.js';

let n = 0;
const key = (p = 'k') => `${p}-${(n += 1)}`;
const JULY = ['2026-07-01', '2026-07-31'];
const missing = (t, [start, end] = JULY, ctx = t.ctx) => entriesMissingCode(ctx, start, end);
const hand = (t, date, legs) =>
  must(postEntry(t.ctx, { date, description: 'Von Hand', source: 'manual', lines: legs.map(([a, m, code]) => ({ account: t.acc(a), ...(m > 0 ? { debit: m } : { credit: -m }), ...(code ?? {}) })), idempotencyKey: key('p') }), 'post').entryId;
const cost = (t, date, account = '6500') => hand(t, date, [[account, 12340], ['1000', -12340]]);
const say = (t, input, ctx = t.ctx) => stateVatNoCode(ctx, { idempotencyKey: key('s'), ...input });
/** Lines booked from the bank, `name` being what the bank printed. */
const paid = (t, rows) => {
  const { lines } = importLines(t, { statementId: key('st'), from: rows[0].date, to: rows.at(-1).date, entries: rows.map((r, i) => ({ ref: `r${i}`, cd: 'DBIT', amountMinor: 5000, ...r })) });
  return rows.map((r, i) =>
    must(bookBankLine(t.ctx, { bankTxnId: lines[`r${i}`], target: { kind: 'accounts', legs: r.legs?.map(([a, m]) => ({ accountId: t.acc(a), amountMinor: m })) ?? [{ accountId: t.acc(r.account ?? '6000'), amountMinor: 5000 }] }, idempotencyKey: key('b') }), 'book').entryId);
};
const reasons = (t, id) => must(reviewChecks(t.ctx, { period: '2026-07' }), 'checks').entries.find((e) => e.entryId === id).reasons.map((r) => r.check);

test('nothing is concluded from earlier bookings: the sixth rent without a code still asks', () => {
  const t = world();
  for (const m of ['02', '03', '04', '05', '06']) cost(t, `2026-${m}-01`, '6000');
  const july = cost(t, '2026-07-01', '6000');
  assert.deepEqual(missing(t), [july]);
});

test('entry: answers for this booking alone, books nothing, and is taken back in one act', () => {
  const t = world();
  const [a, b] = [cost(t, '2026-07-02'), cost(t, '2026-07-03')];
  assert.ok(reasons(t, a).includes('no_code'));
  const before = rowCounts(t.store, t.workspaceId);
  const { statement } = must(say(t, { entryId: a, reason: 'Privat vermietet' }), 'say');
  assert.deepEqual([statement.scope, statement.entry.entryId, statement.account, 'supplier' in statement, statement.reason, statement.by, statement.stands], ['entry', a, null, false, 'Privat vermietet', t.ctx.actor, true]);
  assert.deepEqual(rowCounts(t.store, t.workspaceId), before);
  assert.deepEqual(missing(t), [b]);
  assert.equal(reasons(t, a).includes('no_code'), false);
  const step = () => evaluateCheck(t.ctx, 'no_missing_tax_codes', { label: '2026-07', periodStart: JULY[0], periodEnd: JULY[1] }, {}).count;
  assert.equal(step(), 1);
  assert.deepEqual(refused(say(t, { entryId: a }), 'already_stated').statementIds, [statement.statementId]);
  const back = must(say(t, { takeBack: statement.statementId }), 'back').statement;
  assert.deepEqual([back.stands, back.takenBack.by], [false, t.ctx.actor]);
  assert.deepEqual([missing(t), step()], [[a, b], 2]);
  refused(say(t, { takeBack: statement.statementId }), 'already_taken_back');
  assert.deepEqual(must(listVatNoCode(t.ctx, {}), 'list').statements, []);
  assert.equal(must(listVatNoCode(t.ctx, { takenBack: true }), 'list').statements.length, 1);
  must(say(t, { entryId: a }), 'again');
  assert.deepEqual(missing(t), [b]);
});

test('supplier: the printed name on this account, earlier and later, no other name, account or direction', () => {
  const t = world();
  const [june, july, other, elsewhere] = paid(t, [
    { date: '2026-06-02', name: 'Verwaltung Birkenhof' },
    { date: '2026-07-02', name: 'VERWALTUNG  Birkenhof' },
    { date: '2026-07-03', name: 'Verwaltung Birkenhof AG' },
    { date: '2026-07-04', name: 'Verwaltung Birkenhof', account: '6500' },
  ]);
  const nameless = cost(t, '2026-07-05', '6000');
  const { statement } = must(say(t, { entryId: june, scope: 'supplier' }), 'say');
  assert.deepEqual([must(listVatNoCode(t.ctx, {}), 'list').statements[0].supplier, statement.account.number], ['Verwaltung Birkenhof', '6000']);
  assert.deepEqual(missing(t, ['2026-06-01', '2026-06-30']), []);
  assert.deepEqual(missing(t), [other, elsewhere, nameless]);
  const [august] = paid(t, [{ date: '2026-08-02', name: 'Verwaltung Birkenhof' }]);
  assert.deepEqual(missing(t, ['2026-08-01', '2026-08-31']), []);
  refused(say(t, { entryId: august, scope: 'supplier' }), 'already_stated');
  // Money back from them on the same account is another question.
  const { lines } = importLines(t, { statementId: key('st'), entries: [{ ref: 'x', cd: 'CRDT', amountMinor: 5000, date: '2026-07-20', name: 'Verwaltung Birkenhof' }] });
  const refund = must(bookBankLine(t.ctx, { bankTxnId: lines.x, target: { kind: 'accounts', legs: [{ accountId: t.acc('6000'), amountMinor: 5000 }] }, idempotencyKey: key('b') }), 'refund').entryId;
  assert.deepEqual(missing(t), [other, elsewhere, nameless, refund]);
  refused(say(t, { entryId: refund, scope: 'supplier' }), 'no_supplier');
  must(say(t, { entryId: refund }), 'this one');
  // The booking it was said on goes away: the word stays, until somebody takes it back.
  const line = t.store.db.prepare('SELECT bank_txn_id AS id FROM bank_line_decision WHERE entry_id = ?').get(june).id;
  must(reopenBankLine(t.ctx, { bankTxnId: line, reason: 'falsch gebucht', idempotencyKey: key('r') }), 'reopen');
  assert.equal(missing(t).includes(july), false);
  // A booking made from the line keeps its name: until its reversal counts, its period reads as before.
  assert.equal(bankPayeeOf(t.ctx, june)?.name, 'Verwaltung Birkenhof');
  must(say(t, { takeBack: statement.statementId }), 'back');
  assert.deepEqual(missing(t), [july, other, elsewhere, nameless]);
  assert.deepEqual(missing(t, ['2026-08-01', '2026-08-31']), [august]);
});

test('supplier: a booking on two cost accounts is answered account by account', () => {
  const t = world();
  const [both] = paid(t, [{ date: '2026-07-02', name: 'Hof Lindenau', legs: [['6000', 3000], ['6500', 2000]] }]);
  assert.deepEqual(refused(say(t, { entryId: both, scope: 'supplier' }), 'account_required').accountIds.length, 2);
  refused(say(t, { entryId: both, scope: 'supplier', accountId: t.acc('6200') }), 'nothing_to_answer');
  must(say(t, { entryId: both, scope: 'supplier', accountId: t.acc('6000') }), 'rent');
  assert.deepEqual(missing(t), [both]);
  must(say(t, { entryId: both, scope: 'supplier', accountId: t.acc('6500') }), 'material');
  assert.deepEqual(missing(t), []);
});

test('income is never answered: a word about the cost beside it leaves the income asking', () => {
  const t = world();
  const sale = hand(t, '2026-07-02', [['1000', 10000], ['3200', -10000]]);
  refused(say(t, { entryId: sale }), 'income_needs_a_code');
  const mixed = hand(t, '2026-07-03', [['1000', 9000], ['6500', 1000], ['3200', -10000]]);
  must(say(t, { entryId: mixed }), 'cost');
  assert.deepEqual(missing(t), [sale, mixed]);
});

test('what does not ask cannot be answered, and wrong input says why', () => {
  const t = world();
  const wage = cost(t, '2026-07-02', '5000');
  refused(say(t, { entryId: wage }), 'nothing_to_answer');
  const gone = cost(t, '2026-07-03');
  must(reverseEntry(t.ctx, { entryId: gone, date: '2026-07-03', idempotencyKey: key('r') }), 'reverse');
  refused(say(t, { entryId: gone }), 'nothing_to_answer');
  // Taken back only in August: the step of July still asks, so July can be answered.
  const later = cost(t, '2026-07-03');
  must(reverseEntry(t.ctx, { entryId: later, date: '2026-08-04', idempotencyKey: key('r') }), 'reverse');
  assert.deepEqual(missing(t), [later]);
  must(say(t, { entryId: later }), 'later');
  const c = cost(t, '2026-07-04');
  refused(say(t, { entryId: c, scope: 'supplier' }), 'no_supplier');
  refused(say(t, { entryId: 'nope' }), 'entry_not_found');
  refused(say(t, { takeBack: 'nope' }), 'statement_not_found');
  for (const bad of [{}, { entryId: c, scope: 'all' }, { entryId: c, accountId: t.acc('6500') }, { entryId: c, takeBack: 'x' }, { entryId: c, reason: 'x'.repeat(201) }, { entryId: 7 }]) refused(say(t, bad), 'invalid_input');
  assert.deepEqual(missing(t), [c]);
});

test('Saldosteuersatz: a cost asks nothing, money on the credit side of a cost account does', () => {
  const t = world();
  must(configureVat(t.ctx, { method: 'saldo', timing: 'soll', registered: true, saldoRates: [{ rateBp: 620 }], idempotencyKey: key('vat') }), 'saldo');
  cost(t, '2026-07-02');
  const back = hand(t, '2026-07-03', [['1000', 5000], ['6500', -5000]]);
  assert.deepEqual(missing(t), [back]);
  must(say(t, { entryId: back }), 'say');
  assert.deepEqual(missing(t), []);
});

test('the key replays the stored answer and refuses another request; rows are never changed or deleted', () => {
  const t = world();
  const [a, b] = [cost(t, '2026-07-02'), cost(t, '2026-07-03')];
  const first = must(say(t, { entryId: a, idempotencyKey: 'same' }), 'first');
  assert.deepEqual(say(t, { entryId: a, idempotencyKey: 'same' }), first);
  refused(say(t, { entryId: b, idempotencyKey: 'same' }), 'idempotency_key_conflict');
  const rows = () => t.store.db.prepare('SELECT COUNT(*) AS n FROM vat_no_code_statement').get().n;
  assert.equal(rows(), 1);
  assert.throws(() => t.store.db.prepare("UPDATE vat_no_code_statement SET reason = 'x'").run(), /append_only/);
  assert.throws(() => t.store.db.prepare('DELETE FROM vat_no_code_statement').run(), /append_only/);
  must(say(t, { takeBack: first.statement.statementId, idempotencyKey: 'back' }), 'back');
  must(say(t, { takeBack: first.statement.statementId, idempotencyKey: 'back' }), 'back again');
  assert.equal(rows(), 2);
});

test('§H-TENANT: another company neither answers, reads nor takes back', () => {
  const t = world();
  const o = secondWorkspace(t);
  const ctx = o.ctx ?? o;
  const mine = cost(t, '2026-07-02');
  refused(say(t, { entryId: mine }, ctx), 'entry_not_found');
  const { statement } = must(say(t, { entryId: mine }), 'say');
  assert.deepEqual(must(listVatNoCode(ctx, { takenBack: true }), 'list').statements, []);
  refused(say(t, { takeBack: statement.statementId }, ctx), 'statement_not_found');
  assert.deepEqual(missing(t), []);
});

test('approving several at once: a booking reversed later answers the same alone and together', () => {
  const t = world();
  const a = cost(t, '2026-07-02');
  must(reverseEntry(t.ctx, { entryId: a, date: '2026-08-04', idempotencyKey: key('r') }), 'reverse');
  const b = cost(t, '2026-09-02');
  const seen = (period, id) => must(reviewChecks(t.ctx, { period }), 'checks').entries.find((e) => e.entryId === id).seen;
  const entries = [{ entryId: a, seen: seen('2026-07', a) }, { entryId: b, seen: seen('2026-09', b) }];
  const done = must(approveEntries(t.ctx, { entries, idempotencyKey: key('ok') }), 'approve');
  assert.deepEqual(done.approved.length, 2, JSON.stringify(done));
});

/** Lines of one statement, unbooked: `[name, date]` each. */
const printed = (t, ...rows) => {
  const { lines } = importLines(t, { statementId: key('st'), from: '2026-07-01', to: '2026-07-31', entries: rows.map(([name, date = '2026-07-02'], i) => ({ ref: `r${i}`, cd: 'DBIT', amountMinor: 5000, date, name })) });
  return rows.map((_, i) => lines[`r${i}`]);
};
const book = (t, bankTxnId) => must(bookBankLine(t.ctx, { bankTxnId, target: { kind: 'accounts', legs: [{ accountId: t.acc('6000'), amountMinor: 5000 }] }, idempotencyKey: key('b') }), 'book').entryId;
const match = (t, bankTxnId, entryId) => must(bookBankLine(t.ctx, { bankTxnId, target: { kind: 'existing_entry', entryId }, idempotencyKey: key('m') }), 'match');
const unmatch = (t, bankTxnId) => must(reopenBankLine(t.ctx, { bankTxnId, reason: 'falsch zugeordnet', idempotencyKey: key('r') }), 'unmatch');
const rent = (t, date) => hand(t, date, [['6000', 5000], ['1020', -5000]]);

test('supplier: the bank names the company itself as payer of a debit, and that is no supplier', () => {
  const t = world();
  const names = [undefined, undefined, 'Hof Lindenau'];
  let xml = camt({ statementId: key('st'), entries: names.map((_, i) => ({ ref: `r${i}`, cd: 'DBIT', amountMinor: 5000, date: `2026-07-0${i + 2}`, name: `@@${i}` })) });
  names.forEach((name, i) => {
    const own = '<Dbtr><Pty><Nm>Muster Eigenfirma GmbH</Nm></Pty></Dbtr>';
    const at = `<Cdtr><Pty><Nm>@@${i}</Nm></Pty></Cdtr>`;
    assert.ok(xml.includes(at));
    xml = xml.replace(at, own + (name === undefined ? '' : `<Cdtr><Pty><Nm>${name}</Nm></Pty></Cdtr>`));
  });
  const { statementId } = must(importCamt(t.ctx, { bankAccountId: t.bankAccountId, xml, idempotencyKey: key('i') }), 'import');
  const lines = t.store.db.prepare('SELECT id, payer_name AS payer FROM bank_txn WHERE statement_id = ? ORDER BY value_date, id').all(statementId);
  assert.deepEqual(lines.map((l) => l.payer), names.map(() => 'Muster Eigenfirma GmbH'));
  const ids = lines.map((l) => book(t, l.id));
  refused(say(t, { entryId: ids[0], scope: 'supplier' }), 'no_supplier');
  assert.deepEqual(ids.map((id) => bankPayeeOf(t.ctx, id)?.name ?? null), [null, null, 'Hof Lindenau']);
  must(say(t, { entryId: ids[2], scope: 'supplier' }), 'say');
  assert.deepEqual(missing(t), ids.slice(0, 2));
});

test('supplier: what a bank prints for nobody is no name, and a sign nobody sees makes no other one', () => {
  const t = world();
  const names = ['NOTPROVIDED', 'Not Provided', '-', '&#8203;', '&#160;', 'Hof &#8203;Lindenau', 'Hof Lindenau'];
  const ids = printed(t, ...names.map((name, i) => [name, `2026-07-0${i + 1}`])).map((line) => book(t, line));
  for (const id of ids.slice(0, 5)) refused(say(t, { entryId: id, scope: 'supplier' }), 'no_supplier');
  must(say(t, { entryId: ids[5], scope: 'supplier' }), 'say');
  assert.deepEqual(missing(t), ids.slice(0, 5));
});

test('supplier: a match that was taken off again names nobody, the next one does', () => {
  const t = world();
  const [usual, wrong, right] = printed(t, ['Verwaltung Birkenhof'], ['Verwaltung Birkenhof', '2026-07-05'], ['Gasthof Krone', '2026-07-05']);
  const booked = book(t, usual);
  must(say(t, { entryId: booked, scope: 'supplier' }), 'say');
  const typed = rent(t, '2026-07-05');
  assert.deepEqual(missing(t), [typed]);
  match(t, wrong, typed);
  assert.deepEqual(missing(t), []);
  unmatch(t, wrong);
  assert.deepEqual(missing(t), [typed]);
  match(t, right, typed);
  assert.deepEqual(missing(t), [typed]);
  must(say(t, { entryId: typed, scope: 'supplier' }), 'Krone');
  assert.equal(must(listVatNoCode(t.ctx, {}), 'list').statements[0].supplier, 'Gasthof Krone');
});

test('supplier: the word keeps the name it was said for when its booking is matched to somebody else', () => {
  const t = world();
  const [later, line, krone] = printed(t, ['Verwaltung Birkenhof', '2026-07-08'], ['Verwaltung Birkenhof'], ['Gasthof Krone']);
  const birkenhof = book(t, later);
  const typed = rent(t, '2026-07-02');
  match(t, line, typed);
  must(say(t, { entryId: typed, scope: 'supplier' }), 'say');
  assert.deepEqual(missing(t), []);
  unmatch(t, line);
  match(t, krone, typed);
  assert.deepEqual(missing(t), [typed]);
  assert.equal(missing(t).includes(birkenhof), false);
  const [listed] = must(listVatNoCode(t.ctx, {}), 'list').statements;
  assert.deepEqual([listed.supplier, listed.stands, listed.entry.reversed], ['Verwaltung Birkenhof', true, false]);
});

test('supplier: two names on one booking, or one line without a name, are no single supplier', () => {
  const t = world();
  const two = hand(t, '2026-07-02', [['6000', 10000], ['1020', -5000], ['1020', -5000]]);
  const half = hand(t, '2026-07-02', [['6500', 10000], ['1020', -5000], ['1020', -5000]]);
  const [a, b, c, nameless] = printed(t, ['Hof Lindenau'], ['Gasthof Krone'], ['Hof Lindenau'], [undefined]);
  match(t, a, two);
  assert.equal(bankPayeeOf(t.ctx, two).name, 'Hof Lindenau');
  match(t, b, two);
  refused(say(t, { entryId: two, scope: 'supplier' }), 'no_supplier');
  match(t, c, half);
  match(t, nameless, half);
  refused(say(t, { entryId: half, scope: 'supplier' }), 'no_supplier');
});

test('supplier: money that came back on the account is not their cost, neither said nor answered', () => {
  const t = world();
  const [a, b] = printed(t, ['Hof Lindenau'], ['Hof Lindenau']);
  const usual = book(t, a);
  const mixed = hand(t, '2026-07-02', [['6500', 6000], ['6000', -1000], ['1020', -5000]]);
  match(t, b, mixed);
  refused(say(t, { entryId: mixed, scope: 'supplier', accountId: t.acc('6000') }), 'not_a_cost');
  assert.deepEqual(asked(t, mixed).costs.map((c) => [c.number, c.always]).sort(), [['6000', false], ['6500', true]]);
  must(say(t, { entryId: mixed, scope: 'supplier', accountId: t.acc('6500') }), 'material');
  must(say(t, { entryId: usual, scope: 'supplier' }), 'rent');
  assert.deepEqual(missing(t), [mixed]);
});

test('a draft is no booking, and a word on a booking that was reversed says so', () => {
  const t = world();
  const { entryId } = must(saveDraft(t.ctx, { date: '2026-07-02', description: 'Entwurf', lines: [{ account: t.acc('6500'), debit: 5000 }, { account: t.acc('1000'), credit: 5000 }], idempotencyKey: key('d') }), 'draft');
  refused(say(t, { entryId }), 'entry_not_found');
  const a = cost(t, '2026-07-03');
  must(say(t, { entryId: a }), 'say');
  must(reverseEntry(t.ctx, { entryId: a, date: '2026-07-04', idempotencyKey: key('r') }), 'reverse');
  assert.equal(must(listVatNoCode(t.ctx, {}), 'list').statements[0].entry.reversed, true);
});

test('the trail: who said it and took it back, and when', () => {
  const w = paidWorld();
  const entryId = w.book('2026-07-02', [['6500', 5000], ['1000', -5000]]);
  const { statement } = must(w.call('vat_no_code_state', { entryId, idempotencyKey: key('s') }), 'say');
  assert.equal(statement.at, w.now);
  const back = must(w.call('vat_no_code_state', { takeBack: statement.statementId, idempotencyKey: key('s') }), 'back').statement;
  assert.equal(back.takenBack.at, w.now);
  assert.deepEqual(
    w.store.db.prepare("SELECT workspace_id AS w, entity_id AS id, action, actor, at FROM audit_log WHERE entity_kind = 'vat_no_code_statement' ORDER BY rowid").all().map((r) => ({ ...r })),
    [['create', statement.at], ['archive', back.takenBack.at]].map(([action, at]) => ({ w: w.workspaceId, id: statement.statementId, action, actor: 'studio', at })),
  );
});

test('the table itself holds one row per key, one withdrawal per word, and a line for every supplier word', () => {
  const t = world();
  const { statement } = must(say(t, { entryId: cost(t, '2026-07-02'), idempotencyKey: 'mine' }), 'say');
  const cols = t.store.db.prepare('PRAGMA table_info(vat_no_code_statement)').all().map((c) => c.name);
  const copy = (over) => t.store.db.prepare(`INSERT INTO vat_no_code_statement (${cols.join(', ')}) SELECT ${cols.map((c) => (c in over ? '?' : c)).join(', ')} FROM vat_no_code_statement WHERE id = ?`).run(...cols.filter((c) => c in over).map((c) => over[c]), statement.statementId);
  assert.throws(() => copy({ id: 'twice' }), /UNIQUE/);
  copy({ id: 'w1', idempotency_key: 'w1', action: 'withdrawn', withdraws: statement.statementId });
  assert.throws(() => copy({ id: 'w2', idempotency_key: 'w2', action: 'withdrawn', withdraws: statement.statementId }), /UNIQUE/);
  assert.throws(() => copy({ id: 's', idempotency_key: 's', scope: 'supplier', account_id: t.acc('6500') }), /CHECK/);
});

test('§H-TENANT: rows of another company that name this booking change nothing here', () => {
  const t = world();
  const o = secondWorkspace(t);
  const [mine] = paid(t, [{ date: '2026-07-02', name: 'Hof Lindenau' }]);
  const said = must(say(t, { entryId: mine, scope: 'supplier', idempotencyKey: 'same' }), 'say').statement;
  const line = bankPayeeOf(t.ctx, mine).bankTxnId;
  assert.equal(statedPayeeOf(t.ctx, line).name, 'Hof Lindenau');
  assert.deepEqual([bankPayeeOf(o.ctx, mine), statedPayeeOf(o.ctx, line)], [null, null]);
  // The same key belongs to each company by itself.
  const theirs = must(postEntry(o.ctx, { date: '2026-07-02', description: 'Von Hand', source: 'manual', lines: [{ account: o.acc('6500'), debit: 100 }, { account: o.acc('1000'), credit: 100 }], idempotencyKey: key('p') }), 'post').entryId;
  must(say(t, { entryId: theirs, idempotencyKey: 'same' }, o.ctx), 'their key');
  must(say(t, { takeBack: said.statementId }), 'back');
  assert.deepEqual(missing(t), [mine]);
  // A foreign word and a foreign reversal that point at this booking, as no door would write them.
  const copy = (table, from, over) => {
    const cols = t.store.db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    t.store.db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) SELECT ${cols.map((c) => (c in over ? '?' : `"${c}"`)).join(', ')} FROM ${table} WHERE id = ?`).run(...cols.filter((c) => c in over).map((c) => over[c]), from);
  };
  const word = t.store.db.prepare('SELECT id FROM vat_no_code_statement WHERE workspace_id = ?').get(o.workspaceId).id;
  copy('vat_no_code_statement', word, { id: 'foreign', idempotency_key: 'foreign', entry_id: mine });
  copy('journal_entry', theirs, { id: 'foreign-entry', reverses_entry_id: mine });
  assert.deepEqual(missing(t), [mine]);
});

test('a proposal is judged before it is filed, and its card names booking, supplier and account', () => {
  const t = world();
  const [booked] = paid(t, [{ date: '2026-07-02', name: 'Hof Lindenau' }]);
  const cash = cost(t, '2026-07-03');
  const deps = (actor) => ({ store: t.store, clock: t.clock, ids: t.ids, actor });
  const ask = (input) => handleRest('vat_no_code_state', { workspaceId: t.workspaceId, idempotencyKey: key('a'), ...input }, deps('agent')).body;
  const queue = () => must(handleRest('list_drafted_actions', { workspaceId: t.workspaceId }, deps('studio')).body, 'queue').actions;
  refused(ask({ entryId: cash, scope: 'supplier' }), 'no_supplier');
  assert.deepEqual(queue(), []);
  ask({ entryId: booked, scope: 'supplier' });
  ask({ entryId: cash });
  const labels = queue().map((a) => a.payloadLabels);
  assert.equal(labels.length, 2);
  assert.match(labels[0].scope, /^Hof Lindenau · 6000 /);
  assert.match(labels[0].entryId, /2026-07-02$/);
  assert.deepEqual([Object.keys(labels[1]), labels[1].entryId.endsWith('2026-07-03')], [['entryId'], true]);
  assert.deepEqual(missing(t), [booked, cash]);
  const { statement } = must(say(t, { entryId: booked, scope: 'supplier' }), 'person');
  // Said by a person meanwhile: the card still names what it is about.
  assert.match(queue()[0].payloadLabels.scope, /^Hof Lindenau · 6000 /);
  ask({ takeBack: statement.statementId });
  assert.match(queue().at(-1).payloadLabels.takeBack, /^Hof Lindenau · 6000 /);
});

test('a proposal for a supplier is not approved for another one: the booking was matched to somebody else since', () => {
  const t = world();
  const [first, second] = printed(t, ['Verwaltung Birkenhof'], ['Gasthof Krone']);
  const typed = rent(t, '2026-07-02');
  match(t, first, typed);
  const deps = (actor) => ({ store: t.store, clock: t.clock, ids: t.ids, actor });
  const rest = (verb, input, actor) => handleRest(verb, { workspaceId: t.workspaceId, ...input }, deps(actor)).body;
  rest('vat_no_code_state', { entryId: typed, scope: 'supplier', idempotencyKey: key('a') }, 'agent');
  const queue = () => must(rest('list_drafted_actions', {}, 'studio'), 'queue').actions;
  const [filed] = queue();
  assert.equal(filed.changedSinceProposal, false);
  unmatch(t, first);
  match(t, second, typed);
  assert.equal(queue()[0].changedSinceProposal, true);
  const answer = rest('approve_drafted_action', { actionId: filed.actionId, idempotencyKey: key('ok') }, 'studio');
  refused(answer, 'vorschlag_stale');
  assert.deepEqual(missing(t), [typed]);
});

test('supplier: a returned movement keeps the original roles, so its creditor, the company itself, is no supplier', () => {
  const t = world();
  const { lines } = importLines(t, { statementId: key('st'), entries: [1, 2].map((i) => ({ ref: `r${i}`, cd: 'DBIT', amountMinor: 5000, date: `2026-07-0${i}`, name: 'Muster Eigenfirma GmbH', reversal: true })) });
  const ids = [book(t, lines.r1), book(t, lines.r2)];
  refused(say(t, { entryId: ids[0], scope: 'supplier' }), 'no_supplier');
  assert.deepEqual(missing(t), ids);
});

test('supplier: a match from before the bank inbox names nobody once it is taken off', () => {
  const t = world();
  const [old, krone] = printed(t, [undefined], ['Gasthof Krone']);
  const typed = rent(t, '2026-07-02');
  match(t, old, typed);
  unmatch(t, old);
  // As the bank inbox took over an older book: matched, of the kind `legacy`.
  const row = t.store.db.prepare('SELECT * FROM bank_line_decision WHERE bank_txn_id = ?').get(old);
  const link = t.store.db.prepare('SELECT * FROM bank_txn_link WHERE id = ?').get(row.link_id);
  const insert = (table, r) => t.store.db.prepare(`INSERT INTO ${table} (${Object.keys(r).join(', ')}) VALUES (${Object.keys(r).map(() => '?').join(', ')})`).run(...Object.values(r));
  insert('bank_txn_link', { ...link, id: 'legacy-link' });
  insert('bank_line_decision', { ...row, link_id: 'legacy-link', target_kind: 'legacy' });
  match(t, krone, typed);
  assert.equal(bankPayeeOf(t.ctx, typed)?.name, 'Gasthof Krone');
});

/** One entry and the answers of July, as the page Prüfung reads them. */
const read = (t, ctx = t.ctx) => must(reviewChecks(ctx, { period: '2026-07' }), 'checks');
const asked = (t, id) => read(t).entries.find((e) => e.entryId === id).codeQuestion;

test('review_checks says what the answer needs: the payee, the accounts that wait, and which of them it can answer for good', () => {
  const t = world();
  const [both] = paid(t, [{ date: '2026-07-02', name: 'Hof Lindenau', legs: [['6000', 3000], ['6500', 2000]] }]);
  const cash = cost(t, '2026-07-03', '6000');
  const income = hand(t, '2026-07-04', [['1000', 5000], ['3000', -5000]]);
  const account = (number) => ({ accountId: t.acc(number), number, name: t.store.db.prepare('SELECT name FROM account WHERE id = ?').get(t.acc(number)).name });
  assert.deepEqual(asked(t, both), { income: false, payee: 'Hof Lindenau', costs: [{ ...account('6000'), always: true }, { ...account('6500'), always: true }] });
  assert.deepEqual(asked(t, cash), { income: false, payee: null, costs: [{ ...account('6000'), always: false }] });
  assert.deepEqual(asked(t, income), { income: true, payee: null, costs: [] });
  must(say(t, { entryId: both, scope: 'supplier', accountId: t.acc('6000') }), 'rent');
  assert.deepEqual(asked(t, both).costs.map((c) => c.number), ['6500'], 'the answered account no longer waits');
  must(say(t, { entryId: both, scope: 'supplier', accountId: t.acc('6500') }), 'material');
  assert.equal(asked(t, both), null);
});

test('review_checks: what is marked «always» is what the engine takes, money back included', () => {
  const t = world();
  const [rent] = paid(t, [{ date: '2026-07-02', name: 'Verwaltung Birkenhof' }]);
  const { lines } = importLines(t, { statementId: key('st'), entries: [{ ref: 'x', cd: 'CRDT', amountMinor: 5000, date: '2026-07-20', name: 'Verwaltung Birkenhof' }] });
  const refund = must(bookBankLine(t.ctx, { bankTxnId: lines.x, target: { kind: 'accounts', legs: [{ accountId: t.acc('6000'), amountMinor: 5000 }] }, idempotencyKey: key('b') }), 'refund').entryId;
  for (const id of [refund, rent, cost(t, '2026-07-05')]) {
    const [c] = asked(t, id).costs;
    assert.equal(stateVatNoCode(t.ctx, { entryId: id, scope: 'supplier', accountId: c.accountId, idempotencyKey: key('s') }).ok, c.always, id);
  }
});

test('review_checks lists the answers that hold in the period, counts each booking once and forgets what was taken back', () => {
  const t = world();
  const [june, first, second] = paid(t, [
    { date: '2026-06-02', name: 'Verwaltung Birkenhof' },
    { date: '2026-07-02', name: 'Verwaltung Birkenhof' },
    { date: '2026-07-09', name: 'Verwaltung Birkenhof' },
  ]);
  const cash = cost(t, '2026-07-03');
  const other = cost(t, '2026-06-03');
  const always = must(say(t, { entryId: june, scope: 'supplier' }), 'always').statement.statementId;
  const one = must(say(t, { entryId: cash }), 'one').statement.statementId;
  must(say(t, { entryId: other }), 'June');
  const answered = () => read(t).answered;
  assert.deepEqual(answered().map((a) => [a.statementId, a.scope, a.supplier, a.account?.number ?? null, a.entryIds, a.totalMinor, a.by]), [
    [one, 'entry', null, null, [cash], 12340, t.ctx.actor],
    [always, 'supplier', 'Verwaltung Birkenhof', '6000', [first, second], 10000, t.ctx.actor],
  ]);
  must(say(t, { takeBack: always }), 'back');
  assert.deepEqual(answered().map((a) => a.statementId), [one]);
});

test('review_checks: another company sees neither question nor answer (§H-TENANT)', () => {
  const t = world();
  const [rent] = paid(t, [{ date: '2026-07-02', name: 'Verwaltung Birkenhof' }]);
  must(say(t, { entryId: rent, scope: 'supplier' }), 'say');
  const other = secondWorkspace(t);
  assert.deepEqual(read(t, other.ctx ?? other).answered, []);
});

test('review_checks: with the check off nothing is asked, and the token of a seen entry does not change with a new answer elsewhere', () => {
  const t = world();
  const [a, b] = [cost(t, '2026-07-02'), cost(t, '2026-07-03')];
  const seen = () => read(t).entries.find((e) => e.entryId === b).seen;
  const before = seen();
  must(say(t, { entryId: a }), 'say');
  assert.equal(seen(), before);
  must(settingsSet(t.ctx, { key: 'review.check_no_code', value: false, idempotencyKey: key('set') }), 'off');
  assert.equal(asked(t, b), null);
  assert.equal(read(t).answered.length, 1);
});

/** What a custom role may do, over the served face: `capabilities` alone. */
function seat(t, capabilities) {
  const deps = { store: t.store, clock: fixedClock('2026-08-01T08:00:00.000Z'), ids: t.ctx.ids, actor: t.ctx.actor };
  const call = (who, verb, input = {}) => getAction(verb).run(who, { workspaceId: t.workspaceId, ...input });
  const role = must(call(deps, 'define_role', { name: 'Prüferin', capabilities, idempotencyKey: key('ro') }), 'role');
  const invited = must(call(deps, 'invite_member', { email: 'rita@muster.example', role: role.roleId, idempotencyKey: key('in') }), 'invite');
  const who = () => { const id = resolveServedActor(t.store, 'rita@muster.example'); return { ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource }; };
  must(call(who(), 'accept_invite', { token: invited.token }), 'accept');
  return (verb, input) => call(who(), verb, input);
}

test('whom the bank paid is bank data: without its right no name, in no question, answer or list', () => {
  const t = world();
  const [open, said] = paid(t, [{ date: '2026-07-02', name: 'Hof Lindenau' }, { date: '2026-07-03', name: 'Verwaltung Birkenhof' }]);
  must(say(t, { entryId: said, scope: 'supplier' }), 'say');
  const without = seat(t, ['read_books', 'review', 'post']);
  const page = must(without('review_checks', { period: '2026-07' }), 'page');
  const { payee, costs } = page.entries.find((e) => e.entryId === open).codeQuestion;
  assert.deepEqual([payee, costs[0].always], [null, false]);
  assert.deepEqual([page.answered[0].supplier, page.answered[0].supplierHidden, page.answered[0].entryIds], [null, true, [said]]);
  const listed = must(without('vat_no_code_list'), 'list').statements[0];
  assert.deepEqual([listed.supplier, listed.supplierHidden], [null, true]);
  assert.equal(JSON.stringify([page.answered, listed]).includes('Birkenhof'), false);
  assert.equal(read(t).answered[0].supplier, 'Verwaltung Birkenhof');
  assert.equal('supplierHidden' in read(t).answered[0], false);
});

test('what the page asks can be answered: a reversal that was taken back later, whenever that was', () => {
  const t = world();
  const back = (id, date) => must(reverseEntry(t.ctx, { entryId: id, date, idempotencyKey: key('v') }), 'reverse').reversalId;
  const twice = cost(t, '2026-07-03');
  back(back(twice, '2026-07-03'), '2026-07-20');
  assert.notEqual(asked(t, twice), null);
  must(say(t, { entryId: twice }), 'answered');
  assert.equal(asked(t, twice), null);
  // Taken back for good in August: July's return lacks it still.
  const thrice = cost(t, '2026-07-04');
  back(back(back(thrice, '2026-07-04'), '2026-07-21'), '2026-08-05');
  assert.deepEqual(missing(t), [thrice]);
  must(say(t, { entryId: thrice }), 'July asks');
  assert.deepEqual(missing(t), []);
  const gone = cost(t, '2026-07-05');
  back(gone, '2026-07-05');
  refused(say(t, { entryId: gone }), 'nothing_to_answer');
});

test('an answer counts what stands on its own account, not the whole booking', () => {
  const t = world();
  const [both] = paid(t, [{ date: '2026-07-02', name: 'Hof Lindenau', legs: [['6000', 3000], ['6500', 2000]] }]);
  must(say(t, { entryId: both, scope: 'supplier', accountId: t.acc('6000') }), 'rent');
  assert.deepEqual(read(t).answered.map((a) => [a.entryIds, a.totalMinor]), [[[both], 3000]]);
});

test('the stored answer names nobody, whoever wrote it and whoever repeats it: directly, from the list of proposals, by a second approval', () => {
  const t = world();
  const [direct, drafted, open] = paid(t, [{ date: '2026-07-02', name: 'Verwaltung Birkenhof' }, { date: '2026-07-03', name: 'Hof Lindenau' }, { date: '2026-07-04', name: 'Garage Talblick' }]);
  const deps = { store: t.store, clock: fixedClock('2026-08-01T08:00:00.000Z'), ids: t.ctx.ids, actor: t.ctx.actor };
  const owner = (verb, input = {}) => getAction(verb).run(deps, { workspaceId: t.workspaceId, ...input });
  const draft = (entryId) => handleRest('vat_no_code_state', { workspaceId: t.workspaceId, entryId, scope: 'supplier', idempotencyKey: key('agent') }, { ...deps, actor: 'agent' }).body.actionId;
  const without = seat(t, ['read_books', 'review', 'post', 'manage_agent_dial']);
  const NAMES = /Birkenhof|Lindenau|Talblick/;
  const unnamed = (r, what) => {
    must(r, what);
    assert.doesNotMatch(JSON.stringify(r), NAMES, what);
  };

  const said = { entryId: direct, scope: 'supplier', idempotencyKey: 'owner-said' };
  const first = must(owner('vat_no_code_state', said), 'owner');
  unnamed(without('vat_no_code_state', said), 'the same request again');
  assert.deepEqual(without('vat_no_code_state', said).statement, first.statement);

  const actionId = draft(drafted);
  must(owner('approve_drafted_action', { actionId, idempotencyKey: 'approve-1' }), 'approve');
  const shown = must(without('list_drafted_actions', { status: 'executed' }), 'proposals').actions.find((a) => a.id === actionId || a.actionId === actionId);
  const { workspaceId: _own, ...payload } = shown.payload;
  unnamed(without('vat_no_code_state', payload), 'the proposal sent again');
  unnamed(without('approve_drafted_action', { actionId, idempotencyKey: 'approve-2' }), 'approved again');

  // The card of what still waits: the account for this seat, the name too for the owner.
  draft(open);
  const card = (r) => must(r, 'pending').actions[0].payloadLabels.scope;
  assert.doesNotMatch(card(without('list_drafted_actions', { status: 'pending' })), NAMES);
  assert.match(card(owner('list_drafted_actions', { status: 'pending' })), /Garage Talblick · 6000/);
  assert.equal(must(owner('vat_no_code_list'), 'list').statements.find((s) => s.entry.entryId === direct).supplier, 'Verwaltung Birkenhof');
});

test('where an entry text is withheld from an agent, so is whom the bank paid: question, answer, list', () => {
  const t = world();
  const [open, said] = paid(t, [{ date: '2026-07-02', name: 'Hof Lindenau' }, { date: '2026-07-03', name: 'Verwaltung Birkenhof' }]);
  must(say(t, { entryId: said, scope: 'supplier' }), 'say');
  const settled = t.store.db.prepare(
    `INSERT INTO settlement_event (id, workspace_id, source_system, source_processor, event_id, kind, day, currency, amount_minor, net_minor, entry_id, created_by, created_at)
     VALUES (?, ?, 'test', 'test', ?, 'payout', '2026-07-02', 'CHF', 5000, 5000, ?, 'user', '2026-07-02T08:00:00.000Z')`,
  );
  for (const id of [open, said]) settled.run(`sev-${id}`, t.workspaceId, id, id);
  const as = (actor, verb, input = {}) => must(handleRest(verb, { workspaceId: t.workspaceId, ...input }, { store: t.store, clock: fixedClock('2026-08-01T08:00:00.000Z'), ids: t.ctx.ids, actor }).body, verb);
  const seen = (actor) => {
    const page = as(actor, 'review_checks', { period: '2026-07' });
    return [page.entries.find((e) => e.entryId === open).codeQuestion.payee, page.answered[0].supplier, as(actor, 'vat_no_code_list').statements[0].supplier];
  };
  assert.deepEqual(seen('agent'), [null, null, null]);
  as('agent', 'vat_no_code_state', { entryId: open, scope: 'supplier', idempotencyKey: key('agent') });
  const card = (actor) => as(actor, 'list_drafted_actions', { status: 'pending' }).actions[0].payloadLabels.scope;
  assert.match(card('agent'), /^6000 /);
  assert.match(card(t.ctx.actor), /^Hof Lindenau · 6000 /);
  assert.deepEqual(seen(t.ctx.actor), ['Hof Lindenau', 'Verwaltung Birkenhof', 'Verwaltung Birkenhof']);
});

test('an answer counts only the lines without a code, also where its account has a line with one', () => {
  const t = world();
  const mixed = must(postEntry(t.ctx, { date: '2026-07-02', description: 'Miete, ein Teil mit Steuer', source: 'manual', lines: [{ account: t.acc('6000'), debit: 3000 }, { account: t.acc('6000'), debit: 2000, taxCode: 'VST-M' }, { account: t.acc('1171'), debit: 162 }, { account: t.acc('1000'), credit: 5162 }], idempotencyKey: key('p') }), 'mixed').entryId;
  must(say(t, { entryId: mixed }), 'say');
  assert.deepEqual(read(t).answered.map((a) => a.totalMinor), [3000]);
});
