// @ts-nocheck
// D296 (A24 US-A24.9, US-A24.11, US-A24.21): `payroll.gl_detail`. Default `per_person` (today); `summary` posts one
// line per account (and cost centre) with a fixed marker, the advance as «Lohnvorschuss», and claims payroll's
// payments (net pay, advance, and their returns) as one bank line each, before any bank row is written. A reversal
// of a summary entry stays a summary.
//
// SYNTHETIC BY CONSTRUCTION: every person, IBAN and amount is invented (the IBANs are payout-support.mjs's mod-97
// constructions on an invented account).

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { settingDef } from '../../dist/core/settings/index.js';
import { SIZE_PROFILE_VALUES } from '../../dist/core/access/sizeProfiles.js';
import { PROFILE_SETTINGS } from '../../dist/core/customization/package/profiles.js';
import { summaryLines } from '../../dist/core/payroll/glDetail.js';
import { fixture } from '../api/conformance-contract.mjs';
import { IBAN_A, IBAN_B } from './payout-support.mjs';
import { importPayrollReturns } from './d296-support.mjs';

const person = (fx, name, input) => getAction(name).run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...input });
const must = (r, what) => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
};

function world(glDetail) {
  const fx = fixture();
  if (glDetail !== undefined) must(person(fx, 'settings_set', { key: 'payroll.gl_detail', value: glDetail, idempotencyKey: `gl-${glDetail}` }), 'gl_detail');
  return fx;
}

const rowsOf = (fx, sql, ...args) => fx.deps.store.db.prepare(sql).all(fx.workspaceId, ...args);
const entry = (fx, id) => fx.deps.store.db.prepare('SELECT * FROM journal_entry WHERE workspace_id = ? AND id = ?').get(fx.workspaceId, id);
const linesOf = (fx, id) =>
  fx.deps.store.db
    .prepare('SELECT a.number, l.debit_minor, l.credit_minor, l.cost_center_id FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY l.rowid')
    .all(id);

/** A provider file of seven persons on 5000 and 2260, each line naming its person. */
const SEVEN = [
  ...['Ilka Sonnberg', 'Remo Fahrni', 'Tamara Wyssbrod', 'Luc Hostettler', 'Nora Bieri', 'Jon Ammeter', 'Sina Kälin'].flatMap((name, i) => [
    { accountNumber: '5000', debitMinor: 500000 + i * 1000, description: `Bruttolohn ${name}` },
    { accountNumber: '2260', creditMinor: 500000 + i * 1000, description: `Nettolohn ${name}` },
  ]),
];
const SEVEN_TOTAL = SEVEN.reduce((s, l) => s + (l.debitMinor ?? 0), 0);

test('the setting: per_person by default, human-only, owned by hr.payroll, summary from the Team profiles', () => {
  const def = settingDef('payroll.gl_detail');
  assert.equal(def?.default, 'per_person');
  assert.deepEqual(def?.schema, { type: 'enum', values: ['per_person', 'summary'] });
  assert.equal(def?.humanOnly, true);
  assert.equal(def?.owningCapability, 'hr.payroll');
  assert.deepEqual(SIZE_PROFILE_VALUES['payroll.gl_detail'], { team: 'summary', gruppe: 'summary', grossbetrieb: 'summary' });
  assert.deepEqual(PROFILE_SETTINGS['payroll.gl_detail'], { einzelperson: 'per_person', team: 'summary', gruppe: 'summary', grossbetrieb: 'summary' });
});

test('summary lines net per account and cost centre, drop a zero pair, and keep the balance', () => {
  const l = (accountId, debitMinor, creditMinor, costCenterId = null) => ({ accountId, accountNumber: accountId, debitMinor, creditMinor, costCenterId, costCenter: costCenterId });
  const out = summaryLines([l('5000', 100, 0, 'cc1'), l('5000', 50, 0, 'cc2'), l('5000', 25, 0, 'cc1'), l('1091', 10, 0), l('1091', 0, 10), l('2260', 0, 175)]);
  assert.deepEqual(out.map((o) => [o.accountId, o.costCenterId, o.debitMinor, o.creditMinor]), [
    ['5000', 'cc1', 125, 0],
    ['5000', 'cc2', 50, 0],
    ['2260', null, 0, 175],
  ]);
});

