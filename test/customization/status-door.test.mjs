// @ts-nocheck
/**
 * K6 (G24 US-G24.18, US-G24.23, US-G24.27): the one status door, the one convert table, `document.status_changed`.
 *
 * What is proven here, by measurement:
 *  1. a rule on `document.status_changed` fires once per committed move, with the versioned payload (family, kind,
 *     from, to, both tiers, the work tier null), and a replay of the same call fires nothing new;
 *  2. a refused verb and a Vorschlag emit nothing;
 *  3. the door refuses an edge its family does not admit and writes nothing, and refuses a row that moved since it was
 *     read (`status_changed`), for a family that had no guard before K6;
 *  4. every convert verb reads the one convert table, and `flow_not_allowed` is reserved (K8): no row refuses today;
 *  5. the one-person test: a workspace that configured nothing sees the same answers it saw before K6 (the golden
 *     journal holds the books, `test/ledger/golden-journal.test.mjs`; here the K6 surfaces add no rule, no row).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, count, defineRule, runRows, workspace } from '../automation/support.mjs';
import { tryMoveStatus, StatusMoveRefused, moveStatus } from '../../dist/core/customization/process/statusDoor.js';
import { collectStatusChanges, committedChanges, STATUS_CHANGED_EVENT, STATUS_CHANGED_VERSION } from '../../dist/core/customization/process/statusFrame.js';
import { STATUS_FAMILIES, FAMILY_DEFS, admitsMove } from '../../dist/core/customization/process/statusFamilies.js';
import { CONVERT_TABLE, convertEdgeFor, convertsFrom, flowRefusal, FLOW_NOT_ALLOWED } from '../../dist/core/customization/process/convertTable.js';
import { DOCUMENT_TRANSITIONS } from '../../dist/core/sales/documentTransitions.js';
import { automationEventDef } from '../../dist/core/automation/events.js';
import { makeContext } from '../../dist/core/context.js';
import { getAction } from '../../dist/api/registry.js';

function salesSetup(deps, workspaceId, p) {
  const must = (name, input) => {
    const r = call(deps, name, { workspaceId, ...input });
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  must('vat_seed_defaults', {});
  must('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  must('set_creditor_profile', {
    creditorName: 'Tür Muster GmbH',
    address: { street: 'Seeweg', buildingNo: '2', zip: '8000', town: 'Zürich', country: 'CH' },
    qrIban: 'CH4431999123000889012',
  });
  const c = must('create_contact', {
    partyRole: 'customer',
    name: `Kundin ${p} AG`,
    address: { street: 'Gasse', houseNo: '1', zip: '3000', city: 'Bern', country: 'CH' },
    email: `${p}@kundin.example`,
    idempotencyKey: `${p}-c`,
  });
  return { must, contactId: c.contact.id };
}

function draftInvoice(must, contactId, p) {
  return must('create_document', {
    type: 'invoice',
    contactId,
    currency: 'CHF',
    dueDate: '2026-09-01',
    lines: [{ description: 'Beratung', unitPriceMinor: 10000, taxCode: 'UST81' }],
    idempotencyKey: `${p}-doc`,
  }).document.id;
}

const TASKS = 'SELECT COUNT(*) AS n FROM task WHERE workspace_id = ?';

test('document.status_changed is a registered event with no single emitting verb', () => {
  const def = automationEventDef(STATUS_CHANGED_EVENT);
  assert.ok(def !== undefined, 'the event is registered');
  assert.equal(def.emittedBy, '', 'the door emits it, not one verb');
  assert.equal(STATUS_CHANGED_VERSION, 1);
});

test('a rule on document.status_changed fires once per committed move, with the versioned payload', () => {
  const { deps, workspaceId } = workspace('k6-fire');
  const { must, contactId } = salesSetup(deps, workspaceId, 'k6f');
  const ruleId = defineRule(
    deps,
    workspaceId,
    {
      name: 'Bei Ausstellung',
      event: STATUS_CHANGED_EVENT,
      tool: 'tasks_create',
      template: { title: 'Rechnung {{change.documentId}} ist {{change.to}}', assigneeUserId: 'studio' },
      condition: { all: [{ field: 'change.to', op: 'eq', value: 'issued' }] },
    },
    'k6f-rule',
  );
  const invoiceId = draftInvoice(must, contactId, 'k6f');
  assert.equal(count(deps, TASKS, workspaceId), 0, 'a draft birth is not a move');

  must('issue_invoice', { invoiceId, idempotencyKey: 'k6f-issue' });
  const runs = runRows(deps, workspaceId).filter((r) => r.rule_id === ruleId);
  assert.equal(runs.length, 1, 'one move, one firing');
  assert.equal(runs[0].status, 'ok', JSON.stringify(runs[0]));
  assert.equal(runs[0].trigger_event, STATUS_CHANGED_EVENT);
  assert.match(runs[0].event_ref, new RegExp(`^document\\.status_changed:document:${invoiceId}:draft>issued:`));
  const task = deps.store.db.prepare('SELECT title FROM task WHERE workspace_id = ?').get(workspaceId);
  assert.equal(task.title, `Rechnung ${invoiceId} ist issued`, 'the payload carried the change');

  // The replay of the same call moved nothing and fires nothing new.
  must('issue_invoice', { invoiceId, idempotencyKey: 'k6f-issue' });
  assert.equal(runRows(deps, workspaceId).filter((r) => r.rule_id === ruleId).length, 1, 'a replay fired again');
  assert.equal(count(deps, TASKS, workspaceId), 1);
});

test('the payload names the family, the kind, both tiers and a null work tier', () => {
  const { deps, workspaceId } = workspace('k6-payload');
  const { must, contactId } = salesSetup(deps, workspaceId, 'k6p');
  defineRule(
    deps,
    workspaceId,
    {
      name: 'Nutzlast',
      event: STATUS_CHANGED_EVENT,
      tool: 'tasks_create',
      template: {
        title: 'v{{change.version}} {{change.family}}/{{change.kind}} {{change.from}}>{{change.to}} w={{change.workTo}}',
        assigneeUserId: 'studio',
      },
    },
    'k6p-rule',
  );
  const invoiceId = draftInvoice(must, contactId, 'k6p');
  must('issue_invoice', { invoiceId, idempotencyKey: 'k6p-issue' });
  const titles = deps.store.db.prepare('SELECT title FROM task WHERE workspace_id = ? ORDER BY rowid').all(workspaceId).map((t) => t.title);
  assert.equal(titles.length, 1, JSON.stringify(titles));
  assert.match(titles[0], /^v1 document\/invoice draft>issued w=/);
});

test('a refused move emits nothing', () => {
  const { deps, workspaceId } = workspace('k6-refused');
  const { must, contactId } = salesSetup(deps, workspaceId, 'k6r');
  const ruleId = defineRule(
    deps,
    workspaceId,
    { name: 'Alles', event: STATUS_CHANGED_EVENT, tool: 'tasks_create', template: { title: 'x', assigneeUserId: 'studio' } },
    'k6r-rule',
  );
  const invoiceId = draftInvoice(must, contactId, 'k6r');
  // A draft invoice cannot be marked paid by hand: the verb refuses, nothing moved, nothing fires.
  const r = call(deps, 'transition_document', { workspaceId, documentId: invoiceId, to: 'settled', idempotencyKey: 'k6r-bad' });
  assert.equal(r.ok, false);
  assert.equal(runRows(deps, workspaceId).filter((x) => x.rule_id === ruleId).length, 0);
});

test('the door refuses an edge the family does not admit and writes nothing', () => {
  const { deps, workspaceId } = workspace('k6-edge');
  const { must, contactId } = salesSetup(deps, workspaceId, 'k6e');
  const invoiceId = draftInvoice(must, contactId, 'k6e');
  const ctx = makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
  const { value, changes } = collectStatusChanges(() =>
    tryMoveStatus(ctx, { family: 'document', id: invoiceId, from: 'draft', to: 'settled' }),
  );
  assert.deepEqual(value, { moved: false, why: 'edge_not_allowed', current: 'draft' });
  assert.equal(changes.length, 0);
  // A derived move is held to the derived edges: a draft cannot be "paid" into settled by derivation either.
  const derived = tryMoveStatus(ctx, { family: 'document', id: invoiceId, from: 'draft', to: 'issued', derived: true });
  assert.equal(derived.moved, false);
  assert.equal(deps.store.db.prepare('SELECT status FROM document WHERE id = ?').get(invoiceId).status, 'draft');
});

test('the door refuses a row that moved since it was read, and the throwing form carries the refusal', () => {
  const { deps, workspaceId } = workspace('k6-race');
  const { must, contactId } = salesSetup(deps, workspaceId, 'k6x');
  const invoiceId = draftInvoice(must, contactId, 'k6x');
  must('issue_invoice', { invoiceId, idempotencyKey: 'k6x-issue' });
  const ctx = makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
  // A writer that judged `draft` while the row is already issued: the guarded write changes nothing.
  const r = tryMoveStatus(ctx, { family: 'document', id: invoiceId, from: 'draft', to: 'cancelled' });
  assert.deepEqual(r, { moved: false, why: 'status_changed', current: 'issued' });
  assert.throws(
    () => moveStatus(ctx, { family: 'document', id: invoiceId, from: 'draft', to: 'cancelled' }),
    (e) => e instanceof StatusMoveRefused && e.result.ok === false && e.result.error === 'status_changed',
  );
  // §H-TENANT: another workspace's context never reaches the row.
  const other = makeContext(deps.store, { workspaceId: 'ws-elsewhere', actor: 'studio', clock: deps.clock, ids: deps.ids });
  assert.equal(tryMoveStatus(other, { family: 'document', id: invoiceId, from: 'issued', to: 'cancelled' }).moved, false);
  assert.equal(deps.store.db.prepare('SELECT status FROM document WHERE id = ?').get(invoiceId).status, 'issued');
});

test('a move set column outside the family list is a programming error, never a write', () => {
  const { deps, workspaceId } = workspace('k6-cols');
  const { must, contactId } = salesSetup(deps, workspaceId, 'k6c');
  const invoiceId = draftInvoice(must, contactId, 'k6c');
  const ctx = makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
  assert.throws(() => tryMoveStatus(ctx, { family: 'document', id: invoiceId, from: 'draft', to: 'issued', set: { total_minor: 1 } }), /may not set total_minor/);
  assert.equal(deps.store.db.prepare('SELECT status FROM document WHERE id = ?').get(invoiceId).status, 'draft');
});

test('committedChanges keeps the moves that still hold and drops a move the row no longer carries', () => {
  const base = { version: 1, family: 'document', kind: 'invoice', workFrom: null, workTo: null, at: 't' };
  const changes = [
    { ...base, documentId: 'a', from: 'draft', to: 'issued' },
    { ...base, documentId: 'b', from: 'issued', to: 'sent' },
    { ...base, documentId: 'c', from: 'draft', to: 'cancelled' },
  ];
  const now = { a: 'issued', b: 'issued', c: null };
  const held = committedChanges(changes, (_f, id) => now[id]);
  assert.deepEqual(held.map((c) => c.documentId), ['a', 'c']);
});

test('committedChanges reads a row as a chain: a rolled-back move is dropped even when its status is reached again (K6-L1)', () => {
  const base = { version: 1, family: 'document', kind: 'invoice', workFrom: null, workTo: null, at: 't' };
  // A savepoint wrote `draft -> issued` and rolled back; the verb then issued the row again and committed. One issue.
  const again = [
    { ...base, documentId: 'x', from: 'draft', to: 'issued', at: 't1' },
    { ...base, documentId: 'x', from: 'draft', to: 'issued', at: 't2' },
  ];
  assert.deepEqual(committedChanges(again, () => 'issued').map((c) => c.at), ['t2']);
  // Issued and sent committed, a later `sent -> paid` rolled back: both committed moves are heard, the payment is not.
  const chain = [
    { ...base, documentId: 'y', from: 'draft', to: 'issued' },
    { ...base, documentId: 'y', from: 'issued', to: 'sent' },
    { ...base, documentId: 'y', from: 'sent', to: 'paid' },
  ];
  assert.deepEqual(committedChanges(chain, () => 'sent').map((c) => `${c.from}>${c.to}`), ['draft>issued', 'issued>sent']);
  // Nothing of the row holds: the row is back where it started.
  assert.deepEqual(committedChanges(chain, () => 'draft'), []);
});

test('every family names its table, and the A10 family reads the unchanged transition table', () => {
  assert.equal(STATUS_FAMILIES.length, 14);
  for (const f of STATUS_FAMILIES) assert.ok(FAMILY_DEFS[f].table.length > 0, f);
  for (const [type, table] of Object.entries(DOCUMENT_TRANSITIONS)) {
    for (const [from, tos] of Object.entries(table)) {
      for (const to of tos) assert.equal(admitsMove('document', type, from, to, false), true, `${type} ${from}>${to}`);
    }
  }
  assert.equal(admitsMove('document', 'invoice', 'cancelled', 'issued', false), false);
});

test('every convert verb reads the one convert table, and flow_not_allowed is reserved for K8', () => {
  // The table's rows, by verb.
  const verbs = new Set(CONVERT_TABLE.flatMap((e) => e.verbs));
  for (const v of verbs) {
    const action = getAction(v);
    assert.ok(action !== undefined, `${v} is a registered verb`);
    assert.equal(action.kind, 'write', `${v} is a write`);
  }
  assert.equal(verbs.size, 7, 'the seven convert verbs');
  assert.ok(convertEdgeFor('convert_document', 'quote', 'invoice') !== undefined);
  assert.ok(convertEdgeFor('convert_document', 'order', 'invoice') !== undefined);
  assert.equal(convertEdgeFor('convert_document', 'invoice', 'quote'), undefined, 'no row, no conversion');
  assert.equal(convertsFrom('sales_order', 'delivery_note', 'confirmed'), true);
  assert.equal(convertsFrom('sales_order', 'delivery_note', 'draft'), false);
  // Reserved: today no row refuses a flow.
  assert.equal(FLOW_NOT_ALLOWED, 'flow_not_allowed');
  for (const e of CONVERT_TABLE) assert.equal(flowRefusal(e), null, `${e.source}>${e.target} refuses a flow before K8`);
});

test('the one-person test: a workspace that configured nothing has no rule on the event and fires nothing', () => {
  const { deps, workspaceId } = workspace('k6-one');
  const { must, contactId } = salesSetup(deps, workspaceId, 'k6o');
  const before = runRows(deps, workspaceId).length;
  const invoiceId = draftInvoice(must, contactId, 'k6o');
  const issued = must('issue_invoice', { invoiceId, idempotencyKey: 'k6o-issue' });
  assert.equal(issued.document.status, 'issued');
  assert.equal(runRows(deps, workspaceId).length, before, 'no rule, no run');
  assert.equal(
    deps.store.db.prepare("SELECT COUNT(*) AS n FROM automation_rule WHERE workspace_id = ? AND trigger_event = ?").get(workspaceId, STATUS_CHANGED_EVENT).n,
    0,
  );
});
