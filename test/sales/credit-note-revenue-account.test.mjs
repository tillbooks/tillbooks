/**
 * A13: a Gutschrift books its revenue leg on the account the INVOICE booked, not on the item's
 * current revenue account (found by the Artikel ux-benchmark, 22.11.2026).
 *
 * The defect: the credit note's poster resolved each line's revenue account live from
 * `item.revenue_account_id`. An item's account may change at any time, also after it was invoiced,
 * so "invoice on 3400, move the item to 3200, credit the invoice" debited 3200 while the sale sat
 * on 3400: 3400 kept revenue that was refunded and 3200 went negative. The pair must net to zero
 * on the account the sale was booked to.
 *
 * Synthetic data only, invented for this test.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { seedTaxCodes } from '../../dist/core/vat/index.js';
import {
  createDocument,
  issueInvoice,
  createCreditNote,
  issueCreditNote,
  getDocument,
  createItem,
  updateItem,
} from '../../dist/core/sales/index.js';
import { ledgerPorts, lockPeriod } from '../../dist/core/ledger/index.js';
import { recordExchangeRate } from '../../dist/core/fx/index.js';
import { createBackup, restoreBackup as restoreBackupUntyped, RESTORE_OR_IMPORT } from '../../dist/core/data/portability.js';
// Clause 5 re-cut 4.2: a load names its authority (no untyped fallback); a direct engine restore is the verb's own.
const restoreBackup = (d, i) => restoreBackupUntyped({ copyAuthority: RESTORE_OR_IMPORT, ...d }, i);
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

function setup(start = '2026-07-16T00:00:00.000Z') {
  const clock = { now: () => start };
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  const workspaceId = createWorkspace({ store, clock, ids }, { name: 'Beispiel GmbH' }).workspaceId;
  pinLegacyIssue(store.db, workspaceId); // Verkauf S1a (D232): an existing book (U3), this suite is not about the preflight
  const ctx = makeContext(store, {
    workspaceId, actor: 'user_1', clock, ids, ...ledgerPorts({ store, workspaceId, ids }),
  });
  seedTaxCodes(ctx);
  store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll' WHERE id = ?").run(workspaceId);
  store.db
    .prepare(`INSERT INTO contact (id, workspace_id, party_role, name, created_at) VALUES ('ct_1', ?, 'customer', 'Muster AG', ?)`)
    .run(workspaceId, start);
  return { ctx };
}

function accountId(ctx, number) {
  return ctx.store.db
    .prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?')
    .get(ctx.workspaceId, number).id;
}

function balance(ctx, number) {
  return ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS net
         FROM journal_line l JOIN account a ON a.id = l.account_id
         JOIN journal_entry e ON e.id = l.entry_id
        WHERE a.workspace_id = ? AND a.number = ? AND e.status = 'posted'`,
    )
    .get(ctx.workspaceId, number).net;
}

function itemOn(ctx, number, name = 'Beratung') {
  const item = createItem(ctx, {
    name, defaultUnitPriceMinor: 100000, defaultTaxCode: 'UST81', revenueAccountId: accountId(ctx, number),
  });
  assert.ok(item.ok, JSON.stringify(item));
  return item.item.id;
}

function issuedInvoice(ctx, lines, currency = 'CHF') {
  const doc = createDocument(ctx, { type: 'invoice', contactId: 'ct_1', currency, lines });
  assert.ok(doc.ok, JSON.stringify(doc));
  const issued = issueInvoice(ctx, { invoiceId: doc.document.id, idempotencyKey: `inv-${doc.document.id}` });
  assert.ok(issued.ok, JSON.stringify(issued));
  return getDocument(ctx, { documentId: doc.document.id }).document;
}

function credit(ctx, invoice, opts = {}, key = 'cn-1') {
  const cn = createCreditNote(ctx, { fromInvoiceId: invoice.id, idempotencyKey: key, ...opts });
  assert.ok(cn.ok, JSON.stringify(cn));
  const issued = issueCreditNote(ctx, { creditNoteId: cn.document.id, idempotencyKey: `${key}-issue` });
  assert.ok(issued.ok, JSON.stringify(issued));
  return cn.document.id;
}

test('a full Gutschrift after the item moved accounts reverses the account the invoice booked', () => {
  const { ctx } = setup();
  const item = itemOn(ctx, '3400');
  const invoice = issuedInvoice(ctx, [{ itemId: item, description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }]);
  assert.equal(balance(ctx, '3400'), -100000, 'the invoice credits 3400');

  const moved = updateItem(ctx, { itemId: item, patch: { revenueAccountId: accountId(ctx, '3200') } });
  assert.ok(moved.ok, JSON.stringify(moved));

  credit(ctx, invoice);
  assert.equal(balance(ctx, '3400'), 0, 'the sale and its credit net to zero on 3400');
  assert.equal(balance(ctx, '3200'), 0, '3200 was never part of this sale');
});

test('a partial Gutschrift by lines keeps each position on its own booked account', () => {
  const { ctx } = setup();
  const a = itemOn(ctx, '3400', 'A');
  const b = itemOn(ctx, '3600', 'B');
  const invoice = issuedInvoice(ctx, [
    { itemId: a, description: 'A', unitPriceMinor: 100000, taxCode: 'UST81' },
    { itemId: b, description: 'B', quantityMilli: 2000, unitPriceMinor: 25000, taxCode: 'UST81' },
  ]);
  // Swap the two items' accounts after the invoice posted.
  assert.ok(updateItem(ctx, { itemId: a, patch: { revenueAccountId: accountId(ctx, '3600') } }).ok);
  assert.ok(updateItem(ctx, { itemId: b, patch: { revenueAccountId: accountId(ctx, '3400') } }).ok);

  credit(ctx, invoice, { mode: 'partial', lines: [{ position: 2, quantityMilli: 1000 }] });
  assert.equal(balance(ctx, '3400'), -100000, 'position 1 (3400) untouched');
  assert.equal(balance(ctx, '3600'), -25000, 'position 2 (3600) credited by one unit');
});

test('a partial Gutschrift by amount apportions onto the booked accounts', () => {
  const { ctx } = setup();
  const item = itemOn(ctx, '3400');
  const invoice = issuedInvoice(ctx, [{ itemId: item, description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }]);
  assert.ok(updateItem(ctx, { itemId: item, patch: { revenueAccountId: accountId(ctx, '3200') } }).ok);

  credit(ctx, invoice, { mode: 'partial', amountMinor: 30000 });
  assert.equal(balance(ctx, '3200'), 0, '3200 was never part of this sale');
  assert.ok(balance(ctx, '3400') > -100000, 'the credit reduced 3400');
});

test('a line without an item books on 3200 on both sides', () => {
  const { ctx } = setup();
  const invoice = issuedInvoice(ctx, [{ description: 'frei', unitPriceMinor: 50000, taxCode: 'UST81' }]);
  credit(ctx, invoice);
  assert.equal(balance(ctx, '3200'), 0);
});

test('issue stamps the booked account on each invoice line; a draft carries none', () => {
  const { ctx } = setup();
  const item = itemOn(ctx, '3400');
  const draft = createDocument(ctx, {
    type: 'invoice', contactId: 'ct_1', currency: 'CHF',
    lines: [
      { itemId: item, description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' },
      { description: 'frei', unitPriceMinor: 5000, taxCode: 'UST81' },
    ],
  });
  assert.ok(draft.ok);
  const stamps = () => ctx.store.db
    .prepare('SELECT revenue_account_id AS a FROM document_line WHERE document_id = ? ORDER BY position')
    .all(draft.document.id).map((r) => r.a);
  assert.deepEqual(stamps(), [null, null]);
  assert.ok(issueInvoice(ctx, { invoiceId: draft.document.id, idempotencyKey: 'st-1' }).ok);
  assert.deepEqual(stamps(), [accountId(ctx, '3400'), accountId(ctx, '3200')]);
});

// --- Invoices issued before the stamp existed (the column reads NULL) ----------------------------

function unstamp(ctx, invoice) {
  ctx.store.db.prepare('UPDATE document_line SET revenue_account_id = NULL WHERE document_id = ?').run(invoice.id);
}

test('legacy invoice with one revenue account: the credit follows the posted entry, not the moved item', () => {
  const { ctx } = setup();
  const item = itemOn(ctx, '3400');
  const invoice = issuedInvoice(ctx, [{ itemId: item, description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }]);
  unstamp(ctx, invoice);
  assert.ok(updateItem(ctx, { itemId: item, patch: { revenueAccountId: accountId(ctx, '3200') } }).ok);

  credit(ctx, invoice);
  assert.equal(balance(ctx, '3400'), 0);
  assert.equal(balance(ctx, '3200'), 0);
});

test('legacy invoice with several revenue accounts: an unmoved item keeps its account', () => {
  const { ctx } = setup();
  const a = itemOn(ctx, '3400', 'A');
  const b = itemOn(ctx, '3600', 'B');
  const invoice = issuedInvoice(ctx, [
    { itemId: a, description: 'A', unitPriceMinor: 100000, taxCode: 'UST81' },
    { itemId: b, description: 'B', unitPriceMinor: 40000, taxCode: 'UST81' },
  ]);
  unstamp(ctx, invoice);
  credit(ctx, invoice);
  assert.equal(balance(ctx, '3400'), 0);
  assert.equal(balance(ctx, '3600'), 0);
});

test('legacy invoice with several revenue accounts and an item moved off them: matched by net', () => {
  const { ctx } = setup();
  const a = itemOn(ctx, '3400', 'A');
  const b = itemOn(ctx, '3600', 'B');
  const invoice = issuedInvoice(ctx, [
    { itemId: a, description: 'A', unitPriceMinor: 100000, taxCode: 'UST81' },
    { itemId: b, description: 'B', unitPriceMinor: 40000, taxCode: 'UST81' },
  ]);
  unstamp(ctx, invoice);
  assert.ok(updateItem(ctx, { itemId: a, patch: { revenueAccountId: accountId(ctx, '3200') } }).ok);

  credit(ctx, invoice);
  assert.equal(balance(ctx, '3400'), 0);
  assert.equal(balance(ctx, '3600'), 0);
  assert.equal(balance(ctx, '3200'), 0);
});

test('legacy, several accounts: an item moved onto ANOTHER position\'s account still credits its own (critic F1, P1)', () => {
  const { ctx } = setup();
  const a = itemOn(ctx, '3400', 'A');
  const b = itemOn(ctx, '3600', 'B');
  const invoice = issuedInvoice(ctx, [
    { itemId: a, description: 'A', unitPriceMinor: 100000, taxCode: 'UST81' },
    { itemId: b, description: 'B', unitPriceMinor: 40000, taxCode: 'UST81' },
  ]);
  unstamp(ctx, invoice);
  assert.ok(updateItem(ctx, { itemId: a, patch: { revenueAccountId: accountId(ctx, '3600') } }).ok);

  credit(ctx, invoice, { mode: 'partial', lines: [{ position: 1 }] });
  assert.equal(balance(ctx, '3400'), 0, 'position 1 booked 3400, so its credit reverses 3400');
  assert.equal(balance(ctx, '3600'), -40000, 'position 2 untouched');
});

test('legacy, several accounts: an item without an account at issue, given one later, reverses 3200 (critic F1, P2)', () => {
  const { ctx } = setup();
  const x = createItem(ctx, { name: 'X', defaultUnitPriceMinor: 100000, defaultTaxCode: 'UST81' });
  assert.ok(x.ok, JSON.stringify(x));
  const y = itemOn(ctx, '3400', 'Y');
  const invoice = issuedInvoice(ctx, [
    { itemId: x.item.id, description: 'X', unitPriceMinor: 100000, taxCode: 'UST81' },
    { itemId: y, description: 'Y', unitPriceMinor: 40000, taxCode: 'UST81' },
  ]);
  unstamp(ctx, invoice);
  assert.ok(updateItem(ctx, { itemId: x.item.id, patch: { revenueAccountId: accountId(ctx, '3400') } }).ok);

  credit(ctx, invoice);
  assert.equal(balance(ctx, '3200'), 0);
  assert.equal(balance(ctx, '3400'), 0);
});

test('legacy, several accounts: two positions with the same net on different accounts are refused, not guessed', () => {
  const { ctx } = setup();
  const a = itemOn(ctx, '3600', 'A');
  const b = itemOn(ctx, '3400', 'B');
  const invoice = issuedInvoice(ctx, [
    { itemId: a, description: 'A', unitPriceMinor: 100000, taxCode: 'UST81' },
    { itemId: b, description: 'B', unitPriceMinor: 100000, taxCode: 'UST81' },
  ]);
  unstamp(ctx, invoice);
  const cn = createCreditNote(ctx, { fromInvoiceId: invoice.id, mode: 'partial', lines: [{ position: 1 }], idempotencyKey: 'mm-1' });
  assert.ok(cn.ok, JSON.stringify(cn));
  const refused = issueCreditNote(ctx, { creditNoteId: cn.document.id, idempotencyKey: 'mm-1-issue' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'revenue_account_unknown');
  assert.equal(refused.position, 1);
  assert.equal(getDocument(ctx, { documentId: cn.document.id }).document.status, 'draft');
  assert.equal(balance(ctx, '3600'), -100000, 'nothing posted');
  assert.equal(balance(ctx, '3400'), -100000, 'nothing posted');
});

test('legacy invoice after a backup restore (rows re-inserted in account order): still the booked account', () => {
  const { ctx } = setup();
  const a = itemOn(ctx, '3600', 'A');
  const b = itemOn(ctx, '3400', 'B');
  const invoice = issuedInvoice(ctx, [
    { itemId: a, description: 'A', unitPriceMinor: 100000, taxCode: 'UST81' },
    { itemId: b, description: 'B', unitPriceMinor: 40000, taxCode: 'UST81' },
  ]);
  unstamp(ctx, invoice);
  const dir = mkdtempSync(join(tmpdir(), 'till-cn-restore-'));
  try {
    const deps = { store: ctx.store, clock: ctx.clock, ids: ctx.ids, actor: 'user_1', backupDir: join(dir, 'b') };
    const backup = createBackup(deps, { workspaceId: ctx.workspaceId, idempotencyKey: 'bk' });
    assert.ok(backup.ok, JSON.stringify(backup));
    const restored = restoreBackup(deps, { source: backup.artifactRef, newWorkspaceName: 'Kopie AG', confirmed: true });
    assert.ok(restored.ok, JSON.stringify(restored));
    const r = makeContext(ctx.store, {
      workspaceId: restored.workspaceId, actor: 'user_1', clock: ctx.clock, ids: ctx.ids,
      ...ledgerPorts({ store: ctx.store, workspaceId: restored.workspaceId, ids: ctx.ids }),
    });
    const rinv = ctx.store.db
      .prepare("SELECT id FROM document WHERE workspace_id = ? AND type = 'invoice'")
      .get(restored.workspaceId);
    credit(r, rinv, { mode: 'partial', lines: [{ position: 1 }] }, 'rs-1');
    assert.equal(balance(r, '3600'), 0, 'position 1 booked 3600');
    assert.equal(balance(r, '3400'), -40000, 'position 2 untouched');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a refused invoice issue rolls the stamp back with everything else', () => {
  const { ctx } = setup();
  const item = itemOn(ctx, '3400');
  const draft = createDocument(ctx, {
    type: 'invoice', contactId: 'ct_1', currency: 'CHF',
    lines: [{ itemId: item, description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }],
  });
  assert.ok(draft.ok);
  assert.ok(lockPeriod(ctx, { period: '2026-07', kind: 'hard', idempotencyKey: 'lk' }).ok);
  const refused = issueInvoice(ctx, { invoiceId: draft.document.id, idempotencyKey: 'rb-1' });
  assert.equal(refused.ok, false);
  const stamp = ctx.store.db.prepare('SELECT revenue_account_id AS a FROM document_line WHERE document_id = ?').get(draft.document.id).a;
  assert.equal(stamp, null);
});

test('a EUR invoice credited after the item moved reverses the booked account, in base CHF too', () => {
  const { ctx } = setup();
  assert.ok(recordExchangeRate(ctx, {
    baseCurrency: 'EUR', rate: '0.9137', asOf: '2026-07-15', source: 'manual',
    method: 'daily', provenance: 'T', idempotencyKey: 'fx',
  }).ok);
  const item = itemOn(ctx, '3400');
  const invoice = issuedInvoice(ctx, [{ itemId: item, description: 'Beratung', quantityMilli: 3000, unitPriceMinor: 3333, taxCode: 'UST81' }], 'EUR');
  assert.ok(updateItem(ctx, { itemId: item, patch: { revenueAccountId: accountId(ctx, '3200') } }).ok);

  credit(ctx, invoice);
  const base = (number) => ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS net
         FROM journal_line l JOIN account a ON a.id = l.account_id
         JOIN journal_entry e ON e.id = l.entry_id
        WHERE a.workspace_id = ? AND a.number = ? AND e.status = 'posted'`,
    )
    .get(ctx.workspaceId, number).net;
  assert.equal(balance(ctx, '3400'), 0);
  assert.equal(base('3400'), 0);
  assert.equal(base('3200'), 0);
});
