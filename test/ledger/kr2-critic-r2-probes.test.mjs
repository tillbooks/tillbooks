// @ts-nocheck
/**
 * KR2 non-author critic, ROUND 2 probes (US-A01.K31, US-A01.K32 after the fixes KR2-C1, C2, C3, C5). Written by the
 * critic, not the builder. A probe that exposed a defect was `{ todo: 'KR2 critic r2: <id>' }`; the two KR2-R2-1 probes
 * were flipped to plain tests by the fix (the list reads the whole reversal chain). Fixtures are synthetic
 * by construction: every company, account amount and key is invented (CHF, Rappen).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { postEntry } from '../../dist/core/ledger/postEntry.js';
import { fiscalYearOf } from '../../dist/core/ledger/periods.js';
import { accountAxisRuleSet, axisMissingList } from '../../dist/core/accounts/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { recordPayment, reversePayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { makeContext } from '../../dist/core/context.js';
import { approveDraftedAction } from '../../dist/core/agent/draftedActions.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { setup, issueInvoice, secondWorkspace } from '../payments/support.mjs';

function world(name = 'Probe Zwei AG', key = 'kr2r2-ws', shared = undefined) {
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
  return { deps, db: deps.store.db, workspaceId, accId, call, set };
}
const ok = (r, what = 'call') => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
};
const post = (w, key, date, amount = 1000, account = '6500') =>
  ok(w.call('post_entry', { date, description: 'Probe', source: 'manual', idempotencyKey: key, lines: [{ account: w.accId(account), debit: amount }, { account: w.accId('1020'), credit: amount }] }), key);
const rev = (w, entryId, date, key) => ok(w.call('reverse_entry', { entryId, date, idempotencyKey: key }), key);
const listed = (w, input = {}) => ok(w.call('axis_missing_list', input)).lines.map((l) => l.entryId);
const reqd = (w, number) => ok(w.call('account_axis_rule_set', { accountId: w.accId(number), rule: 'required' }), `required ${number}`);

// ------------------------------------------------------------------- KR2-C1: the fiscal-year bound in SQL

test('r2 C1: the SQL fiscal-year label agrees with A03 fiscalYearOf on every boundary day (start 07-01 and 01-01)', () => {
  const w = world();
  const days = ['2026-06-30', '2026-07-01', '2026-12-31', '2027-01-01', '2027-06-30', '2027-07-01', '2028-02-29'];
  for (const fys of ['07-01', '01-01', '04-01', '12-31']) {
    for (const d of days) {
      const sql = w.db.prepare("SELECT (CAST(substr(?, 1, 4) AS INTEGER) - CASE WHEN substr(?, 6) >= ? THEN 0 ELSE 1 END) AS y").get(d, d, fys).y;
      assert.equal(String(sql), fiscalYearOf(d, fys), `${d} under ${fys}`);
    }
  }
});

test('r2 C1: a 01.07 fiscal year: a reversal across 30.06/01.07 leaves the line listed, one inside the year closes it', () => {
  const w = world();
  ok(w.call('set_fiscal_config', { fiscalYearStart: '07-01' }));
  assert.equal(w.db.prepare('SELECT fiscal_year_start AS f FROM workspace WHERE id = ?').get(w.workspaceId).f, '07-01');
  w.set('costing.account_rules', 'on');
  reqd(w, '6500');
  const x = post(w, 'fy-x', '2026-06-30'); // FY 2025/26, last day
  rev(w, x.entryId, '2026-07-01', 'fy-x-r'); // FY 2026/27, first day
  const y = post(w, 'fy-y', '2026-07-01'); // FY 2026/27, first day
  rev(w, y.entryId, '2027-06-30', 'fy-y-r'); // FY 2026/27, last day
  const z = post(w, 'fy-z', '2026-12-31'); // calendar year end inside FY 2026/27
  rev(w, z.entryId, '2027-01-01', 'fy-z-r'); // same FY 2026/27: closes
  assert.deepEqual(listed(w), [x.entryId], 'open to: only the cross-year X stands');
  assert.deepEqual(listed(w, { to: '2026-06-30' }), [x.entryId]);
  assert.deepEqual(listed(w, { to: '2027-06-29' }), [x.entryId, y.entryId], 'Y reversed after to: Y lists; Z reversed on 01.01 before to: closed');
  assert.deepEqual(listed(w, { from: '2026-07-01' }), [], 'from only: Y and Z closed inside their year');
  assert.deepEqual(listed(w, { from: '2026-07-01', to: '2026-12-31' }), [y.entryId, z.entryId], 'both reversals after to');
});

test('r2 C1 control: the same days under a calendar year (01.01): X closes, Z stays (31.12 vs 01.01)', () => {
  const w = world();
  w.set('costing.account_rules', 'on');
  reqd(w, '6500');
  const x = post(w, 'cy-x', '2026-06-30');
  rev(w, x.entryId, '2026-07-01', 'cy-x-r');
  const z = post(w, 'cy-z', '2026-12-31');
  rev(w, z.entryId, '2027-01-01', 'cy-z-r');
  assert.deepEqual(listed(w), [z.entryId]);
});

test('r2 C1: a reversal of a reversal revives the line; the untagged amount stands again and must list (A03 isLiveNow)', () => {
  const w = world();
  w.set('costing.account_rules', 'on');
  reqd(w, '6500');
  const a = post(w, 'rr-a', '2026-03-02', 4200);
  const b = rev(w, a.entryId, '2026-03-05', 'rr-b');
  const bId = b.entryId ?? b.reversalId ?? b.reversalEntryId;
  rev(w, bId, '2026-03-10', 'rr-c');
  const standing = w.db
    .prepare(
      `SELECT SUM(l.debit_minor - l.credit_minor) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND a.number = '6500' AND l.cost_center_id IS NULL`,
    )
    .get(w.workspaceId).n;
  assert.equal(standing, 4200, 'CHF 42.00 stands on the required 6500 without a cost centre');
  assert.deepEqual(listed(w), [a.entryId], 'the revived line is «ohne Kostenstelle»');
});

test('r2 C1: a reversal of a reversal, both inside to: the list at the first reversal day closes A, at the second it is open again', () => {
  const w = world();
  w.set('costing.account_rules', 'on');
  reqd(w, '6500');
  const a = post(w, 'rr2-a', '2026-03-02', 4200);
  const b = rev(w, a.entryId, '2026-03-05', 'rr2-b');
  rev(w, b.entryId ?? b.reversalId ?? b.reversalEntryId, '2026-03-10', 'rr2-c');
  assert.deepEqual(listed(w, { to: '2026-03-06' }), [], 'between B and C the gap is closed');
  assert.deepEqual(listed(w, { to: '2026-03-31' }), [a.entryId], 'after C the line stands again');
});

test('r2 C1: a non-posted reversal row (forged draft carrying reverses_entry_id) never closes the gap', () => {
  const w = world();
  w.set('costing.account_rules', 'on');
  reqd(w, '6500');
  const a = post(w, 'dr-a', '2026-03-02');
  // The engine never writes a draft with reverses_entry_id (saveDraft writes NULL); this pins the filter anyway.
  w.db
    .prepare("INSERT INTO journal_entry (id, workspace_id, date, status, reverses_entry_id, source, created_at) VALUES ('kr2r2-draft-rev', ?, '2026-03-03', 'draft', ?, 'manual', '2026-03-03T00:00:00Z')")
    .run(w.workspaceId, a.entryId);
  assert.deepEqual(listed(w), [a.entryId]);
});

test('r2 C1 §H-TENANT: the other company (minted first) reverses nothing of ours; its reversal of its own line never closes ours', () => {
  const deps = freshDeps();
  const o = world('Andere AG', 'kr2r2-o', deps);
  o.set('costing.account_rules', 'on');
  reqd(o, '6500');
  const oa = post(o, 'o-a', '2026-03-02');
  rev(o, oa.entryId, '2026-03-03', 'o-a-r');
  const w = world('Unsere AG', 'kr2r2-w', deps);
  w.set('costing.account_rules', 'on');
  reqd(w, '6500');
  const a = post(w, 'w-a', '2026-03-02');
  assert.deepEqual(listed(w), [a.entryId]);
  assert.deepEqual(listed(o), []);
  // A forged cross-workspace reversal row (their entry naming our id) must not close our gap.
  o.db
    .prepare("INSERT INTO journal_entry (id, workspace_id, date, status, reverses_entry_id, source, created_at) VALUES ('kr2r2-foreign-rev', ?, '2026-03-03', 'posted', ?, 'reversal', '2026-03-03T00:00:00Z')")
    .run(o.workspaceId, a.entryId);
  assert.deepEqual(listed(w), [a.entryId], 'a reversal of another workspace never closes our line');
});

// ------------------------------------------------------------------- KR2-C2: costing.writeoff_axis

const tSet = (t, key, value) => assert.equal(settingsSet(t.ctx, { key, value, idempotencyKey: `r2-${key}-${value}-${Math.random()}` }).ok, true);
const ccRow = (t, code) => {
  const id = `cc-r2-${code}`;
  t.store.db.prepare('INSERT INTO cost_center (id, workspace_id, code, name, archived) VALUES (?, ?, ?, ?, 0)').run(id, t.workspaceId, code, `Kostenstelle ${code}`);
  return id;
};
const byCc = (t, entryId) =>
  t.store.db
    .prepare(
      `SELECT a.number AS n, l.cost_center_id AS cc, SUM(l.debit_minor - l.credit_minor) AS net, MAX(l.axis_exempt) AS ex
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id AND e.workspace_id = ? JOIN account a ON a.id = l.account_id
        WHERE l.entry_id = ? GROUP BY a.number, l.cost_center_id HAVING net <> 0 ORDER BY a.number, l.cost_center_id`,
    )
    .all(t.workspaceId, entryId)
    .map((r) => [r.n, r.cc, r.net, r.ex]);
const vatTrace = (t, entryId) =>
  t.store.db.prepare('SELECT tax_code AS c, tax_base_minor AS b, tax_amount_minor AS x FROM journal_line WHERE entry_id = ? AND tax_code IS NOT NULL ORDER BY rowid').all(entryId).map((r) => ({ ...r }));

/** An issued UST81 invoice whose posted entry is replaced by one carrying revenue on three cost centres 1:1:1. */
function threeWayInvoice(t, key, netMinor = 10000) {
  const [a, b, c] = [ccRow(t, `${key}A`), ccRow(t, `${key}B`), ccRow(t, `${key}C`)];
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, netMinor, taxCode: 'UST81', key });
  const third = Math.floor(netMinor / 3);
  const stand = postEntry(t.ctx, {
    date: '2026-07-05',
    source: 'manual',
    description: 'Ertrag nach Kostenstellen (Stellvertreter)',
    idempotencyKey: `${key}-stand`,
    lines: [
      { account: t.acc('1100'), debit: netMinor },
      { account: t.acc('3200'), credit: third, costCenter: a },
      { account: t.acc('3200'), credit: third, costCenter: b },
      { account: t.acc('3200'), credit: netMinor - 2 * third, costCenter: c },
    ],
  });
  assert.equal(stand.ok, true, JSON.stringify(stand));
  // The builder's own C2 test reaches the spread only this way: no sales path posts a cost centre (KR2-R2-2).
  t.store.db.prepare('UPDATE document SET posted_entry_id = ? WHERE id = ?').run(stand.entryId, inv.id);
  return { inv, a, b, c };
}
const payWithWriteOff = (t, inv, key, writeOffMinor, gross) =>
  recordPayment(t.ctx, {
    direction: 'incoming',
    date: '2026-07-19',
    amountMinor: gross - writeOffMinor,
    bankAccountId: t.bankId,
    allocations: [{ documentId: inv.id, amountMinor: gross - writeOffMinor, writeOffMinor }],
    intent: PAYMENT_INTENTS.record,
    idempotencyKey: key,
  });

