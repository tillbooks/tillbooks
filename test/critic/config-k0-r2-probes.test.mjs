// @ts-nocheck
/**
 * Re-critic probes for G24 slice K0 after its fix round (`claude/build-config-k0` at 25904c3aa), written by a
 * non-author code critic. Report: docs/planning/critics/config-k0-r2-code-critic.md. A probe that shows an open
 * defect is marked `todo` with its finding id (it runs and reports, it does not turn the gate red); every other probe
 * stays as a regression test.
 *
 * SYNTHETIC BY CONSTRUCTION: every workspace, contact, name and amount here is invented.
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
import { transitionDocument, createContact, createCreditNote, issueCreditNote } from '../../dist/core/sales/index.js';
import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { createVendorBill, postVendorBill, voidVendorBill } from '../../dist/core/purchase/index.js';
import { getAction } from '../../dist/api/registry.js';
import { setup, issueInvoice, GROSS_MINOR } from '../payments/support.mjs';
import { fixture, SCENARIOS } from '../api/conformance-contract.mjs';
import { call, defineRule, workspace } from '../automation/support.mjs';

// --- Two connections on one book file (D12) ----------------------------------------------------------------------

function twoConnections() {
  const dir = mkdtempSync(join(tmpdir(), 'till-k0r2-'));
  const location = join(dir, 'book.db');
  const t = setup({ location });
  const storeB = new SqliteStore({ location, clock: t.clock });
  const b = makeContext(storeB, { workspaceId: t.workspaceId, actor: 'user_1', clock: t.clock, ids: systemIdGen, ...ledgerPorts({ store: storeB, workspaceId: t.workspaceId, ids: systemIdGen }) });
  return {
    t,
    b,
    close: () => {
      t.store.close();
      storeB.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Run `interloper` once, just before A's next write transaction opens (after A's plan, before its lock). */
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

const one = (t, sql, ...args) => t.store.db.prepare(sql).get(t.workspaceId, ...args);
const docStatus = (t, id) => one(t, 'SELECT status FROM document WHERE workspace_id = ? AND id = ?', id).status;
const postedPayments = (t) => one(t, "SELECT COUNT(*) AS n FROM payment WHERE workspace_id = ? AND status = 'posted'").n;
const entriesReversing = (t, entryId) => one(t, 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = ?', entryId).n;
const unbalanced = (t) =>
  one(
    t,
    `SELECT COUNT(*) AS n FROM (SELECT e.id FROM journal_entry e JOIN journal_line l ON l.entry_id = e.id
       WHERE e.workspace_id = ? GROUP BY e.id HAVING SUM(l.base_debit_minor) <> SUM(l.base_credit_minor))`,
  ).n;

const pay = (t, ctx, invId, amountMinor, key) =>
  recordPayment(ctx, {
    direction: 'incoming',
    date: '2026-07-19',
    amountMinor,
    bankAccountId: t.bankId,
    counterpartyId: t.customerId,
    allocations: [{ documentId: invId, amountMinor }],
    intent: PAYMENT_INTENTS.record,
    idempotencyKey: key,
  });

// --- R2-A: the H1 fix, races in both directions ------------------------------------------------------------------

test('R2-A1: two payments at once on one invoice: the loser answers open_amount_changed, never status_changed, one payment posts', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'a1-inv' });
    const restore = atNextTransaction(t.store, () => {
      const b = pay(t, w.b, inv.id, 50000, 'a1-b');
      assert.equal(b.ok, true, `writer B: ${JSON.stringify(b).slice(0, 200)}`);
    });
    let res;
    try {
      res = pay(t, t.ctx, inv.id, GROSS_MINOR, 'a1-a');
    } finally {
      restore();
    }
    assert.equal(res.ok, false, JSON.stringify(res).slice(0, 200));
    assert.equal(res.error, 'open_amount_changed');
    assert.equal(postedPayments(t), 1);
    assert.equal(docStatus(t, inv.id), 'partially_paid');
    assert.equal(unbalanced(t), 0);
  } finally {
    w.close();
  }
});

