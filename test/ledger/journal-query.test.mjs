// @ts-check
/**
 * A02 §4c: search, the heads' filters, an order, pages and folds on the journal, and the facts every row carries.
 *
 * What is held here: a caller who asks for none of it gets the list as it stood; a count, a sum and a value list speak
 * for EVERY matching entry and never for a page; and nothing of another workspace is reached. The expected figures are
 * computed from `journal_line` by SQL of this file's own, never by the code under test. Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { deleteDraft, getEntry, journalSummary, listJournal, postEntry, reverseEntry, saveDraft } from '../../dist/core/ledger/index.js';
import { compileHeaderQuery } from '../../dist/core/query/headerQuery.js';
import { commentEntry, withdrawNote } from '../../dist/core/review/index.js';
import { mergeContacts } from '../../dist/core/sales/contactMerge.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { bookBankLine } from '../../dist/core/banking/index.js';
import { createContact } from '../../dist/core/sales/contact.js';
import { PAYMENT_INTENTS, recordPayment } from '../../dist/core/payments/index.js';
import { importLines, postedBill, world as bankWorld } from '../banking/bank-inbox-support.mjs';
import { setup } from './support.mjs';

/** @param {any} r @returns {any} */
const must = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};

/** 60 bookings over two months on four accounts, one pair reversed, one draft, one foreign, VAT legs on some. */
function world() {
  const w = setup();
  const { store, ctx, workspaceId, accounts } = w;
  const add = store.db.prepare('INSERT INTO account (id, workspace_id, number, name, type) VALUES (?, ?, ?, ?, ?)');
  add.run('acc_vst', workspaceId, '1171', 'Vorsteuer', 'asset');
  add.run('acc_kred', workspaceId, '2000', 'Kreditoren', 'liability');
  /** @param {string} date @param {string} text @param {[string, number][]} debit @param {[string, number][]} credit */
  const post = (date, text, debit, credit, extra = {}) =>
    must(
      postEntry(ctx, {
        date,
        description: text,
        source: 'manual',
        idempotencyKey: `${date}-${text}`,
        lines: [...debit.map(([account, amount]) => ({ account, debit: amount })), ...credit.map(([account, amount]) => ({ account, credit: amount }))],
        ...extra,
      }),
    ).entryId;
  const ids = /** @type {any} */ ({});
  for (let i = 0; i < 40; i += 1) post(`2026-0${1 + (i % 2)}-${String(1 + (i % 28)).padStart(2, '0')}`, `Papier ${i}`, [[accounts['6500'], 1000 + i * 137]], [[accounts['1020'], 1000 + i * 137]]);
  for (let i = 0; i < 12; i += 1) post(`2026-02-${String(1 + i).padStart(2, '0')}`, `Tagesverkauf ${i}`, [[accounts['1000'], 5000 + i]], [[accounts['3000'], 5000 + i]]);
  ids.vat = post('2026-02-14', 'Regal, Lieferant Muster', [[accounts['6500'], 10000], ['acc_vst', 810]], [['acc_kred', 10810]]);
  ids.split = post('2026-02-15', 'Aufteilung', [[accounts['6500'], 300], [accounts['1000'], 900]], [[accounts['1020'], 1200]]);
  ids.wrong = post('2026-01-31', 'Falsch gebucht', [[accounts['6500'], 4270]], [[accounts['1000'], 4270]]);
  ids.storno = must(reverseEntry(ctx, { entryId: ids.wrong, date: '2026-02-02', idempotencyKey: 'rev' })).reversalId;
  ids.draft = must(saveDraft(ctx, { date: '2026-02-20', description: 'Entwurf Papier', idempotencyKey: 'd', lines: [{ account: accounts['6500'], debit: 777 }, { account: accounts['1020'], credit: 777 }] })).entryId;
  return { ...w, ids, post };
}

/** @param {any[]} list */
const idsOf = (list) => list.map((e) => e.id);

test('asked for nothing new, list_journal answers the entries it always did, in the order it always did', () => {
  const { ctx, store, workspaceId } = world();
  const answer = must(listJournal(ctx, {}));
  assert.deepEqual(Object.keys(answer).sort(), ['entries', 'ok'], 'no count, no cursor, nothing to page by');
  const rows = /** @type {any[]} */ (store.db.prepare('SELECT id FROM journal_entry WHERE workspace_id = ? ORDER BY date DESC, created_at DESC, id DESC').all(workspaceId));
  assert.deepEqual(idsOf(answer.entries), idsOf(rows));
});