test('r2 C2: carry_document_axis, a VAT-bearing write-off of CHF 1.00 over three equal parts: 34/33/33, the Rappen on the first, VAT priced once as under exempt', () => {
  // exempt baseline
  const e = setup();
  const ei = threeWayInvoice(e, 'ex');
  const pe = payWithWriteOff(e, ei.inv, 'ex-pay', 108, 10810);
  assert.equal(pe.ok, true, JSON.stringify(pe));
  // carry
  const t = setup();
  tSet(t, 'costing.writeoff_axis', 'carry_document_axis');
  const ti = threeWayInvoice(t, 'ca');
  const pt = payWithWriteOff(t, ti.inv, 'ca-pay', 108, 10810);
  assert.equal(pt.ok, true, JSON.stringify(pt));
  const ex = byCc(e, pe.entryId);
  const ca = byCc(t, pt.entryId);
  // The VAT side and the bank and debtor legs are identical; only the write-off account's cost centres differ.
  const strip = (rows, number) => rows.filter((r) => r[0] !== number);
  const woNumber = ex.find((r) => r[3] === 'difference')[0];
  assert.deepEqual(strip(ca, woNumber).map((r) => r.slice(0, 3)), strip(ex, woNumber).map((r) => r.slice(0, 3)), 'every non-write-off leg unchanged');
  const woEx = ex.filter((r) => r[0] === woNumber);
  const woCa = ca.filter((r) => r[0] === woNumber);
  assert.equal(woEx.length, 1);
  const total = woEx[0][2];
  assert.equal(woCa.reduce((s, r) => s + r[2], 0), total, 'the write-off sums exactly');
  const parts = Object.fromEntries(woCa.map((r) => [r[1], r[2]]));
  // The key is 3333 / 3333 / 3334: C is the largest part, so C carries the priced line and the rest Rappen.
  assert.equal(parts[ti.c], total - 2 * Math.floor(total / 3), 'the rest Rappen on the largest part (C)');
  assert.equal(parts[ti.a], Math.floor(total / 3));
  assert.equal(parts[ti.b], Math.floor(total / 3));
  const tagged = t.store.db.prepare('SELECT cost_center_id AS cc FROM journal_line WHERE entry_id = ? AND tax_code IS NOT NULL AND account_id <> ?').all(pt.entryId, t.acc('2200'));
  assert.ok(tagged.every((r) => r.cc === ti.c), `the priced line sits on the home part: ${JSON.stringify(tagged)}`);
  assert.ok(woCa.every((r) => r[3] === null), 'no difference mark under carry');
  assert.deepEqual(vatTrace(t, pt.entryId), vatTrace(e, pe.entryId), 'one VAT trace, the same as under exempt');
});

