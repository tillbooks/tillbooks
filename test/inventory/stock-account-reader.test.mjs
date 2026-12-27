// J06 §12: one reading of `inventory.control_account`. The run read `"1170 "` as 1170 and the gate did not, so a book with two
// stock accounts got its run, the goods stood in the books twice and the check said balanced (critic of 23.12.2026, H1).
// Older versions stored the text as it was typed, so what they stored is written here row by row. Synthetic data only.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

import * as inventory from '../../dist/core/inventory/index.js';
import { severalStockAccounts, stockAccountNumber } from '../../dist/core/inventory/stockAccount.js';
import { purchaseAccountProblem } from '../../dist/core/purchase/purchaseAccounts.js';
import { settingsGet, settingsReset, settingsSet } from '../../dist/core/settings/index.js';
import { END, company, moveStockAccount, must, started } from './run-baseline-helpers.mjs';

const KEY = 'inventory.control_account';
const set = (b, value) => settingsSet(b.ctx, { key: KEY, value, idempotencyKey: b.key() });

/** The setting as an older version wrote it: no rule on the text, one row that stands and one row of history. */
function storedByOlder(b, value) {
  const row = b.db.prepare('SELECT value_json AS v FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(b.ws, KEY);
  const at = b.shared.clock.now();
  b.db.prepare(`INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, 'user_1')
                ON CONFLICT(workspace_id, key) DO UPDATE SET value_json = excluded.value_json`).run(b.ws, KEY, JSON.stringify(value), at);
  b.db.prepare(`INSERT INTO workspace_setting_change (id, workspace_id, key, kind, old_value_json, new_value_json, reason, actor, at)
                VALUES (?, ?, ?, 'set', ?, ?, '', 'user_1', ?)`).run(b.shared.ids.next('wsc'), b.ws, KEY, row?.v ?? null, JSON.stringify(value), at);
}
const numbers = (r) => (assert.equal(r.error, 'several_stock_accounts', JSON.stringify(r).slice(0, 300)), r.accounts.map((a) => a.accountNumber));

for (const stored of ['1170 ', ' 1170', '1170\n', '\t1170\u00a0']) {
  test(`H1: the setting stood at ${JSON.stringify(stored)} and was changed back: the opening balance there is seen`, () => {
    const b = company();
    b.manual('1170', '2800', 100000, '2026-01-01', 'Eröffnung');
    b.receive(100, 1000, '2026-01-05');
    storedByOlder(b, stored);
    assert.equal(stockAccountNumber(b.ctx), '1170');
    moveStockAccount(b, '1200');
    assert.deepEqual(numbers(b.tryDraft('2026-01-31')), ['1170', '1200']);
    assert.deepEqual(numbers(b.check('2026-01')), ['1170', '1200']);
    assert.equal(b.ledger(), 0, 'nothing is booked on 1200');
  });

  test(`H1: an older run without a line while the setting stood at ${JSON.stringify(stored)}`, () => {
    const b = company();
    storedByOlder(b, stored);
    b.oldRun('2026-01-31', '1170');
    moveStockAccount(b, '1200');
    b.receive(100, 1000, '2026-02-05');
    assert.deepEqual(numbers(b.tryDraft('2026-02-28')), ['1170', '1200']);
  });

  test(`H1: a waiting draft of an older version that kept no account, under ${JSON.stringify(stored)}`, () => {
    const b = company();
    storedByOlder(b, stored);
    const draft = b.draft('2026-01-31');
    b.db.prepare('UPDATE inventory_valuation_run SET control_account_id = NULL WHERE id = ?').run(draft.id);
    assert.equal(b.post(draft.id).status, 'posted');
    b.receive(100, 1000, '2026-02-05');
    b.run('2026-02-28');
    assert.deepEqual([b.ledger(END, '1170'), b.ledger()], [100000, 0], 'one account all the way');
  });
}

test('one account all the way: the white space alone makes no second account', () => {
  const b = company();
  storedByOlder(b, '1200 ');
  b.receive(100, 1000, '2026-01-05');
  b.run('2026-01-31');
  moveStockAccount(b, '1200');
  assert.equal(b.run(END).deltaRappen, 0);
  assert.equal(b.check('2026-12').status, 'balanced');
});

test('an empty text means the default, for the run and for the gate', () => {
  const b = started();
  storedByOlder(b, '');
  assert.equal(stockAccountNumber(b.ctx), '1200');
  assert.equal(b.run(END).deltaRappen, 0);
  moveStockAccount(b, '1170');
  assert.deepEqual(numbers(b.tryDraft(END)), ['1170', '1200']);
});

test('a purchase line on the stock account is refused whatever white space the setting carries', () => {
  const b = started();
  assert.equal(purchaseAccountProblem(b.ctx, b.acc('1200'), true)?.reason, 'purchase_account_is_inventory');
  storedByOlder(b, ' 1200 ');
  assert.equal(purchaseAccountProblem(b.ctx, b.acc('1200'), true)?.reason, 'purchase_account_is_inventory');
});

test('white space around the number is no longer stored', () => {
  const b = company();
  for (const value of ['1170 ', ' 1170', '1170\n', ' ']) assert.equal(set(b, value).error, 'invalid_setting_value', JSON.stringify(value));
  assert.equal(must(settingsGet(b.ctx, { key: KEY })).setting?.value ?? stockAccountNumber(b.ctx), '1200');
  moveStockAccount(b, '1170');
  must(settingsReset(b.ctx, { key: KEY, idempotencyKey: b.key() }));
});

test('§H-TENANT: what another company on the file once set is not an account of this one', () => {
  const b = company();
  const other = company({ shared: b.shared });
  moveStockAccount(other, '1170');
  moveStockAccount(other, '1200');
  // 1170 carries an amount in this book too, and was never its stock account.
  b.manual('1170', '2800', 5000, '2026-01-02', 'Etwas anderes');
  b.receive(100, 1000, '2026-01-05');
  assert.equal(severalStockAccounts(b.ctx, b.acc('1200')), null);
  assert.equal(b.run('2026-01-31').deltaRappen, 100000);
});

// --- the guard: nobody else reads the key ---------------------------------------------------------

/** Every file of the engine that names the key or its constant, and why it may. Only the first one reads the value. */
const NAMES_IT = {
  'core/inventory/stockAccount.ts': 'the reader',
  'core/inventory/reconciliation.ts': 'names the setting in the refusal needs_inventory_accounts',
  'core/settings/registry.ts': 'declares it',
  'core/settings/presentation.ts': 'its words for the settings screen',
  'core/settings/settings.ts': 'refuses a number the chart would not store',
  'core/agent/vorschlagPin.ts': 'pins an approval to the stored setting, whatever it says',
  'api/valuation-run-actions.ts': 'tool text',
  'api/landed-cost-actions.ts': 'tool text',
  'api/data-actions.ts': 'tool text',
  'core/procurement/landed_cost.ts': 'names the setting in its refusals; the account comes from stockAccountBySetting',
};

test('guard: only stockAccount.ts reads the setting, and only in one place', () => {
  const src = new URL('../../src/', import.meta.url).pathname;
  const files = readdirSync(src, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && f.name.endsWith('.ts')).map((f) => join(f.parentPath, f.name));
  const named = /inventory\.control_account|INVENTORY_CONTROL_ACCOUNT_SETTING/;
  const reads = /getSetting(?:<[^>]*>)?\([^()]*(?:inventory\.control_account|INVENTORY_CONTROL_ACCOUNT_SETTING)/g;
  const found = files.filter((f) => named.test(readFileSync(f, 'utf8'))).map((f) => relative(src, f)).sort();
  assert.deepEqual(found, Object.keys(NAMES_IT).sort(), 'a new file that needs the stock account asks stockAccountNumber or stockAccountBySetting');
  const readers = found.flatMap((f) => (readFileSync(join(src, f), 'utf8').match(reads) ?? []).map(() => f));
  assert.deepEqual(readers, ['core/inventory/stockAccount.ts']);
  const reader = readFileSync(join(src, 'core/inventory/stockAccount.ts'), 'utf8');
  assert.equal(reader.match(/FROM workspace_setting/g).length, 1, 'the history is read once, through the same reading');
});
