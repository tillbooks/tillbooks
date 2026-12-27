// @ts-nocheck
/**
 * D285 KR2 (US-A01.K31 rg-required, US-A01.K32 rg-missing): the cost-centre rule per account and «ohne Kostenstelle».
 *   settings       costing.account_rules defaults to off (required and fixed refused feature_off; free and never stay
 *                  settable), costing.missing_axis defaults to warn: a book that never sets a rule posts as today.
 *   one carrier    the rule derives account.cost_center_allowed; update_account's switch keeps a set rule in step.
 *   warn           a line without a cost centre on a required account posts, its answer names the line, and
 *                  axis_missing_list lists it; refuse stops the posting before any row is written.
 *   exemption      only the engine-only source set (close, fx, vat_settlement, reversal, depreciation, disposal) and
 *                  the engine's Symbol mark on its own difference lines (payment write-off and FX plug, Kasse count
 *                  difference). The agent door cannot claim a source (invalid_source); a payload property named like
 *                  the mark is judged like any line; the 99.97 payment against 100.00 posts under refuse.
 * The money-path invariants are asserted on ROWS: a refusal writes no journal row, setting a rule changes no posted
 * line (append-only), a replayed post or rule writes no further row (idempotent), and another company's account,
 * cost centre and lines are never read or written (§H-TENANT; the other company is minted FIRST, so its ids come
 * before this company's and a missing workspace filter would find them).
 * Fixtures are synthetic by construction: every name and amount is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { postEntry, markDifferenceLine, AXIS_EXEMPT_DIFFERENCE } from '../../dist/core/ledger/postEntry.js';
import { accountAxisRuleSet, axisMissingList } from '../../dist/core/accounts/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { setup, issueInvoice, legsOf } from '../payments/support.mjs';

function world(name = 'Kostenregel Beispiel GmbH', key = 'kr2-ws', shared = undefined) {
  const deps = shared ?? freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, name, key);
  const call = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, ...input });
  call('vat_seed_defaults', {});
  call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  const set = (k, value) => {
    const r = call('settings_set', { key: k, value, idempotencyKey: `set-${k}-${value}` });
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  const cc = (code) => {
    const r = call('create_cost_center', { code, name: `Kostenstelle ${code}`, idempotencyKey: `cc-${code}` });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.costCenterId;
  };
  return { deps, db: deps.store.db, workspaceId, accId, call, set, cc };
}

/** The other company minted FIRST (its ids precede ours), then ours on the same store. */
function twoWorlds() {
  const o = world('Andere Firma AG', 'kr2-ws-o');
  const w = world('Kostenregel Beispiel GmbH', 'kr2-ws', o.deps);
  return { o, w };
}

const post = (w, key, lines, extra = {}) => w.call('post_entry', { date: '2026-07-05', description: 'Testbuchung', source: 'manual', idempotencyKey: key, lines, ...extra });

const ok = (r, what = 'call') => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
};

/** Every journal row of the store, hashed in rowid order: the append-only witness. */
const journalHash = (db) =>
  createHash('sha256')
    .update(JSON.stringify([db.prepare('SELECT * FROM journal_entry ORDER BY rowid').all(), db.prepare('SELECT * FROM journal_line ORDER BY rowid').all()]))
    .digest('hex');

const accountRow = (w, number) =>
  w.db.prepare('SELECT cost_center_allowed, cost_center_rule, cost_center_fixed_id FROM account WHERE workspace_id = ? AND number = ?').get(w.workspaceId, number);

const required = (w, number) => ok(w.call('account_axis_rule_set', { accountId: w.accId(number), rule: 'required' }), `required ${number}`);

// ------------------------------------------------------------------------------------------------- the settings

