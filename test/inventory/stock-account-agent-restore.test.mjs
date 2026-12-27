// An agent's restore takes the books from the backup and the settings from the book as it stands today (G04 item 9). The stock account
// is a fact of those books: the copy names the one its freight and valuations stand on, as a person's restore does, so it can be valued
// (critic of 24.12.2026, N1). Synthetic data only.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { mintWorkspace } from '../api/support.mjs';

const KEY = 'inventory.control_account';
const must = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 600));
  return r;
};

/** A company on disk with two goods receipt lines of 10 pieces at CHF 100.00, whose agent may restore a backup. */
function within(fn) {
  return () => {
    const dir = mkdtempSync(join(tmpdir(), 'till-stock-restore-'));
    mkdirSync(join(dir, 'main'));
    const before = process.env.TILL_DB_PATH;
    process.env.TILL_DB_PATH = join(dir, 'main', 'till.db');
    let now = Date.parse('2026-12-22T09:00:00Z');
    const clock = { now: () => new Date((now += 1000)).toISOString() };
    const store = new SqliteStore({ location: process.env.TILL_DB_PATH, clock });
    try {
      const deps = { store, clock, ids: systemIdGen, embedder: true, supportDir: join(dir, 'support'), backupDir: join(dir, 'backups') };
      const person = { ...deps, actor: 'studio', identitySource: 'local_client' };
      const book = mintWorkspace(person, 'Muster AG', 'ws').workspaceId;
      const { db } = store;
      let n = 0;
      const call = (verb, input = {}, workspaceId = book) => getAction(verb).run(person, { workspaceId, idempotencyKey: `k${(n += 1)}`, ...input });
      const acc = (number, ws = book) => db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ws, number).id;
      const supplierContactId = must(call('create_contact', { partyRole: 'vendor', name: 'Muster Lieferant' })).contact.id;
      const itemId = must(call('create_item', { name: 'Musterware', defaultUnitPriceMinor: 2000, trackStock: true })).item.id;
      const defaultLocationId = must(call('stock_location_upsert', { name: 'Musterlager' })).location.id;
      const { poId } = must(call('po_upsert', { supplierContactId, lines: [1, 2].map(() => ({ itemId, qty: 10, unitPriceRappen: 10000 })) }));
      must(call('po_send', { poId }));
      const grId = must(call('goods_receipt_create', { poId, receivedAt: '2026-03-10', defaultLocationId })).goodsReceipt.id;
      const poLines = db.prepare('SELECT id FROM po_line WHERE po_id = ? ORDER BY rowid').all(poId);
      must(call('goods_receipt_upsert_lines', { grId, ops: poLines.map(({ id: poLineId }) => ({ op: 'add', poLineId, qty: 10 })) }));
      must(call('goods_receipt_post', { grId }));
      must(call('invite_member', { email: 'k.b@muster.example', role: 'viewer' }));
      must(call('settings_set', { key: 'access.agent_restore', value: 'on', reason: 'Probe' }));
      fn({
        db, call, book, acc,
        /** Freight of CHF 100.00 on the first goods receipt line no voucher stands on. */
        voucher: (effectiveDate, ws = book) => {
          const line = db.prepare(`SELECT id FROM goods_receipt_doc_line WHERE workspace_id = ? AND id NOT IN (SELECT goods_receipt_line_id FROM landed_cost_target) ORDER BY rowid`).get(ws).id;
          return call('landed_cost_voucher_create', { costLines: [{ componentType: 'freight', amountMinor: 10000 }], targetGrLineIds: [line], effectiveDate, clearingAccountId: acc('2300', ws) }, ws);
        },
        set: (value, ws = book) => call('settings_set', { key: KEY, value, reason: 'Neuer Kontenplan' }, ws),
        named: (ws = book) => must(call('settings_get', { key: KEY }, ws)).setting.value,
        backup: () => must(call('create_backup')).artifactRef,
        restore: (source, who = 'agent') => must(getAction('restore_backup').run(who === 'agent' ? { ...deps, actor: 'agent' } : person, { source, newWorkspaceName: `Kopie ${(n += 1)}`, confirmed: true, idempotencyKey: `k${(n += 1)}`, ...(who === 'agent' ? { reason: 'Stand prüfen' } : {}) })),
      });
    } finally {
      store.close();
      if (before === undefined) delete process.env.TILL_DB_PATH;
      else process.env.TILL_DB_PATH = before;
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

for (const byHand of [false, true]) {
  test(`the stock account moved since the backup: the agent's copy names the one its freight stands on and is valued${byHand ? ', with an entry by hand on the new one' : ''}`, within((w) => {
    const { id } = must(w.voucher('2026-04-10')).voucher;
    must(w.call('landed_cost_allocate_confirm', { voucherId: id }));
    if (byHand) must(w.call('post_entry', { date: '2026-02-01', description: 'Umbuchung', source: 'manual', lines: [{ account: w.acc('1300'), debit: 5000 }, { account: w.acc('2800'), credit: 5000 }] }));
    const source = w.backup();
    must(w.call('landed_cost_reverse', { voucherId: id }));
    must(w.set('1300'));
    must(w.call('settings_set', { key: 'checklists.attention_window_days', value: 20 }));

    const copy = w.restore(source);
    assert.equal(w.named(), '1300', 'the book itself is untouched');
    assert.equal(w.named(copy.workspaceId), '1200');
    assert.equal(must(w.call('settings_get', { key: 'checklists.attention_window_days' }, copy.workspaceId)).setting.value, 20, 'a rule still follows the book of today');
    assert.ok(!JSON.stringify(copy).includes(KEY), 'the answer names no setting the restore left alone');
    const run = must(w.call('inventory_valuation_create', { asOf: '2026-04-30' }, copy.workspaceId));
    const other = must(w.call('inventory_valuation_create', { asOf: '2026-04-30' }, w.restore(source, 'person').workspaceId));
    assert.equal(run.run.totalValueRappen, 210000, 'the goods and the freight on them');
    assert.deepEqual([other.run.totalValueRappen, other.run.deltaRappen], [210000, run.run.deltaRappen], 'as a person restores it');
  }));
}

test('a move by hand after a closed year stays one in the copy: the next freight goes on the new account there too', within((w) => {
  const { id } = must(w.voucher('2026-04-10')).voucher;
  must(w.call('landed_cost_allocate_confirm', { voucherId: id }));
  w.db.prepare("INSERT INTO period_lock (workspace_id, period, kind, locked_at, locked_by, reason) VALUES (?, '2026', 'hard', '2026-12-22T09:00:00.000Z', 'studio', 'year_close')").run(w.book);
  must(w.set('1300'));
  const source = w.backup();
  must(w.set('1200'));
  const copy = w.restore(source).workspaceId;
  assert.equal(w.named(copy), '1300');
  const { voucher } = must(w.voucher('2027-04-10', copy));
  assert.equal(voucher.inventoryAccountId, w.acc('1300', copy));
}));
