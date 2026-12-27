// @ts-nocheck
/**
 * KR2 non-author critic probes (US-A01.K31 rg-required, US-A01.K32 rg-missing). Written by the critic, not the builder.
 * A probe that exposed a defect was marked `{ todo: 'KR2 critic: <id>' }`; the fixer flipped the two KR2-C1 probes
 * (C1a, C1b) to passing tests once the list bounded the reversal by its date and fiscal year, and moved the two
 * mutant-killing probes of KR2-C3 (the vat_settlement exemption, a draft never lists) into the builder's guard file
 * `kr2-account-axis-rules.test.mjs`. Every probe here is now a passing witness of a property the critic checked. Fixtures are synthetic by construction:
 * every company, account amount and key is invented (CHF, Rappen).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { postEntry } from '../../dist/core/ledger/postEntry.js';
import { accountAxisRuleSet, axisMissingList } from '../../dist/core/accounts/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { recordPayment, reversePayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { createDocument, transitionDocument } from '../../dist/core/sales/index.js';
import { saveDraft } from '../../dist/core/ledger/draft.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { setup, issueInvoice } from '../payments/support.mjs';

function world(name = 'Probe Kostenregel AG', key = 'kr2c-ws', shared = undefined) {
  const deps = shared ?? freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, name, key);
  const call = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, ...input });
  call('vat_seed_defaults', {});
  call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  let n = 0;
  const set = (k, value) => {
    n += 1;
    const r = call('settings_set', { key: k, value, idempotencyKey: `set-${k}-${value}-${n}` });
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  const cc = (code) => {
    const r = call('create_cost_center', { code, name: `Kostenstelle ${code}`, idempotencyKey: `cc-${code}` });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.costCenterId;
  };
  return { deps, db: deps.store.db, workspaceId, accId, call, set, cc };
}

const ok = (r, what = 'call') => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
};
const post = (w, key, lines, extra = {}) =>
  w.call('post_entry', { date: '2026-07-05', description: 'Probebuchung', source: 'manual', idempotencyKey: key, lines, ...extra });
const required = (w, number) => ok(w.call('account_axis_rule_set', { accountId: w.accId(number), rule: 'required' }), `required ${number}`);

function tSet(t, key, value) {
  const r = settingsSet(t.ctx, { key, value, idempotencyKey: `t-${key}-${value}-${Math.random()}` });
  assert.equal(r.ok, true, JSON.stringify(r));
}

// ---------------------------------------------------------------------------------- C1: the list hides real gaps

test('probe C1a: an accrual posted under warn without a cost centre on a required account lists for its year (dec-4: posts AND lists)', () => {
  const w = world();
  w.set('costing.account_rules', 'on');
  required(w, '6500');
  const draft = ok(w.call('accrual_create', { kind: 'accrued_expense', periodEnd: '2026-12-31', amountMinor: 180000, contraAccount: '6500', description: 'Strom Dezember', idempotencyKey: 'acc-1' }));
  ok(w.call('accrual_post', { accrualId: draft.accrual.id, idempotencyKey: 'acc-p' }));
  // The 6500 line of the accrual stands untagged in 2026: the 2026 cost-centre report carries CHF 1'800.00 with no
  // cost centre. Its automatic Rückbuchung dated 2027-01-01 does not close the 2026 gap.
  const untagged2026 = w.db
    .prepare(
      `SELECT COUNT(*) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND e.date <= '2026-12-31' AND a.number = '6500' AND l.cost_center_id IS NULL`,
    )
    .get(w.workspaceId).n;
  assert.equal(untagged2026, 1, 'the accrual line stands untagged in 2026');
  const list = ok(w.call('axis_missing_list', { to: '2026-12-31' }));
  assert.equal(list.count, 1, `the 2026 gap must list: ${JSON.stringify(list)}`);
});

test('probe C1b: a hand booking of 31.12.2026 reversed on 05.01.2027 still lists for 2026', () => {
  const w = world();
  w.set('costing.account_rules', 'on');
  required(w, '6500');
  const p = ok(post(w, 'h-1', [{ account: w.accId('6500'), debit: 250000 }, { account: w.accId('1020'), credit: 250000 }], { date: '2026-12-31' }));
  ok(w.call('reverse_entry', { entryId: p.entryId, date: '2027-01-05', idempotencyKey: 'h-1-rev' }));
  const list = ok(w.call('axis_missing_list', { to: '2026-12-31' }));
  assert.equal(list.count, 1, `the 2026 line is open in 2026: ${JSON.stringify(list)}`);
});

test('probe C1 control: a same-day reversal closes the gap (the case the builder meant)', () => {
  const w = world();
  w.set('costing.account_rules', 'on');
  required(w, '6500');
  const p = ok(post(w, 'h-2', [{ account: w.accId('6500'), debit: 1000 }, { account: w.accId('1020'), credit: 1000 }]));
  ok(w.call('reverse_entry', { entryId: p.entryId, date: '2026-07-05', idempotencyKey: 'h-2-rev' }));
  assert.equal(ok(w.call('axis_missing_list', {})).count, 0);
});

// ---------------------------------------------------------------------- the doors: refuse reaches every composite

test('probe doors: an invoice whose revenue line lacks a required cost centre is refused under refuse, nothing memoised, retry after warn issues', () => {
  const t = setup();
  // Find the revenue account an invoice books (issue one first under defaults).
  const first = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 50000, taxCode: 'none', key: 'kr2c-inv-0' });
  const revenue = t.store.db
    .prepare("SELECT a.id, a.number FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? AND l.credit_minor > 0 AND a.number LIKE '3%'")
    .get(first.postedEntryId ?? first.posted_entry_id ?? t.store.db.prepare('SELECT posted_entry_id AS e FROM document WHERE id = ?').get(first.id).e);
  assert.ok(revenue, 'the invoice booked a class-3 revenue line');
  tSet(t, 'costing.account_rules', 'on');
  tSet(t, 'costing.missing_axis', 'refuse');
  assert.equal(accountAxisRuleSet(t.ctx, { accountId: revenue.id, rule: 'required' }).ok, true);
  const before = t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_line').get().n;
  const created = createDocument(t.ctx, { type: 'invoice', contactId: t.customerId, lines: [{ description: 'Workshop', unitPriceMinor: 70000, taxCode: 'none' }], idempotencyKey: 'kr2c-inv-1-create' });
  assert.equal(created.ok, true, JSON.stringify(created));
  const refused = transitionDocument(t.ctx, { documentId: created.document.id, to: 'issued', idempotencyKey: 'kr2c-inv-1-issue' });
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(refused.error, 'missing_cost_centre', JSON.stringify(refused));
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_line').get().n, before, 'no line written');
  assert.equal(t.store.db.prepare('SELECT status FROM document WHERE id = ?').get(created.document.id).status, 'draft', 'the document stays a draft');
  tSet(t, 'costing.missing_axis', 'warn');
  const retry = transitionDocument(t.ctx, { documentId: created.document.id, to: 'issued', idempotencyKey: 'kr2c-inv-1-issue' });
  assert.equal(retry.ok, true, `the same key issues once the reason is gone: ${JSON.stringify(retry)}`);
  // Two: the first invoice (booked before the rule) lists too, by design (US-A01.K31 Boundary), and this one.
  assert.equal(axisMissingList(t.ctx, {}).count, 2, 'the untagged revenue lines list under warn');
});

test('probe doors: an accrual under refuse is refused whole (no half pair), and posts with the same key after warn', () => {
  const w = world();
  w.set('costing.account_rules', 'on');
  w.set('costing.missing_axis', 'refuse');
  required(w, '6500');
  const draft = ok(w.call('accrual_create', { kind: 'accrued_expense', periodEnd: '2026-12-31', amountMinor: 50000, contraAccount: '6500', description: 'Reinigung', idempotencyKey: 'a-1' }));
  const n0 = w.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n;
  const r = w.call('accrual_post', { accrualId: draft.accrual.id, idempotencyKey: 'a-p' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'missing_cost_centre', JSON.stringify(r));
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n, n0, 'no entry, no half pair');
  w.set('costing.missing_axis', 'warn');
  ok(w.call('accrual_post', { accrualId: draft.accrual.id, idempotencyKey: 'a-p' }), 'retry');
});

// --------------------------------------------------------------- the exemption: a payment write-off, its reversal

test('probe exemption scope: a write-off of CHF 99.99 of a CHF 100.00 invoice is exempt under refuse (no size bound) and never lists', () => {
  const t = setup();
  tSet(t, 'costing.account_rules', 'on');
  tSet(t, 'costing.missing_axis', 'refuse');
  assert.equal(accountAxisRuleSet(t.ctx, { accountId: t.acc('3805'), rule: 'required' }).ok, true);
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 10000, taxCode: 'none', key: 'kr2c-wo' });
  const pay = recordPayment(t.ctx, {
    direction: 'incoming',
    date: '2026-07-19',
    amountMinor: 1,
    bankAccountId: t.bankId,
    allocations: [{ documentId: inv.id, amountMinor: 1, writeOffMinor: 9999 }],
    intent: PAYMENT_INTENTS.record,
    idempotencyKey: 'kr2c-wo-pay',
  });
  assert.equal(pay.ok, true, JSON.stringify(pay));
  const wo = t.store.db.prepare("SELECT l.debit_minor AS d, l.axis_exempt AS ex FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? AND a.number = '3805'").get(pay.entryId);
  assert.deepEqual({ ...wo }, { d: 9999, ex: 'difference' });
  assert.equal(axisMissingList(t.ctx, {}).count, 0);

  // Reversing the payment under refuse: the mirror is source reversal (exempt), its lines carry no mark of their own,
  // and the original drops off because it is reversed.
  const rev = reversePayment(t.ctx, { paymentId: pay.paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'kr2c-wo-rev' });
  assert.equal(rev.ok, true, JSON.stringify(rev));
  const mirror = t.store.db.prepare("SELECT id, source FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = ?").get(t.workspaceId, pay.entryId);
  assert.equal(mirror.source, 'reversal');
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_line WHERE entry_id = ? AND axis_exempt IS NOT NULL').get(mirror.id).n, 0, 'the mark is not copied');
  assert.equal(axisMissingList(t.ctx, {}).count, 0);
});

test('probe exemption: a Skonto leg is judged like any line (not a difference)', () => {
  // Builder's claim, re-checked through the plan: only legs flagged difference are marked. A bank fee leg too.
  const t = setup();
  tSet(t, 'costing.account_rules', 'on');
  assert.equal(accountAxisRuleSet(t.ctx, { accountId: t.acc('3805'), rule: 'required' }).ok, true);
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 10000, taxCode: 'none', key: 'kr2c-wo2' });
  const pay = recordPayment(t.ctx, {
    direction: 'incoming',
    date: '2026-07-19',
    amountMinor: 9990,
    bankAccountId: t.bankId,
    allocations: [{ documentId: inv.id, amountMinor: 9990, writeOffMinor: 10 }],
    intent: PAYMENT_INTENTS.record,
    idempotencyKey: 'kr2c-wo2-pay',
  });
  assert.equal(pay.ok, true, JSON.stringify(pay));
  const marked = t.store.db.prepare("SELECT a.number FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? AND l.axis_exempt = 'difference'").all(pay.entryId).map((r) => r.number);
  assert.deepEqual(marked, ['3805'], 'only the write-off leg carries the mark; 1020 and 1100 do not');
});

// ---------------------------------------------------------------------------- the carrier: never from a payload

test('probe carrier: a draft line carrying axis_exempt in its payload stores NULL; posting the draft is judged like any line', () => {
  const w = world();
  w.set('costing.account_rules', 'on');
  w.set('costing.missing_axis', 'refuse');
  required(w, '6800');
  const forged = { account: w.accId('6800'), debit: 700, axis_exempt: 'difference', axisExempt: 'difference' };
  const d = ok(w.call('save_draft', { date: '2026-07-05', idempotencyKey: 'fd-1', lines: [forged, { account: w.accId('1020'), credit: 700 }] }));
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM journal_line WHERE entry_id = ? AND axis_exempt IS NOT NULL').get(d.entryId).n, 0);
  // A draft line is mutable SQL-wise; even a raw write onto a draft row is replaced at promotion (the post re-inserts).
  w.db.prepare("UPDATE journal_line SET axis_exempt = 'difference' WHERE entry_id = ?").run(d.entryId);
  const pd = w.call('post_entry', { date: '2026-07-05', description: 'x', source: 'manual', entryId: d.entryId, idempotencyKey: 'fd-p', lines: [forged, { account: w.accId('1020'), credit: 700 }] });
  assert.equal(pd.error, 'missing_cost_centre', JSON.stringify(pd));
  w.set('costing.missing_axis', 'warn');
  const p2 = ok(w.call('post_entry', { date: '2026-07-05', description: 'x', source: 'manual', entryId: d.entryId, idempotencyKey: 'fd-p', lines: [forged, { account: w.accId('1020'), credit: 700 }] }));
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM journal_line WHERE entry_id = ? AND axis_exempt IS NOT NULL').get(p2.entryId).n, 0, 'promotion drops the draft row');
  // And a posted row's axis_exempt is frozen.
  assert.throws(() => w.db.prepare("UPDATE journal_line SET axis_exempt = 'difference' WHERE entry_id = ?").run(p2.entryId), /posted_immutable/);
});

test('probe carrier: compose and REST with a JSON line naming the Symbol description is judged like any line', () => {
  const w = world();
  w.set('costing.account_rules', 'on');
  w.set('costing.missing_axis', 'refuse');
  required(w, '6800');
  const body = JSON.parse(
    `{"workspaceId":"${w.workspaceId}","date":"2026-07-05","description":"x","source":"manual","idempotencyKey":"rj-1","lines":[{"account":"${w.accId('6800')}","debit":100,"Symbol(till.axisExemptDifference)":true,"__proto__":{"axisExempt":true}},{"account":"${w.accId('1020')}","credit":100}]}`,
  );
  // By default the door refuses the smuggled field itself; a book that ignores unknown fields judges the line like any.
  assert.equal(handleRest('post_entry', body, w.deps).body.error, 'unknown_field');
  for (const mode of ['warn', 'ignore']) {
    w.set('mcp.unknown_nested_fields', mode);
    const r = handleRest('post_entry', body, w.deps);
    assert.equal(r.body.error, 'missing_cost_centre', JSON.stringify(r.body));
  }
});

test('probe carrier: the agent door cannot name an engine-only source (the full exempt set)', () => {
  const w = world();
  w.set('costing.account_rules', 'on');
  w.set('costing.missing_axis', 'refuse');
  required(w, '6800');
  for (const source of ['fx', 'close', 'vat_settlement', 'reversal', 'asset_depreciation', 'asset_disposal']) {
    const r = handleRest('post_entry', { workspaceId: w.workspaceId, date: '2026-07-05', description: 'x', source, idempotencyKey: `s-${source}`, lines: [{ account: w.accId('6800'), debit: 100 }, { account: w.accId('1020'), credit: 100 }] }, w.deps);
    assert.equal(r.body.error, 'invalid_source', `${source}: ${JSON.stringify(r.body)}`);
  }
});

// ------------------------------------------------------------------------------------ warn: the list after changes

test('probe warn: the list follows the CURRENT rule (required, then free, then fixed), and a split with an untagged transfer lists', () => {
  const w = world();
  w.set('costing.account_rules', 'on');
  const a = w.cc('610');
  required(w, '6500');
  ok(post(w, 'l-1', [{ account: w.accId('6500'), debit: 1200 }, { account: w.accId('1020'), credit: 1200 }]));
  assert.equal(ok(w.call('axis_missing_list', {})).count, 1);
  ok(w.call('account_axis_rule_set', { accountId: w.accId('6500'), rule: 'free' }));
  assert.equal(ok(w.call('axis_missing_list', {})).count, 0, 'free: nothing missing');
  ok(w.call('account_axis_rule_set', { accountId: w.accId('6500'), rule: 'fixed', costCenterId: a }));
  assert.equal(ok(w.call('axis_missing_list', {})).count, 1, 'fixed counts as required');
  ok(w.call('account_axis_rule_set', { accountId: w.accId('6500'), rule: 'never' }));
  assert.equal(ok(w.call('axis_missing_list', {})).count, 0);
  // costing.account_switch semantics unchanged: never + studio lets a cost centre through, never + everywhere refuses.
  const c = ok(post(w, 'l-2', [{ account: w.accId('6500'), debit: 100, costCenter: a }, { account: w.accId('1020'), credit: 100 }]));
  assert.equal('missingCostCentre' in c, false);
  w.set('costing.account_switch', 'everywhere');
  assert.equal(post(w, 'l-3', [{ account: w.accId('6500'), debit: 100, costCenter: a }, { account: w.accId('1020'), credit: 100 }]).error, 'cost_center_not_allowed');
  // Split: the priced line and one untagged transfer line under warn, the transfer line lists.
  ok(w.call('account_axis_rule_set', { accountId: w.accId('6500'), rule: 'required' }));
  const b = w.cc('620');
  const s = ok(post(w, 'l-4', [
    { account: w.accId('6500'), debit: 10000, costCenter: a },
    { account: w.accId('6500'), credit: 4000, costCenter: a },
    { account: w.accId('6500'), debit: 4000 },
    { account: w.accId('1020'), credit: 10000 },
  ]));
  assert.deepEqual(s.missingCostCentre.map((m) => m.line), [2]);
  void b;
});

test('probe idempotency: a refused post, then a retry under the same key after tagging the line, posts once', () => {
  const w = world();
  w.set('costing.account_rules', 'on');
  w.set('costing.missing_axis', 'refuse');
  required(w, '6800');
  const a = w.cc('700');
  assert.equal(post(w, 'k-1', [{ account: w.accId('6800'), debit: 300 }, { account: w.accId('1020'), credit: 300 }]).error, 'missing_cost_centre');
  const p = ok(post(w, 'k-1', [{ account: w.accId('6800'), debit: 300, costCenter: a }, { account: w.accId('1020'), credit: 300 }]));
  const again = ok(post(w, 'k-1', [{ account: w.accId('6800'), debit: 300, costCenter: a }, { account: w.accId('1020'), credit: 300 }]));
  assert.equal(again.entryId, p.entryId);
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND idempotency_key = ?').get(w.workspaceId, 'k-1').n, 1);
});

// ---------------------------------------------------------------------------------------------------- §H-TENANT

test('probe §H-TENANT: the other company minted first; a refuse in ours never judges theirs, and the REST twin of the list is fenced', () => {
  const o = world('Andere Probe GmbH', 'kr2c-o');
  const w = world('Probe Kostenregel AG', 'kr2c-w', o.deps);
  w.set('costing.account_rules', 'on');
  w.set('costing.missing_axis', 'refuse');
  required(w, '6500');
  // Theirs posts untagged on their 6500: our rule is not theirs.
  ok(o.call('post_entry', { date: '2026-07-05', description: 'Fremd', source: 'manual', idempotencyKey: 'o-1', lines: [{ account: o.accId('6500'), debit: 100 }, { account: o.accId('1020'), credit: 100 }] }));
  // Ours names their account: not_found-class refusal before any rule is read.
  const cross = post(w, 'x-1', [{ account: o.accId('6500'), debit: 100 }, { account: w.accId('1020'), credit: 100 }]);
  assert.equal(cross.ok, false);
  assert.notEqual(cross.error, 'missing_cost_centre');
  // Our rule set on their account id: not_found and their row untouched.
  const before = { ...o.db.prepare('SELECT * FROM account WHERE id = ?').get(o.accId('6800')) };
  assert.equal(w.call('account_axis_rule_set', { accountId: o.accId('6800'), rule: 'never' }).error, 'not_found');
  assert.deepEqual({ ...o.db.prepare('SELECT * FROM account WHERE id = ?').get(o.accId('6800')) }, before);
  const rest = handleRest('axis_missing_list', { workspaceId: w.workspaceId, accountId: o.accId('6500') }, w.deps);
  assert.equal(rest.body.error, 'not_found', JSON.stringify(rest.body));
});

// ------------------------------------------------------------------------------- ADD COLUMN: old rows byte-identical

test('probe N13: a book written before axis_exempt and cost_center_rule existed reopens with every old column byte-identical', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kr2c-addcol-'));
  const path = join(dir, 'till.db');
  const clock = fixedClock('2026-07-19T00:00:00.000Z');
  {
    const t = setup({ location: path });
    issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 10000, taxCode: 'none', key: 'kr2c-old' });
    t.store.db.close?.();
  }
  // Take the two new columns out, as a pre-KR2 file has them.
  {
    const db = new Database(path);
    db.exec('ALTER TABLE journal_line DROP COLUMN axis_exempt');
    db.exec('ALTER TABLE account DROP COLUMN cost_center_fixed_id');
    db.exec('ALTER TABLE account DROP COLUMN cost_center_rule');
    db.close();
  }
  const snap = (db, table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map((r) => ({ ...r }));
  const old = new Database(path, { readonly: true });
  const oldLines = snap(old, 'journal_line');
  const oldAccounts = snap(old, 'account');
  const oldEntries = snap(old, 'journal_entry');
  old.close();
  const store = new SqliteStore({ clock, location: path });
  const strip = (rows, cols) => rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !cols.includes(k))));
  assert.deepEqual(strip(snap(store.db, 'journal_line'), ['axis_exempt']), oldLines);
  assert.deepEqual(strip(snap(store.db, 'account'), ['cost_center_rule', 'cost_center_fixed_id']), oldAccounts);
  assert.deepEqual(snap(store.db, 'journal_entry'), oldEntries);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM journal_line WHERE axis_exempt IS NOT NULL').get().n, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM account WHERE cost_center_rule IS NOT NULL').get().n, 0);
});

// ----------------------------------------------------------------- direct engine calls: the post with no workspace

test('probe engine: postEntry under warn on an engine source not in the exempt set (payment) still answers missingCostCentre', () => {
  const t = setup();
  tSet(t, 'costing.account_rules', 'on');
  assert.equal(accountAxisRuleSet(t.ctx, { accountId: t.acc('6800'), rule: 'required' }).ok, true);
  const r = postEntry(t.ctx, { date: '2026-07-19', source: 'payment', description: 'p', idempotencyKey: 'eng-1', lines: [{ account: t.acc('6800'), debit: 5 }, { account: t.acc('1020'), credit: 5 }] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.missingCostCentre.length, 1);
});
