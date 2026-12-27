// @ts-check
/**
 * The Journal's «Konto» filter names an account the way a person does: by its number.
 *
 * It used to compare the typed text with the internal account id only, so «1020» answered an empty list
 * for an account with a hundred entries. `list_journal` now reads the account as `export_journal` does,
 * by id or by number, on every surface that carries it: the engine, MCP and REST. Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { postEntry, saveDraft, listJournal } from '../../dist/core/ledger/index.js';
import { exportJournal } from '../../dist/core/review/index.js';
import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { setup } from './support.mjs';
import { obj, objs, okOf } from '../support/narrow.mjs';

const AT = '2026-07-16T00:00:00.000Z';

const descriptions = (result) => objs(obj(okOf(result, 'list_journal')).entries, 'entries').map((e) => e.description).sort();

function world() {
  const { ctx, accounts } = setup();
  const line = (debit, credit, amount) => [
    { account: accounts[debit], debit: amount },
    { account: accounts[credit], credit: amount },
  ];
  okOf(postEntry(ctx, { date: '2026-03-02', description: 'Papier bar', source: 'manual', idempotencyKey: 'a', lines: line('6500', '1000', 4200) }));
  okOf(postEntry(ctx, { date: '2026-03-03', description: 'Papier Bank', source: 'manual', idempotencyKey: 'b', lines: line('6500', '1020', 8800) }));
  okOf(saveDraft(ctx, { date: '2026-03-04', description: 'Ertrag Entwurf', idempotencyKey: 'c', lines: line('1020', '3000', 9900) }));
  return { ctx, accounts };
}

test('a number and the internal id name the same account, drafts included', () => {
  const { ctx, accounts } = world();
  assert.deepEqual(descriptions(listJournal(ctx, { account: '1020' })), ['Ertrag Entwurf', 'Papier Bank']);
  assert.deepEqual(descriptions(listJournal(ctx, { account: accounts['1020'] })), ['Ertrag Entwurf', 'Papier Bank']);
  assert.deepEqual(descriptions(listJournal(ctx, { account: ' 1000 ' })), ['Papier bar'], 'a pasted number may carry spaces');
  assert.deepEqual(descriptions(listJournal(ctx, { account: '1020', status: 'posted' })), ['Papier Bank'], 'the other filters still narrow');
});

test('a number the chart does not hold, half a number and an empty text match nothing', () => {
  const { ctx } = world();
  for (const account of ['102', '9999', ' ']) {
    assert.deepEqual(descriptions(listJournal(ctx, { account })), [], JSON.stringify(account));
  }
});

test('an id wins over another account whose number reads the same', () => {
  const { ctx } = world();
  ctx.store.db
    .prepare("INSERT INTO account (id, workspace_id, number, name, type) VALUES ('acc_x', 'ws_1', 'acc_bank', 'Sonderkonto', 'asset')")
    .run();
  assert.deepEqual(descriptions(listJournal(ctx, { account: 'acc_bank' })), ['Ertrag Entwurf', 'Papier Bank']);
});

test('the filter and the export name the same entries for the same number', () => {
  const { ctx } = world();
  const exported = obj(okOf(exportJournal(ctx, { from: '2026-01-01', to: '2026-12-31', account: '1020' }), 'export_journal'));
  const csv = Buffer.from(String(obj(exported.artifact).base64), 'base64').toString('utf8');
  assert.deepEqual(descriptions(listJournal(ctx, { account: '1020', status: 'posted' })), ['Papier Bank']);
  assert.ok(csv.includes('Papier Bank'));
  assert.ok(!csv.includes('Papier bar'));
});

test('§H-TENANT: a number reads its own workspace only, and a foreign id finds nothing', () => {
  const store = new SqliteStore({ clock: fixedClock(AT) });
  const ids = sequenceIdGen();
  const ctxOf = {};
  for (const ws of ['ws_a', 'ws_b']) {
    store.db.prepare("INSERT INTO workspace (id, name, base_currency, fiscal_year_start, created_at) VALUES (?, ?, 'CHF', '01-01', ?)").run(ws, ws, AT);
    store.db.prepare("INSERT INTO account (id, workspace_id, number, name, type) VALUES (?, ?, '6500', 'Büro', 'expense')").run(`${ws}_6500`, ws);
    store.db.prepare("INSERT INTO account (id, workspace_id, number, name, type) VALUES (?, ?, '1020', 'Bank', 'asset')").run(`${ws}_1020`, ws);
    ctxOf[ws] = makeContext(store, { workspaceId: ws, actor: 'user_1', clock: fixedClock(AT), ids });
    okOf(postEntry(ctxOf[ws], {
      date: '2026-03-01', description: `Miete ${ws}`, source: 'manual', idempotencyKey: `k-${ws}`,
      lines: [{ account: `${ws}_6500`, debit: 1000 }, { account: `${ws}_1020`, credit: 1000 }],
    }));
  }
  assert.deepEqual(descriptions(listJournal(ctxOf.ws_a, { account: '1020' })), ['Miete ws_a']);
  assert.deepEqual(descriptions(listJournal(ctxOf.ws_b, { account: '1020' })), ['Miete ws_b']);
  assert.deepEqual(descriptions(listJournal(ctxOf.ws_b, { account: 'ws_a_1020' })), []);
});

test('MCP and REST answer the number the same way', () => {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId, accId } = mintWorkspace(deps);
  const rest = (tool, input) => handleRest(tool, input, deps).body;
  const mcp = (tool, input) => {
    const block = callTool(deps, tool, input).content?.[0];
    assert.equal(block?.type, 'text');
    return JSON.parse(/** @type {{ text: string }} */ (block).text);
  };
  okOf(rest('post_entry', {
    workspaceId, date: '2026-07-16', description: 'Toner', source: 'manual', idempotencyKey: 'toner',
    lines: [{ account: accId('6500'), debit: 7700 }, { account: accId('1000'), credit: 7700 }],
  }));
  for (const account of ['6500', accId('6500')]) {
    assert.deepEqual(descriptions(rest('list_journal', { workspaceId, account })), ['Toner'], `REST ${account}`);
    assert.deepEqual(descriptions(mcp('list_journal', { workspaceId, account })), ['Toner'], `MCP ${account}`);
  }
  assert.deepEqual(descriptions(rest('list_journal', { workspaceId, account: '1020' })), []);
});
