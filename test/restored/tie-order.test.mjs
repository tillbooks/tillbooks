// LINES THAT TIE ARE DECIDED BY WHAT IS STORED: A COMPANY AND ITS RESTORED COPY ANSWER AND BOOK THE SAME (`tieOrder.ts`).
//
// Where two lines of an entry are equal in amount, several reads used to take the one booked first, by its place in the
// table. A company restored by 1.0.0-beta.7 to beta.11 holds the lines of an entry sorted by account, so the journal
// list named another account for 9 of 24 supplier bills, the journal summary grouped differently, and a discount or a
// supplier credit put one or two Rappen on another cost centre than in the original.
//
// The book was written and restored by the published beta 11 (`open.mjs`): supplier bills with two or three lines of
// the same amount on different expense accounts and cost centres. Asserted: list_journal, journal_summary and
// review_checks answer the same in both; a payment with discount and a supplier credit on every bill write the same
// amounts per account, cost centre and tax code in both; and nothing that stood in the ledger before changes.

import test from 'node:test';
import assert from 'node:assert/strict';

import { compareTie, tieOrderSql } from '../../dist/core/ledger/tieOrder.js';
import { openBook, withoutIds } from './open.mjs';

const NAME = 'beta-11-cost-centres-1';
const IDS = ['id', 'entryId', 'accountId', 'reversesEntryId', 'reversedByEntryId', 'contactId', 'costCenterId', 'documentId', 'workspaceId', 'targetId', 'recordId', 'cursor', 'nextCursor', 'seen'];
const plain = (answer) => withoutIds(answer, IDS);

const linesOf = (db, ws) =>
  db
    .prepare(
      `SELECT a.number, l.debit_minor AS d, l.credit_minor AS c FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
        WHERE e.workspace_id = ? ORDER BY e.rowid, l.rowid`,
    )
    .all(ws);

test('the copy holds the lines of its entries in another order than the company', (t) => {
  const book = openBook(NAME, t);
  const [original, copy] = book.companies.map((ws) => linesOf(book.db, ws));
  assert.notDeepEqual(original, copy, 'the book does not show the old restore any more');
  const sorted = (rows) => rows.map((r) => JSON.stringify(r)).sort();
  assert.deepEqual(sorted(original), sorted(copy));
});

test('list_journal names the same accounts in the company and in its copy', (t) => {
  const book = openBook(NAME, t);
  const [original, copy] = book.both('list_journal', { limit: 200 });
  assert.equal(original.ok, true, JSON.stringify(original).slice(0, 300));
  assert.ok(original.entries.length >= 24, `entries ${original.entries.length}`);
  const sides = (r) => r.entries.map((e) => [e.date, e.debitAccount?.number ?? null, e.debitAccount?.more ?? null, e.creditAccount?.number ?? null, e.creditAccount?.more ?? null]);
  assert.deepEqual(sides(copy), sides(original));
  assert.deepEqual(plain(copy), plain(original));
});

test('journal_summary groups the same in the company and in its copy', (t) => {
  const book = openBook(NAME, t);
  const [original, copy] = book.both('journal_summary', {});
  assert.equal(original.ok, true, JSON.stringify(original).slice(0, 300));
  assert.deepEqual(plain(copy), plain(original));
});

test('review_checks reads the same sides in the company and in its copy', (t) => {
  const book = openBook(NAME, t);
  const [original, copy] = book.both('review_checks', { period: '2031' });
  assert.equal(original.ok, true, JSON.stringify(original).slice(0, 300));
  assert.deepEqual(plain(copy), plain(original));
});

