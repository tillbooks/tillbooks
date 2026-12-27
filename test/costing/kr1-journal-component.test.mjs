/**
 * D285 KR1-C1 (US-A01.K28, pt-line): the Projekterfolg reads the project on the journal line. Every company, project
 * and amount is SYNTHETIC (invented for this file).
 *
 * What is held here:
 *  - a hand line carrying a project in its own column is cost (expense) or revenue (income) of that project, on the
 *    card, the drilldown, the portfolio and the budget bar;
 *  - a side table's own posting (bill, supplier credit, Skonto payment, expense claim, invoice) is counted by its
 *    side component ONLY, even when its line carries the column, and so is every storno of it (`SIDE_OWNED_POSTINGS`);
 *  - a storno counts only where it mirrors a counted line, so a link-only target (a wage post) and its storno stay
 *    at zero together;
 *  - `ledger.project_on_line` off: no line carries a project and today's figures are unchanged (D278);
 *  - the side-owned list is held against the SQL of `components.ts`: a reader that reads a posting table not on the
 *    list fails here.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { getAction } from '../../dist/api/registry.js';
import { SIDE_OWNED_POSTINGS } from '../../dist/core/costing/components.js';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts, postEntry } from '../../dist/core/ledger/index.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

let seq = 0;
function world(name = 'Projektbau Erfunden AG', deps = freshDeps()) {
  seq += 1;
  const { workspaceId, accId } = mintWorkspace(deps, name, `kr1c1-ws-${seq}`);
  const call = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, ...input });
  const tag = `w${seq}`;
  let n = 0;
  const key = (s) => `${tag}-${s}-${(n += 1)}`;
  const must = (verb, input = {}) => {
    const r = call(verb, input);
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  must('vat_seed_defaults', {});
  must('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  const set = (k, value) => must('settings_set', { key: k, value, idempotencyKey: key(`set-${k}`) });
  const project = (pname, extra = {}) => {
    const c = must('create_contact', { partyRole: 'customer', name: `Bauherrschaft ${pname} AG`, idempotencyKey: key('c') });
    const p = must('project_create', { name: pname, contactId: c.contact.id, idempotencyKey: key('p'), ...extra });
    return p.project.id;
  };
  let vendorId;
  const vendor = () => {
    vendorId ??= must('create_contact', { partyRole: 'vendor', name: 'Erfunden Schreinerei AG', idempotencyKey: key('v') }).contact.id;
    return vendorId;
  };
  const bill = (projectId, amountMinor, extra = {}) => {
    const r = must('record_expense', {
      vendorId: vendor(), billDate: '2026-07-01', amountMinor, amountIsGross: false, taxCode: 'none',
      expenseAccountId: accId('6500'), ...(projectId ? { projectId } : {}), vendorReference: key('R'), idempotencyKey: key('b'), ...extra,
    });
    return { vendorBillId: r.vendorBillId, entryId: deps.store.db.prepare('SELECT entry_id FROM vendor_bill WHERE id = ?').get(r.vendorBillId).entry_id };
  };
  const post = (lines, extra = {}) => must('post_entry', { date: '2026-07-05', description: 'Handbuchung', source: 'manual', idempotencyKey: key('e'), lines, ...extra });
  const pl = (projectId, extra = {}) => must('costing_project_pl', { projectId, ...extra });
  const drill = (projectId, component, extra = {}) => must('costing_drilldown', { projectId, component, ...extra });
  return { deps, db: deps.store.db, workspaceId, accId, call, must, key, set, project, vendor, bill, post, pl, drill };
}

/** The P&L lines of an entry (account type income or expense). */
const pnlLines = (w, entryId) =>
  w.db
    .prepare(
      `SELECT l.id, a.number, a.type FROM journal_line l JOIN account a ON a.id = l.account_id
        WHERE l.entry_id = ? AND a.type IN ('income', 'expense') ORDER BY l.rowid`,
    )
    .all(entryId);

/**
 * Plant `project_id` on a POSTED line, as a source whose own post one day writes the column would (the bill post
 * writing it is owed by KR1). The no-update trigger is lifted for this one statement and restored from its own SQL.
 */
function plantColumn(db, lineIds, projectId) {
  const trig = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'journal_line_no_update_posted'").get().sql;
  db.exec('DROP TRIGGER journal_line_no_update_posted');
  try {
    for (const id of lineIds) db.prepare('UPDATE journal_line SET project_id = ? WHERE id = ?').run(projectId, id);
  } finally {
    db.exec(trig);
  }
}