test('KR2 settings: account_rules off and missing_axis warn by default; off refuses required and fixed, never free or never', () => {
  const w = world();
  const rules = ok(w.call('settings_get', { key: 'costing.account_rules' }));
  assert.equal(rules.value ?? rules.setting?.value, 'off', JSON.stringify(rules));
  const missing = ok(w.call('settings_get', { key: 'costing.missing_axis' }));
  assert.equal(missing.value ?? missing.setting?.value, 'warn', JSON.stringify(missing));
  const before = accountRow(w, '6500');
  const r = w.call('account_axis_rule_set', { accountId: w.accId('6500'), rule: 'required' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'feature_off', JSON.stringify(r));
  assert.equal(r.setting, 'costing.account_rules');
  const cc = w.cc('100');
  assert.equal(w.call('account_axis_rule_set', { accountId: w.accId('6500'), rule: 'fixed', costCenterId: cc }).error, 'feature_off');
  assert.deepEqual({ ...accountRow(w, '6500') }, { ...before }, 'a refused rule writes nothing');
  // The two built values are today's switch and stay settable with the setting off.
  const free = ok(w.call('account_axis_rule_set', { accountId: w.accId('6500'), rule: 'free' }));
  assert.equal(free.costCenterAllowed, true);
  const never = ok(w.call('account_axis_rule_set', { accountId: w.accId('6500'), rule: 'never' }));
  assert.equal(never.costCenterAllowed, false);
  assert.deepEqual(never.previous, { rule: 'free', costCenterId: null });
  // Today's posting is unchanged under the defaults.
  const p = ok(post(w, 'def-1', [{ account: w.accId('6500'), debit: 10000 }, { account: w.accId('1020'), credit: 10000 }]));
  assert.equal('missingCostCentre' in p, false, 'no rule, no warning field: the answer is byte-identical');
  assert.equal(ok(w.call('axis_missing_list', {})).count, 0);
});

// -------------------------------------------------------------------------------------------------- one carrier

test('KR2 one carrier: the rule derives cost_center_allowed, and update_account keeps a set rule in step', () => {
  const w = world();
  w.set('costing.account_rules', 'on');
  const cc = w.cc('200');
  // The seed's P&L accounts allow a cost centre: no rule set reads as free.
  assert.deepEqual({ ...accountRow(w, '6500') }, { cost_center_allowed: 1, cost_center_rule: null, cost_center_fixed_id: null });
  const r = required(w, '6500');
  assert.deepEqual({ rule: r.rule, costCenterAllowed: r.costCenterAllowed, previous: r.previous }, { rule: 'required', costCenterAllowed: true, previous: { rule: 'free', costCenterId: null } });
  assert.deepEqual({ ...accountRow(w, '6500') }, { cost_center_allowed: 1, cost_center_rule: 'required', cost_center_fixed_id: null });
  const f = ok(w.call('account_axis_rule_set', { accountId: w.accId('6500'), rule: 'fixed', costCenterId: cc }));
  assert.equal(f.costCenterId, cc);
  assert.deepEqual({ ...accountRow(w, '6500') }, { cost_center_allowed: 1, cost_center_rule: 'fixed', cost_center_fixed_id: cc });
  const listed = ok(w.call('list_accounts', { search: '6500' })).accounts.find((a) => a.number === '6500');
  assert.equal(listed.costCenterRule, 'fixed');
  assert.equal(listed.fixedCostCenterId, cc);
  // The switch off sets the rule to never and drops the fixed cost centre; on lifts never to free.
  ok(w.call('update_account', { accountId: w.accId('6500'), costCenterAllowed: false }));
  assert.deepEqual({ ...accountRow(w, '6500') }, { cost_center_allowed: 0, cost_center_rule: 'never', cost_center_fixed_id: null });
  ok(w.call('update_account', { accountId: w.accId('6500'), costCenterAllowed: true }));
  assert.deepEqual({ ...accountRow(w, '6500') }, { cost_center_allowed: 1, cost_center_rule: 'free', cost_center_fixed_id: null });
  // An account with no rule set keeps none: its rule is read from the switch.
  ok(w.call('update_account', { accountId: w.accId('6570'), costCenterAllowed: false }));
  assert.deepEqual({ ...accountRow(w, '6570') }, { cost_center_allowed: 0, cost_center_rule: null, cost_center_fixed_id: null });
  assert.equal('costCenterRule' in ok(w.call('list_accounts', { search: '6570' })).accounts[0], false, 'no rule set: the answer is as today');
  // Lowering the setting changes no rule already set (D287 point 2).
  required(w, '6500');
  w.set('costing.account_rules', 'off');
  assert.equal(accountRow(w, '6500').cost_center_rule, 'required');
});

test('KR2 rule refusals: unknown rule, fixed without or with an archived cost centre, a cost centre on another rule', () => {
  const w = world();
  w.set('costing.account_rules', 'on');
  const cc = w.cc('300');
  const before = accountRow(w, '6500');
  assert.equal(w.call('account_axis_rule_set', { accountId: w.accId('6500'), rule: 'Pflicht' }).error, 'invalid_input');
  assert.equal(w.call('account_axis_rule_set', { accountId: w.accId('6500'), rule: 'fixed' }).error, 'invalid_input');
  assert.equal(w.call('account_axis_rule_set', { accountId: w.accId('6500'), rule: 'required', costCenterId: cc }).error, 'invalid_input');
  assert.equal(w.call('account_axis_rule_set', { accountId: 'acc_gibt_es_nicht', rule: 'free' }).error, 'not_found');
  assert.equal(w.call('account_axis_rule_set', { accountId: w.accId('6500'), rule: 'fixed', costCenterId: 'cc_gibt_es_nicht' }).error, 'not_found');
  ok(w.call('archive_cost_center', { costCenterId: cc }));
  assert.equal(w.call('account_axis_rule_set', { accountId: w.accId('6500'), rule: 'fixed', costCenterId: cc }).error, 'cost_center_archived');
  assert.deepEqual({ ...accountRow(w, '6500') }, { ...before }, 'no refusal writes the account');
});

// ---------------------------------------------------------------------------------------------- warn and refuse

test('KR2 warn: a line without a cost centre on a required account posts, its answer names it, and the list shows it', () => {
  const w = world();
  w.set('costing.account_rules', 'on');
  required(w, '6500');
  const cc = w.cc('400');
  const r = ok(post(w, 'w-1', [{ account: w.accId('6500'), debit: 12000 }, { account: w.accId('1020'), credit: 12000 }]));
  assert.deepEqual(r.missingCostCentre, [{ line: 0, account: w.accId('6500'), accountNumber: '6500', rule: 'required' }]);
  // A tagged line on the same account is not missing.
  const t = ok(post(w, 'w-2', [{ account: w.accId('6500'), debit: 3000, costCenter: cc }, { account: w.accId('1020'), credit: 3000 }]));
  assert.equal('missingCostCentre' in t, false);
  const list = ok(w.call('axis_missing_list', {}));
  assert.equal(list.count, 1);
  assert.equal(list.missingAxis, 'warn');
  assert.deepEqual(
    list.lines.map((l) => [l.entryId, l.accountNumber, l.rule, l.debitMinor, l.creditMinor]),
    [[r.entryId, '6500', 'required', 12000, 0]],
  );
  // The REST twin answers the same list through handleRest.
  const rest = handleRest('axis_missing_list', { workspaceId: w.workspaceId }, w.deps);
  assert.equal(rest.status, 200, JSON.stringify(rest.body));
  assert.equal(rest.body.count, 1);
  // A fixed account counts like a required one.
  ok(w.call('account_axis_rule_set', { accountId: w.accId('6570'), rule: 'fixed', costCenterId: cc }));
  ok(post(w, 'w-3', [{ account: w.accId('6570'), debit: 500 }, { account: w.accId('1020'), credit: 500 }]));
  assert.equal(ok(w.call('axis_missing_list', {})).count, 2);
  assert.equal(ok(w.call('axis_missing_list', { accountId: w.accId('6570') })).lines[0].rule, 'fixed');
  assert.equal(ok(w.call('axis_missing_list', { limit: 1 })).lines.length, 1);
  assert.equal(ok(w.call('axis_missing_list', { from: '2026-08-01' })).count, 0);
});

test('KR2 refuse: the posting is refused missing_cost_centre before any row is written; a tagged line posts', () => {
  const w = world();
  w.set('costing.account_rules', 'on');
  w.set('costing.missing_axis', 'refuse');
  required(w, '6800');
  const cc = w.cc('500');
  const before = journalHash(w.db);
  const r = post(w, 'r-1', [{ account: w.accId('1020'), credit: 4000 }, { account: w.accId('6800'), debit: 4000 }]);
  assert.equal(r.ok, false);
  assert.equal(r.error, 'missing_cost_centre', JSON.stringify(r));
  assert.equal(r.line, 1);
  assert.equal(r.accountNumber, '6800');
  assert.equal(r.setting, 'costing.missing_axis');
  assert.equal(journalHash(w.db), before, 'the refusal wrote no entry and no line');
  // A draft is not a posting: it saves; posting it is refused the same way.
  const d = ok(w.call('save_draft', { date: '2026-07-05', idempotencyKey: 'r-d', lines: [{ account: w.accId('6800'), debit: 100 }, { account: w.accId('1020'), credit: 100 }] }));
  const pd = w.call('post_entry', { date: '2026-07-05', description: 'Entwurf', source: 'manual', entryId: d.entryId, idempotencyKey: 'r-pd', lines: [{ account: w.accId('6800'), debit: 100 }, { account: w.accId('1020'), credit: 100 }] });
  assert.equal(pd.error, 'missing_cost_centre', JSON.stringify(pd));
  ok(post(w, 'r-2', [{ account: w.accId('6800'), debit: 4000, costCenter: cc }, { account: w.accId('1020'), credit: 4000 }]));
  // The refusal was not memoised: once the reason is gone, the same key posts.
  w.set('costing.missing_axis', 'warn');
  ok(post(w, 'r-1', [{ account: w.accId('1020'), credit: 4000 }, { account: w.accId('6800'), debit: 4000 }]));
});

test('KR2 split: a line counts as tagged only when the priced line and every transfer line carry a cost centre', () => {
  const w = world();
  w.set('costing.account_rules', 'on');
  w.set('costing.missing_axis', 'refuse');
  required(w, '6500');
  const a = w.cc('610');
  const b = w.cc('620');
  // The F1 shape (US-A01.K37): one priced line on A, its transfer back from A and on to B, all tagged.
  ok(post(w, 's-1', [
    { account: w.accId('6500'), debit: 10000, costCenter: a },
    { account: w.accId('6500'), credit: 4000, costCenter: a },
    { account: w.accId('6500'), debit: 4000, costCenter: b },
    { account: w.accId('1020'), credit: 10000 },
  ]));
  // The same split with one untagged transfer line is not whole.
  const r = post(w, 's-2', [
    { account: w.accId('6500'), debit: 10000, costCenter: a },
    { account: w.accId('6500'), credit: 4000, costCenter: a },
    { account: w.accId('6500'), debit: 4000 },
    { account: w.accId('1020'), credit: 10000 },
  ]);
  assert.equal(r.error, 'missing_cost_centre');
  assert.equal(r.line, 2);
});

// ------------------------------------------------------------------------------------------------- the exemption

test('KR2 exemption, the agent door: post_entry with source fx or close is invalid_source, never exempt', () => {
  const w = world();
  w.set('costing.account_rules', 'on');
  w.set('costing.missing_axis', 'refuse');
  required(w, '6800');
  const before = journalHash(w.db);
  for (const source of ['fx', 'close', 'vat_settlement', 'reversal', 'asset_depreciation']) {
    const r = post(w, `src-${source}`, [{ account: w.accId('6800'), debit: 100 }, { account: w.accId('1020'), credit: 100 }], { source });
    assert.equal(r.ok, false, source);
    assert.equal(r.error, 'invalid_source', `${source}: ${JSON.stringify(r)}`);
  }
  assert.equal(journalHash(w.db), before);
});

test('KR2 exemption, the mark: a payload line carrying a property named like the mark is judged like any line', () => {
  const w = world();
  w.set('costing.account_rules', 'on');
  w.set('costing.missing_axis', 'refuse');
  required(w, '6800');
  const before = journalHash(w.db);
  const forged = {
    account: w.accId('6800'),
    debit: 100,
    axisExempt: true,
    axis_exempt: 'difference',
    difference: true,
    'till.axisExemptDifference': true,
    [AXIS_EXEMPT_DIFFERENCE.description]: true,
  };
  const r = post(w, 'm-1', [forged, { account: w.accId('1020'), credit: 100 }]);
  assert.equal(r.error, 'missing_cost_centre', JSON.stringify(r));
  // Through the REST twin the body is JSON: a Symbol cannot travel at all.
  // By default the door refuses the smuggled field itself (`mcp.unknown_nested_fields`); ignored there, the line is judged like any.
  const smuggled = handleRest('post_entry', { workspaceId: w.workspaceId, date: '2026-07-05', description: 'x', source: 'manual', idempotencyKey: 'm-2', lines: [forged, { account: w.accId('1020'), credit: 100 }] }, w.deps);
  assert.equal(smuggled.body.error, 'unknown_field', JSON.stringify(smuggled.body));
  w.set('mcp.unknown_nested_fields', 'ignore');
  const rest = handleRest('post_entry', { workspaceId: w.workspaceId, date: '2026-07-05', description: 'x', source: 'manual', idempotencyKey: 'm-2', lines: [forged, { account: w.accId('1020'), credit: 100 }] }, w.deps);
  assert.equal(rest.body.error, 'missing_cost_centre', JSON.stringify(rest.body));
  assert.equal(journalHash(w.db), before);
  // Under warn the forged line posts like any other: no axis_exempt on its row, and it lists.
  w.set('costing.missing_axis', 'warn');
  const p = ok(post(w, 'm-3', [forged, { account: w.accId('1020'), credit: 100 }]));
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM journal_line WHERE entry_id = ? AND axis_exempt IS NOT NULL').get(p.entryId).n, 0);
  assert.equal(ok(w.call('axis_missing_list', {})).count, 1);
});

test('KR2 exemption, the 99.97 payment against 100.00 posts under refuse; a hand booking on the same account is refused', () => {
  const t = setup();
  assert.equal(settingsSet(t.ctx, { key: 'costing.account_rules', value: 'on', idempotencyKey: 'ar-on' }).ok, true);
  assert.equal(settingsSet(t.ctx, { key: 'costing.missing_axis', value: 'refuse', idempotencyKey: 'ma-ref' }).ok, true);
  for (const number of ['3805', '6800']) {
    const r = accountAxisRuleSet(t.ctx, { accountId: t.acc(number), rule: 'required' });
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 10000, taxCode: 'none', key: 'kr2-inv' });
  assert.equal(inv.totalMinor, 10000);
  const pay = recordPayment(t.ctx, {
    direction: 'incoming',
    date: '2026-07-19',
    amountMinor: 9997,
    bankAccountId: t.bankId,
    allocations: [{ documentId: inv.id, amountMinor: 9997, writeOffMinor: 3 }],
    intent: PAYMENT_INTENTS.record,
    idempotencyKey: 'kr2-pay',
  });
  assert.equal(pay.ok, true, JSON.stringify(pay));
  const rows = t.store.db
    .prepare('SELECT a.number, l.debit_minor AS d, l.credit_minor AS c, l.cost_center_id AS cc, l.axis_exempt AS ex FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY a.number')
    .all(pay.entryId)
    .map((r) => ({ ...r }));
  assert.deepEqual(rows, [
    { number: '1020', d: 9997, c: 0, cc: null, ex: null },
    { number: '1100', d: 0, c: 10000, cc: null, ex: null },
    { number: '3805', d: 3, c: 0, cc: null, ex: 'difference' },
  ]);
  assert.equal(legsOf(t.store, t.workspaceId, pay.entryId).length, 3);
  // The difference leg never lists either.
  assert.equal(axisMissingList(t.ctx, {}).count, 0);
  // The SAME account by hand, without a cost centre: refused.
  const hand = postEntry(t.ctx, {
    date: '2026-07-19',
    source: 'manual',
    description: 'Debitorenverlust von Hand',
    idempotencyKey: 'kr2-hand',
    lines: [{ account: t.acc('3805'), debit: 3 }, { account: t.acc('1100'), credit: 3 }],
  });
  assert.equal(hand.ok, false);
  assert.equal(hand.error, 'missing_cost_centre', JSON.stringify(hand));
  // An engine line marked by markDifferenceLine passes; the same line unmarked does not (the mark is what bites).
  const marked = postEntry(t.ctx, {
    date: '2026-07-19',
    source: 'manual',
    description: 'Rundung',
    idempotencyKey: 'kr2-mark',
    lines: [markDifferenceLine({ account: t.acc('6800'), debit: 2 }), { account: t.acc('1020'), credit: 2 }],
  });
  assert.equal(marked.ok, true, JSON.stringify(marked));
});

