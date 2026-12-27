/**
 * NO LINE THAT POSTS TODAY IS REFUSED BY THE DOOR (G24 US-G24.46, slice K6b; the guarantee's own test, critic K6B-L5).
 *
 *  1. Every explicit-line shape the golden journal holds, posted through the door (`postEvent`) in one book and
 *     through the primitive it hands over to (`postEntry`) in a twin book: the same answer and the same journal, line
 *     for line. The door has no refusal of its own, so a K9a rule that refused a line posting today reds here by shape.
 *  2. The three shapes the spec names, each through its real poster and the door: the Kassenbuch's Privatbezug on the
 *     equity 2850, a voucher sale on the liability 2030, and round 2's customer payment of 1'081.00 into 1210 under
 *     `payments.money_accounts = any_asset` (Dr 1210 / Cr 1100), each seen at the hand-over under its declared event.
 *
 * Synthetic by construction: fresh books, invented amounts; the shapes are read from the committed golden journal,
 * itself recorded from the synthetic conformance corpus.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { postEntry } from '../../dist/core/ledger/postEntry.js';
import { observePostingDoorForTests, postEvent } from '../../dist/core/ledger/postingRules/door.js';
import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { configureVat } from '../../dist/core/vat/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { setup, issueInvoice, GROSS_MINOR } from '../payments/support.mjs';
import { journalOf } from '../support/golden-journal.mjs';

const GOLDEN = JSON.parse(readFileSync(fileURLToPath(new URL('./golden-journal.json', import.meta.url)), 'utf8'));

/** Every distinct line shape of the golden journal: account, side, currency, tax code, supply date, cost center. */
function goldenShapes() {
  const shapes = new Map();
  for (const group of Object.values(GOLDEN)) {
    for (const v of Object.values(group)) {
      for (const entry of v.journal ?? []) {
        for (const [account, d, c, , , cur, tc, , , cc, sd] of entry[4]) {
          const side = d > 0 ? 'debit' : 'credit';
          const key = JSON.stringify([account, side, cur, tc, cc !== null, sd !== null]);
          if (!shapes.has(key)) shapes.set(key, { account, side, cur, tc, cc: cc !== null, sd: sd !== null });
        }
      }
    }
  }
  return [...shapes.values()];
}

