// @ts-nocheck
/**
 * D234 W3 (area 09, pj-bill-race): the same hours are billed once, even with two writers on one book file (D12:
 * the Studio and an agent). Both writers, B02's hourly billing and B04's Mandat draw, read eligibility BEFORE their
 * transaction; the race is that read going stale. Each test opens two connections on one file and lets the other
 * writer bill the hours between the first writer's read and its transaction (a one-shot hook on the first
 * writer's `rememberIdempotent`, which is where its transaction starts). The one claim (`src/core/time/claim.ts`)
 * must then refuse `already_billed`, roll the second draft back and memoise nothing. Since critic 0424 (hole 6) the
 * Mandat draw reads its eligibility inside its own transaction, so for it the claim landing first is simply seen.
 * Synthetic book (Atelier Feldmann GmbH, Gärtnerei Lindenhof).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { getAction } from '../../dist/api/registry.js';
import { claimTimeEntries } from '../../dist/core/time/claim.js';
import { w0World, mandat, approvedEntry } from '../retainers/w0-support.mjs';

function twoWriters(tag) {
  const dir = mkdtempSync(join(tmpdir(), 'till-claim-race-'));
  const location = join(dir, 'book.db');
  const state = { t: '2026-07-16T09:00:00.000Z' };
  const clock = { now: () => state.t };
  const a = w0World({ tag, store: new SqliteStore({ location, clock }), ids: systemIdGen });
  a.state = state;
  // D239 pj-acct-vat-missing: a VAT-registered book bills hours only with a code; the hours account carries one.
  a.store.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '3400'").run(a.workspaceId);
  const storeB = new SqliteStore({ location, clock });
  const ctxB = makeContext(storeB, { workspaceId: a.workspaceId, actor: 'user_1', clock, ids: systemIdGen, ...ledgerPorts({ store: storeB, workspaceId: a.workspaceId, ids: systemIdGen }) });
  const callB = (verb, input) => getAction(verb).run(ctxB, { workspaceId: a.workspaceId, ...input });
  /** Run `other` once, right where A's next transaction starts (after A's eligibility read). */
  const between = (other) => {
    const store = a.store;
    const original = store.rememberIdempotent.bind(store);
    let armed = true;
    store.rememberIdempotent = (...args) => {
      if (armed) {
        armed = false;
        other();
      }
      return original(...args);
    };
  };
  const close = () => {
    a.store.close();
    storeB.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { a, ctxB, callB, between, close, storeB };
}

const invoices = (store, ws) => store.db.prepare("SELECT COUNT(*) AS n FROM document WHERE workspace_id = ? AND type = 'invoice'").get(ws).n;
const memo = (store, ws, key) => store.db.prepare('SELECT COUNT(*) AS n FROM idempotency WHERE workspace_id = ? AND key = ?').get(ws, key).n;
const entryRow = (store, id) => store.db.prepare('SELECT status, invoice_line_id FROM time_entry WHERE id = ?').get(id);

test('hourly twice: the second draft of the same hours refuses already_billed and leaves no second draft or memo', () => {
  const { a, callB, between, close, storeB } = twoWriters('cr1');
  try {
    const e = approvedEntry(a, 90, '2026-06-10');
    between(() => {
      const first = callB('billing_generate_invoice', { contactId: a.contactId, timeEntryIds: [e], idempotencyKey: 'cr1-b' });
      assert.equal(first.ok, true, JSON.stringify(first));
    });
    const second = a.call('billing_generate_invoice', { contactId: a.contactId, timeEntryIds: [e], idempotencyKey: 'cr1-a' });
    assert.equal(second.ok, false, JSON.stringify(second));
    assert.equal(second.error, 'already_billed');
    assert.deepEqual(second.entryIds, [e]);
    assert.equal(invoices(storeB, a.workspaceId), 1, 'one draft carries the hours');
    assert.equal(memo(a.store, a.workspaceId, 'cr1-a'), 0, 'the refused act memoised nothing');
    const line = storeB.db.prepare("SELECT l.id FROM document_line l JOIN document d ON d.id = l.document_id WHERE d.workspace_id = ? AND d.type = 'invoice'").all(a.workspaceId);
    assert.equal(line.length, 1);
    assert.equal(entryRow(storeB, e).invoice_line_id, line[0].id, 'the entry points at the first draft');
  } finally {
    close();
  }
});

