// @ts-nocheck
// A47 generations 52 and 53: a book from before asks a bank account of every Anzahlung. Opened by this TILL its rows keep
// their values, and an Anzahlungsrechnung, which has no bank account, can be posted. A real file on disk, all names invented.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { invoiceWorld } from '../support/prepayment-world.mjs';
import { registerAccessGate } from '../../dist/core/access/accessGate.js';

const bankAsked = (db) => db.pragma('table_info(supplier_prepayment)').find((x) => x.name === 'bank_account_id').notnull;

test('a book of generation 51 opens, keeps its Anzahlungen, and takes one that came with an invoice', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-prepayment-g53-'));
  const location = join(dir, 'till.db');
  try {
    const b = invoiceWorld();
    b.must('create_supplier_prepayment', { vendorId: b.vend, date: '2026-03-15', amountMinor: 324300, bankAccountId: b.acc('1020') });
    writeFileSync(location, b.db.serialize());
    const old = new Database(location);
    registerAccessGate(old);
    old.pragma('foreign_keys = OFF');
    const now = old.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'supplier_prepayment'").get().sql;
    // As it stood before: every Anzahlung a transfer, no bill, no rate and no francs beside the amount.
    const before = now
      .replace(/^.*(--|source_bill_id|fx_rate|base_amount_minor).*\n/gm, '')
      .replace(/(created_at\s+TEXT NOT NULL),/, '$1')
      .replace(/(bank_account_id\s+TEXT)/, '$1 NOT NULL');
    assert.notEqual(before, now);
    const { source_bill_id: _bill, fx_rate: _rate, base_amount_minor: _base, ...row } = old.prepare('SELECT * FROM supplier_prepayment').get();
    old.exec('DROP TABLE supplier_prepayment');
    old.exec(before);
    old.prepare(`INSERT INTO supplier_prepayment (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map((k) => `@${k}`).join(', ')})`).run(row);
    assert.equal(bankAsked(old), 1);
    old.pragma('user_version = 51');
    old.close();

    for (let opened = 0; opened < 2; opened += 1) {
      const store = new SqliteStore({ location });
      assert.equal(store.db.pragma('user_version', { simple: true }), SCHEMA_GENERATION);
      assert.equal(bankAsked(store.db), 0);
      assert.deepEqual(store.db.prepare('SELECT * FROM supplier_prepayment').all(), [{ ...row, source_bill_id: null, fx_rate: null, base_amount_minor: null }]);
      // An Anzahlung from an invoice has no bank account. Undone, so that the second opening reads the same rows.
      store.db.pragma('foreign_keys = OFF'); // the bill itself is beside the point
      const without = store.db.transaction(() => {
        const next = { ...row, id: 'sp_without', entry_id: 'entry_of_bill', bank_account_id: null, source_bill_id: 'bill_1' };
        store.db.prepare(`INSERT INTO supplier_prepayment (${Object.keys(next).join(', ')}) VALUES (${Object.keys(next).map((k) => `@${k}`).join(', ')})`).run(next);
        throw new Error('undo');
      });
      assert.throws(without, /undo/);
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
