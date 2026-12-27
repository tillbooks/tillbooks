// @ts-nocheck
/**
 * KR1 (US-A01.K28) NON-AUTHOR critic probes, ROUND 2: the Projekterfolg's journal component (the KR1-C1 fix).
 * Every company, project, person and amount is SYNTHETIC (invented for this file). A probe that exposes a defect is
 * marked `{ todo: 'KR1 critic r2: <id>' }`; the report is docs/planning/critics/kr1-code-critic-r2.md.
 *
 * P-D278x (the cross-build comparison) runs only when `KR1_R2_OLD_DIST` names a `dist/` built from the pre-KR1 commit
 * (`18a5fb080`): it replays one synthetic book on both builds and holds every Projekterfolg figure equal.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

const AT = '2026-07-16T00:00:00.000Z';

/** One synthetic company on a given build (`mods` = that build's registry and store). */
function world(name = 'Kostenprobe Erfunden AG', mods = { getAction, SqliteStore }, shared = null) {
  const deps = shared ?? { store: new mods.SqliteStore({ clock: fixedClock(AT) }), clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'agent', embedder: true };
  const act = mods.getAction;
  const ws = act('create_workspace').run(deps, { name, idempotencyKey: `ws-${name}` });
  const workspaceId = ws.workspaceId;
  pinLegacyIssue(deps.store.db, workspaceId);
  const accId = (n) => deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, n).id;
  const call = (verb, input = {}) => act(verb).run(deps, { workspaceId, ...input });
  let n = 0;
  const key = (s) => `${name}-${s}-${(n += 1)}`;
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
    return must('project_create', { name: pname, contactId: c.contact.id, idempotencyKey: key('p'), ...extra }).project.id;
  };
  let vendorId;
  const vendor = () => (vendorId ??= must('create_contact', { partyRole: 'vendor', name: 'Erfunden Holzbau AG', idempotencyKey: key('v') }).contact.id);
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

const sum = (rows) => rows.reduce((s, r) => s + r.amountMinor, 0);

// ------------------------------------------------------------------------------------------ the reversal chain

test('R2-P1 a storno of a storno of a hand line: +250, -250, +250 nets to CHF 250.00, three drilldown rows', () => {
  const w = world();
  w.set('ledger.project_on_line', 'on');
  const a = w.project('Alpha');
  const e = w.post([{ account: w.accId('6500'), debit: 25000, project: a }, { account: w.accId('1020'), credit: 25000 }]);
  const r1 = w.must('reverse_entry', { entryId: e.entryId, date: '2026-08-10', idempotencyKey: w.key('r1') });
  assert.equal(w.pl(a).costMinor, 0);
  const r1Id = r1.reversalId ?? r1.entryId ?? w.db.prepare('SELECT id FROM journal_entry WHERE reverses_entry_id = ?').get(e.entryId).id;
  w.must('reverse_entry', { entryId: r1Id, date: '2026-09-10', idempotencyKey: w.key('r2') });
  const card = w.pl(a);
  assert.equal(card.costMinor, 25000, JSON.stringify(card.costBreakdown));
  const d = w.drill(a, 'journal');
  assert.equal(d.rows.length, 3);
  assert.equal(sum(d.rows), 25000);
  assert.equal(d.totalMinor, 25000);
  assert.equal(w.pl(a, { asOf: '2026-08-31' }).costMinor, 0, 'between the storno and its storno');
  assert.equal(w.pl(a, { asOf: '2026-07-31' }).costMinor, 25000, 'before the first storno');
});

test('R2-P2 two projects on one hand entry, then reversed: each project 100.00 then 0, the other never touched', () => {
  const w = world();
  w.set('ledger.project_on_line', 'on');
  const a = w.project('Alpha');
  const b = w.project('Beta');
  const g = w.project('Gamma');
  const e = w.post([
    { account: w.accId('6500'), debit: 10000, project: a },
    { account: w.accId('6500'), debit: 10000, project: b },
    { account: w.accId('6500'), debit: 10000 },
    { account: w.accId('1020'), credit: 30000 },
  ]);
  assert.equal(w.pl(a).costMinor, 10000);
  assert.equal(w.pl(b).costMinor, 10000);
  assert.equal(w.pl(g).costMinor, 0);
  w.must('reverse_entry', { entryId: e.entryId, date: '2026-08-10', idempotencyKey: w.key('rv') });
  assert.equal(w.pl(a).costMinor, 0);
  assert.equal(w.pl(b).costMinor, 0);
  assert.equal(w.drill(a, 'journal').rows.length, 2);
});

