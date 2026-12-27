// @ts-nocheck
/**
 * NON-AUTHOR CRITIC PROBES of G24 slice K6 (one status door, one convert table, `document.status_changed`).
 * Report: `docs/planning/critics/config-k6-code-critic.md`. Every number below is synthetic.
 *
 * A probe that FAILS on the branch (a real defect) carries `{ todo: '<finding id>' }` so the suite stays green and the
 * fixer un-todos it. A probe that passes stays as a regression test (several of them kill a mutant the slice's own
 * suites let survive: named per probe).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, defineRule, runRows, workspace } from '../automation/support.mjs';
import { tryMoveStatus } from '../../dist/core/customization/process/statusDoor.js';
import { collectStatusChanges, committedChanges, STATUS_CHANGED_EVENT } from '../../dist/core/customization/process/statusFrame.js';
import { CONVERT_TABLE } from '../../dist/core/customization/process/convertTable.js';
import { admitsMove } from '../../dist/core/customization/process/statusFamilies.js';
import { makeContext } from '../../dist/core/context.js';
import { handleRest } from '../../dist/api/rest.js';
import { AT, mintWorkspace } from '../api/support.mjs';
import { seatFor } from '../api/conformance-contract.mjs';
import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function mustOk(r, what) {
  assert.equal(r?.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
}

/** A book with VAT, a vendor and one DRAFT vendor bill of 1'081.00 gross (synthetic). */
function bookWithDraftBill(seed) {
  const w = workspace(seed);
  const { deps, workspaceId, accId } = w;
  mustOk(call(deps, 'vat_seed_defaults', { workspaceId }), 'vat_seed_defaults');
  mustOk(call(deps, 'set_vat_method', { workspaceId, vatMethod: 'effektiv', vatAccounting: 'soll' }), 'set_vat_method');
  const vendor = mustOk(call(deps, 'create_contact', { workspaceId, partyRole: 'vendor', name: `Probe Lieferant ${seed} GmbH`, idempotencyKey: `${seed}-v` }), 'vendor');
  const bill = mustOk(
    call(deps, 'create_vendor_bill', {
      workspaceId,
      vendorId: vendor.contact.id,
      billDate: '2026-03-05',
      dueDate: '2026-04-04',
      vendorReference: `PR-${seed}`,
      amountMinor: 108100,
      amountIsGross: true,
      taxCode: 'VST-M',
      expenseAccountId: accId('4000'),
      idempotencyKey: `${seed}-bill`,
    }),
    'create_vendor_bill',
  );
  return { ...w, vendorId: vendor.contact.id, billId: bill.vendorBillId };
}

const ctxOf = (deps, workspaceId) => makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
const billStatus = (deps, id) => deps.store.db.prepare('SELECT status FROM vendor_bill WHERE id = ?').get(id).status;

// --- §H-TENANT on the door's write (kills mutant D7: the slice's own tenant assertion never reaches the UPDATE) ----

test('K6 probe tenant: another workspace cannot move a vendor bill through the door, even on an edge the family admits for any kind', () => {
  const a = bookWithDraftBill('k6t-a');
  // `draft -> void` is a vendor-bill edge whatever the kind, so the edge check passes and only the tenant predicate of
  // the guarded UPDATE stands between workspace B and workspace A's row. (The slice's own probe used a document,
  // whose edge check fails first for a row it cannot see, so dropping the tenant predicate went unnoticed.)
  const r = tryMoveStatus(ctxOf(a.deps, 'ws-elsewhere'), { family: 'vendor_bill', id: a.billId, from: 'draft', to: 'void' });
  assert.equal(r.moved, false, JSON.stringify(r));
  assert.equal(billStatus(a.deps, a.billId), 'draft', 'workspace A keeps its draft');
});

// --- `from === to` is a touch: written, never emitted (kills mutant D3) ----------------------------------------------

