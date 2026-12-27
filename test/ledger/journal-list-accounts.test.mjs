// @ts-check
/**
 * journal-2: `list_journal` names the Soll and the Haben account of every entry.
 *
 * The main account is the one carrying most of its side, `more` counts the further accounts there, and the side
 * is read off the entry's own lines, so it is compared with `get_entry` to the Rappen. On the engine, MCP and REST.
 * Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { getEntry, listJournal, postEntry, saveDraft } from '../../dist/core/ledger/index.js';
import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { setup } from './support.mjs';
import { obj, objs, okOf } from '../support/narrow.mjs';

const AT = '2026-07-16T00:00:00.000Z';
const rowsOf = (result) => objs(obj(okOf(result, 'list_journal')).entries, 'entries');
const rowOf = (result, description) => obj(rowsOf(result).find((e) => e.description === description));
/** `6500 +1`, or null: the side in the words the list shows. */
const words = (side) => (side === null ? null : `${obj(side).number}${Number(obj(side).more) > 0 ? ` +${obj(side).more}` : ''}`);

test('one account a side: both are named, with nothing further', () => {
  const { ctx, accounts } = setup();
  okOf(postEntry(ctx, { date: '2026-03-02', description: 'Papier', source: 'manual', idempotencyKey: 'a', lines: [{ account: accounts['6500'], debit: 4200 }, { account: accounts['1000'], credit: 4200 }] }));
  const row = rowOf(listJournal(ctx), 'Papier');
  assert.equal(obj(row.debitAccount).accountId, accounts['6500']);
  assert.equal(words(row.debitAccount), '6500');
  assert.equal(words(row.creditAccount), '1000');
  assert.equal(typeof obj(row.debitAccount).name, 'string');
});

test('the larger account leads whatever the order, two lines on one account are one, a tie goes to the lowest account number', () => {
  const { ctx, accounts } = setup();
  const post = (key, lines) => okOf(postEntry(ctx, { date: '2026-03-02', description: key, source: 'manual', idempotencyKey: key, lines: lines.map(([n, side, amount]) => ({ account: accounts[n], [side]: amount })) }));
  post('small first', [['1000', 'debit', 100], ['6500', 'debit', 900], ['1020', 'credit', 1000]]);
  post('split on one account', [['6500', 'debit', 300], ['6500', 'debit', 300], ['1000', 'debit', 500], ['1020', 'credit', 1100]]);
  post('tie', [['1000', 'debit', 500], ['6500', 'debit', 500], ['1020', 'credit', 1000]]);
  // Among the debits 6500 was booked first and 1000 has the lower number. Until 26.12.2026 the first booked led; a book
  // does not keep the place of a line through every restore, so the number decides (`tieOrder.ts`).
  post('tie, other side first', [['1000', 'credit', 1000], ['6500', 'debit', 600], ['1000', 'debit', 600], ['1020', 'credit', 200]]);
  const list = listJournal(ctx);
  assert.equal(words(rowOf(list, 'tie, other side first').debitAccount), '1000 +1');
  assert.equal(words(rowOf(list, 'small first').debitAccount), '6500 +1');
  assert.equal(words(rowOf(list, 'split on one account').debitAccount), '6500 +1');
  assert.equal(words(rowOf(list, 'tie').debitAccount), '1000 +1');
  assert.equal(words(rowOf(list, 'tie').creditAccount), '1020');
});

test('every side agrees with the entry\'s own lines, drafts included; a one-sided draft has a null side', () => {
  const { ctx, accounts } = setup();
  okOf(postEntry(ctx, { date: '2026-03-02', description: 'drei', source: 'manual', idempotencyKey: 'a', lines: [{ account: accounts['6500'], debit: 999 }, { account: accounts['1000'], debit: 1 }, { account: accounts['1020'], credit: 1000 }] }));
  okOf(saveDraft(ctx, { date: '2026-03-03', description: 'halb', idempotencyKey: 'b', lines: [{ account: accounts['6500'], debit: 700 }] }));
  for (const row of rowsOf(listJournal(ctx))) {
    const lines = objs(obj(okOf(getEntry(ctx, { entryId: String(row.id) }), 'get_entry')).lines, 'lines');
    for (const [side, field] of /** @type {const} */ ([['debit', 'debitAccount'], ['credit', 'creditAccount']])) {
      const sums = new Map();
      for (const l of lines) if (Number(l[side]) > 0) sums.set(l.account, (sums.get(l.account) ?? 0) + Number(l[side]));
      if (sums.size === 0) {
        assert.equal(row[field], null);
        continue;
      }
      assert.equal(obj(row[field]).more, sums.size - 1);
      assert.equal(sums.get(obj(row[field]).accountId), Math.max(...sums.values()));
    }
  }
  assert.equal(rowOf(listJournal(ctx), 'halb').creditAccount, null);
});