test('r2 C2: carry_document_axis, a replay adds no row, and reverse_payment mirrors every carried cost centre to zero', () => {
  const t = setup();
  tSet(t, 'costing.writeoff_axis', 'carry_document_axis');
  const { inv } = threeWayInvoice(t, 'rv');
  const p = payWithWriteOff(t, inv, 'rv-pay', 500, 10810);
  assert.equal(p.ok, true, JSON.stringify(p));
  const n = t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_line').get().n;
  const replay = payWithWriteOff(t, inv, 'rv-pay', 500, 10810);
  assert.equal(replay.entryId, p.entryId);
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_line').get().n, n, 'a replay adds no row');
  const r = reversePayment(t.ctx, { paymentId: p.paymentId ?? p.payment?.id, date: '2026-07-20', intent: 'reverse_payment', idempotencyKey: 'rv-rev' });
  assert.equal(r.ok, true, JSON.stringify(r));
  const rid = r.reversalEntryId ?? r.entryId ?? r.reversal?.entryId;
  const net = t.store.db
    .prepare(
      `SELECT a.number AS n, l.cost_center_id AS cc, SUM(l.debit_minor - l.credit_minor) AS net FROM journal_line l JOIN account a ON a.id = l.account_id
        WHERE l.entry_id IN (?, ?) GROUP BY a.number, l.cost_center_id HAVING net <> 0`,
    )
    .all(p.entryId, rid);
  assert.deepEqual(net, [], 'payment and its reversal net to zero per account and cost centre');
});