test('K6 probe touch: a move to the same status writes its columns and notes nothing for the event', () => {
  const a = bookWithDraftBill('k6touch');
  const ctx = ctxOf(a.deps, a.workspaceId);
  const { value, changes } = collectStatusChanges(() =>
    tryMoveStatus(ctx, { family: 'vendor_bill', id: a.billId, from: 'draft', to: 'draft', set: { void_reason: 'Probe' } }),
  );
  assert.deepEqual(value, { moved: true });
  assert.equal(changes.length, 0, 'a touch is not a move');
  assert.equal(a.deps.store.db.prepare('SELECT void_reason FROM vendor_bill WHERE id = ?').get(a.billId).void_reason, 'Probe');
});

// --- the event on both doors: MCP and the REST twin answer the same and fire the same --------------------------------

test('K6 probe twin: the REST twin fires document.status_changed exactly like the MCP door, once per committed move', () => {
  const a = bookWithDraftBill('k6rest');
  const ruleId = defineRule(
    a.deps,
    a.workspaceId,
    {
      name: 'Kreditor gebucht',
      event: STATUS_CHANGED_EVENT,
      tool: 'tasks_create',
      template: { title: '{{change.family}} {{change.from}}>{{change.to}}', assigneeUserId: 'studio' },
      condition: { all: [{ field: 'change.family', op: 'eq', value: 'vendor_bill' }] },
    },
    'k6rest-rule',
  );
  const res = handleRest('post_vendor_bill', { workspaceId: a.workspaceId, vendorBillId: a.billId, idempotencyKey: 'k6rest-post' }, a.deps);
  assert.equal(res.status, 200, JSON.stringify(res.body ?? res));
  // The replay through the same twin with the same key moves nothing and fires nothing new.
  handleRest('post_vendor_bill', { workspaceId: a.workspaceId, vendorBillId: a.billId, idempotencyKey: 'k6rest-post' }, a.deps);
  const runs = runRows(a.deps, a.workspaceId).filter((r) => r.rule_id === ruleId);
  assert.equal(runs.length, 1, JSON.stringify(runs));
  assert.equal(runs[0].status, 'ok');
  const title = a.deps.store.db.prepare('SELECT title FROM task WHERE workspace_id = ?').get(a.workspaceId).title;
  assert.equal(title, 'vendor_bill draft>posted');
});

// --- the event is tenant scoped: another book's rule never hears this book's move ------------------------------------

test('K6 probe tenant event: a rule in another workspace of the same store never hears the move', () => {
  const a = bookWithDraftBill('k6te-a');
  // Workspace B on the SAME store (same deps), with a catch-all rule on the event.
  const { workspaceId: wsB } = mintWorkspace(a.deps, 'Andere Probe AG', 'k6te-b-ws');
  const other = defineRule(
    a.deps,
    wsB,
    { name: 'Fremd', event: STATUS_CHANGED_EVENT, tool: 'tasks_create', template: { title: 'fremd', assigneeUserId: 'studio' } },
    'k6te-rule',
  );
  mustOk(call(a.deps, 'post_vendor_bill', { workspaceId: a.workspaceId, vendorBillId: a.billId, idempotencyKey: 'k6te-post' }), 'post');
  assert.equal(runRows(a.deps, wsB).filter((r) => r.rule_id === other).length, 0);
});

// --- a move the verb committed is heard even when a later move of the same row was rolled back -----------------------

test(
  'K6 probe frame: committedChanges keeps a committed move when a LATER move of the same row was rolled back',
  () => {
    const base = { version: 1, family: 'document', kind: 'invoice', workFrom: null, workTo: null, at: 't' };
    // The verb issued the invoice (committed), then a savepoint inside it tried `issued -> sent` and rolled back: the
    // row carries `issued`. The issue is a committed move and must be heard; only the send must be dropped.
    const changes = [
      { ...base, documentId: 'inv', from: 'draft', to: 'issued' },
      { ...base, documentId: 'inv', from: 'issued', to: 'sent' },
    ];
    const held = committedChanges(changes, () => 'issued');
    assert.deepEqual(held.map((c) => `${c.from}>${c.to}`), ['draft>issued']);
  },
);