test('KR2 exemption, the source set: close and fx post untagged under refuse from the engine, and never list', () => {
  const t = setup();
  settingsSet(t.ctx, { key: 'costing.account_rules', value: 'on', idempotencyKey: 'ar-on' });
  settingsSet(t.ctx, { key: 'costing.missing_axis', value: 'refuse', idempotencyKey: 'ma-ref' });
  accountAxisRuleSet(t.ctx, { accountId: t.acc('6800'), rule: 'required' });
  for (const source of ['close', 'fx']) {
    const r = postEntry(t.ctx, {
      date: '2026-07-19',
      source,
      description: `Quelle ${source}`,
      idempotencyKey: `kr2-src-${source}`,
      lines: [{ account: t.acc('6800'), debit: 700 }, { account: t.acc('1020'), credit: 700 }],
    });
    assert.equal(r.ok, true, `${source}: ${JSON.stringify(r)}`);
  }
  settingsSet(t.ctx, { key: 'costing.missing_axis', value: 'warn', idempotencyKey: 'ma-warn' });
  const hand = postEntry(t.ctx, { date: '2026-07-19', source: 'manual', description: 'Hand', idempotencyKey: 'kr2-h', lines: [{ account: t.acc('6800'), debit: 50 }, { account: t.acc('1020'), credit: 50 }] });
  assert.equal(hand.ok, true);
  const list = axisMissingList(t.ctx, {});
  assert.deepEqual(list.lines.map((l) => [l.source, l.debitMinor]), [['manual', 50]], 'only the hand booking lists');
  // Reversing the hand booking closes its gap; the reversal itself is exempt.
  const rev = getAction('reverse_entry').run(t.deps, { workspaceId: t.workspaceId, entryId: hand.entryId, idempotencyKey: 'kr2-rev' });
  assert.equal(rev.ok, true, JSON.stringify(rev));
  assert.equal(axisMissingList(t.ctx, {}).count, 0);
});