/** The card's figures that matter here, for an equality check. */
const figures = (card) => ({
  revenueMinor: card.revenueMinor,
  costMinor: card.costMinor,
  costBreakdown: card.costBreakdown,
  revenueBreakdown: card.revenueBreakdown,
});

// ------------------------------------------------------------------------------------------ the hand line counts

test('KR1-C1 (critic P-Rep1): a CHF 100.00 bill and a hand line Dr 6500 CHF 250.00 on Alpha give costMinor 35000, the link counts nothing twice', () => {
  const w = world();
  w.set('ledger.project_on_line', 'on');
  const a = w.project('Alpha');
  w.bill(a, 10000);
  assert.equal(w.pl(a).costMinor, 10000);
  w.must('project_line_link', { idempotencyKey: w.key('link') });
  assert.equal(w.pl(a).costMinor, 10000, 'the linked bill is still counted once');
  w.post([{ account: w.accId('6500'), debit: 25000, project: a }, { account: w.accId('1020'), credit: 25000 }]);
  const card = w.pl(a);
  assert.equal(card.costMinor, 35000);
  assert.equal(card.costBreakdown.expensesMinor, 10000);
  assert.equal(card.costBreakdown.journalMinor, 25000);
  const d = w.drill(a, 'journal');
  assert.equal(d.totalMinor, 25000);
  assert.equal(d.rows.length, 1);
  assert.equal(d.rows[0].sourceKind, 'journal_line');
  assert.equal(d.rows.reduce((s, r) => s + r.amountMinor, 0), d.totalMinor, 'the rows add up to the card figure');
});

test('KR1-C1: an income line on the project is revenue (credit minus debit), in the revenue drilldown; another project sees nothing of it', () => {
  const w = world();
  w.set('ledger.project_on_line', 'on');
  const a = w.project('Alpha');
  const b = w.project('Beta');
  w.post([{ account: w.accId('1020'), debit: 80000 }, { account: w.accId('3400'), credit: 80000, project: a }]);
  // A correction booked on the income account (debit) reduces it.
  w.post([{ account: w.accId('3400'), debit: 5000, project: a }, { account: w.accId('1020'), credit: 5000 }]);
  const card = w.pl(a);
  assert.equal(card.revenueMinor, 75000);
  assert.equal(card.revenueBreakdown.journalMinor, 75000);
  assert.equal(card.costMinor, 0);
  assert.equal(card.marginMinor, 75000);
  const d = w.drill(a, 'revenue');
  assert.equal(d.totalMinor, 75000);
  assert.equal(d.rows.reduce((s, r) => s + r.amountMinor, 0), 75000);
  assert.equal(w.pl(b).revenueMinor, 0);
  assert.equal(w.pl(b).costMinor, 0);
  const row = w.must('costing_pl_list', {}).projects.find((p) => p.projectId === a);
  assert.equal(row.revenueMinor, 75000, 'the portfolio reads the same computation');
});

test('KR1-C1: the budget bar and the budget comparison count the hand line (one reader), and drop it with projects.budget_includes_costs off', () => {
  const w = world();
  w.set('ledger.project_on_line', 'on');
  const a = w.project('Alpha', { budgetMinor: 100000 });
  w.post([{ account: w.accId('6500'), debit: 25000, project: a }, { account: w.accId('1020'), credit: 25000 }]);
  assert.equal(w.must('project_budget_actual', { projectId: a }).actualCostMinor, 25000);
  const cmp = w.must('costing_budget_vs_actual', { projectId: a });
  assert.equal(cmp.costToDateMinor, 25000);
  assert.equal(cmp.breakdown.journalMinor, 25000);
  w.must('costing_budget_plan_set', { projectId: a, includesCosts: false, idempotencyKey: w.key('inc') });
  assert.equal(w.must('project_budget_actual', { projectId: a }).actualCostMinor, 0);
});

test('KR1-C1: a reversed hand line nets to zero, and asOf before the storno still shows it (booked through that day)', () => {
  const w = world();
  w.set('ledger.project_on_line', 'on');
  const a = w.project('Alpha');
  const e = w.post([{ account: w.accId('6500'), debit: 25000, project: a }, { account: w.accId('1020'), credit: 25000 }]);
  w.must('reverse_entry', { entryId: e.entryId, date: '2026-08-10', idempotencyKey: w.key('rv') });
  assert.equal(w.pl(a).costMinor, 0, 'the storno takes it back');
  assert.equal(w.drill(a, 'journal').rows.length, 2);
  assert.equal(w.pl(a, { asOf: '2026-07-31' }).costMinor, 25000, 'before the storno the cost stands');
});