// --- record_expense posts through the door (draft, then posted): the one-call path is heard too --------------------

test(
  'K6 probe birth: a vendor bill recorded posted in one call (record_expense) is heard by a rule on document.status_changed',
  () => {
    const w = workspace('k6birth');
    const { deps, workspaceId, accId } = w;
    mustOk(call(deps, 'vat_seed_defaults', { workspaceId }), 'vat');
    mustOk(call(deps, 'set_vat_method', { workspaceId, vatMethod: 'effektiv', vatAccounting: 'soll' }), 'method');
    const vendor = mustOk(call(deps, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Geburt GmbH', idempotencyKey: 'k6birth-v' }), 'vendor');
    const ruleId = defineRule(
      deps,
      workspaceId,
      {
        name: 'Kreditor gebucht',
        event: STATUS_CHANGED_EVENT,
        tool: 'tasks_create',
        template: { title: 'gebucht {{change.documentId}}', assigneeUserId: 'studio' },
        condition: { all: [{ field: 'change.to', op: 'eq', value: 'posted' }] },
      },
      'k6birth-rule',
    );
    const bill = mustOk(
      call(deps, 'record_expense', {
        workspaceId,
        vendorId: vendor.contact.id,
        billDate: '2026-03-01',
        dueDate: '2026-03-31',
        vendorReference: 'GEB-1',
        amountMinor: 54050,
        amountIsGross: true,
        taxCode: 'VST-M',
        expenseAccountId: accId('6500'),
        idempotencyKey: 'k6birth-bill',
      }),
      'record_expense',
    );
    assert.equal(billStatus(deps, bill.vendorBillId), 'posted');
    // US-G24.27: «every legal and work status change emits document.status_changed», the one-call capture included.
    assert.equal(runRows(deps, workspaceId).filter((r) => r.rule_id === ruleId).length, 1);
  },
);

// --- the convert table holds exactly today's pairs ------------------------------------------------------------------

test('K6 probe convert: the table holds exactly the eight pairs of the commit before K6, with their source statuses', () => {
  const rows = CONVERT_TABLE.map((e) => `${e.source}>${e.target}:${[...e.from].sort().join('|')}:${e.marksSource ?? '-'}`).sort();
  assert.deepEqual(rows, [
    'order>invoice:confirmed:converted',
    'quote>invoice:accepted:converted',
    'quote>order:accepted:converted',
    'quote>sales_order:accepted:converted',
    'requisition>purchase_order:approved|partially_converted:-',
    'sales_order>delivery_note:confirmed|partially_delivered:-',
    'sales_order>invoice:confirmed|delivered|invoiced|partially_delivered:-',
    'sales_order>purchase_order:confirmed|delivered|invoiced|partially_delivered:-',
  ]);
});

test('K6 probe convert: an order invoiced from a draft or cancelled sales order is refused exactly as before', () => {
  const w = workspace('k6conv');
  const { deps, workspaceId } = w;
  mustOk(call(deps, 'vat_seed_defaults', { workspaceId }), 'vat');
  const c = mustOk(call(deps, 'create_contact', { workspaceId, partyRole: 'customer', name: 'Wandel AG', idempotencyKey: 'k6conv-c' }), 'contact');
  const so = mustOk(
    call(deps, 'sales_order_create', { workspaceId, contactId: c.contact.id, lines: [{ description: 'Dienst', quantityMilli: 1000, unitPriceMinor: 12000 }], idempotencyKey: 'k6conv-so' }),
    'sales_order_create',
  );
  const r = call(deps, 'sales_order_invoice', { workspaceId, salesOrderId: so.salesOrder.id, idempotencyKey: 'k6conv-inv' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'invalid_transition', JSON.stringify(r));
  const dn = call(deps, 'delivery_note_create', { workspaceId, salesOrderId: so.salesOrder.id, idempotencyKey: 'k6conv-dn' });
  assert.equal(dn.ok, false, JSON.stringify(dn));
});

// --- a cross-process race on a writer that used to overwrite: a refusal, never a fault --------------------------------

/**
 * A file book opened by TWO connections (D12: the Studio and `till mcp` hold the same SQLite file), a supplier
 * prepayment of 500.00 posted on 1020/1190, and the second connection voiding it in the window between this call's read
 * (outside its transaction) and its write. Before K6 the void overwrote the row and posted a SECOND reversal (the books
 * drift by 500.00); K6's guard stops that, and this probe holds it. What the guard answers is the finding: R28 promises a
 * refusal (`status_changed`, «read it again»), the registry turns the uncaught `StatusMoveRefused` into
 * `unexpected_error` («something is broken, stop»), and `partial` claims the book was written although every statement
 * of the call rolled back.
 */
function raceBook(seed) {
  const dir = mkdtempSync(join(tmpdir(), `till-k6-${seed}-`));
  const location = join(dir, 'book.db');
  const deps = { store: new SqliteStore({ location, clock: fixedClock(AT) }), clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'agent', embedder: true };
  const { workspaceId, accId } = mintWorkspace(deps, 'Rennen GmbH', `${seed}-ws`);
  const fx = { deps, workspaceId, accId };
  const fxCall = (name, input) => getAction(name).run(seatFor(fx, name), { workspaceId, ...input });
  const other = new SqliteStore({ location, clock: fixedClock(AT) });
  return { ...fx, call: fxCall, other, close: () => { deps.store.close(); other.close(); rmSync(dir, { recursive: true, force: true }); } };
}

/** Run `interloper` on the other connection once, the moment `verb` opens its memoised write (after its read). */
function beforeWriteOf(store, verb, interloper) {
  const orig = store.rememberIdempotent.bind(store);
  let armed = true;
  store.rememberIdempotent = (ws, key, v, fn) => {
    if (armed && v === verb) {
      armed = false;
      interloper();
    }
    return orig(ws, key, v, fn);
  };
  return () => !armed;
}

function racedPrepaymentVoid(seed) {
  const b = raceBook(seed);
  mustOk(b.call('create_account', { number: '1190', name: 'Geleistete Anzahlungen', type: 'asset', idempotencyKey: `${seed}-1190` }), '1190');
  const vendor = mustOk(b.call('create_contact', { partyRole: 'vendor', name: 'Rennen Lieferant AG', idempotencyKey: `${seed}-v` }), 'vendor');
  const pre = mustOk(
    b.call('create_supplier_prepayment', { vendorId: vendor.contact.id, amountMinor: 50000, date: '2026-03-02', bankAccountId: b.accId('1020'), idempotencyKey: `${seed}-pre` }),
    'prepayment',
  );
  const id = pre.supplierPrepaymentId;
  const fired = beforeWriteOf(b.deps.store, 'void_supplier_prepayment', () => {
    b.other.db.prepare("UPDATE supplier_prepayment SET status = 'void' WHERE workspace_id = ? AND id = ?").run(b.workspaceId, id);
  });
  const entries = () => b.deps.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(b.workspaceId).n;
  const before = entries();
  const r = b.call('void_supplier_prepayment', { supplierPrepaymentId: id, date: '2026-03-05', idempotencyKey: `${seed}-void` });
  const after = entries();
  return { b, r, fired: fired(), before, after };
}

test('K6 probe race (books): a prepayment voided by the other process in between gets no second reversal', () => {
  const { b, r, fired, before, after } = racedPrepaymentVoid('k6race-books');
  try {
    assert.equal(fired, true, 'the interloper ran');
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(after, before, 'no second reversal entry');
  } finally {
    b.close();
  }
});

test('K6 probe race (answer): the guard answers status_changed and says nothing was written', () => {
  const { b, r } = racedPrepaymentVoid('k6race-answer');
  try {
    assert.equal(r.ok, false);
    assert.equal(r.error, 'status_changed', JSON.stringify(r));
    assert.notEqual(r.partial, true, 'every statement of the call rolled back');
  } finally {
    b.close();
  }
});

// --- edges the writers walk that no slice, family or golden test exercised (mutants E1 and E2 survived) ------------

test('K6 probe edges: a paused Serie is ended (paused -> ended), through the verb', () => {
  const w = workspace('k6pe');
  const { deps, workspaceId } = w;
  mustOk(call(deps, 'vat_seed_defaults', { workspaceId }), 'vat');
  const c = mustOk(call(deps, 'create_contact', { workspaceId, partyRole: 'customer', name: 'Pause AG', idempotencyKey: 'k6pe-c' }), 'contact');
  const s = mustOk(
    call(deps, 'create_recurring_schedule', {
      workspaceId,
      contactId: c.contact.id,
      lines: [{ description: 'Wartung', unitPriceMinor: 30000, taxCode: 'UST81' }],
      interval: 'monthly',
      anchorDate: '2026-08-01',
      idempotencyKey: 'k6pe-s',
    }),
    'schedule',
  ).schedule;
  mustOk(call(deps, 'pause_recurring_schedule', { workspaceId, scheduleId: s.id, idempotencyKey: 'k6pe-p' }), 'pause');
  const ended = mustOk(call(deps, 'end_recurring_schedule', { workspaceId, scheduleId: s.id, idempotencyKey: 'k6pe-e' }), 'end');
  assert.equal(ended.schedule.status, 'ended');
});

test('K6 probe edges: the seven families without a table before K6 admit exactly the edges their writers walk', () => {
  const STATUSES = {
    goods_receipt: ['draft', 'posted', 'reversed', 'cancelled'],
    requisition: ['draft', 'pending_approval', 'approved', 'rejected', 'partially_converted', 'converted', 'cancelled', 'closed'],
    supplier_return: ['draft', 'sent', 'credited', 'closed', 'cancelled', 'reversed'],
    vendor_bill: ['draft', 'posted', 'void'],
    vendor_credit: ['draft', 'posted', 'void'],
    supplier_prepayment: ['posted', 'void'],
    recurring_schedule: ['active', 'paused', 'ended'],
  };
  const got = {};
  for (const [family, sts] of Object.entries(STATUSES)) {
    const commanded = [];
    const derived = [];
    for (const from of sts) {
      for (const to of sts) {
        if (from === to) continue;
        if (admitsMove(family, family, from, to, false)) commanded.push(`${from}>${to}`);
        if (admitsMove(family, family, from, to, true)) derived.push(`${from}>${to}`);
      }
    }
    got[family] = { commanded: commanded.sort(), derived: derived.sort() };
  }
  assert.deepEqual(got, {
    goods_receipt: { commanded: ['draft>cancelled', 'draft>posted', 'posted>reversed'], derived: [] },
    requisition: {
      commanded: [
        'approved>cancelled',
        // I00: a conversion that would cost more than was approved goes back for approval, and a part already ordered stays.
        'approved>pending_approval',
        'converted>closed',
        'draft>approved',
        'draft>cancelled',
        'draft>pending_approval',
        'partially_converted>closed',
        'partially_converted>pending_approval',
        'pending_approval>approved',
        'pending_approval>cancelled',
        'pending_approval>draft',
        'pending_approval>partially_converted',
        'pending_approval>rejected',
      ],
      derived: ['approved>converted', 'approved>partially_converted', 'partially_converted>converted'],
    },
    supplier_return: {
      // `closed>credited` is the reopen of a return credited before it was closed (`supplierReturnReopen`).
      commanded: ['closed>credited', 'closed>reversed', 'closed>sent', 'credited>closed', 'draft>cancelled', 'draft>closed', 'draft>sent', 'sent>closed', 'sent>reversed'],
      derived: ['credited>sent', 'sent>credited'],
    },
    vendor_bill: { commanded: ['draft>posted', 'draft>void', 'posted>void'], derived: [] },
    vendor_credit: { commanded: ['draft>posted', 'draft>void', 'posted>void'], derived: [] },
    supplier_prepayment: { commanded: ['posted>void'], derived: [] },
    recurring_schedule: { commanded: ['active>ended', 'active>paused', 'paused>active', 'paused>ended'], derived: [] },
  });
});

// --- in-process, a recurring tick that used to settle now fails (R28 «in-process unchanged» does not hold) ----------

/**
 * A person's rule «on document.created, pause the Serie» (D66: pause is a stop button a rule may press). The A12 tick
 * drafts the July invoice (420.00 net) through the shared dispatch; the rule fires inside the tick and pauses the
 * Serie; then the tick's `advancePast` moves the status judged on its snapshot (`active`). Before K6 that write
 * overwrote the pause (the period settled `drafted`, the cursor moved to August, the Serie read `active`). Under K6 the
 * door refuses the stale `active`, `moveStatus` throws, and the I3 handler records the period as FAILED with
 * `unexpected_error` although its invoice exists; the cursor stays on July. In process, with no second process at all.
 */
test('K6 probe tick: a Serie paused by a rule during its own tick still settles the drafted period, and the pause holds', () => {
  const w = workspace('k6tick');
  const { deps, workspaceId } = w;
  mustOk(call(deps, 'vat_seed_defaults', { workspaceId }), 'vat');
  const c = mustOk(call(deps, 'create_contact', { workspaceId, partyRole: 'customer', name: 'Gärtnerei Probe', idempotencyKey: 'k6tick-c' }), 'contact');
  const s = mustOk(
    call(deps, 'create_recurring_schedule', {
      workspaceId,
      contactId: c.contact.id,
      lines: [{ description: 'Gartenpflege', unitPriceMinor: 42000, taxCode: 'UST81' }],
      interval: 'monthly',
      anchorDate: '2026-07-01',
      idempotencyKey: 'k6tick-s',
    }),
    'schedule',
  ).schedule;
  defineRule(deps, workspaceId, { name: 'Nach der Rechnung anhalten', event: 'document.created', tool: 'pause_recurring_schedule', template: { scheduleId: s.id } }, 'k6tick-rule');
  const tick = mustOk(call({ ...deps, clock: fixedClock('2026-07-02T09:00:00.000Z') }, 'run_due_recurring', { workspaceId }), 'tick');
  const row = deps.store.db.prepare('SELECT status, next_run_date, occurrences_done FROM recurring_schedule WHERE id = ?').get(s.id);
  const log = deps.store.db.prepare('SELECT period_key, outcome, error FROM recurring_run_log WHERE workspace_id = ? AND schedule_id = ? ORDER BY rowid').all(workspaceId, s.id);
  const invoices = deps.store.db.prepare("SELECT COUNT(*) AS n FROM document WHERE workspace_id = ? AND type = 'invoice'").get(workspaceId).n;
  assert.equal(invoices, 1, 'the July invoice was drafted');
  assert.deepEqual(tick.results.map((r) => `${r.periodKey}:${r.outcome}`), ['2026-07-01:drafted'], JSON.stringify(tick.results));
  assert.deepEqual(log.map((l) => `${l.period_key}:${l.outcome}`), ['2026-07-01:drafted'], 'no failed observation for a period whose invoice exists');
  assert.equal(row.next_run_date, '2026-08-01', 'the cursor moved past the settled period');
  assert.equal(row.status, 'paused', "the person's stop button holds (R28: the silent overwrite was a defect)");
});