test('R2-A2: a refund payout planned on an issued credit note that B cancels meanwhile is refused, nothing posts', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'a2-inv' });
    const cn = createCreditNote(t.ctx, { fromInvoiceId: inv.id, idempotencyKey: 'a2-cn' });
    assert.equal(cn.ok, true, JSON.stringify(cn).slice(0, 200));
    const creditId = cn.document.id;
    assert.equal(issueCreditNote(t.ctx, { creditNoteId: creditId, idempotencyKey: 'a2-cni' }).ok, true);
    const gross = one(t, 'SELECT total_minor FROM document WHERE workspace_id = ? AND id = ?', creditId).total_minor;
    const before = postedPayments(t);
    const restore = atNextTransaction(t.store, () => {
      const b = transitionDocument(w.b, { documentId: creditId, to: 'cancelled', idempotencyKey: 'a2-b' });
      assert.equal(b.ok, true, `writer B: ${JSON.stringify(b).slice(0, 200)}`);
    });
    let res;
    try {
      res = recordPayment(t.ctx, {
        direction: 'outgoing',
        date: '2026-07-19',
        amountMinor: gross,
        bankAccountId: t.bankId,
        counterpartyId: t.customerId,
        allocations: [{ documentId: creditId, amountMinor: gross }],
        intent: PAYMENT_INTENTS.record,
        idempotencyKey: 'a2-refund',
      });
    } finally {
      restore();
    }
    assert.equal(res.ok, false, `a refund paid out on a cancelled credit note: ${JSON.stringify(res).slice(0, 200)}`);
    assert.equal(res.error, 'status_changed');
    assert.equal(docStatus(t, creditId), 'cancelled');
    assert.equal(postedPayments(t), before);
    assert.equal(unbalanced(t), 0);
  } finally {
    w.close();
  }
});

test('R2-A3: B issues a credit note on the invoice A is cancelling: A is refused has_credit_notes, one reversal only', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'a3-inv' });
    const cn = createCreditNote(t.ctx, { fromInvoiceId: inv.id, idempotencyKey: 'a3-cn' });
    assert.equal(cn.ok, true);
    const restore = atNextTransaction(t.store, () => {
      const b = issueCreditNote(w.b, { creditNoteId: cn.document.id, idempotencyKey: 'a3-b' });
      assert.equal(b.ok, true, `writer B: ${JSON.stringify(b).slice(0, 200)}`);
    });
    let res;
    try {
      res = transitionDocument(t.ctx, { documentId: inv.id, to: 'cancelled', idempotencyKey: 'a3-a' });
    } finally {
      restore();
    }
    assert.equal(res.ok, false, JSON.stringify(res).slice(0, 200));
    assert.equal(res.error, 'has_credit_notes');
    const entry = one(t, 'SELECT posted_entry_id FROM document WHERE workspace_id = ? AND id = ?', inv.id).posted_entry_id;
    assert.equal(entriesReversing(t, entry), 0, 'the invoice entry was not reversed beside the credit');
  } finally {
    w.close();
  }
});

test('R2-A4: B cancels the invoice the credit note A issues: A is refused, the credit posts nothing', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'a4-inv' });
    const cn = createCreditNote(t.ctx, { fromInvoiceId: inv.id, idempotencyKey: 'a4-cn' });
    assert.equal(cn.ok, true);
    const restore = atNextTransaction(t.store, () => {
      const b = transitionDocument(w.b, { documentId: inv.id, to: 'cancelled', idempotencyKey: 'a4-b' });
      assert.equal(b.ok, true, `writer B: ${JSON.stringify(b).slice(0, 200)}`);
    });
    let res;
    try {
      res = issueCreditNote(t.ctx, { creditNoteId: cn.document.id, idempotencyKey: 'a4-a' });
    } finally {
      restore();
    }
    assert.equal(res.ok, false, `a credit note issued against a cancelled invoice: ${JSON.stringify(res).slice(0, 200)}`);
    assert.equal(docStatus(t, cn.document.id), 'draft');
  } finally {
    w.close();
  }
});