test('KR2 exemption, the Kasse: the count difference carries the mark and posts under refuse on a required 6700', () => {
  const w = world();
  w.set('costing.account_rules', 'on');
  w.set('costing.missing_axis', 'refuse');
  required(w, '6700');
  const human = { ...w.deps, actor: 'studio' };
  const fund = getAction('post_entry').run(human, {
    workspaceId: w.workspaceId, date: '2026-07-15', source: 'manual', description: 'Bargeld vom Bankkonto', idempotencyKey: 'fund',
    lines: [{ account: w.accId('1000'), debit: 50000 }, { account: w.accId('1020'), credit: 50000 }],
  });
  ok(fund, 'fund');
  const short = getAction('record_cash_count').run(human, { workspaceId: w.workspaceId, day: '2026-07-15', countedMinor: 49250, idempotencyKey: 'k1' });
  ok(short, 'count');
  const rows = w.db
    .prepare('SELECT a.number, l.axis_exempt AS ex FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY a.number')
    .all(short.count.differenceEntryId)
    .map((r) => ({ ...r }));
  assert.deepEqual(rows, [{ number: '1000', ex: null }, { number: '6700', ex: 'difference' }]);
  assert.equal(ok(w.call('axis_missing_list', {})).count, 0);
});

// ------------------------------------------------------------------------------------- append-only and idempotent