// ------------------------------------------------------------------------------------------ never twice

test('KR1-C1 never twice: a bill, an expense claim and an invoice whose own posting carries the project in the column are counted by their side component only', () => {
  const w = world();
  w.set('ledger.project_on_line', 'on');
  w.must('set_creditor_profile', {
    creditorName: 'Projektbau Erfunden AG',
    address: { street: 'Seestrasse', buildingNo: '7', zip: '8002', town: 'Zürich', country: 'CH' },
    qrIban: 'CH4431999123000889012',
  });
  const a = w.project('Alpha');
  w.must('project_set_status', { projectId: a, status: 'active', idempotencyKey: w.key('act') });

  // The bill.
  const bill = w.bill(a, 10000);
  // The expense claim.
  const holder = w.must('create_contact', { partyRole: 'vendor', name: 'Mitarbeiterin Erfunden', idempotencyKey: w.key('hv') });
  const employeeId = w.must('hr_employee_upsert', {
    employee: { firstName: 'Lea', lastName: 'Erfunden', employmentPct: 80, startsOn: '2026-01-01', contactId: holder.contact.id },
    idempotencyKey: w.key('emp'),
  }).employeeId;
  const claimId = w.must('expense_claim_create', { employeeId, title: 'Reise Alpha', idempotencyKey: w.key('cl') }).claimId;
  w.must('expense_line_upsert', { claimId, line: { expenseDate: '2026-07-03', category: 'travel', amountMinor: 4000, projectId: a }, idempotencyKey: w.key('ln') });
  w.must('expense_claim_submit', { claimId, idempotencyKey: w.key('s') });
  w.db.prepare("UPDATE expense_claim SET created_by = 'claimant' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, claimId);
  w.deps.actor = 'studio';
  w.must('expense_claim_approve', { claimId, confirm: true, confirmNotClaimant: true, idempotencyKey: w.key('ap') });
  w.deps.actor = 'agent';
  const claimEntry = w.db.prepare('SELECT posted_entry_id FROM expense_claim WHERE id = ?').get(claimId).posted_entry_id;
  // The invoice (a fixed fee).
  w.db.prepare("UPDATE project SET billing_method = 'fixed', fixed_fee_minor = 300000 WHERE workspace_id = ? AND id = ?").run(w.workspaceId, a);
  const fee = w.must('billing_generate_fixed_fee', { projectId: a, idempotencyKey: w.key('fee') });
  const invoiceId = fee.invoiceId ?? fee.invoice?.id;
  w.must('issue_invoice', { invoiceId, idempotencyKey: w.key('iss') });
  const invoiceEntry = w.db.prepare('SELECT posted_entry_id FROM document WHERE id = ?').get(invoiceId).posted_entry_id;

  const before = figures(w.pl(a));
  assert.equal(before.costBreakdown.expensesMinor, 10000);
  assert.equal(before.costBreakdown.expenseClaimsMinor, 4000);
  assert.equal(before.revenueBreakdown.feeMinor, 300000);
  assert.equal(before.costBreakdown.journalMinor, 0);

  for (const entryId of [bill.entryId, claimEntry, invoiceEntry]) {
    const lines = pnlLines(w, entryId);
    assert.ok(lines.length > 0, `entry ${entryId} has a P&L line`);
    plantColumn(w.db, lines.map((l) => l.id), a);
  }
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM journal_line WHERE project_id = ?').get(a).n >= 3, true, 'the column is planted');
  assert.deepEqual(figures(w.pl(a)), before, 'each side posting is counted once, by its side component');
  assert.equal(w.drill(a, 'journal').rows.length, 0);
});

test('KR1-C1 never twice: voiding a linked bill (its storno mirrors the project into the column) leaves the project at zero, never at minus the bill', () => {
  const w = world();
  const a = w.project('Alpha');
  const bill = w.bill(a, 31400);
  w.must('project_line_link', { idempotencyKey: w.key('link') });
  w.must('void_vendor_bill', { vendorBillId: bill.vendorBillId, reason: 'Doppelt erfasst', idempotencyKey: w.key('void') });
  const storno = w.db.prepare('SELECT id FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = ?').get(w.workspaceId, bill.entryId);
  assert.ok(storno, 'the void posted a storno');
  assert.equal(
    w.db.prepare('SELECT COUNT(*) AS n FROM journal_line WHERE entry_id = ? AND project_id = ?').get(storno.id, a).n,
    1,
    'the storno line carries the project in its column (the mirror)',
  );
  const card = w.pl(a);
  assert.equal(card.costMinor, 0, JSON.stringify(card.costBreakdown));
  assert.equal(card.costBreakdown.journalMinor, 0);
});

test('KR1-C1 never twice: a linked wage post (no reader counts it) and its storno stay at zero together; the storno is not counted alone', () => {
  const w = world();
  w.set('payroll.line_project', 'on');
  const a = w.project('Lohnprojekt', { code: 'P-777' });
  const wj = w.must('wage_journal_post', {
    entryDate: '2026-07-25', confirm: true, idempotencyKey: w.key('wj'),
    lines: [
      { accountNumber: '5000', debitMinor: 640000, description: 'Bruttolohn', project: 'P-777' },
      { accountNumber: '2260', creditMinor: 640000, description: 'Nettolohn' },
    ],
  });
  assert.equal(w.must('project_line_link', { idempotencyKey: w.key('link') }).inserted, 1);
  assert.equal(w.pl(a).costMinor, 0, 'the wage journal is not a component today');
  const postId = wj.wageJournalPostId ?? w.db.prepare('SELECT id FROM wage_journal_posts WHERE workspace_id = ?').get(w.workspaceId).id;
  w.must('wage_journal_reverse', { wageJournalPostId: postId, idempotencyKey: w.key('wjr') });
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM journal_line WHERE project_id = ?').get(a).n, 1, 'the storno mirrors the linked project into its column');
  const card = w.pl(a);
  assert.equal(card.costMinor, 0, JSON.stringify(card.costBreakdown));
});

test('KR1-C1: a storno counts only where it mirrors a counted line (a hand entry carried by a link only, then reversed, stays at zero)', () => {
  const w = world();
  const a = w.project('Alpha');
  const e = w.post([{ account: w.accId('6500'), debit: 12300 }, { account: w.accId('1020'), credit: 12300 }]);
  const line = pnlLines(w, e.entryId)[0];
  // A link row (insert-only table) on a line whose column is empty: the reader answers Alpha, the column does not.
  w.db.prepare("INSERT INTO journal_line_project (workspace_id, line_id, project_id, source, created_at, actor) VALUES (?, ?, ?, 'reversal', '2026-07-05T00:00:00.000Z', 'test')").run(w.workspaceId, line.id, a);
  w.must('reverse_entry', { entryId: e.entryId, date: '2026-08-10', idempotencyKey: w.key('rv') });
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM journal_line WHERE project_id = ?').get(a).n, 1);
  assert.equal(w.pl(a).costMinor, 0);
});

// ------------------------------------------------------------------------------------------ the setting off (D278)

test('KR1-C1 D278: with ledger.project_on_line off, a bill, its link, its void, a wage storno and hand lines leave the journal component empty', () => {
  const w = world();
  assert.equal(w.must('settings_get', { key: 'ledger.project_on_line' }).value ?? 'off', 'off');
  w.set('payroll.line_project', 'on');
  const a = w.project('Alpha', { code: 'P-100' });
  const kept = w.bill(a, 10000);
  const voided = w.bill(a, 20000);
  w.must('wage_journal_post', {
    entryDate: '2026-07-25', confirm: true, idempotencyKey: w.key('wj'),
    lines: [
      { accountNumber: '5000', debitMinor: 50000, description: 'Bruttolohn', project: 'P-100' },
      { accountNumber: '2260', creditMinor: 50000, description: 'Nettolohn' },
    ],
  });
  w.post([{ account: w.accId('6500'), debit: 7000 }, { account: w.accId('1020'), credit: 7000 }]);
  const refused = w.call('post_entry', { date: '2026-07-05', source: 'manual', idempotencyKey: w.key('off'), lines: [{ account: w.accId('6500'), debit: 100, project: a }, { account: w.accId('1020'), credit: 100 }] });
  assert.equal(refused.error, 'feature_off');
  w.must('project_line_link', { idempotencyKey: w.key('link') });
  w.must('void_vendor_bill', { vendorBillId: voided.vendorBillId, reason: 'Doppelt', idempotencyKey: w.key('void') });
  const postId = w.db.prepare('SELECT id FROM wage_journal_posts WHERE workspace_id = ?').get(w.workspaceId).id;
  w.must('wage_journal_reverse', { wageJournalPostId: postId, idempotencyKey: w.key('wjr') });
  const card = w.pl(a);
  assert.equal(card.costBreakdown.journalMinor, 0);
  assert.equal(card.revenueBreakdown.journalMinor, 0);
  assert.equal(card.costMinor, 10000, 'only the standing bill, by its side component: today\'s figure');
  assert.equal(w.drill(a, 'journal').rows.length, 0);
  assert.ok(kept);
});

// ------------------------------------------------------------------------------------------ §H-TENANT

test('KR1-C1 §H-TENANT (other minted first): another company\'s line carrying this company\'s project id in its column is never counted', () => {
  const deps = freshDeps();
  const other = world('Fremdfirma Erfunden AG', deps);
  const own = world('Eigenfirma Erfunden GmbH', deps);
  const a = own.project('Alpha');
  const e = other.post([{ account: other.accId('6500'), debit: 99900 }, { account: other.accId('1020'), credit: 99900 }]);
  plantColumn(other.db, pnlLines(other, e.entryId).map((l) => l.id), a);
  assert.equal(own.pl(a).costMinor, 0);
  assert.equal(own.drill(a, 'journal').rows.length, 0);
});

// ------------------------------------------------------------------------------------------ the list is held

test('KR1-C1: every table a reader in components.ts reads that posts a journal entry is on SIDE_OWNED_POSTINGS', () => {
  // The set-offs of an Anzahlung are read through purchase/setOffCosts.ts, which every reader of supplier cost shares.
  const src = ['costing/components.ts', 'purchase/setOffCosts.ts'].map((f) => readFileSync(new URL(`../../src/core/${f}`, import.meta.url), 'utf8')).join('\n');
  const read = new Set([...src.matchAll(/\b(?:FROM|JOIN)\s+([a-z_]+)/g)].map((m) => m[1]));
  const { db } = world();
  const own = new Set(SIDE_OWNED_POSTINGS.map((o) => o.table));
  const missing = [];
  for (const table of read) {
    if (table === 'journal_entry' || table === 'journal_line' || table === 'json_each' || table === 'sqlite_master') continue;
    // Asked only which account a bill was moved to, never for an amount: nothing of it could count twice.
    if (table === 'vendor_bill_correction') continue;
    const posts = db.pragma(`foreign_key_list(${table})`).some((fk) => fk.table === 'journal_entry');
    if (posts && !own.has(table)) missing.push(table);
  }
  assert.deepEqual(missing, [], 'a side reader reads a posting table the journal component does not exclude: it would count twice');
  for (const table of own) {
    assert.ok(read.has(table), `${table} is on the list but no reader reads it`);
    assert.ok(db.pragma(`foreign_key_list(${table})`).some((fk) => fk.table === 'journal_entry'), `${table} posts`);
  }
});

test('KR1-C1 never twice: a storno of a side posting that no column of its table names (an owning verb\'s own mirror) is side-owned through the chain', () => {
  const w = world();
  w.set('ledger.project_on_line', 'on');
  const a = w.project('Alpha');
  const bill = w.bill(a, 10000);
  // As if the bill post wrote the column (owed by KR1): the side component counts the bill, the journal never.
  plantColumn(w.db, pnlLines(w, bill.entryId).map((l) => l.id), a);
  assert.equal(w.pl(a).costMinor, 10000);
  // The engine door an owning verb's mirror goes through: a storno the vendor_bill row does not name.
  const lines = w.db
    .prepare('SELECT account_id, debit_minor, credit_minor, project_id FROM journal_line WHERE entry_id = ? ORDER BY rowid')
    .all(bill.entryId)
    .map((l) => ({ account: l.account_id, debit: l.credit_minor, credit: l.debit_minor, ...(l.project_id ? { project: l.project_id } : {}) }));
  const ctx = makeContext(w.deps.store, { workspaceId: w.workspaceId, actor: 'user_1', clock: w.deps.clock, ids: w.deps.ids, ...ledgerPorts({ store: w.deps.store, workspaceId: w.workspaceId, ids: w.deps.ids }) });
  const storno = postEntry(ctx, { date: '2026-08-10', description: 'Storno', source: 'reversal', reversesEntryId: bill.entryId, idempotencyKey: w.key('mirror'), lines });
  assert.equal(storno.ok, true, JSON.stringify(storno));
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM vendor_bill WHERE reversal_entry_id = ?').get(storno.entryId).n, 0, 'no bill column names it');
  const card = w.pl(a);
  assert.equal(card.costBreakdown.journalMinor, 0, 'the storno of a side posting is the side reader\'s, never the journal component\'s');
  assert.equal(card.costMinor, 10000, 'the bill still stands (status posted), counted once');
});