test('summary: a seven-person wage file posts ONE line per account with the marker, no caller text, no ref', () => {
  const fx = world('summary');
  const r = must(
    getAction('wage_journal_post').run(fx.deps, { workspaceId: fx.workspaceId, entryDate: '2026-07-25', lines: SEVEN, description: 'Lohn Juli für Ilka Sonnberg und andere', ref: 'Ilka-07', confirm: true, idempotencyKey: 'sum-1' }),
    'wage_journal_post',
  );
  const e = entry(fx, r.entryId);
  assert.equal(e.description, 'Lohn 07/2026');
  assert.equal(e.ref, null);
  assert.deepEqual(linesOf(fx, r.entryId).map((l) => [l.number, l.debit_minor, l.credit_minor]), [
    ['5000', SEVEN_TOTAL, 0],
    ['2260', 0, SEVEN_TOTAL],
  ]);
  // The caller's own text stays on the payroll record.
  const detail = rowsOf(fx, 'SELECT entry_description FROM wage_journal_post_detail WHERE workspace_id = ?');
  assert.equal(detail.length, 1);
  assert.match(detail[0].entry_description, /Ilka Sonnberg/);
  assert.match(detail[0].entry_description, /\[Ilka-07\]/);
});

test('per_person (default): the same file posts the provider lines one to one with the caller text (today)', () => {
  const fx = world();
  const r = must(getAction('wage_journal_post').run(fx.deps, { workspaceId: fx.workspaceId, entryDate: '2026-07-25', lines: SEVEN, description: 'Lohn Juli', confirm: true, idempotencyKey: 'pp-1' }), 'wage_journal_post');
  assert.equal(linesOf(fx, r.entryId).length, 14);
  assert.equal(entry(fx, r.entryId).description, 'Lohn Juli');
});

test('summary: the reversal of a summary entry stays a summary, also after switching back to per_person', () => {
  const fx = world('summary');
  const r = must(getAction('wage_journal_post').run(fx.deps, { workspaceId: fx.workspaceId, entryDate: '2026-07-25', lines: SEVEN, confirm: true, idempotencyKey: 'rv-1' }), 'post');
  must(person(fx, 'settings_set', { key: 'payroll.gl_detail', value: 'per_person', idempotencyKey: 'gl-back' }), 'back');
  const rev = must(getAction('wage_journal_reverse').run(fx.deps, { workspaceId: fx.workspaceId, wageJournalPostId: r.wageJournalPostId, reason: 'falsch für Remo Fahrni', idempotencyKey: 'rv-r' }), 'reverse');
  const m = entry(fx, rev.reversalEntryId);
  assert.match(m.description, /^Storno Lohn \d{2}\/\d{4}$/);
  assert.deepEqual(linesOf(fx, rev.reversalEntryId).map((l) => [l.number, l.debit_minor, l.credit_minor]), [
    ['5000', 0, SEVEN_TOTAL],
    ['2260', SEVEN_TOTAL, 0],
  ]);
});

test('summary: a settlement posts its own marker, never the caller description or a free-text period', () => {
  const fx = world('summary');
  const post = (period, key) =>
    getAction('payroll_settlement_post').run(fx.deps, {
      workspaceId: fx.workspaceId, kind: 'insurer_bill', insurer: 'ak', entryDate: '2026-07-05', period, description: 'AK für Remo Fahrni',
      contributionsMinor: 120000, allowancesMinor: 43000, adminCostMinor: 2500, payableMinor: 79500, confirm: true, idempotencyKey: key,
    });
  // SR-C (US-A24.87): a free-text period is refused under summary before anything is written.
  const refused = post('Remo Fahrni', 'st-0');
  assert.equal(refused.error, 'invalid_input');
  assert.equal(refused.field, 'period');
  const r = must(post('2026-06', 'st-1'), 'settlement');
  assert.doesNotMatch(entry(fx, r.entryId).description, /Remo|Fahrni/);
  assert.match(entry(fx, r.entryId).description, / 2026-06$/);
});

/** Two employees with salary IBANs, the net-pay switch and a debit account; answers their ids and the bank account. */
function payWorld(glDetail, { advances = false } = {}) {
  const fx = world(glDetail);
  const emp = (first, last, iban, key) => {
    const id = must(fx.call('hr_employee_upsert', { employee: { firstName: first, lastName: last, employmentPct: 100, startsOn: '2026-01-01' }, idempotencyKey: `${key}-e` }), 'employee').employeeId;
    must(fx.call('payroll_payout_profile_set', { employeeId: id, iban, idempotencyKey: `${key}-p` }), 'payout profile');
    return id;
  };
  const a = emp('Ilka', 'Sonnberg', IBAN_A, 'a');
  const b = emp('Remo', 'Fahrni', IBAN_B, 'b');
  must(person(fx, 'settings_set', { key: 'payroll.pay_net', value: 'on', idempotencyKey: 'pay-on' }), 'pay_net');
  if (advances) {
    must(fx.call('create_account', { number: '1140', name: 'Vorschüsse und Darlehen', type: 'asset', idempotencyKey: 'acc-1140' }), '1140');
    must(person(fx, 'settings_set', { key: 'payroll.advances', value: 'on', idempotencyKey: 'adv-on' }), 'advances');
  }
  const bankAccountId = must(fx.call('create_bank_account', { name: 'Lohnkonto', iban: 'CH93 0076 2011 6238 5295 7', currency: 'CHF', ledgerAccountId: fx.accId('1020'), idempotencyKey: 'bank' }), 'bank').bankAccountId;
  return { fx, a, b, bankAccountId };
}

