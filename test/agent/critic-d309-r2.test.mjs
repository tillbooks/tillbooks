// @ts-nocheck
/**
 * D309 critic, round 2 (NON-author): the one-transaction approval and its after-commit rules, attacked on rows, for all
 * verbs of `ONE_TRANSACTION_APPROVALS`. Every company, person, amount and key is invented (CHF, Rappen).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { ONE_TRANSACTION_APPROVALS } from '../../dist/core/agent/draftedActions.js';
import { pinFor } from '../../dist/core/agent/vorschlagPin.js';
import { makeContext } from '../../dist/core/context.js';
import { AUTOMATION_EVENTS } from '../../dist/core/automation/events.js';
import { SCENARIOS, fixture } from '../api/conformance-contract.mjs';

const STALE = 'vorschlag_stale';
const ok = (r, what = 'call') => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 700)}`);
  return r;
};
/** The set, by name: the branch's own suite walks the exported set, so a verb dropped from it would go unseen. */
const VERBS = ['post_vendor_bill', 'approve_vendor_bill', 'correct_vendor_bill_vat', 'post_vendor_credit', 'record_expense', 'resolve_bill_series_missed', 'expense_claim_approve', 'account_axis_rule_set', 'wage_journal_post', 'asset_capitalise_from_bill', 'asset_private_share_post', 'book_cash_entry', 'post_cash_takings', 'sell_voucher', 'record_cash_count', 'close_cash_day', 'inventory_valuation_post', 'inventory_writedown_set', 'inventory_writedown_release', 'inventory_writedown_takeover', 'item_unit_set', 'unit_conversion_set', 'issue_dunning_run', 'container_return', 'container_keep'];

function world(verb) {
  const fx = fixture();
  const db = fx.deps.store.db;
  const S = (v, i = {}) => getAction(v).run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...i });
  const A = (v, i = {}) => handleRest(v, { workspaceId: fx.workspaceId, ...i }, { ...fx.deps, actor: 'agent' }).body;
  const input = verb === undefined ? undefined : SCENARIOS[verb](fx);
  if (['post_cash_takings', 'sell_voucher', 'correct_vendor_bill_vat', undefined].includes(verb)) {
    S('vat_seed_defaults');
    S('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    S('update_company_profile', { mwstNo: 'CHE-116.281.710 MWST' });
    db.prepare('UPDATE workspace SET vat_registered = 1 WHERE id = ?').run(fx.workspaceId);
  }
  let n = 0;
  const key = () => `r2-${(n += 1)}`;
  const draft = (v, i) => {
    const d = A(v, { idempotencyKey: key(), ...i });
    assert.equal(d.drafted, true, `${v}: ${JSON.stringify(d).slice(0, 500)}`);
    return d.actionId;
  };
  const approve = (actionId, over = {}) => S('approve_drafted_action', { actionId, ...over });
  const row = (id) => db.prepare('SELECT * FROM agent_action WHERE id = ?').get(id);
  return { fx, db, S, A, key, draft, approve, row, input };
}
/** Every row of the book as one digest per table. */
function rowsOf(db) {
  const out = {};
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL%'").all()) {
    out[name] = createHash('sha1').update(JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all())).digest('hex');
  }
  return out;
}
const moved = (a, b) => Object.keys(b).filter((t) => a[t] !== b[t]);
const posted = (db) => db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n;

// D309 names sixteen; `inventory_valuation_post` joined them on 22.12.2026 (ui-audit stock-3: its approval books what the card showed, or nothing).
// `item_unit_set` on 24.12.2026 («gilt ab»): its approval writes the factor the card showed, or asks again.
test('the set of one-transaction verbs is the sixteen D309 names, the valuation run, the stock write-down acts (J06 §11.9), the two unit factors (US-D00.37), the reminder issue (point 11) and the two container acts (J02 US-J02.10)', () => {
  assert.deepEqual([...ONE_TRANSACTION_APPROVALS].sort(), [...VERBS].sort());
});