test('R2-A5: two cancels of one issued invoice at once (different keys): one Storno, the loser answers status_changed', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'a5-inv' });
    const restore = atNextTransaction(t.store, () => {
      assert.equal(transitionDocument(w.b, { documentId: inv.id, to: 'cancelled', idempotencyKey: 'a5-b' }).ok, true);
    });
    let res;
    try {
      res = transitionDocument(t.ctx, { documentId: inv.id, to: 'cancelled', idempotencyKey: 'a5-a' });
    } finally {
      restore();
    }
    assert.equal(res.ok, false);
    assert.equal(res.error, 'status_changed');
    const entry = one(t, 'SELECT posted_entry_id FROM document WHERE workspace_id = ? AND id = ?', inv.id).posted_entry_id;
    assert.equal(entriesReversing(t, entry), 1);
    // The refusal was not memoised: the same key, retried, answers from the row as it is now.
    const again = transitionDocument(t.ctx, { documentId: inv.id, to: 'cancelled', idempotencyKey: 'a5-a' });
    assert.equal(again.ok, false);
    assert.equal(entriesReversing(t, entry), 1);
  } finally {
    w.close();
  }
});

test('R2-A7 (R2-H2): a second partial payment planned before B cancels the PARTLY PAID invoice is refused; nothing posts against the Storno', () => {
  // The guarded status write cannot catch this one: the plan judged `partially_paid` and derives `partially_paid`
  // again, so the write is skipped as a no-op. Only the status re-check in `assertPlanStillHolds` stands here.
  const w = twoConnections();
  try {
    const { t } = w;
    const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'a7-inv' });
    assert.equal(pay(t, t.ctx, inv.id, 30000, 'a7-first').ok, true);
    assert.equal(docStatus(t, inv.id), 'partially_paid');
    const before = postedPayments(t);
    const restore = atNextTransaction(t.store, () => {
      const b = transitionDocument(w.b, { documentId: inv.id, to: 'cancelled', idempotencyKey: 'a7-b' });
      assert.equal(b.ok, true, `writer B: ${JSON.stringify(b).slice(0, 200)}`);
    });
    let res;
    try {
      res = pay(t, t.ctx, inv.id, 20000, 'a7-second');
    } finally {
      restore();
    }
    assert.equal(res.ok, false, `a payment posted against an invoice cancelled under it: ${JSON.stringify(res).slice(0, 200)}`);
    assert.equal(res.error, 'status_changed');
    assert.equal(postedPayments(t), before);
    assert.equal(docStatus(t, inv.id), 'cancelled');
  } finally {
    w.close();
  }
});

/** A posted vendor bill of CHF 500.00 (no VAT, on 6500) in the payments world. */
function postedBill(t, seed) {
  const vendor = createContact(t.ctx, { partyRole: 'vendor', name: 'Beispiel Lieferant GmbH', idempotencyKey: `${seed}-v` });
  assert.equal(vendor.ok, true, JSON.stringify(vendor).slice(0, 200));
  const bill = createVendorBill(t.ctx, {
    vendorId: vendor.contact.id,
    billDate: '2026-07-10',
    amountMinor: 50000,
    amountIsGross: false,
    taxCode: 'none',
    expenseAccountId: t.acc('6500'),
    idempotencyKey: `${seed}-bill`,
  });
  assert.equal(bill.ok, true, JSON.stringify(bill).slice(0, 200));
  const posted = postVendorBill(t.ctx, { vendorBillId: bill.vendorBillId, idempotencyKey: `${seed}-post` });
  assert.equal(posted.ok, true, JSON.stringify(posted).slice(0, 200));
  return { vendorId: vendor.contact.id, billId: bill.vendorBillId };
}

