// @ts-nocheck
// D296 (A24 US-A24.9, lint (b); critic 18.12.2026 F1, F2): NO PERSON TEXT LEAVES THE PAYROLL DOOR under
// `payroll.gl_detail = summary`.
//
// The verb list is DERIVED from the registry (every write verb whose capability names an hr.* or payroll.* right, or
// which a payroll or HR action file defines) and compared with a pinned snapshot, so a verb that joins or drops out
// reds until a critic reviews the snapshot. Expense claims are checked and excluded with their reason. Every driven
// verb runs its conformance scenario with a synthetic canary person in every string input and in the employee master,
// the bank's return of every payment order it made is imported, and afterwards no canary TEXT token (name, AHV number,
// IBAN, free text) may stand in `journal_entry`, `journal_line`, `bank_txn`, `bank_txn_detail`, `bank_txn_fact` or a
// `stored_file` linked to an entry or a bank line. Amounts are never checked: one person's advance is one amount
// (the one-person note, US-A24.10).
//
// SYNTHETIC BY CONSTRUCTION: the canary person is invented (d296-support.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';

import { ACTIONS } from '../../dist/api/registry.js';
import { CAPABILITY_FOR_ACTION } from '../../dist/core/access/actionCapabilities.js';
import { CANARY_TOKENS, EXCLUDED_REASON, derivePayrollWriteVerbs, importPayrollReturns, isExpenseVerb, ledgerAndBankRows, runScenario } from './d296-support.mjs';

/**
 * The pinned snapshot of the derived list at `1b782e800` (critic-reviewed; change it only with a critic). Lohn L1c
 * (US-Q02.9, D282) adds `payroll_claim_settle`: its write-off posts «Lohnforderung abgeschrieben MM/JJJJ» and keeps the
 * reason on the move, so the canary run below must leave no person text; the L1c money critic reviews the addition.
 */
const SNAPSHOT_DRIVEN = [
  'hr_absence_cancel',
  'hr_absence_end',
  'hr_absence_record',
  'hr_employee_archive',
  'hr_employee_upsert',
  // Q04 L5 slice A: writes a person's employments; no journal, bank or file row (its critic reviews the addition).
  'hr_employments_set',
  'payroll_absence_detail_set',
  'payroll_accrual_post',
  'payroll_advance_post',
  'payroll_ahv_declared_set',
  'payroll_bexio_employees_import',
  'payroll_claim_settle',
  'payroll_handoff_export',
  'payroll_insurer_set',
  'payroll_mapping_archive',
  'payroll_mapping_save',
  'payroll_net_pay',
  'payroll_payout_profile_set',
  'payroll_person_pay_set',
  'payroll_profile_set',
  'payroll_run_calculate',
  'payroll_run_correct',
  'payroll_run_create',
  'payroll_run_discard',
  // Lohn L7: a run computed in TILL in the ledger; `lohn-l7-journal.test.mjs` reads the entry for names and typed words.
  'payroll_run_pay',
  'payroll_run_post',
  'payroll_run_release',
  'payroll_run_reverse',
  'payroll_run_review',
  'payroll_settlement_post',
  'payroll_slip_file',
  // Lohn L2 (D282): the shadow-realm set-up verbs; they write only the workspace's shadow file.
  'payroll_statutory_set',
  'payroll_wagetype_retire',
  'payroll_wagetype_set',
  'payroll_year_choices_set',
  'payroll_year_open',
  'payroll_ytd_import',
  'wage_file_upload',
  'wage_journal_post',
  'wage_journal_reverse',
];

/** Checked and excluded: EXCLUDED_REASON (they post `Spesen <title>`, src/core/hr/claims.ts, under spesen.* rights). */
const SNAPSHOT_EXCLUDED = [
  'expense_advance_pay',
  'expense_category_upsert',
  'expense_claim_approve',
  'expense_claim_approve_many',
  'expense_claim_cancel',
  'expense_claim_create',
  'expense_claim_duplicate',
  'expense_claim_reimburse',
  'expense_claim_reject',
  'expense_claim_return',
  'expense_claim_reverse',
  'expense_claim_submit',
  'expense_debt_settle',
  'expense_line_delete',
  'expense_line_split',
  'expense_line_upsert',
];