test('KR2 APPEND-ONLY: setting a rule changes no posted line; the earlier untagged line lists under «ohne Kostenstelle»', () => {
  const w = world();
  const old = ok(post(w, 'a-1', [{ account: w.accId('6500'), debit: 2500 }, { account: w.accId('1020'), credit: 2500 }]));
  const before = journalHash(w.db);
  w.set('costing.account_rules', 'on');
  required(w, '6500');
  w.set('costing.missing_axis', 'refuse');
  assert.equal(journalHash(w.db), before, 'no journal row changed');
  const list = ok(w.call('axis_missing_list', {}));
  assert.deepEqual(list.lines.map((l) => l.entryId), [old.entryId]);
  // A posted line still refuses being tagged in place (the frozen line is the reason it lists, not a fix).
  const line = w.db.prepare("SELECT l.id FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? AND a.number = '6500'").get(old.entryId);
  const cc = w.cc('700');
  assert.throws(() => w.db.prepare('UPDATE journal_line SET cost_center_id = ? WHERE id = ?').run(cc, line.id), /posted_immutable|immutable/);
});

test('KR2 IDEMPOTENT on rows: a replayed post adds no row and answers the same warning; a repeated rule writes the same row', () => {
  const w = world();
  w.set('costing.account_rules', 'on');
  required(w, '6500');
  const lines = [{ account: w.accId('6500'), debit: 900 }, { account: w.accId('1020'), credit: 900 }];
  const first = ok(post(w, 'i-1', lines));
  const n = w.db.prepare('SELECT COUNT(*) AS n FROM journal_line').get().n;
  const again = ok(post(w, 'i-1', lines));
  assert.equal(again.entryId, first.entryId);
  assert.deepEqual(again.missingCostCentre, first.missingCostCentre);
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM journal_line').get().n, n, 'a replay adds no line');
  assert.equal(ok(w.call('axis_missing_list', {})).count, 1, 'listed once');
  const row = { ...w.db.prepare('SELECT * FROM account WHERE workspace_id = ? AND number = ?').get(w.workspaceId, '6500') };
  const r2 = required(w, '6500');
  assert.deepEqual(r2.previous, { rule: 'required', costCenterId: null });
  assert.deepEqual({ ...w.db.prepare('SELECT * FROM account WHERE workspace_id = ? AND number = ?').get(w.workspaceId, '6500') }, row);
});