test('R2-A6 (R2-H1, A14/A17 vendor side of K0 H1): a vendor-bill payment planned before B voids the bill must not post against the void bill', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const { vendorId, billId } = postedBill(t, 'a6');
    const before = postedPayments(t);
    const restore = atNextTransaction(t.store, () => {
      const b = voidVendorBill(w.b, { vendorBillId: billId, idempotencyKey: 'a6-b' });
      assert.equal(b.ok, true, `writer B: ${JSON.stringify(b).slice(0, 200)}`);
    });
    let res;
    try {
      res = recordPayment(t.ctx, {
        direction: 'outgoing',
        date: '2026-07-19',
        amountMinor: 50000,
        bankAccountId: t.bankId,
        counterpartyId: vendorId,
        allocations: [{ vendorBillId: billId, amountMinor: 50000 }],
        intent: PAYMENT_INTENTS.record,
        idempotencyKey: 'a6-pay',
      });
    } finally {
      restore();
    }
    const status = one(t, 'SELECT status FROM vendor_bill WHERE workspace_id = ? AND id = ?', billId).status;
    assert.equal(status, 'void');
    assert.equal(res.ok, false, `a payment posted against a bill voided under it: ${JSON.stringify(res).slice(0, 200)}`);
    assert.equal(postedPayments(t), before);
  } finally {
    w.close();
  }
});

// --- R2-B: automation.cancel_posted through every road and every release ----------------------------------------

const okr = (res, label = 'result') => {
  assert.equal(res.ok, true, `expected ${label} ok, got ${JSON.stringify(res).slice(0, 300)}`);
  return res;
};
const as = (w, actor) => ({ ...w.deps, actor });
const wone = (w, sql, ...args) => w.deps.store.db.prepare(sql).get(...args);
let modeKey = 0;
function setMode(w, mode) {
  modeKey += 1;
  okr(call(as(w, 'studio'), 'settings_set', { workspaceId: w.workspaceId, key: 'automation.cancel_posted', value: mode, reason: 'K0 r2 probe', idempotencyKey: `r2-mode-${modeKey}` }), `settings_set ${mode}`);
}