const bankRows = (fx) => ({
  txn: rowsOf(fx, 'SELECT id, amount_minor, payer_name, reference_value, reversal_ind FROM bank_txn WHERE workspace_id = ? ORDER BY rowid'),
  detail: rowsOf(fx, 'SELECT counterparty_name, counterparty_iban, remittance_text, end_to_end_id FROM bank_txn_detail WHERE workspace_id = ? ORDER BY rowid'),
  facts: rowsOf(fx, 'SELECT * FROM bank_txn_fact WHERE workspace_id = ?'),
});

test('summary: a two-person net-pay batch and its returned salary come back as one line each, no name, no IBAN', () => {
  const { fx, a, b, bankAccountId } = payWorld('summary');
  must(
    getAction('payroll_net_pay').run(fx.deps, { workspaceId: fx.workspaceId, runMonth: '2026-06', bankAccountId, lines: [{ employeeId: a, netMinor: 400000, iban: IBAN_A }, { employeeId: b, netMinor: 300000, iban: IBAN_B }], controlTotalMinor: 700000, confirm: true, idempotencyKey: 'np' }),
    'net pay',
  );
  for (const r of importPayrollReturns(fx, { returned: true })) must(r, 'import');
  const { txn, detail, facts } = bankRows(fx);
  assert.deepEqual(txn.map((t) => [t.amount_minor, t.reversal_ind]), [[700000, 0], [400000, 1]]);
  assert.deepEqual(detail.map((d) => [d.counterparty_name, d.counterparty_iban, d.end_to_end_id, d.remittance_text]), [
    [null, null, null, 'Nettolöhne 06/2026'],
    [null, null, null, 'Rückbuchung Nettolöhne 06/2026'],
  ]);
  assert.deepEqual(facts, []);
  assert.ok(txn.every((t) => t.payer_name === null && t.reference_value === null));
});

test('per_person (default): the same batch fans out per person (D81, today)', () => {
  const { fx, a, b, bankAccountId } = payWorld();
  must(
    getAction('payroll_net_pay').run(fx.deps, { workspaceId: fx.workspaceId, runMonth: '2026-06', bankAccountId, lines: [{ employeeId: a, netMinor: 400000, iban: IBAN_A }, { employeeId: b, netMinor: 300000, iban: IBAN_B }], controlTotalMinor: 700000, confirm: true, idempotencyKey: 'np' }),
    'net pay',
  );
  for (const r of importPayrollReturns(fx)) must(r, 'import');
  const { txn, detail } = bankRows(fx);
  assert.equal(txn.length, 2);
  assert.deepEqual(detail.map((d) => d.counterparty_name).sort(), ['Ilka Sonnberg', 'Remo Fahrni']);
});

test('summary: an advance posts «Lohnvorschuss» and its bank return is claimed by its end-to-end id', () => {
  const { fx, a, bankAccountId } = payWorld('summary', { advances: true });
  const r = must(getAction('payroll_advance_post').run(fx.deps, { workspaceId: fx.workspaceId, employeeId: a, amountMinor: 100000, date: '2026-06-10', bankAccountId, confirm: true, idempotencyKey: 'adv' }), 'advance');
  assert.equal(entry(fx, r.entryId).description, 'Lohnvorschuss');
  for (const i of importPayrollReturns(fx)) must(i, 'import');
  const { txn, detail } = bankRows(fx);
  assert.deepEqual(txn.map((t) => t.amount_minor), [100000]);
  assert.deepEqual(detail.map((d) => [d.counterparty_name, d.counterparty_iban, d.end_to_end_id, d.remittance_text]), [[null, null, null, 'Lohnvorschuss']]);
});

test('per_person (default): the advance still names its person (today)', () => {
  const { fx, a, bankAccountId } = payWorld(undefined, { advances: true });
  const r = must(getAction('payroll_advance_post').run(fx.deps, { workspaceId: fx.workspaceId, employeeId: a, amountMinor: 100000, date: '2026-06-10', bankAccountId, confirm: true, idempotencyKey: 'adv' }), 'advance');
  assert.equal(entry(fx, r.entryId).description, 'Lohnvorschuss Ilka Sonnberg');
});
