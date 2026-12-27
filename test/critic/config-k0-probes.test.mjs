// @ts-nocheck
/**
 * Critic probes for G24 slice K0 (`claude/build-config-k0`), written by the non-author code critic.
 * Report: docs/planning/critics/config-k0-code-critic.md. A probe that shows an open defect is marked `todo`
 * (it runs and reports, it does not turn the gate red); the defect it names is in the report.
 *
 * SYNTHETIC BY CONSTRUCTION: every workspace, name and amount here is invented.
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
import { transitionDocument } from '../../dist/core/sales/index.js';
import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { withinAutomationFire } from '../../dist/core/access/accessWrite.js';
import { getAction } from '../../dist/api/registry.js';
import { configApply } from '../../dist/core/customization/package/package.js';
import { setup, issueInvoice, GROSS_MINOR } from '../payments/support.mjs';
import { fixture, SCENARIOS } from '../api/conformance-contract.mjs';

const on = (store, t, actor) =>
  makeContext(store, { workspaceId: t.workspaceId, actor, clock: t.clock, ids: systemIdGen, ...ledgerPorts({ store, workspaceId: t.workspaceId, ids: systemIdGen }) });
const one = (t, sql, ...args) => t.store.db.prepare(sql).get(t.workspaceId, ...args);

function atNextTransaction(store, interloper) {
  const orig = store.tx.bind(store);
  let armed = true;
  store.tx = (fn) => {
    if (armed) {
      armed = false;
      interloper();
    }
    return orig(fn);
  };
  return () => {
    store.tx = orig;
  };
}

function twoConnections() {
  const dir = mkdtempSync(join(tmpdir(), 'till-k0-critic-'));
  const location = join(dir, 'book.db');
  const t = setup({ location });
  const storeB = new SqliteStore({ location, clock: t.clock });
  return {
    t,
    b: on(storeB, t, 'user_1'),
    close: () => {
      t.store.close();
      storeB.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const payFull = (t, ctx, invId, key) =>
  recordPayment(ctx, {
    direction: 'incoming',
    date: '2026-07-19',
    amountMinor: GROSS_MINOR,
    bankAccountId: t.bankId,
    counterpartyId: t.customerId,
    allocations: [{ documentId: invId, amountMinor: GROSS_MINOR }],
    intent: PAYMENT_INTENTS.record,
    idempotencyKey: key,
  });

// --- Finding H1: pay vs cancel, two connections -------------------------------------------------------------------

test('H1 probe: B cancels the invoice the moment A\'s payment opens its transaction: A must not overwrite cancelled', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'h1-inv' });
    const restore = atNextTransaction(t.store, () => {
      const b = transitionDocument(w.b, { documentId: inv.id, to: 'cancelled', idempotencyKey: 'h1-b' });
      assert.equal(b.ok, true, `writer B: ${JSON.stringify(b)}`);
    });
    let res;
    try {
      res = payFull(t, t.ctx, inv.id, 'h1-pay');
    } finally {
      restore();
    }
    const status = one(t, 'SELECT status FROM document WHERE workspace_id = ? AND id = ?', inv.id).status;
    const payments = one(t, "SELECT COUNT(*) AS n FROM payment WHERE workspace_id = ? AND status = 'posted'").n;
    assert.equal(status, 'cancelled', `the cancelled invoice now reads ${status} (payment answered ${JSON.stringify(res).slice(0, 160)})`);
    assert.equal(res.ok, false, 'a payment allocated to an invoice cancelled under it was accepted');
    assert.equal(payments, 0, 'a payment was posted against the cancelled invoice');
  } finally {
    w.close();
  }
});

test('H1 control: A cancels while B pays the invoice in between: A is refused status_changed (the K0 fix holds this side)', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'h1c-inv' });
    const restore = atNextTransaction(t.store, () => {
      const b = payFull(t, w.b, inv.id, 'h1c-pay');
      assert.equal(b.ok, true, `writer B: ${JSON.stringify(b)}`);
    });
    let res;
    try {
      res = transitionDocument(t.ctx, { documentId: inv.id, to: 'cancelled', idempotencyKey: 'h1c-a' });
    } finally {
      restore();
    }
    assert.equal(res.ok, false, JSON.stringify(res).slice(0, 200));
    assert.equal(res.error, 'status_changed');
    assert.equal(res.current, 'settled');
  } finally {
    w.close();
  }
});

// --- Finding M1: a rule voids a posted vendor bill ----------------------------------------------------------------

test('M1 probe: inside a rule firing, void_vendor_bill on a posted bill is refused like the invoice cancel', () => {
  const fx = fixture();
  const input = SCENARIOS.void_vendor_bill(fx);
  const res = withinAutomationFire('automation_rule', () =>
    getAction('void_vendor_bill').run({ ...fx.deps, actor: 'studio' }, input),
  );
  assert.equal(res.ok, false, `a rule voided a posted vendor bill unattended: ${JSON.stringify(res).slice(0, 200)}`);
});

// --- config_apply: keys across tenants and refusals ---------------------------------------------------------------

const pkgOf = (layers) => ({ format: 'till.config', formatVersion: 1, layers });
const P1 = pkgOf({ settings: { 'checklists.attention_window_days': 20 } });
const P2 = pkgOf({ settings: { 'checklists.attention_window_days': 25 } });

test('config_apply: the same key in two workspaces names two applies (§H-TENANT), never a conflict', () => {
  const a = fixture();
  const b = fixture();
  for (const fx of [a, b]) {
    const P = fx === a ? P1 : P2;
    const run = (name, input) => getAction(name).run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...input });
    const d = run('config_diff', { package: P });
    const ctx = makeContext(fx.deps.store, { workspaceId: fx.workspaceId, actor: 'studio', clock: fx.deps.clock, ids: fx.deps.ids });
    const r = configApply(ctx, { package: P, expectPreviewSha256: d.previewSha256, idempotencyKey: 'shared-key' });
    assert.equal(r.ok, true, JSON.stringify(r).slice(0, 200));
  }
});

test('config_apply: a refused apply (preview_stale) spends no key; the right digest under the same key applies', () => {
  const fx = fixture();
  const run = (name, input) => getAction(name).run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...input });
  const ctx = makeContext(fx.deps.store, { workspaceId: fx.workspaceId, actor: 'studio', clock: fx.deps.clock, ids: fx.deps.ids });
  const stale = configApply(ctx, { package: P1, expectPreviewSha256: '0'.repeat(64), idempotencyKey: 'k-stale' });
  assert.equal(stale.ok, false);
  const d = run('config_diff', { package: P1 });
  const r = configApply(ctx, { package: P1, expectPreviewSha256: d.previewSha256, idempotencyKey: 'k-stale' });
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 200));
  // Malformed inputs under a spent key answer the conflict, never a throw.
  for (const bad of [null, 'x', 42, [], { layers: undefined }, { format: 'till.config', layers: { settings: 1n === 1n ? [] : 0 } }]) {
    const c = configApply(ctx, { package: bad, expectPreviewSha256: d.previewSha256, idempotencyKey: 'k-stale' });
    assert.equal(c.ok, false);
    assert.equal(c.error, 'idempotency_key_conflict', JSON.stringify(c).slice(0, 200));
  }
});

// --- Finding H2: the new `closed>sent` edge opens po_send on a closed order --------------------------------------

test('H2 probe: po_send on a CLOSED order stays invalid_transition (reopen is po_reopen, behind purchasing.allow_reopen)', () => {
  const fx = fixture();
  const input = SCENARIOS.po_close_short(fx);
  const closed = fx.call('po_close_short', { poId: input.poId, idempotencyKey: 'h2-close' });
  assert.ok(closed, 'closed short');
  const status = () => fx.deps.store.db.prepare('SELECT status FROM purchase_order WHERE workspace_id = ? AND id = ?').get(fx.workspaceId, input.poId).status;
  assert.equal(status(), 'closed');
  const res = getAction('po_send').run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, poId: input.poId, idempotencyKey: 'h2-send' });
  assert.equal(res.ok, false, `po_send reopened a closed order (allow_reopen is off): ${JSON.stringify(res).slice(0, 160)}`);
  assert.equal(status(), 'closed');
});