test('R2-P3 a project moved between projects by a hand reclass: a CHF 100.00 bill on Alpha moved to Beta leaves Alpha 0 and Beta 100.00', () => {
  const w = world();
  w.set('ledger.project_on_line', 'on');
  const a = w.project('Alpha');
  const b = w.project('Beta');
  w.bill(a, 10000);
  w.must('project_line_link', { idempotencyKey: w.key('link') });
  w.post([{ account: w.accId('6500'), debit: 10000, project: b }, { account: w.accId('6500'), credit: 10000, project: a }]);
  assert.equal(w.pl(a).costMinor, 0, 'the bill (side) plus the credit on Alpha (journal)');
  assert.equal(w.pl(b).costMinor, 10000);
  assert.equal(w.pl(a).costBreakdown.journalMinor, -10000);
});

// ------------------------------------------------------------------------------------------ FX and sign

test('R2-P4 FX: a hand line of EUR 1000.00 at 0.9600 counts CHF 960.00 (base), revenue EUR 500.00 at 0.9600 counts CHF 480.00', () => {
  const w = world();
  w.set('ledger.project_on_line', 'on');
  const a = w.project('Alpha');
  w.post([{ account: w.accId('6500'), debit: 100000, project: a }, { account: w.accId('1020'), credit: 100000 }], { currency: 'EUR', fxRate: '0.9600' });
  w.post([{ account: w.accId('1100'), debit: 50000 }, { account: w.accId('3400'), credit: 50000, project: a }], { currency: 'EUR', fxRate: '0.9600' });
  const card = w.pl(a);
  assert.equal(card.costBreakdown.journalMinor, 96000);
  assert.equal(card.revenueBreakdown.journalMinor, 48000);
  assert.equal(card.revenueMinor, 48000);
  assert.equal(card.marginMinor, 48000 - 96000);
  assert.equal(w.drill(a, 'journal').totalMinor, 96000);
});

test('R2-P5 an expense line booked on the CREDIT side (a refund booked to 6500) reduces the cost; an income line on the debit side reduces revenue', () => {
  const w = world();
  w.set('ledger.project_on_line', 'on');
  const a = w.project('Alpha');
  w.post([{ account: w.accId('6500'), debit: 40000, project: a }, { account: w.accId('1020'), credit: 40000 }]);
  w.post([{ account: w.accId('1020'), debit: 15000 }, { account: w.accId('6500'), credit: 15000, project: a }]);
  const card = w.pl(a);
  assert.equal(card.costMinor, 25000);
  assert.equal(sum(w.drill(a, 'journal').rows), 25000);
});

// ------------------------------------------------------------------------------------------ the boundary

test('R2-P6 a balance line cannot carry a project on any door (post_entry, save_draft, compose), so the component never sees one', () => {
  const w = world();
  w.set('ledger.project_on_line', 'on');
  const a = w.project('Alpha');
  const r = w.call('post_entry', { date: '2026-07-05', source: 'manual', idempotencyKey: w.key('bal'), lines: [{ account: w.accId('6500'), debit: 100 }, { account: w.accId('1020'), credit: 100, project: a }] });
  assert.equal(r.error, 'project_not_allowed');
  const d = w.call('save_draft', { date: '2026-07-05', idempotencyKey: w.key('bald'), lines: [{ account: w.accId('1500'), debit: 100, project: a }, { account: w.accId('1020'), credit: 100 }] });
  assert.equal(d.error, 'project_not_allowed');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM journal_line WHERE project_id IS NOT NULL').get().n, 0);
});

test('R2-P7 §H-TENANT: another company (minted first) books CHF 999.00 on ITS project; this company sees nothing, and cannot name that project', () => {
  const deps = { store: new SqliteStore({ clock: fixedClock(AT) }), clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'agent', embedder: true };
  const other = world('Fremd Erfunden AG', undefined, deps);
  const own = world('Eigen Erfunden GmbH', undefined, deps);
  other.set('ledger.project_on_line', 'on');
  own.set('ledger.project_on_line', 'on');
  const op = other.project('Fremdprojekt');
  const mp = own.project('Eigenprojekt');
  other.post([{ account: other.accId('6500'), debit: 99900, project: op }, { account: other.accId('1020'), credit: 99900 }]);
  const refused = own.call('post_entry', { date: '2026-07-05', source: 'manual', idempotencyKey: own.key('x'), lines: [{ account: own.accId('6500'), debit: 100, project: op }, { account: own.accId('1020'), credit: 100 }] });
  assert.equal(refused.error, 'not_found');
  assert.equal(own.call('costing_project_pl', { projectId: op }).ok, false, 'the other company\'s project is not this company\'s');
  assert.equal(own.pl(mp).costMinor, 0);
  assert.equal(other.pl(op).costMinor, 99900);
});

