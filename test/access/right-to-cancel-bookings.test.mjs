// @ts-nocheck
/**
 * The right to cancel bookings (owner, 26.12.2026): on top of the rights an act asks for by itself. Who may do everything else cancels
 * nothing without it; every role that could cancel starts with it, one line in its history; the agent has a level of its own for it.
 *
 * SYNTHETIC BY CONSTRUCTION: every name and amount is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { registerAccessGate, withBothGates } from '../../dist/core/access/accessGate.js';
import { CAPABILITY_IDS as ALL_CAPABILITIES } from '../../dist/core/access/capabilities.js';
import { CANCELLED_WITH, CANCELS_ALWAYS, CANCELS_SOMETIMES, CANCEL_RIGHT } from '../../dist/core/access/cancelRight.js';
import { CAPABILITY_FOR_ACTION } from '../../dist/core/access/index.js';
import { INPUT_KEYED_DIAL_RULES, NOT_DIAL_GOVERNED, dialCapabilitiesForVerb } from '../../dist/core/agent/dialMap.js';
import { handleRest } from '../../dist/api/rest.js';
import { ACTIONS, getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { ACTS as BASE, book } from '../automation/cancel-acts-support.mjs';
import { call } from '../automation/support.mjs';

const billOf = (b) => {
  const vendorId = b.must('create_contact', { partyRole: 'vendor', name: 'Beispiel Lieferant GmbH' }).contact.id;
  const { vendorBillId } = b.must('create_vendor_bill', { vendorId, billDate: '2026-03-05', amountMinor: 50000, amountIsGross: false, taxCode: 'none', expenseAccountId: b.accId('6500') });
  return { vendorId, vendorBillId, voided: () => b.count("SELECT COUNT(*) FROM vendor_bill WHERE workspace_id = ? AND status = 'void'") };
};
const ACTS = {
  ...BASE,
  void_vendor_bill: (b) => {
    const { vendorBillId, voided } = billOf(b);
    b.must('post_vendor_bill', { vendorBillId });
    return { input: { vendorBillId }, undone: voided };
  },
  void_vendor_credit: (b) => {
    const { vendorBillId } = billOf(b);
    b.must('post_vendor_bill', { vendorBillId });
    const { vendorCreditId } = b.must('create_vendor_credit', { creditDate: '2026-03-10', amountMinor: 10000, correctsBillId: vendorBillId });
    b.must('post_vendor_credit', { vendorCreditId });
    return { input: { vendorCreditId }, undone: () => b.count("SELECT COUNT(*) FROM vendor_credit WHERE workspace_id = ? AND status = 'void'") };
  },
  undo_bookings: (b) => {
    const made = BASE.reverse_entry(b);
    return { input: { entryIds: [made.input.entryId] }, undone: made.undone };
  },
};

/** The book `b` with one person in it whose role holds `capabilities`; answers what that person's calls come to. */
function person(b, capabilities) {
  const { roleId } = b.must('define_role', { name: 'Ohne Storno', capabilities });
  const inv = b.must('invite_member', { email: 'mira@muster.example', role: roleId });
  const deps = { ...b.deps, actor: 'mira@muster.example' };
  assert.equal(call(deps, 'accept_invite', { token: inv.token, idempotencyKey: 'acc' }).ok, true);
  return (verb, input) => call(deps, verb, { workspaceId: b.workspaceId, idempotencyKey: `mira-${verb}`, ...input });
}
const without = ALL_CAPABILITIES.filter((c) => c !== CANCEL_RIGHT);

for (const verb of Object.keys(ACTS)) {
  test(`${verb}: every other right does not do, and the right on top does`, () => {
    const b = book();
    const act = ACTS[verb](b);
    const refused = person(b, without)(verb, act.input);
    assert.deepEqual([refused.ok, refused.error, refused.capability, act.undone()], [false, 'permission_denied', CANCEL_RIGHT, 0], JSON.stringify(refused).slice(0, 300));
    const other = book();
    const again = ACTS[verb](other);
    const done = person(other, [...ALL_CAPABILITIES])(verb, again.input);
    assert.deepEqual([done.ok, again.undone()], [true, 1], JSON.stringify(done).slice(0, 300));
  });
}