test('a payment with discount and a supplier credit put every Rappen on the same cost centre in both, and nothing posted before changes', (t) => {
  const book = openBook(NAME, t);
  const { db } = book;
  const frozen = (ws) => JSON.stringify(db.prepare('SELECT l.* FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? ORDER BY l.id').all(ws));
  const before = book.companies.map(frozen);
  const known = book.companies.map((ws) => new Set(db.prepare('SELECT l.id FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ?').all(ws).map((r) => r.id)));
  const account = (ws, number) => db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ws, number).id;
  const bills = book.companies.map((ws) => db.prepare('SELECT * FROM vendor_bill WHERE workspace_id = ? ORDER BY vendor_reference').all(ws));
  assert.ok(bills[0].length >= 6);
  assert.deepEqual(bills[1].map((b) => b.vendor_reference), bills[0].map((b) => b.vendor_reference));
  const wrote = (i) =>
    db
      .prepare(
        `SELECT a.number AS account, (SELECT code FROM cost_center k WHERE k.id = l.cost_center_id) AS cc, l.tax_code AS tax, l.debit_minor AS d, l.credit_minor AS c, l.id
           FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ?`,
      )
      .all(book.companies[i])
      .filter((l) => !known[i].has(l.id));
  const sums = (lines) => {
    const m = {};
    for (const l of lines) m[`${l.account}/${l.cc ?? '-'}/${l.tax ?? '-'}`] = (m[`${l.account}/${l.cc ?? '-'}/${l.tax ?? '-'}`] ?? 0) + l.d - l.c;
    return Object.entries(m).filter(([, v]) => v !== 0).sort();
  };
  let acted = 0;
  let spread = 0;
  bills[0].forEach((bill, j) => {
    const gross = db.prepare("SELECT COALESCE(SUM(l.credit_minor - l.debit_minor), 0) AS v FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? AND a.number = '2000'").get(bill.entry_id).v;
    const written = book.companies.map((ws, i) => {
      const own = bills[i][j];
      const mark = new Set(wrote(i).map((l) => l.id));
      let r;
      if (j % 2 === 0) {
        r = book.run(ws, 'record_payment', { direction: 'outgoing', date: '2032-05-11', amountMinor: gross - 1001, bankAccountId: account(ws, '1020'), counterpartyKind: 'supplier', counterpartyId: own.contact_id, allocations: [{ targetKind: 'vendor_bill', targetId: own.id, amountMinor: gross - 1001, skontoMinor: 1001, skontoReason: 'Skonto' }], intent: 'post_payment', idempotencyKey: `pay-${j}` });
      } else {
        const expense = db.prepare('SELECT MIN(a.number) AS n FROM vendor_bill_line l JOIN account a ON a.id = l.account_id WHERE l.vendor_bill_id = ?').get(own.id).n;
        r = book.run(ws, 'create_vendor_credit', { vendorId: own.contact_id, creditDate: '2032-05-12', amountMinor: 1001, correctsBillId: own.id, expenseAccountId: expense, vendorReference: `GS-${own.vendor_reference}`, idempotencyKey: `gs-${j}` });
        if (r.ok) {
          const credit = db.prepare('SELECT id FROM vendor_credit WHERE workspace_id = ? AND vendor_reference = ?').get(ws, `GS-${own.vendor_reference}`);
          r = book.run(ws, 'post_vendor_credit', { vendorCreditId: credit.id, idempotencyKey: `gsp-${j}` });
        }
      }
      return { ok: r.ok, error: r.ok ? null : r.error, sums: sums(wrote(i).filter((l) => !mark.has(l.id))) };
    });
    assert.deepEqual(written[1], written[0], `bill ${bill.vendor_reference}`);
    if (written[0].ok) {
      acted += 1;
      if (new Set(written[0].sums.map(([k]) => k.split('/')[1])).size > 2) spread += 1;
    }
  });
  assert.ok(acted >= 6, `acts that booked: ${acted}`);
  assert.ok(spread >= 3, `acts over several cost centres: ${spread}`);
  book.companies.forEach((ws, i) => {
    const now = JSON.stringify(db.prepare('SELECT l.* FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? ORDER BY l.id').all(ws).filter((l) => known[i].has(l.id)));
    assert.equal(now, before[i], 'a line posted before is as it was');
  });
});

test('the rule: account number, then cost centre code, then tax code, nothing before a missing one', () => {
  const lines = [
    { number: '6000', costCentreCode: 'B', taxCode: null },
    { number: '6000', costCentreCode: 'A', taxCode: 'VST81' },
    { number: '6000', costCentreCode: 'A', taxCode: null },
    { number: '6000', costCentreCode: null, taxCode: 'VST81' },
    { number: '5740', costCentreCode: 'Z', taxCode: 'VST81' },
  ];
  const order = [...lines].sort(compareTie).map((l) => `${l.number}/${l.costCentreCode ?? '-'}/${l.taxCode ?? '-'}`);
  assert.deepEqual(order, ['5740/Z/VST81', '6000/-/VST81', '6000/A/-', '6000/A/VST81', '6000/B/-']);
  assert.equal(compareTie(lines[0], { ...lines[0] }), 0);
  assert.equal(tieOrderSql({ number: 'a.number', costCentreCode: 'c.code' }), "COALESCE(a.number, '') COLLATE BINARY, COALESCE(c.code, '') COLLATE BINARY");
  assert.throws(() => tieOrderSql({}));
});