test('a plain list names its accounts and carries no other fact; whoever asks, or takes a page, gets the same facts on the rows they get', () => {
  const { ctx, ids } = world();
  const FACTS = ['kind', 'sourceLink', 'partner', 'receipt', 'noteCount', 'reversedBy', 'reverses'];
  const plain = must(listJournal(ctx, {})).entries;
  for (const entry of plain) for (const f of FACTS) assert.equal(f in entry, false, `${f} on a plain row`);
  const asked = must(listJournal(ctx, { facts: true })).entries;
  for (const entry of asked) for (const f of FACTS) assert.equal(f in entry, true, `${f} on an asked row`);
  const bare = asked.map((/** @type {any} */ e) => Object.fromEntries(Object.entries(e).filter(([k]) => !FACTS.includes(k))));
  // One rule for an entry's account, asked for the facts or not: the split booking, the MWST leg and all.
  assert.deepEqual(bare, plain, 'and nothing else differs, the accounts of the sides included');
  const vat = plain.find((/** @type {any} */ e) => e.id === ids.vat);
  assert.deepEqual([vat.debitAccount.number, vat.debitAccount.more, vat.creditAccount.number], ['6500', 0, '2000'], 'a MWST leg is no further account');
  // Page by page, and through a sort that asks for the list's own order: the very same rows with the very same facts.
  const paged = [];
  let cursor;
  do {
    const page = must(listJournal(ctx, { limit: 7, ...(cursor === undefined ? {} : { cursor }) }));
    assert.equal(page.count, asked.length);
    paged.push(...page.entries);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  assert.deepEqual(paged, asked);
  assert.deepEqual(must(listJournal(ctx, { sort: { by: 'date', dir: 'desc' } })).entries, asked);
  assert.equal(listJournal(ctx, /** @type {any} */ ({ facts: 'yes' })).ok, false);
});

test('each side names its main account; a MWST leg is not a further account, a real second one is', () => {
  const { ctx, ids } = world();
  const by = new Map(must(listJournal(ctx, { facts: true })).entries.map((/** @type {any} */ e) => [e.id, e]));
  const vat = by.get(ids.vat);
  assert.deepEqual([vat.debitAccount.number, vat.debitAccount.more, vat.creditAccount.number], ['6500', 0, '2000']);
  const split = by.get(ids.split);
  assert.deepEqual([split.debitAccount.number, split.debitAccount.more, split.creditAccount.more], ['1000', 1, 0], 'the larger leg leads');
});

test('a reversal marks both halves over a month end, and a reversed reversal lets the first entry stand again', () => {
  const { ctx, ids } = world();
  /** @param {string} id @param {object} [f] */
  const row = (id, f = {}) => must(listJournal(ctx, { facts: true, ...f })).entries.find((/** @type {any} */ e) => e.id === id);
  assert.equal(row(ids.wrong, { to: '2026-01-31' }).reversedBy.entryId, ids.storno, 'the storno is in February, the mark in January');
  assert.equal(row(ids.wrong).reversedBy.date, '2026-02-02');
  assert.deepEqual([row(ids.storno).reverses.entryId, row(ids.storno).reversedBy], [ids.wrong, null]);
  const hidden = () => idsOf(must(listJournal(ctx, { hideReversed: true })).entries);
  assert.ok(!hidden().includes(ids.wrong) && !hidden().includes(ids.storno));
  const again = must(reverseEntry(ctx, { entryId: ids.storno, date: '2026-02-03', idempotencyKey: 'rev2' })).reversalId;
  assert.equal(row(ids.wrong).reversedBy, null);
  assert.equal(row(ids.storno).reversedBy.entryId, again);
  assert.ok(hidden().includes(ids.wrong), 'what stands on the accounts stays in the list');
  assert.ok(!hidden().includes(again) && !hidden().includes(ids.storno));
});

test('pages walk every match once, in the order of the whole list, and a booking in between repeats and drops nothing', () => {
  const { ctx, post, accounts } = world();
  for (const filter of [{}, { sort: { by: 'amount', dir: 'desc' } }, { q: 'papier' }, { columns: { debit: '6500' }, sort: { by: 'text' } }]) {
    const whole = idsOf(must(listJournal(ctx, /** @type {any} */ (filter))).entries);
    const seen = [];
    let cursor;
    do {
      const page = must(listJournal(ctx, /** @type {any} */ ({ ...filter, limit: 7, ...(cursor === undefined ? {} : { cursor }) })));
      assert.equal(page.count, whole.length, 'the count is of the whole answer');
      seen.push(...idsOf(page.entries));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    assert.deepEqual(seen, whole, JSON.stringify(filter));
  }
  const before = idsOf(must(listJournal(ctx, { facts: true })).entries);
  const first = must(listJournal(ctx, { limit: 10 }));
  post('2026-02-28', 'Dazwischen', [[accounts['6500'], 1]], [[accounts['1000'], 1]]);
  const second = must(listJournal(ctx, { limit: 10, cursor: first.nextCursor }));
  assert.deepEqual([...idsOf(first.entries), ...idsOf(second.entries)], before.slice(0, 20));
});

test('a head filters by side, amount, kind, date and receipt with the signs of the Studio', () => {
  const { ctx, ids, store } = world();
  /** @param {object} columns */
  const n = (columns) => must(listJournal(ctx, { columns })).entries;
  /** @param {string} where */
  const sql = (where) => idsOf(/** @type {any[]} */ (store.db.prepare(`SELECT DISTINCT e.id FROM journal_entry e JOIN journal_line l ON l.entry_id = e.id JOIN account a ON a.id = l.account_id WHERE ${where}`).all())).sort();
  assert.deepEqual(idsOf(n({ debit: '1000' })).sort(), sql("a.number = '1000' AND l.debit_minor > 0"));
  assert.deepEqual(idsOf(n({ credit: '1000' })).sort(), sql("a.number = '1000' AND l.credit_minor > 0"));
  assert.ok(idsOf(n({ debit: '6500' })).includes(ids.split), 'any leg of the side counts, not only the main one');
  assert.ok(!idsOf(n({ debit: '!6500' })).includes(ids.split), 'and `!` asks that none is');
  assert.deepEqual(idsOf(n({ debit: '1171' })), [ids.vat], 'a MWST leg can be asked for');
  assert.ok(n({ amount: '>50' }).every((/** @type {any} */ e) => e.total > 5000));
  assert.deepEqual(idsOf(n({ amount: '108.10' })), [ids.vat]);
  assert.deepEqual(idsOf(n({ text: 'kind:reversal' })), [ids.storno]);
  assert.deepEqual(idsOf(n({ text: 'kind:reversal, Regal' })).sort(), [ids.storno, ids.vat].sort(), 'a kind and a word are either-or');
  assert.deepEqual(n({ text: '!Papier', debit: '6500', credit: '1020' }).map((/** @type {any} */ e) => e.id), [ids.split]);
  assert.equal(n({ date: '14.02.' }).length, sql("e.date = '2026-02-14'").length, 'a day without its year is this year');
  const seven = n({ number: '7' });
  assert.deepEqual(seven.map((/** @type {any} */ e) => e.number), ['7'], 'a number is the number, not every one that holds a 7');
  assert.equal(n({ number: '10-12' }).length, 3);
  const unread = must(listJournal(ctx, { columns: { amount: 'viel, >50' } }));
  assert.deepEqual(unread.ignoredTerms, { amount: ['viel'] }, 'a term that says nothing for its column is named, not swallowed');
});

test('the search wants every word: text, account, amount, number or date', () => {
  const { ctx, ids } = world();
  /** @param {string} q */
  const found = (q) => idsOf(must(listJournal(ctx, { q })).entries);
  assert.deepEqual(found('regal muster'), [ids.vat]);
  assert.deepEqual(found('regal 108.10 kreditoren 14.02.2026'), [ids.vat]);
  assert.deepEqual(found('regal kasse'), []);
  assert.deepEqual(found('  '), idsOf(must(listJournal(ctx, { facts: true })).entries), 'nothing typed asks nothing');
  assert.deepEqual(found('...'), [], 'punctuation finds nothing');
});

test('a fold counts and sums every booking of the period, whatever the page holds', () => {
  const { ctx, store } = world();
  const february = { from: '2026-02-01', to: '2026-02-28' };
  const truth = /** @type {any} */ (
    store.db
      .prepare(
        `SELECT COUNT(*) AS n, SUM(l.base_debit_minor) AS s, MIN(e.date) AS lo, MAX(e.date) AS hi FROM journal_entry e JOIN journal_line l ON l.entry_id = e.id
          WHERE e.status = 'posted' AND l.debit_minor > 0 AND e.date BETWEEN '2026-02-01' AND '2026-02-28' AND e.description LIKE 'Papier%'`,
      )
      .get()
  );
  for (const limit of [1, 3, 200]) {
    const s = must(journalSummary(ctx, { ...february, limit }));
    /** @type {any[]} */
    const items = [];
    let page = s;
    for (;;) {
      items.push(...page.items);
      if (page.nextCursor === null) break;
      page = must(journalSummary(ctx, { ...february, limit, cursor: page.nextCursor }));
    }
    assert.equal(items.length, s.itemCount);
    const paper = items.find((i) => i.fold?.debitAccount.number === '6500' && i.fold.creditAccount.number === '1020').fold;
    assert.deepEqual([paper.count, paper.sum, paper.from, paper.to], [truth.n, truth.s, truth.lo, truth.hi]);
    // Folded and single together are the whole answer, no booking twice and none lost.
    assert.equal(items.reduce((n, i) => n + (i.fold?.count ?? 1), 0), s.count);
    assert.equal(s.days.reduce((/** @type {number} */ n, /** @type {any} */ d) => n + d.count, 0), s.count);
    const inside = must(listJournal(ctx, { ...february, fold: paper.key })).entries;
    assert.equal(inside.length, paper.count);
    assert.equal(inside.reduce((/** @type {number} */ n, /** @type {any} */ e) => n + e.total, 0), paper.sum);
    assert.ok(inside.every((/** @type {any} */ e) => e.status === 'posted'), 'a draft is in no fold');
  }
  assert.ok(must(journalSummary(ctx, { foldFrom: 0 })).items.every((/** @type {any} */ i) => 'entry' in i));
  assert.ok(must(journalSummary(ctx, { foldFrom: 40 })).items.some((/** @type {any} */ i) => i.fold?.count === 40));
  assert.ok(!must(journalSummary(ctx, { foldFrom: 41 })).items.some((/** @type {any} */ i) => 'fold' in i));
});

test('a foreign booking enters a sum with what the books hold', () => {
  const { ctx, post, accounts } = world();
  const foreign = post('2026-02-16', 'Lizenz', [[accounts['3000'], 10000]], [[accounts['1000'], 10000]], { currency: 'EUR', fxRate: '0.95' });
  const home = post('2026-02-17', 'Lizenz zwei', [[accounts['3000'], 10000]], [[accounts['1000'], 10000]]);
  const s = must(journalSummary(ctx, { q: 'lizenz', foldFrom: 2 }));
  assert.equal(s.items.length, 1);
  assert.deepEqual([s.items[0].fold.sum, s.baseCurrency], [19500, 'CHF']);
  assert.deepEqual(idsOf(must(listJournal(ctx, { q: 'lizenz', columns: { amount: '<100' } })).entries), [foreign], 'the head reads the figure it shows');
  assert.deepEqual(idsOf(must(listJournal(ctx, { q: 'lizenz', columns: { amount: '!CHF' } })).entries), [foreign]);
  assert.deepEqual(idsOf(must(listJournal(ctx, { q: 'lizenz', columns: { amount: 'CHF' } })).entries), [home]);
});

test('every count in a head is what a click on it leaves, under every other filter', () => {
  const { ctx, post, accounts } = world();
  post('2026-02-16', 'Lizenz', [[accounts['3000'], 10000]], [[accounts['1000'], 10000]], { currency: 'EUR', fxRate: '0.95' });
  /** @type {any[]} */
  const settings = [{}, { columns: { debit: '6500' } }, { columns: { credit: '1020', amount: '<30' } }, { columns: { text: 'kind:manual', receipt: 'missing' } }, { q: 'papier', hideReversed: true }];
  let checked = 0;
  for (const base of settings) {
    const s = must(journalSummary(ctx, { ...base, from: '2026-01-15' }));
    for (const column of ['text', 'debit', 'credit', 'amount', 'receipt']) {
      for (const { value, count } of s.values[column]) {
        const columns = { ...(base.columns ?? {}), [column]: column === 'text' ? `kind:${value}` : value };
        const left = must(listJournal(ctx, { ...base, from: '2026-01-15', columns })).entries.length;
        assert.equal(left, count, `${JSON.stringify(base)} ${column} ${value}`);
        checked += 1;
      }
    }
  }
  assert.ok(checked > 40);
});

test('a missing receipt follows the company setting, and notes are counted on the row and told on the entry', () => {
  const { ctx, ids } = world();
  /** @param {string} id */
  const row = (id) => must(listJournal(ctx, { facts: true })).entries.find((/** @type {any} */ e) => e.id === id);
  /** @param {string} value */
  const rule = (value) => must(settingsSet(ctx, { key: 'ledger.receipt_expected', value, reason: 'erfunden', idempotencyKey: `s-${value}` }));
  const sale = must(listJournal(ctx, { q: 'tagesverkauf' })).entries[0].id;
  assert.deepEqual([row(ids.vat).receipt, row(sale).receipt], [{ state: 'missing', count: 0 }, { state: 'none', count: 0 }], 'purchases, the default');
  assert.deepEqual([row(ids.wrong).receipt.state, row(ids.storno).receipt.state], ['none', 'none'], 'a reversed booking asks for nothing');
  rule('all');
  assert.equal(row(sale).receipt.state, 'missing');
  rule('off');
  assert.equal(row(ids.vat).receipt.state, 'none');
  assert.deepEqual([row(ids.vat).noteCount, must(getEntry(ctx, { entryId: ids.vat })).notes], [0, []]);
  must(commentEntry(ctx, { entryId: ids.vat, text: 'Erst nach der Gutschrift zahlen', idempotencyKey: 'n1' }));
  assert.equal(row(ids.vat).noteCount, 1);
  assert.deepEqual(must(getEntry(ctx, { entryId: ids.vat })).notes.map((/** @type {any} */ n) => n.text), ['Erst nach der Gutschrift zahlen']);
  // Taken back it is counted no more, and put back it is.
  const reviewId = must(getEntry(ctx, { entryId: ids.vat })).notes[0].id;
  must(withdrawNote(ctx, { reviewId, idempotencyKey: 'n2' }));
  assert.deepEqual([row(ids.vat).noteCount, must(getEntry(ctx, { entryId: ids.vat })).notes.length, must(getEntry(ctx, { entryId: ids.vat })).withdrawnNotes.length], [0, 0, 1]);
  must(withdrawNote(ctx, { reviewId, withdrawn: false, idempotencyKey: 'n3' }));
  // What TILL's own period preparation left names a rule for the review: the page shows no note for it, so none is counted.
  ctx.store.db
    .prepare("INSERT INTO entry_review (id, workspace_id, entry_id, kind, status, comment, source, created_at) VALUES ('rev_prep', ?, ?, 'flag', 'flagged', 'missing_receipt', 'prepare', '2026-07-01T00:00:00.000Z')")
    .run(ctx.workspaceId, ids.vat);
  assert.equal(row(ids.vat).noteCount, 1);
});

test('the record behind a booking gives it its kind, its door, its partner and its receipts, each only to who may read that record', () => {
  const { store, ctx, workspaceId, accounts, ids, post } = world();
  const paid = post('2026-02-18', 'Zahlung Ausgang', [['acc_kred', 5000]], [[accounts['1020'], 5000]]);
  store.db.prepare("INSERT INTO contact (id, workspace_id, party_role, name, created_at) VALUES ('c_1', ?, 'vendor', 'Beispielwerk Erfunden AG', '2026-01-01')").run(workspaceId);
  ctx.store.db
    .prepare("INSERT INTO payment (id, workspace_id, direction, date, amount_minor, base_amount_minor, bank_account_id, counterparty_kind, counterparty_id, status, journal_entry_id, created_at) VALUES ('p_1', ?, 'outgoing', '2026-02-18', 5000, 5000, ?, 'vendor', 'c_1', 'posted', ?, '2026-01-01')")
    .run(workspaceId, accounts['1020'], paid);
  /** @param {string} id @param {string} kind @param {string} entity @param {string | null} supersedes */
  const file = (id, kind, entity, supersedes = null) =>
    store.db.prepare("INSERT INTO stored_file (id, workspace_id, title, filename, mime, bytes, sha256, storage_ref, entity_kind, entity_id, supersedes_id, created_at, updated_at) VALUES (?, ?, 't', 't.pdf', 'application/pdf', 1, 'x', 'x', ?, ?, ?, '2026-01-01', '2026-01-01')").run(id, workspaceId, kind, entity, supersedes);
  file('f_1', 'payment', 'p_1');
  file('f_2', 'payment', 'p_1', 'f_1');
  file('f_3', 'journal_entry', paid);
  const seen = must(listJournal(ctx, { q: 'beispielwerk' })).entries;
  assert.deepEqual(idsOf(seen), [paid], 'the partner can be searched');
  assert.deepEqual([seen[0].kind, seen[0].partner, seen[0].receipt], ['payment_out', 'Beispielwerk Erfunden AG', { state: 'attached', count: 2 }], 'an old version is not a second receipt');
  assert.deepEqual(seen[0].sourceLink, { kind: 'payment', id: 'p_1', label: null, route: '/payments?payment=p_1' });
  const booksOnly = makeContext(store, {
    workspaceId, actor: 'user_2', clock: ctx.clock, ids: ctx.ids,
    capabilities: { assert: (/** @type {string} */ cap) => (cap === 'read_sales' ? /** @type {any} */ ({ ok: false, error: 'permission_denied' }) : /** @type {any} */ ({ ok: true })) },
  });
  assert.deepEqual(must(listJournal(booksOnly, { q: 'beispielwerk' })).entries, [], 'and not by who may not read payments');
  const row = must(listJournal(booksOnly, { q: 'zahlung ausgang' })).entries[0];
  assert.deepEqual([row.id, row.partner, row.sourceLink], [paid, null, null]);
  assert.equal(row.receipt.count, 2, 'that a receipt is there is a fact of the booking');
  assert.deepEqual(must(getEntry(ctx, { entryId: paid })).receiptRecords, [{ kind: 'journal_entry', id: paid }, { kind: 'payment', id: 'p_1' }]);
  assert.deepEqual(must(getEntry(booksOnly, { entryId: paid })).receiptRecords, [{ kind: 'journal_entry', id: paid }], 'the payment is not named to who may not read it');
  assert.ok(ids.vat !== paid);
});

test('two contacts merged into one are one partner on the rows, in the search, in the head and in the order, whatever record froze the old one', () => {
  const { store, ctx, workspaceId, accounts, post } = world();
  const contact = store.db.prepare("INSERT INTO contact (id, workspace_id, party_role, name, created_at) VALUES (?, ?, 'vendor', ?, '2026-01-01')");
  contact.run('c_old', workspaceId, 'Altname Erfunden AG');
  contact.run('c_mid', workspaceId, 'Zwischenname Erfunden AG');
  contact.run('c_new', workspaceId, 'Neuname Erfunden AG');
  /** @param {string} id @param {string} who @param {string} day */
  const pay = (id, who, day) => {
    const entryId = post(day, `Zahlung ${id}`, [['acc_kred', 5000]], [[accounts['1020'], 5000]]);
    store.db
      .prepare("INSERT INTO payment (id, workspace_id, direction, date, amount_minor, base_amount_minor, bank_account_id, counterparty_kind, counterparty_id, status, journal_entry_id, created_at) VALUES (?, ?, 'outgoing', ?, 5000, 5000, ?, 'vendor', ?, 'posted', ?, '2026-01-01')")
      .run(id, workspaceId, day, accounts['1020'], who, entryId);
    return entryId;
  };
  const all = [pay('p_old', 'c_old', '2026-02-18'), pay('p_mid', 'c_mid', '2026-02-19'), pay('p_new', 'c_new', '2026-02-20')];
  const bill = post('2026-02-21', 'Rechnung', [[accounts['6500'], 700]], [['acc_kred', 700]]);
  store.db.prepare("INSERT INTO vendor_bill (id, workspace_id, contact_id, bill_date, due_date, currency, net_minor, gross_minor, payable_minor, expense_account_id, status, entry_id, created_at) VALUES ('b_old', ?, 'c_old', '2026-02-21', '2026-03-21', 'CHF', 700, 700, 700, ?, 'posted', ?, '2026-01-01')").run(workspaceId, accounts['6500'], bill);
  all.push(bill);
  assert.equal(must(listJournal(ctx, { q: 'altname' })).entries.length, 2, 'before the merge they are three');
  must(mergeContacts(ctx, { sourceId: 'c_old', targetId: 'c_mid', idempotencyKey: 'm1' }));
  must(mergeContacts(ctx, { sourceId: 'c_mid', targetId: 'c_new', idempotencyKey: 'm2' }));
  const seen = must(listJournal(ctx, { q: 'neuname' })).entries;
  assert.deepEqual(idsOf(seen).sort(), [...all].sort());
  assert.deepEqual([...new Set(seen.map((/** @type {any} */ e) => e.partner))], ['Neuname Erfunden AG']);
  assert.deepEqual(idsOf(must(listJournal(ctx, { columns: { text: 'neuname' } })).entries).sort(), [...all].sort(), 'the head filter finds all four');
  assert.deepEqual(must(listJournal(ctx, { q: 'altname' })).entries, [], 'the name that is gone names nobody');
  assert.deepEqual(store.db.prepare("SELECT counterparty_id FROM payment WHERE id = 'p_old'").get(), { counterparty_id: 'c_old' }, 'and the payment stands as it was booked');
});

test('a payment booked from the bank says the contact it was booked to, not the spelling of the bank, and the survivor after a merge', () => {
  const t = bankWorld();
  const { ctx } = t;
  /** @param {string} name */
  const vendor = (name) => must(createContact(ctx, { partyRole: 'vendor', name, idempotencyKey: name })).contact.id;
  const [old, survivor] = [vendor('Altname Erfunden AG'), vendor('Neuname Erfunden AG')];
  const { lines } = importLines(t, {
    statementId: 'x',
    entries: [
      { ref: 'O1', amountMinor: 30000, cd: 'DBIT', name: 'ALTNAME ERF. BERN', ustrd: 'x' },
      { ref: 'O2', amountMinor: 20000, cd: 'DBIT', name: 'NEUNAME ERF.', ustrd: 'y' },
      { ref: 'O3', amountMinor: 10000, cd: 'DBIT', name: 'HANDZ. ERF.', ustrd: 'z' },
      { ref: 'O4', amountMinor: 4000, cd: 'DBIT', name: 'NIEMAND BEKANNT', ustrd: 'n' },
    ],
  });
  must(bookBankLine(ctx, { bankTxnId: lines.O1, target: { kind: 'contact', contactId: old }, idempotencyKey: '1' }));
  must(bookBankLine(ctx, { bankTxnId: lines.O2, target: { kind: 'contact', contactId: survivor }, idempotencyKey: '2' }));
  // A payment recorded by hand, its bank line matched to it afterwards; and a line booked to an account, with no contact anywhere.
  const bill = postedBill(t, /** @type {any} */ ({ grossMinor: 10000, seed: 'b', vendorName: 'Handzahlung Erfunden AG' }));
  const byHand = must(recordPayment(ctx, { direction: 'outgoing', date: '2026-07-20', amountMinor: 10000, currency: 'CHF', bankAccountId: t.acc('1020'), allocations: [{ vendorBillId: bill.vendorBillId, amountMinor: 10000 }], intent: PAYMENT_INTENTS.record, idempotencyKey: 'h' })).entryId;
  must(bookBankLine(ctx, { bankTxnId: lines.O3, target: { kind: 'existing_entry', entryId: byHand }, idempotencyKey: '3' }));
  must(bookBankLine(ctx, { bankTxnId: lines.O4, target: { kind: 'accounts', legs: [{ accountId: t.acc('6500'), amountMinor: 4000 }] }, idempotencyKey: '4' }));
  assert.equal(must(listJournal(ctx, { facts: true })).entries.find((/** @type {any} */ e) => e.id === byHand).partner, 'Handzahlung Erfunden AG');
  assert.equal(must(listJournal(ctx, { q: 'niemand bekannt' })).entries[0].partner, 'NIEMAND BEKANNT', 'the words of the bank where no contact is known');
  const partners = () => must(listJournal(ctx, { q: 'name erfunden ag' })).entries.map((/** @type {any} */ e) => e.partner).sort();
  assert.deepEqual(partners(), ['Altname Erfunden AG', 'Neuname Erfunden AG']);
  must(mergeContacts(ctx, { sourceId: old, targetId: survivor, idempotencyKey: 'm' }));
  assert.deepEqual(partners(), ['Neuname Erfunden AG', 'Neuname Erfunden AG']);
});

test('§H-TENANT: another workspace neither shows, nor counts, nor links', () => {
  const { store, ctx, ids } = world();
  store.db.prepare("INSERT INTO workspace (id, name, base_currency, fiscal_year_start, created_at) VALUES ('ws_2', 'Andere GmbH', 'CHF', '01-01', '2026-01-01')").run();
  for (const [id, number] of [['o_1', '6500'], ['o_2', '1020']]) store.db.prepare("INSERT INTO account (id, workspace_id, number, name, type) VALUES (?, 'ws_2', ?, 'Fremd', 'expense')").run(id, number);
  const other = makeContext(store, { workspaceId: 'ws_2', actor: 'user_1', clock: fixedClock('2026-07-16T00:00:00.000Z'), ids: ctx.ids });
  const theirs = must(postEntry(other, { date: '2026-02-10', description: 'Papier fremd', source: 'manual', idempotencyKey: 'x', lines: [{ account: 'o_1', debit: 5 }, { account: 'o_2', credit: 5 }] })).entryId;
  // Rows of the other workspace that NAME an entry of this one, as a broken import could leave them.
  store.db.prepare("INSERT INTO entry_review (id, workspace_id, entry_id, kind, status, comment, created_at) VALUES ('r_x', 'ws_2', ?, 'comment', 'open', 'fremd', '2026-01-01')").run(ids.vat);
  store.db.prepare("INSERT INTO stored_file (id, workspace_id, title, filename, mime, bytes, sha256, storage_ref, entity_kind, entity_id, created_at, updated_at) VALUES ('f_x', 'ws_2', 't', 't.pdf', 'application/pdf', 1, 'x', 'x', 'journal_entry', ?, '2026-01-01', '2026-01-01')").run(ids.vat);
  const before = must(listJournal(ctx, { q: 'papier' })).entries;
  assert.ok(before.length > 0 && !idsOf(before).includes(theirs));
  const vat = must(listJournal(ctx, { q: 'regal' })).entries[0];
  assert.deepEqual([vat.noteCount, vat.receipt.count], [0, 0]);
  const s = must(journalSummary(other, {}));
  assert.deepEqual([s.count, s.total, s.items.map((/** @type {any} */ i) => i.entry.id)], [1, 1, [theirs]]);
  const fold = must(journalSummary(ctx, {})).items.find((/** @type {any} */ i) => 'fold' in i).fold;
  assert.deepEqual(must(listJournal(other, { fold: fold.key })).entries, [], "one workspace's fold key opens nothing in another");
});

test('a wrong question is refused by the name of what is wrong', () => {
  const { ctx } = world();
  /** @type {[any, string][]} */
  const cases = [
    [{ limit: 0 }, 'limit'], [{ limit: 1001 }, 'limit'], [{ limit: 1.5 }, 'limit'], [{ limit: 5, cursor: 'abc' }, 'cursor'], [{ limit: 5, cursor: Buffer.from('[1,2,3,4]').toString('base64url') }, 'cursor'], [{ q: 'x'.repeat(1001) }, 'q'], [{ columns: { text: 'x'.repeat(1001) } }, 'columns.text'],
    [{ sort: { by: 'iban' } }, 'sort.by'], [{ sort: { by: 'date', dir: 'up' } }, 'sort.dir'], [{ columns: { iban: 'x' } }, 'columns.iban'],
    [{ columns: { text: 5 } }, 'columns.text'], [{ q: 5 }, 'q'], [{ fold: '' }, 'fold'], [{ hideReversed: 'yes' }, 'hideReversed'],
  ];
  for (const [input, field] of cases) for (const read of [listJournal, journalSummary]) assert.deepEqual([/** @type {any} */ (read(ctx, input)).error, /** @type {any} */ (read(ctx, input)).field], ['invalid_input', field], JSON.stringify(input));
  assert.equal(/** @type {any} */ (listJournal(ctx, { cursor: '3.x' })).field, 'cursor', 'a cursor needs the limit it was made with');
  assert.equal(/** @type {any} */ (journalSummary(ctx, { foldFrom: 1 })).field, 'foldFrom');
});

test('get_entry names who takes a booking back, and it is the very answer reverse_entry gives', () => {
  const { ctx, ids, accounts, post } = world();
  const owned = post('2026-02-18', 'Abgrenzung Miete', [['acc_kred', 5000]], [[accounts['1020'], 5000]], { source: 'accrual' });
  assert.equal(must(getEntry(ctx, { entryId: ids.vat })).reversalOwner, null);
  assert.equal(must(getEntry(ctx, { entryId: ids.draft })).reversalOwner, null, 'a draft has nothing to reverse');
  const named = must(getEntry(ctx, { entryId: owned })).reversalOwner;
  const refused = /** @type {any} */ (reverseEntry(ctx, { entryId: owned, idempotencyKey: 'k' }));
  assert.deepEqual([refused.error, refused.verb, named?.verb], ['owned_by', 'accrual_reverse', 'accrual_reverse']);
  must(reverseEntry(ctx, { entryId: ids.vat, idempotencyKey: 'k2' }));
});

test('get_entry names the payment that owns a booking, to who may read payments, and the refusal names the same one', () => {
  const { ctx, accounts, post } = world();
  const paid = post('2026-02-19', 'Zahlung Muster', [[accounts['1020'], 5000]], [['acc_kred', 5000]], { source: 'payment' });
  assert.equal(must(getEntry(ctx, { entryId: paid })).reversalOwner, null, 'no payment names it: it may be reversed here');
  ctx.store.db.exec('PRAGMA foreign_keys = OFF');
  const cols = /** @type {{name: string, notnull: number, dflt_value: unknown, type: string}[]} */ (ctx.store.db.prepare('PRAGMA table_info(payment)').all());
  /** @type {Record<string, unknown>} */
  const row = { id: 'pay_1', workspace_id: ctx.workspaceId, journal_entry_id: paid, direction: 'in', status: 'posted' };
  for (const c of cols) if (c.notnull === 1 && c.dflt_value === null && !(c.name in row)) row[c.name] = c.type === 'INTEGER' ? 5000 : c.name === 'currency' ? 'CHF' : '2026-02-19';
  const names = Object.keys(row);
  const pay = ctx.store.db.prepare(`INSERT INTO payment (${names.join(', ')}) VALUES (${names.map((n) => `@${n}`).join(', ')})`);
  // Another company's payment that names the same entry id is never this book's answer.
  pay.run(/** @type {any} */ ({ ...row, id: 'pay_other', workspace_id: 'ws_other' }));
  assert.equal(must(getEntry(ctx, { entryId: paid })).reversalOwner, null);
  pay.run(/** @type {any} */ (row));
  assert.deepEqual(must(getEntry(ctx, { entryId: paid })).reversalOwner, { verb: 'reverse_payment', recordId: 'pay_1' });
  const refused = /** @type {any} */ (reverseEntry(ctx, { entryId: paid, idempotencyKey: 'k3' }));
  assert.deepEqual([refused.error, refused.recordId], ['owned_by', 'pay_1']);

  // Who may not read payments hears which verb owns it, never which payment.
  const reader = { ...ctx, capabilities: { ...ctx.capabilities, assert: (/** @type {string} */ right) => (right === 'read_sales' ? { ok: false, error: 'permission_denied' } : ctx.capabilities.assert(/** @type {any} */ (right))) } };
  assert.deepEqual(must(getEntry(/** @type {any} */ (reader), { entryId: paid })).reversalOwner, { verb: 'reverse_payment' });
});

test('a line that goes, folds or moves between two pages costs no other line its turn', () => {
  const { ctx, ids, post, accounts } = world();
  const before = idsOf(must(listJournal(ctx, { facts: true })).entries);
  const upTo = before.indexOf(ids.draft) + 1;
  const first = must(listJournal(ctx, { limit: upTo }));
  must(deleteDraft(ctx, { entryId: ids.draft, idempotencyKey: 'del' }));
  assert.deepEqual(idsOf(must(listJournal(ctx, { limit: 1000, cursor: first.nextCursor })).entries), before.slice(upTo), 'the row the cursor stood on is gone');

  // Singles on a side of their own; a third equal one folds the two already shown, and no page can continue from there.
  const may = { from: '2026-05-01', to: '2026-05-31', limit: 2 };
  const single = (/** @type {string} */ day, /** @type {string} */ debit, /** @type {string} */ credit) => post(`2026-05-${day}`, `Mai ${day} ${debit}`, [[debit, 100]], [[credit, 100]]);
  single('09', accounts['6500'], accounts['1020']);
  single('08', accounts['6500'], accounts['1020']);
  const rest = [single('07', accounts['1000'], accounts['1020']), single('06', accounts['1020'], accounts['1000']), single('05', 'acc_vst', accounts['1000'])];
  const page = must(journalSummary(ctx, may));
  single('10', accounts['6500'], accounts['1020']);
  const stale = /** @type {any} */ (journalSummary(ctx, { ...may, limit: 100, cursor: page.nextCursor }));
  assert.deepEqual([stale.ok, stale.error], [false, 'stale_cursor']);
  const whole = must(journalSummary(ctx, may));
  assert.equal(whole.items[0].fold.count, 3);
  // A single one more moves no fold: the pages go on, and nothing is missing.
  single('08', 'acc_kred', accounts['1020']);
  const on = must(journalSummary(ctx, { ...may, limit: 100, cursor: whole.nextCursor }));
  assert.deepEqual(on.items.map((/** @type {any} */ i) => i.entry.id), rest.slice(1));
  // Unfolded there is nothing to go stale.
  const plain = must(journalSummary(ctx, { ...may, foldFrom: 0 }));
  single('11', accounts['6500'], accounts['1020']);
  must(journalSummary(ctx, { ...may, foldFrom: 0, cursor: plain.nextCursor }));
});

test('a filter full of stars is answered at once, and matches what the pattern means', () => {
  const slow = compileHeaderQuery('text', `${'*a'.repeat(400)}*b`, { year: () => 2026 });
  const started = performance.now();
  assert.equal(slow.test('a'.repeat(5000)), false);
  assert.ok(performance.now() - started < 1000);
  for (const [pattern, value, hit] of /** @type {[string, string, boolean][]} */ ([
    ['mi*e', 'Miete', true], ['mi*e', 'Mieter', false], ['m?ete', 'Miete', true], ['*a*b', 'xaxbxb', true], ['*a*b', 'xaxbxc', false], ['*', '', false], ['a**', 'a', true], ['a.c*', 'abc', false],
  ])) assert.equal(compileHeaderQuery('text', pattern, { year: () => 2026 }).test(value), hit, `${pattern} on ${value}`);
});

test('in a book that counts per year a typed number is that number, in any other book a range stays a range', () => {
  const { ctx } = world();
  const numbers = (/** @type {any} */ c, /** @type {string} */ number) => must(listJournal(c, { columns: { number } })).entries.map((/** @type {any} */ e) => e.number).sort();
  assert.equal(numbers(ctx, '1-3').length, 3);
  const y = setup();
  must(settingsSet(y.ctx, { key: 'ledger.belegnummer_mode', value: 'per_fiscal_year', reason: 'test', idempotencyKey: 'mode' }));
  for (let i = 1; i <= 12; i += 1) must(postEntry(y.ctx, { date: '2026-02-01', description: `P ${i}`, source: 'manual', idempotencyKey: `p${i}`, lines: [{ account: y.accounts['6500'], debit: 100 }, { account: y.accounts['1020'], credit: 100 }] }));
  assert.deepEqual(numbers(y.ctx, '2026-0007'), ['2026-0007']);
  assert.equal(numbers(y.ctx, '!2026-0007').length, 11);
  assert.equal(numbers(y.ctx, '7-9').length, 3);
});

test('a draft without a line stands in no amount band, and each amount value counts what a click on it leaves', () => {
  const { ctx } = world();
  must(saveDraft(ctx, { date: '2026-02-21', description: 'Leer', idempotencyKey: 'leer', lines: [] }));
  for (const status of [undefined, 'draft']) {
    const base = status === undefined ? {} : { status };
    for (const { value, count } of must(journalSummary(ctx, base)).values.amount) assert.equal(must(listJournal(ctx, { ...base, columns: { amount: value } })).entries.length, count, value);
  }
});

test('a filter with stars made for it answers in a moment, and as the plain walk does', () => {
  const q = (f) => compileHeaderQuery('text', f, { year: () => 2026 });
  const a = (n) => 'a'.repeat(n);
  // Each walked for tens of seconds: a long piece that nearly fits everywhere, with and without a `?`, and a `?` every second sign.
  const values = Array.from({ length: 40 }, () => a(19_999) + 'b');
  for (const [filter, hit] of [[`*${a(900)}b*`, true], [`*${a(450)}?${a(449)}b*`, true], [`*${'a?'.repeat(400)}b*`, true], [`*${a(900)}c*`, false], [`*${a(450)}?${a(449)}c*`, false], [`${a(900)}*?${a(90)}c`, false]]) {
    const test = q(filter);
    const from = performance.now();
    for (const v of values) assert.equal(test.test(v), hit, filter.slice(0, 20));
    assert.ok(performance.now() - from < 3_000, `${filter.slice(0, 20)}... of ${filter.length} signs`);
  }
  // Past its allowance of steps a value is answered by the second search: same answers, piece by piece and at both ends.
  const long = `x${a(3_000)}ba${a(300)}c`;
  for (const [filter, hit] of [[`x*${a(200)}ba*c`, true], [`x*${a(200)}?a*c`, true], [`x*${a(200)}bb*c`, false], [`x*${a(200)}b*${a(200)}b*`, false], [`*${a(300)}?${a(301)}c`, true], [`*${a(300)}?${a(300)}c`, false], [`*${a(301)}?${a(300)}cc`, false], [`?*${a(200)}b?*${a(290)}?`, true], [`X*${a(200)}B*C`, true]])
    assert.equal(q(filter).test(long), hit, filter);
});