// ------------------------------------------------------------------------------------------------------- §H-TENANT

test('KR2 §H-TENANT: another company\'s account and cost centre are not_found on account_axis_rule_set; nothing of it is written', () => {
  const { o, w } = twoWorlds();
  w.set('costing.account_rules', 'on');
  o.set('costing.account_rules', 'on');
  const foreignCc = o.cc('900');
  const oRow = { ...o.db.prepare('SELECT * FROM account WHERE id = ?').get(o.accId('6500')) };
  const r = w.call('account_axis_rule_set', { accountId: o.accId('6500'), rule: 'required' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'not_found', JSON.stringify(r));
  assert.deepEqual({ ...o.db.prepare('SELECT * FROM account WHERE id = ?').get(o.accId('6500')) }, oRow, 'the other company\'s account is untouched');
  const f = w.call('account_axis_rule_set', { accountId: w.accId('6500'), rule: 'fixed', costCenterId: foreignCc });
  assert.equal(f.error, 'not_found', JSON.stringify(f));
  assert.equal(accountRow(w, '6500').cost_center_rule, null);
});

test('KR2 §H-TENANT: the posting check and the list read only this company: a rule of the other never judges our lines', () => {
  const { o, w } = twoWorlds();
  o.set('costing.account_rules', 'on');
  o.set('costing.missing_axis', 'refuse');
  required(o, '6500');
  const oPosted = ok(o.call('post_entry', { date: '2026-07-05', description: 'Fremd', source: 'manual', idempotencyKey: 'o-1', lines: [{ account: o.accId('6500'), debit: 100, costCenter: o.cc('910') }, { account: o.accId('1020'), credit: 100 }] }));
  // The other company's posting with the agent naming OUR account id would be not_found; ours posts free of its rule.
  const mine = ok(post(w, 't-1', [{ account: w.accId('6500'), debit: 800 }, { account: w.accId('1020'), credit: 800 }]));
  assert.equal('missingCostCentre' in mine, false, 'the other company\'s rule does not judge our account');
  // Our rule, our gap: the other company's list never shows it, and ours never shows theirs.
  w.set('costing.account_rules', 'on');
  required(w, '6500');
  const wList = ok(w.call('axis_missing_list', {}));
  assert.deepEqual(wList.lines.map((l) => l.entryId), [mine.entryId]);
  const oList = ok(o.call('axis_missing_list', {}));
  assert.equal(oList.count, 0, JSON.stringify(oList));
  assert.equal(oList.lines.some((l) => l.entryId === mine.entryId || l.entryId === oPosted.entryId), false);
  const foreignFilter = w.call('axis_missing_list', { accountId: o.accId('6500') });
  assert.equal(foreignFilter.error, 'not_found', JSON.stringify(foreignFilter));
});

// ------------------------------------------------------- the vat_settlement exemption has its own bite (M3b killer)

test('KR2 exemption (critic KR2-C3, M3b): a Saldo settlement difference on a required 3809 posts under refuse (source vat_settlement) and never lists', () => {
  const t = setup();
  assert.equal(settingsSet(t.ctx, { key: 'costing.account_rules', value: 'on', idempotencyKey: 'c3-ar-on' }).ok, true);
  assert.equal(settingsSet(t.ctx, { key: 'costing.missing_axis', value: 'refuse', idempotencyKey: 'c3-ma-ref' }).ok, true);
  assert.equal(accountAxisRuleSet(t.ctx, { accountId: t.acc('3809'), rule: 'required' }).ok, true);
  const r = postEntry(t.ctx, { date: '2026-06-30', source: 'vat_settlement', description: 'MWST-Abrechnung Q2 (Saldo)', idempotencyKey: 'kr2c-vs', lines: [{ account: t.acc('3809'), debit: 4321 }, { account: t.acc('2201'), credit: 4321 }] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(axisMissingList(t.ctx, {}).count, 0);
  // The same lines by hand are refused: the source, not the account, is what exempts.
  const hand = postEntry(t.ctx, { date: '2026-06-30', source: 'manual', description: 'Hand', idempotencyKey: 'kr2c-vs-h', lines: [{ account: t.acc('3809'), debit: 1 }, { account: t.acc('2201'), credit: 1 }] });
  assert.equal(hand.error, 'missing_cost_centre', JSON.stringify(hand));
});

test('KR2 list (critic KR2-C3, M8): a saved draft is not a booked line and never lists (M8 killer)', () => {
  const w = world();
  w.set('costing.account_rules', 'on');
  required(w, '6500');
  ok(w.call('save_draft', { date: '2026-07-05', idempotencyKey: 'dl-1', lines: [{ account: w.accId('6500'), debit: 800 }, { account: w.accId('1020'), credit: 800 }] }));
  assert.equal(ok(w.call('axis_missing_list', {})).count, 0);
});

test('KR2-C1: a reversal closes the gap only on or before the list\'s to, and only in the line\'s fiscal year', () => {
  const w = world();
  w.set('costing.account_rules', 'on');
  required(w, '6500');
  const p = ok(post(w, 'c1-1', [{ account: w.accId('6500'), debit: 4200 }, { account: w.accId('1020'), credit: 4200 }]));
  ok(w.call('reverse_entry', { entryId: p.entryId, date: '2026-07-20', idempotencyKey: 'c1-1-rev' }));
  // Before the storno stands, the line is open for that range; once it stands, the pair nets to zero.
  assert.equal(ok(w.call('axis_missing_list', { to: '2026-07-10' })).count, 1);
  assert.equal(ok(w.call('axis_missing_list', { to: '2026-07-20' })).count, 0);
  assert.equal(ok(w.call('axis_missing_list', {})).count, 0);
  // A storno in the next fiscal year leaves the line open for good: the earlier year carries the gap.
  const q = ok(post(w, 'c1-2', [{ account: w.accId('6500'), debit: 900 }, { account: w.accId('1020'), credit: 900 }], { date: '2026-12-31' }));
  ok(w.call('reverse_entry', { entryId: q.entryId, date: '2027-01-01', idempotencyKey: 'c1-2-rev' }));
  assert.deepEqual(ok(w.call('axis_missing_list', {})).lines.map((l) => l.entryId), [q.entryId]);
});

// ------------------------------------------------------------- KR2-C2: costing.writeoff_axis (exempt | carry_document_axis)

const woSet = (t, key, value) => assert.equal(settingsSet(t.ctx, { key, value, idempotencyKey: `c2-${key}-${value}-${Math.random()}` }).ok, true);
const woPay = (t, inv, key) =>
  recordPayment(t.ctx, {
    direction: 'incoming',
    date: '2026-07-19',
    amountMinor: 9997,
    bankAccountId: t.bankId,
    allocations: [{ documentId: inv.id, amountMinor: 9997, writeOffMinor: 3 }],
    intent: PAYMENT_INTENTS.record,
    idempotencyKey: key,
  });
const woLine = (t, entryId) =>
  t.store.db
    .prepare("SELECT l.debit_minor AS d, l.cost_center_id AS cc, l.axis_exempt AS ex FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? AND a.number = '3805' ORDER BY l.rowid")
    .all(entryId)
    .map((r) => ({ ...r }));

test('KR2-C2: costing.writeoff_axis defaults to exempt; carry_document_axis judges the write-off leg like any line', () => {
  const t = setup();
  woSet(t, 'costing.account_rules', 'on');
  woSet(t, 'costing.missing_axis', 'refuse');
  assert.equal(accountAxisRuleSet(t.ctx, { accountId: t.acc('3805'), rule: 'required' }).ok, true);
  // Default exempt: the 0.03 write-off is the payment's difference, posts under refuse with the mark.
  const a = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 10000, taxCode: 'none', key: 'c2-a' });
  const pa = woPay(t, a, 'c2-a-pay');
  assert.equal(pa.ok, true, JSON.stringify(pa));
  assert.deepEqual(woLine(t, pa.entryId), [{ d: 3, cc: null, ex: 'difference' }]);
  // carry_document_axis: the invoice carries no cost centre, so the unmarked leg on the required 3805 is refused.
  woSet(t, 'costing.writeoff_axis', 'carry_document_axis');
  const b = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 10000, taxCode: 'none', key: 'c2-b' });
  const before = t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(t.workspaceId).n;
  const pb = woPay(t, b, 'c2-b-pay');
  assert.equal(pb.ok, false, JSON.stringify(pb));
  assert.equal(pb.error, 'missing_cost_centre', JSON.stringify(pb));
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(t.workspaceId).n, before, 'no row');
  // Under warn the same payment posts, unmarked, and lists under «ohne Kostenstelle».
  woSet(t, 'costing.missing_axis', 'warn');
  const pw = woPay(t, b, 'c2-b-pay');
  assert.equal(pw.ok, true, JSON.stringify(pw));
  assert.deepEqual(woLine(t, pw.entryId), [{ d: 3, cc: null, ex: null }]);
  assert.deepEqual(axisMissingList(t.ctx, {}).lines.map((l) => l.entryId), [pw.entryId]);
});