/** A fresh book with VAT on, as the corpus has it; twins are built the same way, so their ids run in step. */
function book() {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, 'Muster Handel GmbH', 'ws-shapes');
  const ctx = makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
  assert.equal(configureVat(ctx, { method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: 'vat' }).ok, true);
  /** An account the corpus created on first use (2030 by a voucher sale, say), added to the fresh chart by its class. */
  const ensure = (number) => {
    if (deps.store.db.prepare('SELECT 1 FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number) !== undefined) return;
    const type = number.startsWith('28') || number.startsWith('29') ? 'equity' : number[0] === '1' ? 'asset' : number[0] === '2' ? 'liability' : number[0] === '3' ? 'revenue' : 'expense';
    deps.store.db
      .prepare('INSERT INTO account (id, workspace_id, number, name, type, vat_code_default, cost_center_allowed) VALUES (?, ?, ?, ?, ?, NULL, 0)')
      .run(`acc-${number}-${workspaceId}`, workspaceId, number, `Konto ${number}`, type);
  };
  return { deps, workspaceId, accId, ctx, ensure };
}

/** One shape as a balanced two-line entry against 1020 (1000 when the shape is on 1020 itself). */
function inputOf(b, shape, i) {
  const counter = shape.account === '1020' ? '1000' : '1020';
  const amount = 10000;
  const line = { account: b.accId(shape.account), [shape.side]: amount, ...(shape.tc !== null ? { taxCode: shape.tc } : {}), ...(shape.sd ? { supplyDate: '2026-07-01' } : {}) };
  const other = { account: b.accId(counter), [shape.side === 'debit' ? 'credit' : 'debit']: amount };
  return { date: '2026-07-01', source: 'manual', description: `Form ${i}`, lines: [line, other], idempotencyKey: `shape-${i}`, ...(shape.cur !== 'CHF' ? { currency: shape.cur, fxRate: '0.95' } : {}) };
}

test('every explicit-line shape of the golden journal: the door answers and posts exactly what its primitive does', () => {
  const viaDoor = book();
  const viaPrimitive = book();
  const shapes = goldenShapes().filter((s) => !s.cc);
  for (const s of shapes) {
    viaDoor.ensure(s.account);
    viaPrimitive.ensure(s.account);
  }
  assert.ok(shapes.length >= 60, `the golden journal holds the shapes (${shapes.length})`);
  const posted = [];
  shapes.forEach((shape, i) => {
    const a = postEvent(viaDoor.ctx, 'payment received', inputOf(viaDoor, shape, i));
    const b = postEntry(viaPrimitive.ctx, inputOf(viaPrimitive, shape, i));
    assert.deepEqual(a, b, `${JSON.stringify(shape)}: the door answers as its primitive`);
    if (a.ok) posted.push(`${shape.account}:${shape.side}`);
  });
  assert.deepEqual(journalOf(viaDoor.deps.store, viaDoor.workspaceId), journalOf(viaPrimitive.deps.store, viaPrimitive.workspaceId), 'the same journal, line for line');
  for (const must of ['2850:debit', '2850:credit', '2030:credit', '1100:debit', '1100:credit', '2200:credit']) assert.ok(posted.includes(must), `${must} posts through the door (${posted.length} shapes posted)`);
});

/** Record every hand-over while `fn` runs. */
function observed(fn) {
  const seen = [];
  observePostingDoorForTests((s) => seen.push(s));
  try {
    return { result: fn(), seen };
  } finally {
    observePostingDoorForTests(null);
  }
}

test("the spec's named shapes post through their real poster and the door: 2850, 2030, and 1210 under any_asset", () => {
  // The Kassenbuch's Privatbezug of an Einzelfirma: Dr 2850 200.00 / Cr 1000 200.00 (`cash.private_account.*`).
  {
    const deps = { ...freshDeps(), actor: 'studio' };
    const { workspaceId } = mintWorkspace(deps, 'Beispiel Laden', 'ws-2850');
    const call = (name, input) => getAction(name).run(deps, { workspaceId, ...input });
    assert.equal(call('vat_seed_defaults', {}).ok, true);
    assert.equal(call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' }).ok, true);
    assert.equal(call('book_cash_entry', { direction: 'in', amountMinor: 100000, date: '2026-03-02', reasonId: 'bankbezug', party: 'Beispielbank AG', idempotencyKey: 'c-0' }).ok, true);
    const { result, seen } = observed(() => call('book_cash_entry', { direction: 'out', amountMinor: 20000, date: '2026-03-03', reasonId: 'privatbezug', party: 'Inhaberin', purpose: 'Privatbezug März', idempotencyKey: 'c-1' }));
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(seen.map((s) => s.event), ['cash entry booked']);
    const legs = deps.store.db.prepare('SELECT a.number, l.debit_minor AS d, l.credit_minor AS c FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY l.rowid').all(result.entryId);
    assert.deepEqual(legs.map((l) => [l.number, l.d, l.c]), [['2850', 20000, 0], ['1000', 0, 20000]]);
  }
  // A value voucher sold for cash: Cr 2030 50.00, no VAT.
  {
    const deps = freshDeps();
    const { workspaceId } = mintWorkspace(deps, 'Blumen Beispiel GmbH', 'ws-2030');
    const h = { ...deps, actor: 'studio' };
    const call = (name, input) => getAction(name).run(h, { workspaceId, ...input });
    const ctx = makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
    assert.equal(configureVat(ctx, { method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: 'vat' }).ok, true);
    assert.equal(call('settings_set', { key: 'vouchers.enabled', value: 'on', reason: 'test', idempotencyKey: 'vou-on' }).ok, true);
    const { result, seen } = observed(() => call('sell_voucher', { day: '2026-03-02', number: 'G-1', amountMinor: 5000, tender: 'cash', idempotencyKey: 'v1' }));
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(seen.map((s) => s.event), ['voucher sold']);
    const on2030 = deps.store.db
      .prepare("SELECT l.debit_minor AS d, l.credit_minor AS c, l.tax_code AS tc FROM journal_line l JOIN account a ON a.id = l.account_id JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND a.number = '2030'")
      .all(workspaceId);
    assert.deepEqual(on2030, [{ d: 0, c: 5000, tc: null }]);
  }
  // Round 2 (A): under `any_asset` a customer payment of 1'081.00 into 1210 posts Dr 1210 / Cr 1100 1'081.00.
  {
    const t = setup();
    assert.equal(settingsSet(t.ctx, { key: 'payments.money_accounts', value: 'any_asset', idempotencyKey: 's-any' }).ok, true);
    let k1210 = t.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1210'").get(t.workspaceId)?.id;
    if (k1210 === undefined) {
      k1210 = `acc-1210-${t.workspaceId}`;
      t.store.db.prepare("INSERT INTO account (id, workspace_id, number, name, type, vat_code_default, cost_center_allowed) VALUES (?, ?, '1210', 'Rohstoffe', 'asset', NULL, 0)").run(k1210, t.workspaceId);
    }
    const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'inv-1210' });
    assert.equal(GROSS_MINOR, 108100);
    const { result, seen } = observed(() =>
      recordPayment(t.ctx, { direction: 'incoming', date: '2026-07-19', amountMinor: GROSS_MINOR, bankAccountId: k1210, allocations: [{ documentId: inv.id, amountMinor: GROSS_MINOR }], intent: PAYMENT_INTENTS.record, idempotencyKey: 'p-1210' }),
    );
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(seen.map((s) => s.event), ['payment received']);
    const entryId = t.store.db.prepare("SELECT id FROM journal_entry WHERE workspace_id = ? ORDER BY rowid DESC LIMIT 1").get(t.workspaceId).id;
    const legs = t.store.db.prepare('SELECT a.number, l.debit_minor AS d, l.credit_minor AS c FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY l.rowid').all(entryId);
    assert.deepEqual(legs.map((l) => [l.number, l.d, l.c]), [['1210', 108100, 0], ['1100', 0, 108100]]);
  }
});