test('r2 C2: carry_document_axis, an invoice really issued (no forged entry) books the write-off untagged: under warn it lists, under refuse with a required 3805 every write-off is refused and no call can name a cost centre', () => {
  const t = setup();
  tSet(t, 'costing.account_rules', 'on');
  tSet(t, 'costing.writeoff_axis', 'carry_document_axis');
  assert.equal(accountAxisRuleSet(t.ctx, { accountId: t.acc('3805'), rule: 'required' }).ok, true);
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 10000, taxCode: 'none', key: 'real' });
  const entry = t.store.db.prepare('SELECT posted_entry_id AS e FROM document WHERE id = ?').get(inv.id).e;
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_line WHERE entry_id = ? AND cost_center_id IS NOT NULL').get(entry).n, 0, 'an issued invoice carries no cost centre');
  const pw = payWithWriteOff(t, inv, 'real-pay', 2000, 10000);
  assert.equal(pw.ok, true, JSON.stringify(pw));
  assert.deepEqual(byCc(t, pw.entryId).filter((r) => r[0] === '3805'), [['3805', null, 2000, null]]);
  assert.equal(axisMissingList(t.ctx, {}).count, 1);
  tSet(t, 'costing.missing_axis', 'refuse');
  const inv2 = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 10000, taxCode: 'none', key: 'real2' });
  const pr = recordPayment(t.ctx, {
    direction: 'incoming', date: '2026-07-19', amountMinor: 8000, bankAccountId: t.bankId,
    allocations: [{ documentId: inv2.id, amountMinor: 8000, writeOffMinor: 2000, writeOffCostCenterId: 'cc-any', costCenterId: 'cc-any' }],
    intent: PAYMENT_INTENTS.record, idempotencyKey: 'real2-pay',
  });
  assert.equal(pr.ok, false);
  assert.ok(['missing_cost_centre', 'invalid_input'].includes(pr.error), JSON.stringify(pr));
});