test('KR2-C2: carry_document_axis books the write-off on the cost centres the invoice booked, by its key', () => {
  const t = setup();
  woSet(t, 'costing.account_rules', 'on');
  woSet(t, 'costing.missing_axis', 'refuse');
  woSet(t, 'costing.writeoff_axis', 'carry_document_axis');
  assert.equal(accountAxisRuleSet(t.ctx, { accountId: t.acc('3805'), rule: 'required' }).ok, true);
  const ccA = 'cc-c2-a';
  const ccB = 'cc-c2-b';
  for (const [id, code] of [[ccA, 'A'], [ccB, 'B']]) {
    t.store.db.prepare('INSERT INTO cost_center (id, workspace_id, code, name, archived) VALUES (?, ?, ?, ?, 0)').run(id, t.workspaceId, code, `Kostenstelle ${code}`);
  }
  // An invoice whose revenue the books carry on two cost centres, 3 to 1 (a posted entry stands in for its posting).
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 10000, taxCode: 'none', key: 'c2-k' });
  const rev = postEntry(t.ctx, {
    date: '2026-07-05',
    source: 'manual',
    description: 'Ertrag nach Kostenstellen',
    idempotencyKey: 'c2-k-rev',
    lines: [{ account: t.acc('1100'), debit: 10000 }, { account: t.acc('3200'), credit: 7500, costCenter: ccA }, { account: t.acc('3200'), credit: 2500, costCenter: ccB }],
  });
  assert.equal(rev.ok, true, JSON.stringify(rev));
  t.store.db.prepare('UPDATE document SET posted_entry_id = ? WHERE id = ?').run(rev.entryId, inv.id);
  const p = recordPayment(t.ctx, {
    direction: 'incoming',
    date: '2026-07-19',
    amountMinor: 9600,
    bankAccountId: t.bankId,
    allocations: [{ documentId: inv.id, amountMinor: 9600, writeOffMinor: 400 }],
    intent: PAYMENT_INTENTS.record,
    idempotencyKey: 'c2-k-pay',
  });
  assert.equal(p.ok, true, JSON.stringify(p));
  const net = t.store.db
    .prepare("SELECT l.cost_center_id AS cc, SUM(l.debit_minor - l.credit_minor) AS n, MAX(l.axis_exempt) AS ex FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? AND a.number = '3805' GROUP BY l.cost_center_id ORDER BY l.cost_center_id")
    .all(p.entryId)
    .map((r) => ({ ...r }));
  assert.deepEqual(net, [{ cc: ccA, n: 300, ex: null }, { cc: ccB, n: 100, ex: null }]);
  assert.equal(axisMissingList(t.ctx, {}).count, 0, 'every write-off line carries a cost centre');
});