const DERIVED = derivePayrollWriteVerbs();
const DRIVEN = DERIVED.filter((v) => !isExpenseVerb(v));

test('the derived payroll write verbs match the pinned snapshot (a joining or leaving verb reds until reviewed)', () => {
  assert.deepEqual(DRIVEN, SNAPSHOT_DRIVEN);
  assert.deepEqual(DERIVED.filter(isExpenseVerb), SNAPSHOT_EXCLUDED, `excluded: ${EXCLUDED_REASON}`);
});

test('the verb list is computed from the registry, never typed: a probe verb joins it by capability and by file', () => {
  const probeByRight = { name: 'payroll_probe_by_right', kind: 'write:correctable:books' };
  const probeByFile = { name: 'payroll_probe_by_file', kind: 'write:correctable:books' };
  const probeRead = { name: 'payroll_probe_read', kind: 'read' };
  const definedIn = new Set([...DERIVED, 'payroll_probe_by_file']);
  const got = derivePayrollWriteVerbs({
    actions: [...ACTIONS, probeByRight, probeByFile, probeRead],
    ruleOf: (n) => (n === 'payroll_probe_by_right' || n === 'payroll_probe_read' ? 'hr.payroll' : n === 'payroll_probe_by_file' ? 'post' : CAPABILITY_FOR_ACTION[n]),
    definedIn,
  });
  assert.ok(got.includes('payroll_probe_by_right'), 'a write verb gated on hr.payroll joins the list');
  assert.ok(got.includes('payroll_probe_by_file'), 'a write verb defined in a payroll action file joins the list');
  assert.ok(!got.includes('payroll_probe_read'), 'a read verb does not');
});

/** Every canary token found in the ledger and bank rows, with where it stands. */
function canaryHits(fx) {
  const rows = ledgerAndBankRows(fx);
  const hits = [];
  for (const [table, list] of Object.entries(rows)) {
    for (const row of list) {
      for (const [column, value] of Object.entries(row)) {
        if (typeof value !== 'string') continue;
        for (const t of CANARY_TOKENS) if (value.includes(t)) hits.push(`${table}.${column}: ${t}`);
      }
    }
  }
  return hits;
}

test('positive control: under per_person the canary reaches the ledger and the bank tables (the probe bites)', () => {
  for (const verb of ['wage_journal_post', 'payroll_advance_post']) {
    const { fx, answer } = runScenario(verb, { glDetail: 'per_person', canary: true });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    importPayrollReturns(fx);
    assert.ok(canaryHits(fx).length > 0, `${verb}: the canary must be visible under per_person, or this lint proves nothing`);
  }
});

for (const verb of SNAPSHOT_DRIVEN) {
  test(`summary: ${verb} with the canary person writes no person text into the ledger or the bank tables`, () => {
    const { fx, answer } = runScenario(verb, { glDetail: 'summary', canary: true });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    for (const imported of importPayrollReturns(fx)) assert.equal(imported.ok, true, JSON.stringify(imported));
    assert.deepEqual(canaryHits(fx), []);
  });
}

// Security review 18.12.2026: a returned salary payment (a reversal line with the person's name and IBAN) is claimed
// like the payment itself, never stored with its parties.
for (const verb of ['payroll_net_pay', 'payroll_advance_post']) {
  test(`summary: the bank's return of a ${verb} payment (a reversal line) carries no person text`, () => {
    const { fx, answer } = runScenario(verb, { glDetail: 'summary', canary: true });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    for (const imported of importPayrollReturns(fx, { returned: true })) assert.equal(imported.ok, true, JSON.stringify(imported));
    const reversals = fx.deps.store.db.prepare('SELECT COUNT(*) AS n FROM bank_txn WHERE workspace_id = ? AND reversal_ind = 1').get(fx.workspaceId).n;
    assert.equal(reversals, 1, 'the returned payment is imported as one reversal line');
    assert.deepEqual(canaryHits(fx), []);
  });
}
