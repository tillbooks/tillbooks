/**
 * G05 §10 x A24: the send log never says more than the document itself would.
 *
 * `list_dispatches` opens with `read_master_data`, while an invoice, an offer, a dunning run, an order confirmation
 * and a delivery note are read with `read_sales`. A seat without that right gets each such row without the number,
 * the day and the mail's own words, and `withheld` names the right it lacks. The expected right is never typed
 * here: every kind is compared with what its own read verb answers the same seat. MCP and REST both. Synthetic
 * data only ("Atelier Feldmann GmbH").
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { DISPATCH_READ_VERB } from '../../dist/core/customization/dispatchKinds.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const NUMBER = 'Q-7731';
const RUN_DAY = '2026-06-18';
const KINDS = /** @type {(keyof typeof DISPATCH_READ_VERB)[]} */ (Object.keys(DISPATCH_READ_VERB));

/** @type {[string, (deps: any, verb: string, input: any) => any][]} */
const DOORS = [
  ['MCP', (deps, verb, input) => JSON.parse(/** @type {any} */ (callTool(deps, verb, input)).content[0].text)],
  ['REST', (deps, verb, input) => handleRest(verb, input, deps).body],
];

/** @param {any} deps @param {string} verb @param {any} input */
function must(deps, verb, input) {
  const r = /** @type {any} */ (getAction(verb)?.run(deps, input));
  assert.equal(r?.ok, true, `${verb}: ${JSON.stringify(r)}`);
  return r;
}

/** One company whose log holds a row of every kind, and the agent seated with exactly these rights. */
function company(/** @type {any} */ owner, /** @type {string} */ tag, /** @type {string[]} */ capabilities) {
  const { workspaceId } = mintWorkspace(owner, 'Atelier Feldmann GmbH', `dlr-ws-${tag}`);
  const contactId = must(owner, 'create_contact', { workspaceId, partyRole: 'customer', name: 'Muster AG', idempotencyKey: `dlr-c-${tag}` }).contact.id;
  const db = owner.store.db;
  db.prepare("INSERT INTO document (id, workspace_id, type, status, number, currency, issue_date, created_at) VALUES (?, ?, 'invoice', 'issued', ?, 'CHF', '2026-06-02', '2026-06-02T00:00:00.000Z')").run(`doc_${tag}`, workspaceId, NUMBER);
  db.prepare("INSERT INTO dunning_run (id, workspace_id, run_date, created_by, created_at) VALUES (?, ?, ?, 'studio', '2026-06-18T00:00:00.000Z')").run(`run_${tag}`, workspaceId, RUN_DAY);
  const insert = db.prepare(
    `INSERT INTO dispatches (id, workspace_id, document_kind, document_id, dunning_run_id, contact_id, recipient_email, channel, locale, subject_resolved, body_resolved, outcome, actor, sent_at)
     VALUES (?, ?, ?, ?, ?, ?, 'kunde@example.ch', 'smtp', 'de-CH', ?, ?, 'sent', 'studio', '2026-06-20T08:00:00.000Z')`,
  );
  for (const kind of [...KINDS, 'some_future_kind']) {
    const run = kind === 'dunning_run';
    insert.run(`dsp_${tag}_${kind}`, workspaceId, kind, run ? null : `doc_${tag}`, run ? `run_${tag}` : null, contactId, `Beleg ${NUMBER}`, `Im Anhang ${NUMBER}`);
  }
  const role = must(owner, 'define_role', { workspaceId, name: `Rolle ${tag}`, capabilities, idempotencyKey: `dlr-role-${tag}` });
  must(owner, 'invite_member', { workspaceId, email: `${tag}@feldmann.example`, role: role.roleId, idempotencyKey: `dlr-inv-${tag}` });
  const seat = must(owner, 'list_members', { workspaceId }).members.find((/** @type {any} */ m) => m.actorId === 'agent');
  must(owner, 'set_role', { workspaceId, memberId: seat.memberId, role: role.roleId });
  return workspaceId;
}

/** @param {any} answer @param {string} kind */
const rowOf = (answer, kind) => answer.dispatches.find((/** @type {any} */ r) => r.documentKind === kind);

function world(/** @type {Record<string, string[]>} */ seats) {
  const owner = { ...freshDeps(), actor: 'studio' };
  const ids = Object.fromEntries(Object.entries(seats).map(([tag, caps]) => [tag, company(owner, tag, caps)]));
  return { owner, seat: { ...owner, actor: 'agent' }, ids };
}