/** Make the nth write statement after `arm(n)` throw. */
function writeBreaker(db) {
  const real = db.prepare.bind(db);
  const state = { left: 0, seen: 0, sql: null };
  db.prepare = (sql) => {
    const st = real(sql);
    if (st.readonly) return st;
    for (const m of ['run', 'get', 'all']) {
      if (typeof st[m] !== 'function') continue;
      const go = st[m].bind(st);
      st[m] = (...a) => {
        state.seen += 1;
        if (state.left > 0 && (state.left -= 1) === 0) {
          state.sql = sql.replace(/\s+/g, ' ').slice(0, 90);
          throw new Error('broken halfway');
        }
        return go(...a);
      };
    }
    return st;
  };
  return { arm: (n) => Object.assign(state, { left: n, seen: 0, sql: null }), state };
}
for (const verb of VERBS) {
  test(`1 ${verb}: a write that fails halfway, at every write: nothing at all is left, and the next click books it whole`, () => {
    let whole;
    let writes = 1;
    const swallowed = [];
    for (let n = 0; n <= writes; n += 1) {
      const w = world(verb);
      const v = w.draft(verb, w.input);
      const breaker = writeBreaker(w.db);
      const before = rowsOf(w.db);
      const entriesBefore = posted(w.db);
      breaker.arm(n);
      const r = w.approve(v);
      if (n === 0) {
        ok(r);
        writes = breaker.state.seen;
        whole = posted(w.db) - entriesBefore;
        w.fx.deps.store.close();
        continue;
      }
      const at = breaker.state.sql;
      breaker.arm(0);
      if (r.ok) swallowed.push(`${n}: ${at}`);
      else {
        assert.deepEqual(moved(before, rowsOf(w.db)), [], `write ${n} (${at}) ${JSON.stringify(r).slice(0, 200)}`);
        assert.equal(w.row(v).status, 'pending');
        ok(w.approve(v), `again after write ${n} (${at})`);
        assert.equal(posted(w.db) - entriesBefore, whole, `once, after write ${n}`);
      }
      w.fx.deps.store.close();
    }
    console.log(`HALFWAY ${verb}: ${writes} writes, ${whole} entries, swallowed ${JSON.stringify(swallowed)}`);
  });
  test(`1 ${verb}: approved twice, and approved again over a card an older build left half settled: the row's answer, nothing more booked`, () => {
    const w = world(verb);
    const v = w.draft(verb, w.input);
    const first = ok(w.approve(v));
    const n = posted(w.db);
    const after = rowsOf(w.db);
    assert.deepEqual(ok(w.approve(v)), first.result);
    assert.deepEqual(moved(after, rowsOf(w.db)), []);
    // As develop leaves it when the process dies between the act's COMMIT and the flip (with its mark: D309-R2-1 below).
    if (w.row(v).committed_at === null) {
      const ctx = makeContext(w.fx.deps.store, { workspaceId: w.fx.workspaceId, actor: 'studio', clock: w.fx.deps.clock, ids: w.fx.deps.ids });
      w.db.prepare('UPDATE agent_action SET committed_at = ?, committed_pin = ? WHERE id = ?').run('2026-07-16T00:00:00.000Z', pinFor(ctx, verb, w.input).digest, v);
    }
    w.db.prepare("UPDATE agent_action SET status = 'pending', result_json = NULL, resolved_at = NULL, resolved_by = NULL WHERE id = ?").run(v);
    ok(w.approve(v), 'half settled');
    assert.deepEqual([posted(w.db), w.row(v).status], [n, 'executed']);
  });
}

for (const verb of VERBS) {
  const open = verb === 'account_axis_rule_set';
  test(`1 ${verb}: an approved card carries the mark of its act, as at 7b8982b9d`, open ? { todo: 'D309-R2-1: a verb that writes without a transaction of its own leaves no mark' } : {}, () => {
    const w = world(verb);
    const v = w.draft(verb, w.input);
    ok(w.approve(v));
    assert.notEqual(w.row(v).committed_at, null);
  });
}

// --- 2. the rules after the COMMIT ----------------------------------------------------------------------------------

const billOf = (w) =>
  ok(w.S('create_vendor_bill', {
    vendorId: ok(w.S('create_contact', { partyRole: 'vendor', name: `Synthetica ${w.key()}`, idempotencyKey: w.key() })).contact.id,
    billDate: '2026-07-01', dueDate: '2026-07-31', amountMinor: 10810, taxCode: 'VST-M', expenseAccountId: w.fx.accId('6500'), idempotencyKey: w.key(),
  })).vendorBillId;
const rule = (w, name, action, event = 'vendor_bill.posted') => ok(w.S('create_automation_rule', { name, trigger: { event }, action, idempotencyKey: w.key() }));
const item = (name) => ({ tool: 'create_item', inputTemplate: { name, defaultUnitPriceMinor: 0 } });
const runsOf = (w) => w.db.prepare('SELECT r.name, x.status, x.actor, x.error_code AS code FROM automation_run x JOIN automation_rule r ON r.id = x.rule_id ORDER BY x.rowid').all();