test('r2 C2: the default stays exempt (D278): a write-off under refuse on a required 3805 posts marked, no cost centre, nothing listed', () => {
  const t = setup();
  tSet(t, 'costing.account_rules', 'on');
  tSet(t, 'costing.missing_axis', 'refuse');
  assert.equal(accountAxisRuleSet(t.ctx, { accountId: t.acc('3805'), rule: 'required' }).ok, true);
  const { inv } = threeWayInvoice(t, 'df');
  const p = payWithWriteOff(t, inv, 'df-pay', 108, 10810);
  assert.equal(p.ok, true, JSON.stringify(p));
  const wo = byCc(t, p.entryId).filter((r) => r[3] === 'difference');
  assert.equal(wo.length, 1);
  assert.equal(wo[0][1], null);
  assert.equal(axisMissingList(t.ctx, {}).count, 0);
});

test('r2 C2 §H-TENANT: carry reads only our document entry; the other company minted first with tagged revenue never leaks a cost centre', () => {
  const t = setup();
  const o = secondWorkspace(t, 'Andere Erste AG');
  tSet(t, 'costing.writeoff_axis', 'carry_document_axis');
  const oc = `cc-r2-other`;
  t.store.db.prepare('INSERT INTO cost_center (id, workspace_id, code, name, archived) VALUES (?, ?, ?, ?, 0)').run(oc, o.workspaceId, 'O', 'Fremd');
  const theirs = postEntry(o.ctx, {
    date: '2026-07-05', source: 'manual', description: 'Fremd', idempotencyKey: 'o-stand',
    lines: [{ account: o.acc('1100'), debit: 10000 }, { account: o.acc('3200'), credit: 10000, costCenter: oc }],
  });
  assert.equal(theirs.ok, true, JSON.stringify(theirs));
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 10000, taxCode: 'none', key: 'tn' });
  // A forged pointer from our document to THEIR entry: the key must read nothing.
  t.store.db.prepare('UPDATE document SET posted_entry_id = ? WHERE id = ?').run(theirs.entryId, inv.id);
  // Fenced, the key reads nothing and the write-off books untagged (posts under warn). Unfenced, it would name THEIR
  // cost centre (postEntry then refuses it, so the fence is what keeps a real payment from failing on foreign state).
  const p = payWithWriteOff(t, inv, 'tn-pay', 300, 10000);
  assert.equal(p.ok, true, JSON.stringify(p));
  const ccs = t.store.db.prepare('SELECT DISTINCT cost_center_id AS c FROM journal_line WHERE entry_id = ?').all(p.entryId).map((r) => r.c);
  assert.deepEqual(ccs, [null], `no cost centre, least of all theirs: ${JSON.stringify(ccs)}`);
});

// ------------------------------------------------------------------- KR2-C5: costing.rule_on_balance_accounts