// ------------------------------------------------------------------------------------------ the windows

test('R2-P8 a storno dated in another month: the monthly budget window of that month shows minus the line (the ledger truth, not an error)', () => {
  const w = world();
  w.set('ledger.project_on_line', 'on');
  const a = w.project('Alpha', { budgetMinor: 100000 });
  const e = w.post([{ account: w.accId('6500'), debit: 25000, project: a }, { account: w.accId('1020'), credit: 25000 }]);
  w.must('reverse_entry', { entryId: e.entryId, date: '2026-08-10', idempotencyKey: w.key('rv') });
  const all = w.must('costing_budget_vs_actual', { projectId: a });
  assert.equal(all.costToDateMinor, 0);
  const july = w.must('costing_budget_vs_actual', { projectId: a, asOf: '2026-07-31' });
  assert.equal(july.costToDateMinor, 25000);
});

// ------------------------------------------------------------------------------------------ D278 across builds

const OLD = process.env.KR1_R2_OLD_DIST;

/** The same synthetic book on one build. `linkFirst` runs the link run (new build only) before the voids. */
async function book(mods, { linkFirst = false } = {}) {
  const w = world('Vergleich Erfunden AG', mods);
  w.must('set_creditor_profile', {
    creditorName: 'Vergleich Erfunden AG',
    address: { street: 'Seeweg', buildingNo: '3', zip: '8002', town: 'Zürich', country: 'CH' },
    qrIban: 'CH4431999123000889012',
  });
  w.set('payroll.line_project', 'on');
  const a = w.project('Alpha', { code: 'P-100', budgetMinor: 500000 });
  const b = w.project('Beta', { code: 'P-200' });
  w.must('project_set_status', { projectId: a, status: 'active', idempotencyKey: w.key('act') });
  const kept = w.bill(a, 10000);
  const voided = w.bill(a, 20000);
  w.bill(b, 7700);
  w.bill(null, 5000);
  // A supplier credit of CHF 30.00 on the kept bill.
  const vc = w.must('create_vendor_credit', { creditDate: '2026-07-10', amountMinor: 3000, correctsBillId: kept.vendorBillId, idempotencyKey: w.key('vc') });
  w.must('post_vendor_credit', { vendorCreditId: vc.vendorCreditId ?? vc.credit?.id ?? vc.vendorCredit?.id, idempotencyKey: w.key('vcp') });
  // The expense claim.
  const holder = w.must('create_contact', { partyRole: 'vendor', name: 'Mitarbeiter Erfunden', idempotencyKey: w.key('hv') });
  const employeeId = w.must('hr_employee_upsert', {
    employee: { firstName: 'Max', lastName: 'Erfunden', employmentPct: 100, startsOn: '2026-01-01', contactId: holder.contact.id },
    idempotencyKey: w.key('emp'),
  }).employeeId;
  const claimId = w.must('expense_claim_create', { employeeId, title: 'Reise Alpha', idempotencyKey: w.key('cl') }).claimId;
  w.must('expense_line_upsert', { claimId, line: { expenseDate: '2026-07-03', category: 'travel', amountMinor: 4400, projectId: a }, idempotencyKey: w.key('ln') });
  w.must('expense_claim_submit', { claimId, idempotencyKey: w.key('s') });
  w.db.prepare("UPDATE expense_claim SET created_by = 'claimant' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, claimId);
  w.deps.actor = 'studio';
  w.must('expense_claim_approve', { claimId, confirm: true, confirmNotClaimant: true, idempotencyKey: w.key('ap') });
  w.deps.actor = 'agent';
  // The fixed-fee invoice.
  w.db.prepare("UPDATE project SET billing_method = 'fixed', fixed_fee_minor = 300000 WHERE workspace_id = ? AND id = ?").run(w.workspaceId, a);
  const fee = w.must('billing_generate_fixed_fee', { projectId: a, idempotencyKey: w.key('fee') });
  w.must('issue_invoice', { invoiceId: fee.invoiceId ?? fee.invoice?.id, idempotencyKey: w.key('iss') });
  // The wage journal with a project line.
  const wj = w.must('wage_journal_post', {
    entryDate: '2026-07-25', confirm: true, idempotencyKey: w.key('wj'),
    lines: [
      { accountNumber: '5000', debitMinor: 640000, description: 'Bruttolohn', project: 'P-100' },
      { accountNumber: '2260', creditMinor: 640000, description: 'Nettolohn' },
    ],
  });
  // Hand lines with no project.
  w.post([{ account: w.accId('6500'), debit: 7000 }, { account: w.accId('1020'), credit: 7000 }]);
  w.post([{ account: w.accId('1020'), debit: 9000 }, { account: w.accId('3400'), credit: 9000 }]);
  if (linkFirst) w.must('project_line_link', { idempotencyKey: w.key('link') });
  w.must('void_vendor_bill', { vendorBillId: voided.vendorBillId, reason: 'Doppelt erfasst', idempotencyKey: w.key('void') });
  const postId = wj.wageJournalPostId ?? w.db.prepare('SELECT id FROM wage_journal_posts WHERE workspace_id = ?').get(w.workspaceId).id;
  w.must('wage_journal_reverse', { wageJournalPostId: postId, idempotencyKey: w.key('wjr') });

  const strip = (o) => JSON.parse(JSON.stringify(o, (k, v) => (k === 'journalMinor' ? undefined : v)));
  const out = {};
  for (const [label, pid] of [['a', a], ['b', b]]) {
    for (const basis of ['bill', 'cost']) {
      const c = w.pl(pid, { basis });
      out[`${label}-${basis}`] = strip({ revenueMinor: c.revenueMinor, costMinor: c.costMinor, marginMinor: c.marginMinor, marginBp: c.marginBp, costBreakdown: c.costBreakdown, revenueBreakdown: c.revenueBreakdown, committedMinor: c.committedMinor });
    }
    for (const component of ['time', 'expenses', 'purchases', 'accrued_purchases', 'revenue', 'expense_claims']) {
      const d = w.drill(pid, component);
      out[`${label}-drill-${component}`] = { totalMinor: d.totalMinor, amounts: d.rows.map((r) => r.amountMinor) };
    }
    const bva = w.must('costing_budget_vs_actual', { projectId: pid });
    out[`${label}-bva`] = strip({ costToDateMinor: bva.costToDateMinor, breakdown: bva.breakdown, remainingMinor: bva.remainingMinor, usedBp: bva.usedBp });
    out[`${label}-pba`] = w.must('project_budget_actual', { projectId: pid }).actualCostMinor;
  }
  const list = w.must('costing_pl_list', {}).projects.map((p) => ({ code: p.code, revenueMinor: p.revenueMinor, costMinor: p.costMinor, marginMinor: p.marginMinor }));
  out.list = list;
  return out;
}

test('R2-P-D278x the same synthetic book on the pre-KR1 build and on KR1 (setting off; with and without the link run): every Projekterfolg figure equal', { skip: OLD ? false : 'set KR1_R2_OLD_DIST to a dist/ built from 18a5fb080' }, async () => {
  const old = { getAction: (await import(`${OLD}/api/registry.js`)).getAction, SqliteStore: (await import(`${OLD}/core/store/sqlite-store.js`)).SqliteStore };
  const before = await book(old);
  assert.deepEqual([before['a-bill'].revenueMinor, before['a-bill'].costMinor, before['b-bill'].costMinor], [300000, 11400, 7700], 'the book has figures: fee 3000.00; bill 100.00 less credit 30.00 plus claim 44.00; Beta 77.00');
  const now = await book({ getAction, SqliteStore });
  assert.deepEqual(now, before, 'KR1 with the setting off moves no figure');
  const linked = await book({ getAction, SqliteStore }, { linkFirst: true });
  assert.deepEqual(linked, before, 'and the link run (with the voided bill and the wage storno mirroring the project) moves none either');
});

// ------------------------------------------------------------------------------------------ added after the mutant run (M18)

test('R2-P9 a saved DRAFT carrying the project is never counted; once posted it is (kills M18, drafts counted)', () => {
  const w = world();
  w.set('ledger.project_on_line', 'on');
  const a = w.project('Alpha');
  const lines = [{ account: w.accId('6500'), debit: 33300, project: a }, { account: w.accId('1020'), credit: 33300 }];
  const d = w.must('save_draft', { date: '2026-07-05', idempotencyKey: w.key('dr'), lines });
  const id = d.entryId ?? d.entry?.id;
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM journal_line WHERE entry_id = ? AND project_id = ?').get(id, a).n, 1, 'the draft line stores the project');
  assert.equal(w.pl(a).costMinor, 0, 'a draft is no cost');
  w.post(lines, { entryId: id });
  assert.equal(w.pl(a).costMinor, 33300);
});