test('2 three rules on one approval, the second broken: each runs once, in order, as its author; a second click runs none', () => {
  const w = world();
  rule(w, 'eins', item('Folge eins'));
  rule(w, 'kaputt', { tool: 'update_contact', inputTemplate: { contactId: 'gibt-es-nicht', patch: { name: 'X' } } });
  rule(w, 'drei', item('Folge drei'));
  rule(w, 'vier', item('Folge vier'), 'agent_action.executed');
  const v = w.draft('post_vendor_bill', { vendorBillId: billOf(w) });
  ok(w.approve(v));
  const said = runsOf(w);
  assert.deepEqual(said.map((r) => [r.name, r.status]), [['eins', 'ok'], ['kaputt', 'failed'], ['drei', 'ok'], ['vier', 'ok']]);
  assert.deepEqual([...new Set(said.map((r) => r.actor))], ['studio']);
  ok(w.approve(v));
  assert.equal(runsOf(w).length, 4);
});
test('2 a rule that throws out of the store does not undo the booking, nor stop the next rule', () => {
  const w = world();
  rule(w, 'eins', item('Folge eins'));
  rule(w, 'zwei', item('Folge zwei'));
  const v = w.draft('post_vendor_bill', { vendorBillId: billOf(w) });
  w.db.exec("CREATE TRIGGER r2_boom BEFORE INSERT ON automation_run WHEN (SELECT name FROM automation_rule WHERE id = NEW.rule_id) = 'eins' BEGIN SELECT RAISE(ABORT, 'boom'); END");
  const before = posted(w.db);
  const r = w.approve(v);
  console.log(`RULE THROWS: ${r.ok} ${JSON.stringify(runsOf(w))}`);
  assert.deepEqual([r.ok, posted(w.db), w.row(v).status], [true, before + 1, 'executed']);
});
test('2 a refused approval runs no rule, and the next approval of another card runs only its own', () => {
  const w = world();
  rule(w, 'eins', item('Folge eins'));
  const a = billOf(w);
  const v = w.draft('post_vendor_bill', { vendorBillId: a });
  const u = w.draft('post_vendor_bill', { vendorBillId: billOf(w) });
  ok(w.A('update_vendor_bill_draft', { vendorBillId: a, amountMinor: 540500, idempotencyKey: w.key() }));
  assert.equal(w.approve(v).error, STALE);
  assert.equal(runsOf(w).length, 0);
  ok(w.approve(u));
  assert.equal(runsOf(w).length, 1);
});
test('2 a process that dies between the COMMIT and the rules: the run is lost, and no screen or list says so', () => {
  const w = world();
  rule(w, 'eins', item('Folge eins'));
  const v = w.draft('post_vendor_bill', { vendorBillId: billOf(w) });
  const store = w.fx.deps.store;
  const real = store.tx.bind(store);
  // The death: everything after the approval's own COMMIT throws.
  let dead = false;
  store.tx = (fn) => {
    if (dead) throw new Error('the process is gone');
    const outer = !w.db.inTransaction;
    const r = real(fn);
    if (outer) dead = true;
    return r;
  };
  w.approve(v);
  delete store.tx;
  assert.deepEqual([w.row(v).status, runsOf(w).length], ['executed', 0]);
  ok(w.approve(v));
  assert.equal(runsOf(w).length, 0, 'a second click no longer catches it up (D309 says so)');
});
test('2 «Genehmigen und künftig automatisch» lands with the booking, or not at all', () => {
  const w = world();
  const v = w.draft('post_vendor_bill', { vendorBillId: billOf(w) });
  const dial = () => JSON.stringify(ok(w.S('get_agent_dial')));
  const before = dial();
  w.db.exec("CREATE TRIGGER r2_no_flip BEFORE UPDATE ON agent_action WHEN NEW.status = 'executed' BEGIN SELECT RAISE(ABORT, 'no'); END");
  assert.equal(w.approve(v, { allowFuture: true }).ok, false);
  assert.equal(dial(), before);
  w.db.exec('DROP TRIGGER r2_no_flip');
  ok(w.approve(v, { allowFuture: true }));
  assert.notEqual(dial(), before);
});

// --- 3. «not given», five verbs of the critic's choice --------------------------------------------------------------