test('the books rank the side: the base amounts decide, and a line that moves only the books counts', () => {
  const { ctx, accounts } = setup();
  const draft = obj(okOf(saveDraft(ctx, { date: '2026-03-02', description: 'kurs', idempotencyKey: 'd', lines: [{ account: accounts['6500'], debit: 700 }, { account: accounts['1000'], debit: 300 }, { account: accounts['1020'], credit: 1000 }] })));
  const set = ctx.store.db.prepare('UPDATE journal_line SET debit_minor = ?, base_debit_minor = ? WHERE entry_id = ? AND account_id = ?');
  set.run(0, 900, draft.entryId, accounts['1000']);
  assert.equal(words(rowOf(listJournal(ctx), 'kurs').debitAccount), '1000 +1');
});

test('the filters narrow the rows and leave the sides whole', () => {
  const { ctx, accounts } = setup();
  okOf(postEntry(ctx, { date: '2026-03-02', description: 'x', source: 'manual', idempotencyKey: 'a', lines: [{ account: accounts['6500'], debit: 900 }, { account: accounts['1000'], debit: 100 }, { account: accounts['1020'], credit: 1000 }] }));
  const row = rowOf(listJournal(ctx, { account: accounts['1000'], from: '2026-03-01', to: '2026-03-31', status: 'posted' }), 'x');
  assert.equal(words(row.debitAccount), '6500 +1');
  assert.equal(words(row.creditAccount), '1020');
});

test('§H-TENANT: each workspace reads its own accounts under the same numbers', () => {
  const store = new SqliteStore({ clock: fixedClock(AT) });
  const ids = sequenceIdGen();
  const ctxOf = {};
  for (const ws of ['ws_a', 'ws_b']) {
    store.db.prepare("INSERT INTO workspace (id, name, base_currency, fiscal_year_start, created_at) VALUES (?, ?, 'CHF', '01-01', ?)").run(ws, ws, AT);
    for (const [n, type] of [['6500', 'expense'], ['1020', 'asset']]) store.db.prepare('INSERT INTO account (id, workspace_id, number, name, type) VALUES (?, ?, ?, ?, ?)').run(`${ws}_${n}`, ws, n, `${n} von ${ws}`, type);
    ctxOf[ws] = makeContext(store, { workspaceId: ws, actor: 'user_1', clock: fixedClock(AT), ids });
    okOf(postEntry(ctxOf[ws], { date: '2026-03-01', description: 'Miete', source: 'manual', idempotencyKey: `k-${ws}`, lines: [{ account: `${ws}_6500`, debit: 1000 }, { account: `${ws}_1020`, credit: 1000 }] }));
  }
  for (const ws of ['ws_a', 'ws_b']) {
    const rows = rowsOf(listJournal(ctxOf[ws]));
    assert.equal(rows.length, 1);
    const [row] = rows;
    assert.ok(row);
    assert.equal(obj(row.debitAccount).name, `6500 von ${ws}`);
    assert.equal(obj(row.creditAccount).accountId, `${ws}_1020`);
  }
});

test('MCP and REST send the same sides', () => {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId, accId } = mintWorkspace(deps);
  okOf(handleRest('post_entry', { workspaceId, date: '2026-07-16', description: 'Toner', source: 'manual', idempotencyKey: 't', lines: [{ account: accId('6500'), debit: 7700 }, { account: accId('1000'), credit: 7700 }] }, deps).body);
  const block = callTool(deps, 'list_journal', { workspaceId }).content?.[0];
  const viaMcp = rowOf(JSON.parse(/** @type {{ text: string }} */ (block).text), 'Toner');
  const viaRest = rowOf(handleRest('list_journal', { workspaceId }, deps).body, 'Toner');
  assert.equal(words(viaRest.debitAccount), '6500');
  assert.deepEqual([viaMcp.debitAccount, viaMcp.creditAccount], [viaRest.debitAccount, viaRest.creditAccount]);
});
