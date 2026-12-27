// A PAYOUT BOOKED WITH ITS EVENTS READS THE SAME IN A COMPANY AND IN ITS RESTORED COPY (A42 section 16).
//
// `payoutParts.ts` reads an entry that books a payout with its sales, refunds and fees back into one part per event.
// It first did so by the place of the lines. A company restored by 1.0.0-beta.7 to beta.11 holds the lines of an entry
// sorted by account and the overrides sorted by event id, so no entry read that way, the whole entry counted as no
// sale, and the turnover view showed 0 sales and 0 output VAT for the year where the original showed 42 and 256.77.
//
// What is asserted on books the published beta 11 wrote and restored (`open.mjs`): turnover_summary and every figure
// of turnover_entries are equal in the company and in its copy, the figures are not zero, nothing is left unread or
// unsure, the parts stand by day and event id, and a reversal reads the same in both.

import test from 'node:test';
import assert from 'node:assert/strict';

import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { payoutEntriesOf } from '../../dist/core/settlement/payoutParts.js';
import { openBook, withoutIds } from './open.mjs';

const YEAR = { from: '2031-01-01', to: '2031-12-31' };
const FIGURES = ['turnover', 'output_vat', 'sales', 'payouts', 'fee_input_vat'];
const BOOKS = ['beta-11-feed-1', 'beta-11-feed-2'];

function rowsOf(book, ws) {
  const rows = [];
  for (const figure of FIGURES) {
    for (let offset = 0; ; offset += 200) {
      const r = book.run(ws, 'turnover_entries', { ...YEAR, figure, limit: 200, offset });
      assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
      rows.push(...r.rows.map((x) => ({ figure, ...x })));
      assert.deepEqual(r.payoutsNotRead, []);
      if (offset + 200 >= r.count) break;
    }
  }
  return rows;
}

const linesOf = (db, ws) =>
  db
    .prepare(
      `SELECT a.number, l.base_debit_minor AS d, l.base_credit_minor AS c FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
        WHERE e.workspace_id = ? ORDER BY e.rowid, l.rowid`,
    )
    .all(ws);

const ctxOf = (book, ws) => makeContext(book.store, { workspaceId: ws, actor: 'studio', clock: book.deps.clock, ids: book.deps.ids, ...ledgerPorts({ store: book.store, workspaceId: ws, ids: book.deps.ids }) });

for (const name of BOOKS) {
  test(`${name}: the copy holds the lines of its payout entry in another order than the company`, (t) => {
    const book = openBook(name, t);
    const [original, copy] = book.companies.map((ws) => linesOf(book.db, ws));
    assert.equal(original.length, copy.length);
    assert.notDeepEqual(original, copy, 'the book does not show the old restore any more');
    const sorted = (rows) => rows.map((r) => JSON.stringify(r)).sort();
    assert.deepEqual(sorted(original), sorted(copy), 'the same lines');
    const events = (ws) => book.db.prepare('SELECT event_id FROM settlement_event_override WHERE workspace_id = ? AND entry_id IS NOT NULL ORDER BY rowid').all(ws).map((r) => r.event_id);
    assert.notDeepEqual(events(book.companies[0]), events(book.companies[1]), 'the overrides too');
  });

  test(`${name}: turnover_summary is the same in the company and in its copy, and counts the sales`, (t) => {
    const book = openBook(name, t);
    const [original, copy] = book.both('turnover_summary', YEAR);
    assert.equal(original.ok, true, JSON.stringify(original).slice(0, 300));
    assert.ok(original.totals.sales.count > 30, `sales ${original.totals.sales.count}`);
    assert.ok(original.totals.outputVat.amountMinor > 10000, `output VAT ${original.totals.outputVat.amountMinor}`);
    assert.deepEqual(original.payoutsNotRead, []);
    assert.deepEqual(withoutIds(copy), withoutIds(original));
  });

  test(`${name}: every figure opens the same rows in the company and in its copy, none unsure`, (t) => {
    const book = openBook(name, t);
    const [original, copy] = book.companies.map((ws) => rowsOf(book, ws));
    assert.ok(original.filter((r) => r.figure === 'sales').length > 30);
    assert.equal(original.some((r) => r.eventUnsure), false);
    assert.deepEqual(withoutIds(copy), withoutIds(original));
  });

  test(`${name}: the parts stand by the day and the id of their events, several on one day, with the same lines in both`, (t) => {
    const book = openBook(name, t);
    const read = (ws) =>
      payoutEntriesOf(ctxOf(book, ws), YEAR.from, YEAR.to).map((e) => ({
        reverses: e.reverses !== null,
        unread: e.unread,
        parts: e.parts.map((p) => ({ role: p.role, event: p.event?.id ?? null, kind: p.event?.kind ?? null, unsure: p.unsure, lines: p.lines.map((l) => [l.number, l.debitMinor, l.creditMinor, l.taxCode, l.statesVat]) })),
      }));
    const [original, copy] = book.companies.map(read);
    assert.ok(original.length > 0);
    assert.deepEqual(copy, original);
    const dayOf = book.db.prepare('SELECT day FROM settlement_feed_event WHERE workspace_id = ? AND event_id = ?');
    for (const entry of original) {
      assert.equal(entry.unread, null);
      const keys = entry.parts.filter((p) => p.role === 'event').map((p) => [dayOf.get(book.companies[0], p.event).day, p.event]);
      assert.ok(keys.length > 30);
      assert.ok(new Set(keys.map(([day]) => day)).size < keys.length, 'two events of one day');
      assert.deepEqual(keys, [...keys].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)));
      for (const p of entry.parts.filter((x) => x.role === 'event')) assert.ok(p.lines.length === 1 || p.lines.length === 2);
    }
  });

  test(`${name}: a reversal by this build reads the same in both, and takes the sales back`, (t) => {
    const book = openBook(name, t);
    const before = book.both('turnover_summary', YEAR);
    book.companies.forEach((ws, i) => {
      const standing = book.db
        .prepare(
          `SELECT DISTINCT o.entry_id AS id FROM settlement_event_override o WHERE o.workspace_id = ? AND o.entry_id IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.workspace_id = o.workspace_id AND r.reverses_entry_id = o.entry_id)`,
        )
        .all(ws);
      assert.equal(standing.length, 1);
      const r = book.run(ws, 'reverse_entry', { entryId: standing[0].id, date: '2031-03-20', reason: 'Auszahlung falsch zugeordnet', idempotencyKey: `rev-${i}` });
      assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
    });
    const [original, copy] = book.both('turnover_summary', YEAR);
    assert.deepEqual(original.payoutsNotRead, []);
    assert.equal(original.totals.sales.count, 0);
    assert.equal(original.totals.outputVat.amountMinor, 0);
    assert.notEqual(before[0].totals.outputVat.amountMinor, 0);
    assert.deepEqual(withoutIds(copy), withoutIds(original));
    const [rowsA, rowsB] = book.companies.map((ws) => rowsOf(book, ws));
    assert.deepEqual(withoutIds(rowsB), withoutIds(rowsA));
  });
}