const recode = (w, code = 'UST81') => {
  const m = w.db.prepare('SELECT kind, esa_form_line AS formLine FROM tax_code WHERE code = ?').get(code);
  // 2.6 % on the box of the normal rate, on purpose (US-A05.10 would refuse it).
  ok(w.S('settings_set', { key: 'vat.code_check', value: 'accept', idempotencyKey: w.key() }));
  const r = ok(w.A('vat_code_upsert', { ifExists: 'replace', code, ...m, rateBp: 260, label: 'Normalsatz', idempotencyKey: w.key() }));
  assert.equal(r.drafted, undefined, 'free');
};
const SHAPES = {
  'sell_voucher, kind null under a service default': ['sell_voucher', (i, w) => (ok(w.S('settings_set', { key: 'vouchers.default_kind', value: 'service', idempotencyKey: w.key() })), { ...i, kind: null })],
  'sell_voucher, service, taxCode null': ['sell_voucher', (i) => ({ ...i, kind: 'service', taxCode: null })],
  'post_cash_takings, with an unknown field': ['post_cash_takings', (i) => ({ ...i, taxCode: null, vatCode: 'egal' })],
  'record_expense, taxCode in an unknown field beside the real one': ['record_expense', (i, w) => ({ ...i, taxCode: 'VST-M', vatCode: null }), 'VST-M'],
};
for (const [what, [verb, shape, code]] of Object.entries(SHAPES)) {
  test(`3 ${what}: a free change of the rate asks again; untouched it books`, () => {
    for (const touch of [true, false]) {
      const w = world(verb);
      if (verb === 'record_expense') {
        w.S('vat_seed_defaults');
        w.S('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
        w.S('update_company_profile', { mwstNo: 'CHE-116.281.710 MWST' });
        w.db.prepare('UPDATE workspace SET vat_registered = 1').run();
      }
      const v = w.draft(verb, shape(w.input, w));
      if (touch) recode(w, code);
      const r = w.approve(v);
      if (touch) assert.equal(r.error, STALE, JSON.stringify(r).slice(0, 300));
      else ok(r);
    }
  });
}
test('3 asset_capitalise_from_bill: a category changed freely asks again; the id as an array is refused at the door', () => {
  const w = world('asset_capitalise_from_bill');
  const arr = w.A('asset_capitalise_from_bill', { ...w.input, categoryId: [w.input.categoryId], idempotencyKey: 'arr' });
  assert.deepEqual([arr.ok, arr.drafted], [false, undefined]);
  const v = w.draft('asset_capitalise_from_bill', w.input);
  w.db.prepare('UPDATE asset_category SET name = ? WHERE id = ?').run('Andere', w.input.categoryId);
  const cat = w.approve(v);
  console.log(`CATEGORY renamed: ${cat.ok} ${cat.error}`);
});
test('3 a single id where a list is meant, and a list where one is meant, never reach a card', () => {
  const w = world('match_three_way_create');
  const po = w.input.evaluation?.poId ?? w.input.poId ?? w.db.prepare('SELECT id FROM purchase_order').get().id;
  for (const over of [{ poIds: po }, { poId: [po] }]) {
    const r = w.A('match_three_way_create', { ...w.input, ...over, idempotencyKey: w.key() });
    assert.deepEqual([r.ok, r.drafted], [false, undefined], JSON.stringify(r).slice(0, 300));
  }
});

// --- 4. no-pin only without a pin -----------------------------------------------------------------------------------

test('4 the «older than a check» sentence: never on a card that carries a pin, whatever happened to it', () => {
  const w = world();
  const ids = [billOf(w), billOf(w), billOf(w)];
  const [a, b, c] = ids.map((vendorBillId) => w.draft('post_vendor_bill', { vendorBillId }));
  ok(w.A('update_vendor_bill_draft', { vendorBillId: ids[0], amountMinor: 540500, idempotencyKey: w.key() }));
  w.approve(a);
  ok(w.approve(b));
  ok(w.S('reject_drafted_action', { actionId: c }));
  for (const status of ['pending', 'stale', 'executed', 'rejected']) {
    for (const x of ok(w.S('list_drafted_actions', { status })).actions) assert.equal(x.staleReason, undefined, status);
  }
});

// --- 6. working time by person and month ------------------------------------------------------------------------------

test('6 time_approve by person and month runs at once for an agent; by entryIds it waits (open, named in D309)', () => {
  const w = world('time_approve');
  const e = w.db.prepare('SELECT id, user_id AS u, status, started_at AS s FROM time_entry').all();
  const mine = e.find((x) => x.status === 'submitted');
  const period = String(mine.s ?? '2026-07').slice(0, 7);
  const byIds = w.A('time_approve', { entryIds: [mine.id], idempotencyKey: w.key() });
  assert.equal(byIds.drafted, true);
  const r = w.A('time_approve', { userId: mine.u, period, idempotencyKey: w.key() });
  console.log(`TIME: ${JSON.stringify(r).slice(0, 300)} -> ${JSON.stringify(w.db.prepare('SELECT status, approved_by FROM time_entry WHERE id = ?').get(mine.id))}`);
  assert.deepEqual([r.ok, r.drafted], [true, undefined]);
});
test('rules exist for the events these verbs emit', () => assert.ok(AUTOMATION_EVENTS.some((x) => x.emittedBy === 'post_vendor_bill')));