/** A VAT-registered book with an issued invoice of CHF 1'000.00 net (CHF 1'081.00 gross). */
function invoiceBook(seed) {
  const w = workspace(seed);
  okr(call(w.deps, 'vat_configure', { workspaceId: w.workspaceId, method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: `${seed}-vat` }), 'vat');
  const customer = okr(call(w.deps, 'create_contact', { workspaceId: w.workspaceId, partyRole: 'customer', name: 'Probe Kunde AG', idempotencyKey: `${seed}-c` }), 'customer').contact.id;
  const invoice = okr(
    call(w.deps, 'create_document', { workspaceId: w.workspaceId, type: 'invoice', contactId: customer, lines: [{ description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }], idempotencyKey: `${seed}-inv` }),
    'invoice',
  ).document.id;
  okr(call(w.deps, 'transition_document', { workspaceId: w.workspaceId, documentId: invoice, to: 'issued', idempotencyKey: `${seed}-iss` }), 'issue');
  const reversals = () =>
    wone(w, 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = (SELECT posted_entry_id FROM document WHERE workspace_id = ? AND id = ?)', w.workspaceId, w.workspaceId, invoice).n;
  const status = () => wone(w, 'SELECT status FROM document WHERE workspace_id = ? AND id = ?', w.workspaceId, invoice).status;
  const inbox = () =>
    w.deps.store.db.prepare("SELECT id, actor, status, resolved_by FROM agent_action WHERE workspace_id = ? AND action_tool = 'transition_document'").all(w.workspaceId).map((r) => ({ ...r }));
  return { w, invoice, customer, reversals, status, inbox };
}

/** A rule cancelling the invoice whenever a contact is created; `fires` triggers it that many times. */
function cancelRule(b, seed) {
  return defineRule(b.w.deps, b.w.workspaceId, { name: 'Nachts stornieren', event: 'contact.created', tool: 'transition_document', template: { documentId: b.invoice, to: 'cancelled' } }, `${seed}-rule`);
}
function trigger(b, seed) {
  okr(call(b.w.deps, 'create_contact', { workspaceId: b.w.workspaceId, partyRole: 'customer', name: `Auslöser ${seed}`, idempotencyKey: `${seed}-trigger` }), 'trigger');
}
const runsOf = (b, ruleId) =>
  b.w.deps.store.db.prepare('SELECT id, status, error_code FROM automation_run WHERE workspace_id = ? AND rule_id = ? ORDER BY started_at, id').all(b.w.workspaceId, ruleId).map((r) => ({ ...r }));

test('R2-B1: the retry road follows the setting: refuse fails, propose drafts ONE Vorschlag (twice retried), allow reverses once', () => {
  const b = invoiceBook('b1');
  const ruleId = cancelRule(b, 'b1');
  trigger(b, 'b1');
  const [run] = runsOf(b, ruleId);
  assert.equal(run.error_code, 'posted_cancel_not_automatable');
  const stick = () => b.w.deps.store.db.prepare("UPDATE automation_run SET status = 'running', error_code = NULL WHERE workspace_id = ? AND id = ?").run(b.w.workspaceId, run.id);
  const retry = (k) => call(as(b.w, 'studio'), 'retry_automation_run', { workspaceId: b.w.workspaceId, runId: run.id, idempotencyKey: k });

  // refuse (default): the retry is refused the same way.
  stick();
  retry('b1-r1');
  assert.equal(runsOf(b, ruleId)[0].error_code, 'posted_cancel_not_automatable');
  assert.equal(b.reversals(), 0);

  // propose: the retry drafts; a second retry of the same run answers the SAME Vorschlag.
  setMode(b.w, 'propose');
  stick();
  retry('b1-r2');
  stick();
  retry('b1-r3');
  assert.equal(b.reversals(), 0, 'propose posts nothing');
  assert.equal(b.inbox().length, 1, JSON.stringify(b.inbox()));
  assert.equal(b.inbox()[0].actor, 'system');

  // allow: the retry reverses, exactly once, and the pending Vorschlag can no longer add a second reversal.
  setMode(b.w, 'allow');
  stick();
  retry('b1-r4');
  assert.equal(b.reversals(), 1);
  assert.equal(b.status(), 'cancelled');
  const late = call(as(b.w, 'studio'), 'approve_drafted_action', { workspaceId: b.w.workspaceId, actionId: b.inbox()[0].id });
  assert.equal(b.reversals(), 1, `a late release added a reversal: ${JSON.stringify(late).slice(0, 200)}`);
  b.w.deps.store.close();
});

test('R2-B2 (R2-L1): a release after the invoice was partly paid reverses nothing and leaves the payment standing', () => {
  const b = invoiceBook('b2');
  setMode(b.w, 'propose');
  const ruleId = cancelRule(b, 'b2');
  trigger(b, 'b2');
  assert.equal(runsOf(b, ruleId)[0].status, 'ok');
  const [{ id }] = b.inbox();
  okr(
    call(as(b.w, 'studio'), 'record_payment', {
      workspaceId: b.w.workspaceId,
      direction: 'incoming',
      date: '2026-07-16',
      amountMinor: 50000,
      bankAccountId: b.w.accId('1020'),
      counterpartyId: b.customer,
      allocations: [{ documentId: b.invoice, amountMinor: 50000 }],
      intent: PAYMENT_INTENTS.record,
      idempotencyKey: 'b2-pay',
    }),
    'payment',
  );
  assert.equal(b.status(), 'partially_paid');
  const late = call(as(b.w, 'studio'), 'approve_drafted_action', { workspaceId: b.w.workspaceId, actionId: id });
  assert.equal(late.ok, false, JSON.stringify(late).slice(0, 200));
  assert.equal(b.reversals(), 0);
  assert.equal(b.status(), 'partially_paid');
  b.w.deps.store.close();
});

test('R2-B3: a personal API token and the batch door cannot release a rule-drafted cancel; a person releases it once', () => {
  const b = invoiceBook('b3');
  setMode(b.w, 'propose');
  cancelRule(b, 'b3');
  trigger(b, 'b3');
  const [{ id }] = b.inbox();
  for (const actor of ['token:probe-token-1', 'agent']) {
    const single = call(as(b.w, actor), 'approve_drafted_action', { workspaceId: b.w.workspaceId, actionId: id });
    assert.equal(single.ok, false, `${actor} released it: ${JSON.stringify(single).slice(0, 200)}`);
    const batch = call(as(b.w, actor), 'approve_drafted_actions', { workspaceId: b.w.workspaceId, ids: [id] });
    const released = batch.ok === true && JSON.stringify(batch).includes('"executed"');
    assert.equal(released, false, `${actor} batch-released it: ${JSON.stringify(batch).slice(0, 300)}`);
    assert.equal(b.reversals(), 0);
  }
  // Owner's word on the agent's batch door: still a person only.
  okr(call(as(b.w, 'studio'), 'settings_set', { workspaceId: b.w.workspaceId, key: 'agent.approve_on_owner_word', value: 'on', reason: 'K0 r2 probe', idempotencyKey: 'b3-word' }), 'owner word on');
  const onWord = call(as(b.w, 'agent'), 'approve_drafted_actions', { workspaceId: b.w.workspaceId, ids: [id], ownerWord: { quote: 'Ja, alle freigeben.', saidAt: '2026-07-16T00:00:00Z' } });
  assert.equal(onWord.ok === true && JSON.stringify(onWord).includes('"executed"'), false, `the agent batch-released on the owner's word: ${JSON.stringify(onWord).slice(0, 300)}`);
  assert.equal(b.reversals(), 0);
  // A person's batch door takes bank-line Vorschlaege only (not_batchable); the person releases it singly, once.
  const personBatch = call(as(b.w, 'studio'), 'approve_drafted_actions', { workspaceId: b.w.workspaceId, ids: [id] });
  assert.equal(personBatch.ok === true && JSON.stringify(personBatch).includes('"executed"'), false, JSON.stringify(personBatch).slice(0, 300));
  assert.equal(b.reversals(), 0);
  okr(call(as(b.w, 'studio'), 'approve_drafted_action', { workspaceId: b.w.workspaceId, actionId: id }), 'person release');
  assert.equal(b.reversals(), 1);
  assert.equal(b.inbox()[0].resolved_by, 'studio');
  b.w.deps.store.close();
});

test('R2-B4: §H-TENANT: another workspace on the same file cannot read or release the Vorschlag', () => {
  const b = invoiceBook('b4');
  setMode(b.w, 'propose');
  cancelRule(b, 'b4');
  trigger(b, 'b4');
  const [{ id }] = b.inbox();
  const other = okr(getAction('create_workspace').run(as(b.w, 'studio'), { name: 'Nachbar GmbH', idempotencyKey: 'b4-ws2' }), 'second workspace').workspaceId;
  const foreign = call(as(b.w, 'studio'), 'approve_drafted_action', { workspaceId: other, actionId: id });
  assert.equal(foreign.ok, false, JSON.stringify(foreign).slice(0, 200));
  assert.equal(b.reversals(), 0);
  assert.equal(b.inbox()[0].status, 'pending');
  b.w.deps.store.close();
});

test('R2-B5: two firings propose two Vorschlaege for one invoice; releasing both reverses it once', () => {
  const b = invoiceBook('b5');
  setMode(b.w, 'propose');
  cancelRule(b, 'b5');
  trigger(b, 'b5-1');
  trigger(b, 'b5-2');
  const drafted = b.inbox();
  assert.equal(drafted.length, 2, JSON.stringify(drafted));
  okr(call(as(b.w, 'studio'), 'approve_drafted_action', { workspaceId: b.w.workspaceId, actionId: drafted[0].id }), 'first release');
  const second = call(as(b.w, 'studio'), 'approve_drafted_action', { workspaceId: b.w.workspaceId, actionId: drafted[1].id });
  assert.equal(b.reversals(), 1, `second release: ${JSON.stringify(second).slice(0, 200)}`);
  b.w.deps.store.close();
});

test('R2-B6: a person releasing with allowFuture sets no standing power: the next firing still only proposes', () => {
  const b = invoiceBook('b6');
  setMode(b.w, 'propose');
  // A second invoice for the next firing.
  const inv2 = okr(
    call(b.w.deps, 'create_document', { workspaceId: b.w.workspaceId, type: 'invoice', contactId: b.customer, lines: [{ description: 'Pflege', unitPriceMinor: 20000, taxCode: 'UST81' }], idempotencyKey: 'b6-inv2' }),
    'invoice 2',
  ).document.id;
  okr(call(b.w.deps, 'transition_document', { workspaceId: b.w.workspaceId, documentId: inv2, to: 'issued', idempotencyKey: 'b6-iss2' }), 'issue 2');
  cancelRule(b, 'b6');
  trigger(b, 'b6-1');
  const [{ id }] = b.inbox();
  const released = call(as(b.w, 'studio'), 'approve_drafted_action', { workspaceId: b.w.workspaceId, actionId: id, allowFuture: true });
  assert.equal(b.reversals(), 1, JSON.stringify(released).slice(0, 200));
  defineRule(b.w.deps, b.w.workspaceId, { name: 'Zweite', event: 'contact.created', tool: 'transition_document', template: { documentId: inv2, to: 'cancelled' } }, 'b6-rule2');
  trigger(b, 'b6-2');
  const st2 = wone(b.w, 'SELECT status FROM document WHERE workspace_id = ? AND id = ?', b.w.workspaceId, inv2).status;
  assert.equal(st2, 'issued', 'the second invoice was reversed unattended after an allowFuture release');
  b.w.deps.store.close();
});

// --- R2-C: purchase-order edges against purchasing.allow_reopen ---------------------------------------------------

const poStatus = (fx, poId) => fx.deps.store.db.prepare('SELECT status FROM purchase_order WHERE workspace_id = ? AND id = ?').get(fx.workspaceId, poId).status;
const run = (fx, name, input) => getAction(name).run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...input });