test('hourly, then the Mandat: a Mandat created and drawn meanwhile wins, the hourly draft rolls back', () => {
  const { a, callB, between, close, storeB } = twoWriters('cr2');
  try {
    const e = approvedEntry(a, 150, '2026-06-10');
    between(() => {
      const m = callB('retainer_create', { contactId: a.contactId, projectId: a.projectId, period: 'monthly', feeRappen: 250000, includedHours: 1, rollover: false, startsOn: '2026-06-01', taxCode: 'UST81', idempotencyKey: 'cr2-m' });
      assert.equal(m.ok, true, JSON.stringify(m));
      const drawn = callB('retainer_generate_invoice', { retainerId: m.retainer.id, periodKey: '2026-06', idempotencyKey: 'cr2-g' });
      assert.equal(drawn.ok, true, JSON.stringify(drawn));
    });
    const hourly = a.call('billing_generate_invoice', { contactId: a.contactId, timeEntryIds: [e], idempotencyKey: 'cr2-a' });
    assert.equal(hourly.error, 'already_billed', JSON.stringify(hourly));
    assert.equal(invoices(storeB, a.workspaceId), 1, 'only the Mandat invoice');
    assert.equal(entryRow(storeB, e).status, 'billed');
  } finally {
    close();
  }
});

test('the Mandat, then hourly: hours claimed by the other writer before the Mandat transaction are not drawn again', () => {
  const { a, ctxB, between, close, storeB } = twoWriters('cr3');
  try {
    const id = mandat(a);
    const e = approvedEntry(a, 150, '2026-06-10');
    // Hourly billing excludes time a running Mandat covers, so the other writer here is its claim itself, on the
    // other connection: the same conditional write hourly billing runs inside its transaction.
    between(() => {
      storeB.tx(() => assert.equal(claimTimeEntries(ctxB, [{ entryId: e, invoiceLineId: null }]), null));
    });
    // Critic 0424 (hole 6): the Mandat now reads its eligible time INSIDE its IMMEDIATE transaction, so the claim
    // that landed first is seen: the draft bills the fee alone and never draws the claimed hours a second time.
    const drawn = a.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'cr3-g' });
    assert.equal(drawn.ok, true, JSON.stringify(drawn));
    assert.equal(drawn.overCapMinutes, 0);
    assert.equal(invoices(storeB, a.workspaceId), 1, 'the fee draft');
    assert.equal(storeB.db.prepare("SELECT COUNT(*) AS n FROM retainer_draws WHERE workspace_id = ? AND time_entry_id = ?").get(a.workspaceId, e).n, 0, 'no draw of the claimed hours');
    assert.deepEqual({ ...entryRow(storeB, e) }, { status: 'billed', invoice_line_id: null }, 'billed once, by the other writer');
  } finally {
    close();
  }
});

test('the claim refuses a second claim of the same entries in one book, and a foreign workspace never matches', () => {
  const { a, ctxB, close, storeB } = twoWriters('cr4');
  try {
    const e = approvedEntry(a, 60, '2026-06-10');
    storeB.tx(() => assert.equal(claimTimeEntries(ctxB, [{ entryId: e, invoiceLineId: null }]), null));
    const again = storeB.tx(() => claimTimeEntries(ctxB, [{ entryId: e, invoiceLineId: null }]));
    assert.equal(again.error, 'already_billed');
    const foreign = { ...ctxB, workspaceId: 'ws_other' };
    storeB.db.prepare("UPDATE time_entry SET status = 'approved' WHERE id = ?").run(e);
    assert.equal(storeB.tx(() => claimTimeEntries(foreign, [{ entryId: e, invoiceLineId: null }])).error, 'already_billed');
  } finally {
    close();
  }
});