test('the right alone cancels nothing', () => {
  const b = book();
  const act = ACTS.reverse_entry(b);
  const r = person(b, [CANCEL_RIGHT])('reverse_entry', act.input);
  assert.deepEqual([r.error, r.capability, act.undone()], ['permission_denied', 'post', 0]);
});

test('dropping a draft cancels no booking', () => {
  const b = book();
  const { vendorBillId, voided } = billOf(b);
  assert.equal(person(b, without)('void_vendor_bill', { vendorBillId }).ok, true);
  assert.equal(voided(), 1);
});

test('an agent that books alone still asks before it cancels, and does it where its level says so', () => {
  const b = book();
  const [first, second] = [ACTS.reverse_entry(b), ACTS.reverse_entry(b)];
  const agent = (input, key) => handleRest('reverse_entry', { workspaceId: b.workspaceId, idempotencyKey: key, ...input }, { ...b.deps, actor: 'agent' }).body;
  b.must('set_agent_dial', { capability: 'post', level: 'auto' });
  const drafted = agent(first.input, 'a1');
  assert.deepEqual([drafted.drafted, drafted.dialCapability, first.undone()], [true, 'cancel', 0]);
  b.must('set_agent_dial', { capability: 'cancel', level: 'auto' });
  assert.equal(agent(second.input, 'a2').ok, true);
  assert.equal(second.undone(), 1);
  // Opening the level for cancelling opens nothing else.
  b.must('set_agent_dial', { capability: 'post', level: 'ask' });
  const third = ACTS.reverse_entry(b);
  assert.deepEqual([agent(third.input, 'a3').drafted, third.undone()], [true, 0]);
});

for (const verb of ['stock_repeat_book', 'stock_request_send']) {
  test(`${verb}: an agent that moves stock alone still asks before it takes some back`, () => {
    const b = book();
    const act = ACTS[verb](b);
    const agent = (key) => handleRest(verb, { workspaceId: b.workspaceId, idempotencyKey: key, ...act.input }, { ...b.deps, actor: 'agent' }).body;
    b.must('set_agent_dial', { capability: 'stock', level: 'auto' });
    const drafted = agent('s1');
    assert.deepEqual([drafted.drafted, drafted.dialCapability, act.undone()], [true, 'cancel', 0], JSON.stringify(drafted).slice(0, 300));
    b.must('set_agent_dial', { capability: 'cancel', level: 'auto' });
    assert.deepEqual([agent('s2').ok, act.undone()], [true, 1]);
  });
}

test('every act that takes something back through its input is judged', () => {
  const NOT_A_BOOKING = {
    vat_mark_paid: 'a word about a period, books nothing',
    vat_no_code_state: 'a word about a booking, books nothing',
    extend_invoice_due_date: 'a date beside an invoice, books nothing',
  };
  const takes = ACTIONS.filter((a) => a.kind === 'write' && 'takeBack' in (a.inputSchema.properties ?? {})).map((a) => a.name);
  assert.deepEqual(takes.filter((v) => !CANCELS_SOMETIMES.includes(v)).sort(), Object.keys(NOT_A_BOOKING).sort());
  for (const verb of takes.filter((v) => CANCELS_SOMETIMES.includes(v))) assert.ok(INPUT_KEYED_DIAL_RULES.some((r) => r.action === verb && r.capability === 'cancel'), `${verb} is not under the level`);
});