test('R2-C1: with purchasing.allow_reopen ON, po_send still never reopens a closed order; po_cancel refuses a closed order', () => {
  const fx = fixture();
  const input = SCENARIOS.po_reopen(fx); // closed short, allow_reopen on
  assert.equal(poStatus(fx, input.poId), 'closed');
  const sent = run(fx, 'po_send', { poId: input.poId, idempotencyKey: 'c1-send' });
  assert.equal(sent.error, 'invalid_transition', JSON.stringify(sent).slice(0, 200));
  const cancelled = run(fx, 'po_cancel', { poId: input.poId, reason: 'Probe', idempotencyKey: 'c1-cx' });
  assert.equal(cancelled.ok, false, JSON.stringify(cancelled).slice(0, 200));
  assert.equal(poStatus(fx, input.poId), 'closed');
  // The reopen itself walks closed -> sent behind its reason, once.
  // Without one the door refuses the call (an agent's reopen can be a draft, D01 §13, and such a verb states its
  // required fields there, D156 F1); an empty one the verb refuses itself. Neither writes anything.
  const noReason = run(fx, 'po_reopen', { poId: input.poId, idempotencyKey: 'c1-r0' });
  assert.deepEqual([noReason.error, noReason.field], ['invalid_input', 'reason']);
  assert.equal(run(fx, 'po_reopen', { poId: input.poId, reason: ' ', idempotencyKey: 'c1-r00' }).error, 'reason_required');
  assert.equal(poStatus(fx, input.poId), 'closed');
  assert.equal(run(fx, 'po_reopen', { poId: input.poId, reason: 'Nachlieferung', idempotencyKey: 'c1-r1' }).ok, true);
  assert.equal(poStatus(fx, input.poId), 'sent');
  const revisions = fx.deps.store.db.prepare("SELECT COUNT(*) AS n FROM po_revision WHERE workspace_id = ? AND po_id = ? AND reason LIKE 'reopen:%'").get(fx.workspaceId, input.poId).n;
  assert.equal(revisions, 1);
});