// --------------------------------------------------- KR2-C5: costing.rule_on_balance_accounts (refuse | allow)

test('KR2-C5: required and fixed on a balance-sheet account are refused by default, allowed by the setting; free and never stay settable', () => {
  const w = world();
  w.set('costing.account_rules', 'on');
  const cc = w.cc('500');
  const before = accountRow(w, '1100');
  for (const input of [{ rule: 'required' }, { rule: 'fixed', costCenterId: cc }]) {
    const r = w.call('account_axis_rule_set', { accountId: w.accId('1100'), ...input });
    assert.equal(r.error, 'rule_not_on_balance_account', JSON.stringify(r));
    assert.equal(r.setting, 'costing.rule_on_balance_accounts');
  }
  assert.deepEqual(accountRow(w, '1100'), before, 'a refusal writes nothing');
  // The P&L account takes it as before; free and never go on a balance account either way.
  ok(w.call('account_axis_rule_set', { accountId: w.accId('6500'), rule: 'required' }));
  ok(w.call('account_axis_rule_set', { accountId: w.accId('1100'), rule: 'never' }));
  ok(w.call('account_axis_rule_set', { accountId: w.accId('1100'), rule: 'free' }));
  // 2000 Kreditoren, a liability, is refused the same way.
  assert.equal(w.call('account_axis_rule_set', { accountId: w.accId('2000'), rule: 'required' }).error, 'rule_not_on_balance_account');
  w.set('costing.rule_on_balance_accounts', 'allow');
  const allowed = ok(w.call('account_axis_rule_set', { accountId: w.accId('1100'), rule: 'required' }));
  assert.equal(allowed.rule, 'required');
  // Back to refuse: the rule already set stays.
  w.set('costing.rule_on_balance_accounts', 'refuse');
  assert.equal(accountRow(w, '1100').cost_center_rule, 'required');
});