test('every act that always cancels says so to the gate and stands under the agent\'s level', () => {
  const names = new Set(ACTIONS.map((a) => a.name));
  for (const verb of CANCELS_ALWAYS) {
    assert.ok(names.has(verb), `${verb} is no act`);
    assert.ok([CAPABILITY_FOR_ACTION[verb]].flat().includes(CANCEL_RIGHT), `${verb} does not declare the right`);
    // It runs one `reverse_entry` or `reopen_bank_line` per booking, each under the level of that act.
    if (verb === 'payroll_run_reverse') assert.match(NOT_DIAL_GOVERNED[verb], /^human-only/);
    else if (verb !== 'undo_bookings') assert.ok(dialCapabilitiesForVerb(verb).includes('cancel'), `${verb} is not under the level`);
  }
});

test('every act whose name says that it takes something back is judged', () => {
  const NOT_A_BOOKING = {
    reopen_month: 'opens a month, takes nothing back',
    state_reversal_method: 'says how a reversal before the book was made, books nothing',
    provision_release: 'books the release of a provision, a booking of its own; taking that back is provision_release_reverse',
    release_bill_retention: 'pays what was held back',
    payroll_run_release: 'lets a payroll run go on',
    release_beleg: 'frees a receipt from its entry, the entry stays',
    release_payment_batch: 'lets a payment run go to the bank',
    checklist_item_reopen: 'opens a point of a checklist, its bookings stay',
    project_reopen: 'opens a project',
    time_reopen: 'opens a time entry',
    billing_release_time: 'frees time for billing',
    billing_release_credited_time: 'frees time a credit note gave back for billing',
    sales_order_release: 'lifts the hold of an order',
    po_reopen: 'opens an order',
    po_release: 'lifts the hold of an order',
    reopen_restored_agent_powers: 'gives the agent rights back that a restore switched off',
    inventory_writedown_release: 'books the release of a write-down, a booking of its own',
    match_three_way_reverse: 'takes a match back, no booking',
    supplier_return_reopen: 'opens a closed return',
    reopen_cash_day: 'opens a day of the till, its bookings stay',
    document_undo: 'undoes the last edit of a draft',
  };
  const judged = new Set([...CANCELS_ALWAYS, ...CANCELS_SOMETIMES, ...Object.keys(NOT_A_BOOKING)]);
  const back = ACTIONS.filter((a) => a.kind === 'write' && /revers|void|undo|storno|release|reopen/.test(a.name)).map((a) => a.name);
  assert.deepEqual(back.filter((v) => !judged.has(v)), []);
  assert.deepEqual(Object.keys(NOT_A_BOOKING).filter((v) => !back.includes(v)), [], 'a name that is gone');
});