test('R2-C2: with purchasing.allow_reopen OFF (default), po_reopen refuses setting_off and the closed order stays closed', () => {
  const fx = fixture();
  const input = SCENARIOS.po_close_short(fx);
  fx.call('po_close_short', { poId: input.poId, idempotencyKey: 'c2-close' });
  const res = run(fx, 'po_reopen', { poId: input.poId, reason: 'Probe', idempotencyKey: 'c2-r' });
  assert.equal(res.error, 'setting_off');
  assert.equal(poStatus(fx, input.poId), 'closed');
});

// --- R2-D: option retirement through the package preview ----------------------------------------------------------

test('R2-D1: what the package preview retires is what the apply retires: a record taking another doomed option in between makes the preview stale', () => {
  const deps = { ...fixture().deps, actor: 'studio' };
  const workspaceId = okr(getAction('create_workspace').run(deps, { name: 'Feld Probe AG', idempotencyKey: 'd1-ws' }), 'ws').workspaceId;
  const c = (name) => okr(call(deps, 'create_contact', { workspaceId, partyRole: 'customer', name, idempotencyKey: `d1-${name}` }), 'contact').contact.id;
  okr(call(deps, 'define_field', { workspaceId, entityKind: 'contact', key: 'segment', labelI18n: { 'de-CH': 'Segment', en: 'Segment' }, type: 'select', options: ['gross', 'mittel', 'klein'], idempotencyKey: 'd1-def' }), 'define');
  const a = c('Alpha AG');
  const b2 = c('Beta AG');
  okr(call(deps, 'set_field_value', { workspaceId, entityKind: 'contact', entityId: a, fieldKey: 'segment', value: 'mittel', idempotencyKey: 'd1-a' }), 'set a');
  const pkg = { format: 'till.config', formatVersion: 1, layers: { fields: { contact: { segment: { labelI18n: { 'de-CH': 'Segment', en: 'Segment' }, type: 'select', options: ['gross'], required: false, sort: 0 } } } } };
  const diff = okr(call(deps, 'config_diff', { workspaceId, package: pkg }), 'diff');
  assert.deepEqual(diff.items.find((i) => i.path === 'fields.contact.segment').retiresOptions, ['mittel']);
  // In between, a second record takes `klein`, which the preview said would simply be dropped.
  okr(call(deps, 'set_field_value', { workspaceId, entityKind: 'contact', entityId: b2, fieldKey: 'segment', value: 'klein', idempotencyKey: 'd1-b' }), 'set b');
  const applied = call(deps, 'config_apply', { workspaceId, package: pkg, expectPreviewSha256: diff.previewSha256, idempotencyKey: 'd1-apply' });
  assert.equal(applied.ok, false, `the apply retired more than its preview showed: ${JSON.stringify(applied).slice(0, 200)}`);
  assert.equal(applied.error, 'preview_stale');
  const again = okr(call(deps, 'config_diff', { workspaceId, package: pkg }), 'diff again');
  assert.deepEqual(again.items.find((i) => i.path === 'fields.contact.segment').retiresOptions, ['mittel', 'klein']);
});