/** Every row against the kind's own read verb, asked by the same seat through the same door. */
function agreesWithReaders(/** @type {any} */ deps, /** @type {(d: any, v: string, i: any) => any} */ door, /** @type {string} */ workspaceId) {
  const answer = door(deps, 'list_dispatches', { workspaceId });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.dispatches.length, KINDS.length + 1);
  /** @type {string[]} */
  const closed = [];
  for (const kind of KINDS) {
    const row = rowOf(answer, kind);
    const id = 'x';
    const read = door(deps, DISPATCH_READ_VERB[kind], { workspaceId, documentId: id, quoteId: id, runId: id, salesOrderId: id, poId: id, purchaseOrderId: id });
    const refused = read.error === 'permission_denied';
    assert.equal(row.withheld, refused ? read.capability : null, `${kind}: the row and ${DISPATCH_READ_VERB[kind]} disagree`);
    if (refused) closed.push(kind);
    const run = kind === 'dunning_run';
    assert.equal(row.documentNumber, refused || run ? null : NUMBER, kind);
    assert.equal(row.dunningRunDate, refused || !run ? null : RUN_DAY, kind);
    assert.equal(row.subjectResolved, refused ? null : `Beleg ${NUMBER}`, kind);
    assert.equal(row.bodyResolved, refused ? null : `Im Anhang ${NUMBER}`, kind);
    // What the log itself is read for stays: that something went out, to whom, when and with what result.
    assert.deepEqual([row.contactName, row.recipientEmail, row.outcome], ['Muster AG', 'kunde@example.ch', 'sent'], kind);
  }
  return { answer, closed };
}

for (const [name, door] of DOORS) {
  test(`${name}: read_master_data alone reads the log without the numbers of sales documents; a purchase order stays readable`, () => {
    const { seat, ids } = world({ einkauf: ['read_master_data'] });
    const { answer, closed } = agreesWithReaders(seat, door, ids.einkauf);
    assert.deepEqual(closed.sort(), ['delivery_note', 'dunning_run', 'invoice', 'order_confirmation', 'quote']);
    for (const kind of closed) assert.equal(rowOf(answer, kind).withheld, 'read_sales');
    // Not one trace of the number or the day in what is held back, whatever the field.
    const held = JSON.stringify(answer.dispatches.filter((/** @type {any} */ r) => r.withheld !== null));
    assert.doesNotMatch(held, new RegExp(`${NUMBER}|${RUN_DAY}`));
  });

  test(`${name}: read_sales beside it opens every number and day`, () => {
    const { seat, ids } = world({ verkauf: ['read_master_data', 'read_sales'] });
    assert.deepEqual(agreesWithReaders(seat, door, ids.verkauf).closed, []);
  });

  test(`${name}: why a mail did not go says nothing of a document this seat may not read`, () => {
    const { owner, seat, ids } = world({ einkauf: ['read_master_data'], verkauf: ['read_master_data', 'read_sales'] });
    for (const tag of ['einkauf', 'verkauf']) {
      // `settled_since_issue` says that the invoice was paid: the very thing `read_sales` guards.
      owner.store.db.prepare("UPDATE dispatches SET outcome = 'degraded', degrade_reason = 'settled_since_issue' WHERE workspace_id = ?").run(ids[tag]);
    }
    const closed = door(seat, 'list_dispatches', { workspaceId: ids.einkauf });
    for (const row of closed.dispatches) {
      assert.equal(row.degradeReason, row.withheld === null ? 'settled_since_issue' : null, row.documentKind);
      assert.equal(row.outcome, 'degraded', 'that it did not go out stays');
    }
    assert.equal(rowOf(closed, 'dunning_run').withheld, 'read_sales');
    assert.doesNotMatch(JSON.stringify(closed.dispatches.filter((/** @type {any} */ r) => r.withheld !== null)), /settled/);
    const opened = door(seat, 'list_dispatches', { workspaceId: ids.verkauf });
    assert.equal(rowOf(opened, 'dunning_run').degradeReason, 'settled_since_issue');
  });

  test(`${name}: a kind this build does not know stays closed`, () => {
    const { seat, ids } = world({ verkauf: ['read_master_data', 'read_sales'] });
    const row = rowOf(door(seat, 'list_dispatches', { workspaceId: ids.verkauf }), 'some_future_kind');
    assert.equal(row.withheld, 'unknown_kind');
    assert.deepEqual([row.documentNumber, row.subjectResolved, row.bodyResolved], [null, null, null]);
  });

  test(`${name}: H-TENANT: the right held in one company opens nothing in another`, () => {
    const { seat, ids } = world({ a: ['read_master_data', 'read_sales'], b: ['read_master_data'] });
    assert.equal(rowOf(door(seat, 'list_dispatches', { workspaceId: ids.a }), 'invoice').documentNumber, NUMBER);
    const other = door(seat, 'list_dispatches', { workspaceId: ids.b });
    assert.equal(rowOf(other, 'invoice').withheld, 'read_sales');
    assert.equal(rowOf(other, 'invoice').documentNumber, null);
    for (const row of other.dispatches) assert.match(row.dispatchId, /^dsp_b_/);
  });
}

test('the filters and a saved view answer the same closed rows, never the number', () => {
  const { seat, ids } = world({ einkauf: ['read_master_data'] });
  const workspaceId = ids.einkauf;
  const viewId = must(seat, 'create_saved_view', { workspaceId, entityKind: 'dispatch', name: 'Rechnungen', filters: { documentKind: 'invoice' }, idempotencyKey: 'dlr-view' }).savedView.viewId;
  for (const filter of [{ documentKind: 'invoice' }, { savedViewId: viewId }]) {
    const answer = must(seat, 'list_dispatches', { workspaceId, ...filter });
    assert.equal(answer.dispatches.length, 1);
    assert.equal(answer.dispatches[0].withheld, 'read_sales');
    assert.doesNotMatch(JSON.stringify(answer.dispatches), new RegExp(NUMBER));
  }
});