test('r2 C5: required/fixed on 1100 refused by default through MCP and REST; free and never settable; allow lets it; back to refuse keeps it and refuses a new one', () => {
  const w = world();
  w.set('costing.account_rules', 'on');
  const cc = ok(w.call('create_cost_center', { code: '900', name: 'Verwaltung', idempotencyKey: 'cc-900' })).costCenterId;
  for (const number of ['1100', '2000', '2800', '1020']) {
    for (const rule of ['required', 'fixed']) {
      const r = w.call('account_axis_rule_set', { accountId: w.accId(number), rule, ...(rule === 'fixed' ? { costCenterId: cc } : {}) });
      assert.equal(r.error, 'rule_not_on_balance_account', `${number} ${rule}: ${JSON.stringify(r)}`);
      // REST from the agent seat drafts a Vorschlag; the human's approval replays the verb and is refused too.
      const rest = handleRest('account_axis_rule_set', { workspaceId: w.workspaceId, accountId: w.accId(number), rule, ...(rule === 'fixed' ? { costCenterId: cc } : {}) }, w.deps);
      if (rest.body.drafted === true) {
        const human = makeContext(w.deps.store, { workspaceId: w.workspaceId, actor: 'studio', clock: w.deps.clock, ids: w.deps.ids });
        const appr = approveDraftedAction(human, (name, input) => getAction(name).run(w.deps, { workspaceId: w.workspaceId, ...input }), { actionId: rest.body.actionId });
        const code = appr.error ?? appr.result?.error ?? appr.outcome?.error ?? appr.reason;
        assert.equal(code, 'rule_not_on_balance_account', `REST ${number} ${rule} approved: ${JSON.stringify(appr)}`);
      } else {
        assert.equal(rest.body.error, 'rule_not_on_balance_account', `REST ${number} ${rule}: ${JSON.stringify(rest.body)}`);
      }
      assert.equal(w.db.prepare('SELECT cost_center_rule AS r FROM account WHERE id = ?').get(w.accId(number)).r, null, `${number} untouched`);
    }
    for (const rule of ['free', 'never']) ok(w.call('account_axis_rule_set', { accountId: w.accId(number), rule }), `${number} ${rule}`);
  }
  assert.equal(w.db.prepare('SELECT cost_center_rule AS r FROM account WHERE id = ?').get(w.accId('1100')).r, 'never');
  ok(w.call('account_axis_rule_set', { accountId: w.accId('6500'), rule: 'required' }), 'P&L required');
  ok(w.call('account_axis_rule_set', { accountId: w.accId('3200'), rule: 'fixed', costCenterId: cc }), 'P&L fixed');
  w.set('costing.rule_on_balance_accounts', 'allow');
  ok(w.call('account_axis_rule_set', { accountId: w.accId('1100'), rule: 'required' }), 'allow');
  w.set('costing.rule_on_balance_accounts', 'refuse');
  assert.equal(w.db.prepare('SELECT cost_center_rule AS r FROM account WHERE id = ?').get(w.accId('1100')).r, 'required', 'switching back changes no rule');
  assert.equal(w.call('account_axis_rule_set', { accountId: w.accId('2000'), rule: 'required' }).error, 'rule_not_on_balance_account');
  ok(w.call('account_axis_rule_set', { accountId: w.accId('1100'), rule: 'free' }), 'lowering the kept rule');
});

test('r2 C5 §H-TENANT: the other company (minted first) under allow does not open ours; its account answers not_found before the type check', () => {
  const deps = freshDeps();
  const o = world('Andere AG', 'kr2r2-o5', deps);
  o.set('costing.account_rules', 'on');
  o.set('costing.rule_on_balance_accounts', 'allow');
  const w = world('Unsere AG', 'kr2r2-w5', deps);
  w.set('costing.account_rules', 'on');
  assert.equal(w.call('account_axis_rule_set', { accountId: w.accId('1100'), rule: 'required' }).error, 'rule_not_on_balance_account');
  assert.equal(w.call('account_axis_rule_set', { accountId: o.accId('1100'), rule: 'required' }).error, 'not_found');
  ok(o.call('account_axis_rule_set', { accountId: o.accId('1100'), rule: 'required' }), 'theirs under allow');
  assert.equal(w.db.prepare('SELECT cost_center_rule AS r FROM account WHERE id = ?').get(w.accId('1100')).r, null);
});