test('a book from before: every role that could cancel gets the right once, with one line in its history, and nobody else does', () => {
  const step = DATA_MIGRATIONS.find((m) => m.name.startsWith('a24-cancel-right'));
  const dir = mkdtempSync(join(tmpdir(), 'till-cancel-right-'));
  const file = join(dir, 'till.db');
  const clock = fixedClock('2026-04-20T09:00:00.000Z');
  const ids = sequenceIdGen();
  try {
    let store = new SqliteStore({ location: file, clock });
    let n = 0;
    const run = (name, input) => {
      const r = getAction(name).run({ store, clock, ids, actor: 'studio' }, { idempotencyKey: `m-${(n += 1)}`, ...input });
      assert.equal(r.ok, true, `${name}: ${JSON.stringify(r).slice(0, 300)}`);
      return r;
    };
    const { workspaceId } = run('create_workspace', { name: 'Tannhof Beispiel GmbH' });
    const role = (name, capabilities) => run('define_role', { workspaceId, name, capabilities }).roleId;
    const could = CANCELLED_WITH.map((c) => role(`Mit ${c}`, [c]));
    const reader = role('Liest', ['read_books']);
    const chosen = role('Hat es', ['post', CANCEL_RIGHT]);
    run('invite_member', { workspaceId, email: 'mira@muster.example', role: could[0] });
    const heldBy = (db) => Object.fromEntries(db.prepare('SELECT id, capabilities_json AS c FROM role_def WHERE workspace_id = ?').all(workspaceId).map((r) => [r.id, JSON.parse(r.c)]));
    const born = heldBy(store.db);
    store.close();

    const raw = new Database(file);
    registerAccessGate(raw);
    const strip = (json) => JSON.stringify(JSON.parse(json).filter((c) => c !== CANCEL_RIGHT));
    withBothGates(raw, 'test_fixture', () => {
      for (const r of raw.prepare('SELECT id, capabilities_json AS c FROM role_def').all()) if (r.id !== chosen) raw.prepare('UPDATE role_def SET capabilities_json = ? WHERE id = ?').run(strip(r.c), r.id);
      raw.prepare('DELETE FROM role_owner_bound').run();
      raw.prepare('DELETE FROM member_owner_bound').run();
      const bound = (id, caps) => raw.prepare("INSERT INTO role_owner_bound (workspace_id, role_id, caps, blocks, set_by, set_by_was_owner, at) VALUES (?, ?, ?, '[\"pay_bill\"]', 'studio', 1, '2026-04-01')").run(workspaceId, id, JSON.stringify(caps));
      bound(could[0], ['post']);
      bound(reader, ['read_books']);
      const member = raw.prepare('SELECT user_id AS id FROM workspace_member WHERE workspace_id = ? LIMIT 1').get(workspaceId).id;
      const columns = raw.pragma('table_info(member_owner_bound)').map((c) => c.name);
      const row = { workspace_id: workspaceId, user_id: member, dimension: 'role_cap', bound: JSON.stringify({ caps: ['pay'], blocks: ['x'] }), set_by: 'studio', set_by_was_owner: 1, at: '2026-04-01' };
      const used = columns.filter((c) => c in row);
      raw.prepare(`INSERT INTO member_owner_bound (${used.join(', ')}) VALUES (${used.map(() => '?').join(', ')})`).run(...used.map((c) => row[c]));
    });
    raw.pragma(`user_version = ${step.generation - 1}`);
    raw.close();

    const lines = () => store.db.prepare("SELECT entity_id AS id, actor FROM audit_log WHERE workspace_id = ? AND action = 'cancel_right_given' ORDER BY entity_id").all(workspaceId);
    store = new SqliteStore({ location: file, clock });
    const now = heldBy(store.db);
    for (const id of could) assert.ok(now[id].includes(CANCEL_RIGHT), id);
    assert.deepEqual([now[reader], now[chosen].filter((c) => c === CANCEL_RIGHT).length], [['read_books'], 1]);
    for (const [id, caps] of Object.entries(born)) assert.deepEqual([...now[id]].sort(), [...caps, ...(could.includes(id) ? [CANCEL_RIGHT] : [])].sort(), id);
    assert.deepEqual([...new Set(lines().map((l) => l.actor))], ['system']);
    const got = lines().map((l) => l.id);
    for (const id of could) assert.equal(got.filter((x) => x === id).length, 1);
    assert.ok(!got.includes(reader) && !got.includes(chosen));
    const caps = (id) => JSON.parse(store.db.prepare('SELECT caps FROM role_owner_bound WHERE workspace_id = ? AND role_id = ?').get(workspaceId, id).caps);
    assert.deepEqual([caps(could[0]), caps(reader)], [[CANCEL_RIGHT, 'post'], ['read_books']]);
    assert.deepEqual(JSON.parse(store.db.prepare("SELECT bound FROM member_owner_bound WHERE workspace_id = ? AND dimension = 'role_cap'").get(workspaceId).bound), { caps: [CANCEL_RIGHT, 'pay'], blocks: ['x'] });

    // A second run of the step changes nothing.
    const before = lines().length;
    withBothGates(store.db, 'migration', () => step.apply(store.db));
    assert.deepEqual([heldBy(store.db), lines().length], [now, before]);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