// THE LINE THAT STAYS OVER. One line of the entry is no event's: it balances the entry on the source's clearing account.
// An event without VAT that states that very amount (a refund of half the sale, a fee of half the sale) must not take
// it for its own: the first read from content did, by the lower account number, and showed a turnover of 100.00 with
// no reduction where the books say 50.00 (non-author check, round 1).
const partsOf = (book, ws) =>
  payoutEntriesOf(ctxOf(book, ws), YEAR.from, YEAR.to).map((e) => ({
    unread: e.unread,
    parts: e.parts.map((p) => ({ role: p.role, kind: p.event?.kind ?? null, unsure: p.unsure, lines: p.lines.map((l) => [l.number, l.creditMinor - l.debitMinor]) })),
  }));

test('beta-11-feed-3: a refund without VAT that equals the rest of the payout keeps its revenue line, in both', (t) => {
  const book = openBook('beta-11-feed-3', t);
  const [original, copy] = book.companies.map((ws) => partsOf(book, ws));
  assert.deepEqual(original, [
    {
      unread: null,
      parts: [
        { role: 'event', kind: 'sale', unsure: false, lines: [['3400', 10000]] },
        { role: 'event', kind: 'refund', unsure: false, lines: [['3400', -5000]] },
      ],
    },
  ]);
  assert.deepEqual(copy, original);
  const [a, b] = book.both('turnover_summary', YEAR);
  assert.equal(a.totals.turnoverNetMinor, 5000);
  assert.equal(a.totals.reductionsMinor, -5000);
  assert.equal(a.totals.sales.count, 1);
  assert.deepEqual(withoutIds(b), withoutIds(a));
});

test('beta-11-feed-4: a fee without VAT that equals the rest of the payout keeps its expense line, in both', (t) => {
  const book = openBook('beta-11-feed-4', t);
  const [original, copy] = book.companies.map((ws) => partsOf(book, ws));
  assert.deepEqual(original, [
    {
      unread: null,
      parts: [
        { role: 'event', kind: 'sale', unsure: false, lines: [['3400', 10000], ['2200', 810]] },
        { role: 'event', kind: 'processing_fee', unsure: false, lines: [['6500', -5405]] },
      ],
    },
  ]);
  assert.deepEqual(copy, original);
  const [a, b] = book.both('turnover_summary', YEAR);
  assert.equal(a.totals.turnoverNetMinor, 10000);
  assert.equal(a.totals.outputVat.amountMinor, 810);
  assert.deepEqual(withoutIds(b), withoutIds(a));
});
