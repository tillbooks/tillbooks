/**
 * G09 `payroll_master` (owner 02.12.2026): employees and Lohnstammdaten from any CSV, through E02 / Q04 / Q02.
 * No money moves. EVERY figure, name, AHV number and IBAN below is synthetic: the names are invented, the AHV
 * numbers are invented bodies with a computed EAN-13 check digit, and the IBANs are the published samples of
 * the IBAN registry and SIX (CH, LI, DE, the SIX QR-IBAN sample). No real export, no real person.
 *
 * What these tests hold true (the points a non-author critic should attack):
 *   - A24 first: without `hr.read` nothing is previewed, trial-loaded or committed, and no employee id
 *     leaks (the existence oracle); without `hr.manage` nothing is committed.
 *   - The preview sample is built from capabilities, column by column: unrecognised columns are masked,
 *     the AHV number and Q04-sensitive fields without `hr.sensitive`, the IBAN without `hr.payroll`.
 *   - The AHV check digit and the IBAN (mod 97, no QR-IBAN, CH/LI unless the setting says any) are
 *     validated BEFORE any write; one bad row refuses the file (default) or is skipped (setting).
 *   - Idempotent on rows (a second plan over the same file creates nobody) and §H-TENANT.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { previewStep, commitStep, trialLoadStep, checkStepVerb } from '../../dist/core/migration/index.js';
import { getFileContent, fileContentRefusal, storedFileRow, PAYROLL_SOURCE_WALK } from '../../dist/core/files/files.js';
import { validateIban } from '../../dist/core/banking/bankAccounts.js';
import { getPayrollProfile } from '../../dist/core/payroll/profile.js';
import { err, ok } from '../../dist/core/result.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const call = (deps, name, input) => getAction(name).run(deps, input);
const must = (res, what) => {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
};

/** An invented AHV body (nine digits after 756) with its EAN-13 check digit computed. */
function ahv(body) {
  const d = `756${body}`;
  let sum = 0;
  for (let i = 0; i < 12; i += 1) sum += Number(d[i]) * (i % 2 === 0 ? 1 : 3);
  const check = (10 - (sum % 10)) % 10;
  return `${d.slice(0, 3)}.${d.slice(3, 7)}.${d.slice(7, 11)}.${d.slice(11)}${check}`;
}
/** The same number with its last digit changed: a typo the check digit must catch. */
const typo = (a) => `${a.slice(0, -1)}${(Number(a.slice(-1)) + 1) % 10}`;

const AHV_A = ahv('901234567');
const AHV_B = ahv('902468024');
const IBAN_CH = 'CH9300762011623852957'; // SIX published sample
const IBAN_LI = 'LI21088100002324013AA'; // IBAN registry published sample
const IBAN_DE = 'DE89370400440532013000'; // IBAN registry published sample
const IBAN_QR = 'CH4431999123000889012'; // SIX published QR-IBAN sample

const HEADER = 'Vorname,Nachname,Eintritt,Pensum,AHV-Nr,Geburtsdatum,Geschlecht,Zivilstand,Wohnkanton,IBAN,Personalnummer,Notiz';
const rowA = (over = {}) => {
  const r = { first: 'Lina', last: 'Beispiel', start: '01.03.2024', pct: '80', ahv: AHV_A, birth: '14.05.1990', sex: 'w', civil: 'ledig', canton: 'zh', iban: IBAN_CH, pn: '101', note: 'intern', ...over };
  return [r.first, r.last, r.start, r.pct, r.ahv, r.birth, r.sex, r.civil, r.canton, r.iban, r.pn, r.note].join(',');
};
const rowB = (over = {}) => {
  const r = { first: 'Noah', last: 'Muster', start: '2025-08-01', pct: '100%', ahv: AHV_B, birth: '1985-11-30', sex: 'm', civil: 'verheiratet', canton: 'BE', iban: IBAN_LI, pn: '102', note: 'x', ...over };
  return [r.first, r.last, r.start, r.pct, r.ahv, r.birth, r.sex, r.civil, r.canton, r.iban, r.pn, r.note].join(',');
};
const csvOf = (...rows) => `${HEADER}\n${rows.join('\n')}\n`;

function ws(seed) {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, 'Lohn Test GmbH', `${seed}-ws`);
  return { deps, wid: workspaceId };
}

function seedStep(deps, wid, seed, csv) {
  const up = must(
    call(deps, 'files_upload', { workspaceId: wid, title: `Personal ${seed}`, filename: `${seed}.csv`, mime: 'text/csv', contentBase64: Buffer.from(csv).toString('base64'), idempotencyKey: `${seed}-up` }),
    'files_upload',
  );
  const planId = must(call(deps, 'migration_create_plan', { workspaceId: wid, sourceSystem: 'csv', cutoverDate: '2026-01-01', localePack: 'ch', idempotencyKey: `${seed}-plan` }), 'plan').planId;
  const discovered = must(call(deps, 'migration_discover_source', { workspaceId: wid, fileIds: [up.file.id], planId }), 'discover');
  const scope = must(call(deps, 'migration_set_scope', { workspaceId: wid, planId, classes: [{ dataClass: 'payroll_master', include: true }], idempotencyKey: `${seed}-scope` }), 'scope');
  return { planId, stepId: scope.steps[0].stepId, discovered };
}

const trial = (deps, wid, s, key) => must(call(deps, 'migration_trial_load_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, idempotencyKey: key }), 'trial');
const count = (deps, wid, table) => deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(wid).n;

/** A context whose A24 port denies exactly the named capabilities. */
function ctxWithout(deps, wid, denied) {
  const set = new Set(denied);
  return makeContext(deps.store, {
    workspaceId: wid,
    actor: 'agent',
    clock: deps.clock,
    ids: deps.ids,
    capabilities: { assert: (c) => (set.has(c) ? err('permission_denied', { capability: c }) : ok({})) },
    ...ledgerPorts({ store: deps.store, workspaceId: wid, ids: deps.ids }),
  });
}

test('payroll_master: the fixtures are what they claim (valid AHV and IBAN samples, a QR-IBAN, a typo)', () => {
  assert.notEqual(typo(AHV_A), AHV_A);
  for (const iban of [IBAN_CH, IBAN_LI, IBAN_DE]) assert.equal(validateIban(iban).ok, true, iban);
  assert.equal(validateIban(IBAN_QR).isQrIban, true);
});

test('payroll_master: a header with an AHV column is narrowed to the class; commit writes E02, Q04 and Q02 and posts nothing', () => {
  const { deps, wid } = ws('pm1');
  const s = seedStep(deps, wid, 'pm1', csvOf(rowA(), rowB()));
  assert.ok(JSON.stringify(s.discovered).includes('payroll_master'), 'discovery must tag the file payroll_master');
  const journal = count(deps, wid, 'journal_entry');

  const preview = must(call(deps, 'migration_preview_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId }), 'preview');
  assert.equal(preview.willCreate, 2, JSON.stringify(preview.errors));
  assert.deepEqual(preview.errors, []);
  trial(deps, wid, s, 'pm1-trial');
  const committed = must(call(deps, 'migration_commit_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, idempotencyKey: 'pm1-commit' }), 'commit');
  assert.equal(committed.created.length, 2);
  assert.equal(count(deps, wid, 'employee'), 2);
  assert.equal(count(deps, wid, 'journal_entry'), journal, 'master data posts nothing');

  const lina = deps.store.db.prepare('SELECT id, ahv_nr, starts_on, employment_pct FROM employee WHERE workspace_id = ? AND first_name = ?').get(wid, 'Lina');
  assert.equal(lina.ahv_nr, AHV_A, 'the AHV number is stored in the dotted form');
  assert.equal(lina.starts_on, '2024-03-01', 'dd.mm.yyyy is read as ISO');
  assert.equal(lina.employment_pct, 80);
  const profile = JSON.parse(deps.store.db.prepare('SELECT data FROM payroll_profile WHERE workspace_id = ? AND employee_id = ?').get(wid, lina.id).data);
  assert.deepEqual(
    [profile.birthDate, profile.sex, profile.civilStatus, profile.residenceCanton, profile.personnelNumber],
    ['1990-05-14', 'f', 'ledig', 'ZH', '101'],
  );
  const payout = deps.store.db.prepare('SELECT * FROM payroll_payout_profiles WHERE workspace_id = ? AND employee_id = ?').get(wid, lina.id);
  assert.ok(JSON.stringify(payout).includes(IBAN_CH), 'the salary IBAN lands in the Q02 payout profile');

  // The step's own row trail carries ids, never the values.
  const trail = JSON.stringify(deps.store.db.prepare('SELECT * FROM migration_step_row WHERE workspace_id = ?').all(wid));
  for (const secret of [AHV_A, AHV_B, IBAN_CH, IBAN_LI]) assert.ok(!trail.includes(secret), `the row trail leaked ${secret}`);
});

test('payroll_master (D268): the holiday carry-over comes over into the Q04 profile and the holiday balance of the switch year starts from it', () => {
  const { deps, wid } = ws('pm1c');
  const csv = `${HEADER},Ferienübertrag\n${rowA()},"7,5"\n${rowB()},-2\n`;
  const s = seedStep(deps, wid, 'pm1c', csv);
  const journal = count(deps, wid, 'journal_entry');
  trial(deps, wid, s, 'pm1c-trial');
  must(call(deps, 'migration_commit_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, idempotencyKey: 'pm1c-commit' }), 'commit');
  assert.equal(count(deps, wid, 'journal_entry'), journal, 'master data posts nothing');
  const carry = (first) => {
    const e = deps.store.db.prepare('SELECT id FROM employee WHERE workspace_id = ? AND first_name = ?').get(wid, first);
    return JSON.parse(deps.store.db.prepare('SELECT data FROM payroll_profile WHERE workspace_id = ? AND employee_id = ?').get(wid, e.id).data).holidayCarryoverDays;
  };
  assert.deepEqual([carry('Lina'), carry('Noah')], [7.5, -2], 'half days and days taken in advance are both carried');
  const balance = must(call(deps, 'holiday_balance', { workspaceId: wid, year: 2026 }), 'holiday_balance');
  const lina = JSON.stringify(balance).includes('"carryoverDays":7.5');
  assert.ok(lina, `the balance must start from the carry-over: ${JSON.stringify(balance)}`);

  // A value Q04 does not take (quarter days) refuses the file before any write.
  const bad = ws('pm1d');
  const sBad = seedStep(bad.deps, bad.wid, 'pm1d', `${HEADER},Ferienübertrag\n${rowA()},"3,25"\n`);
  const p = must(call(bad.deps, 'migration_preview_step', { workspaceId: bad.wid, planId: sBad.planId, stepId: sBad.stepId }), 'preview');
  assert.equal(p.errors.length, 1, JSON.stringify(p));
  assert.ok(p.errors[0].includes('holidayCarryoverDays'), JSON.stringify(p.errors));
  assert.equal(count(bad.deps, bad.wid, 'employee'), 0);

  // Only a plain decimal is a number of days: a hex or exponent spelling is unreadable, never 16 or 10.
  for (const [seed, text] of [['pm1e', '0x10'], ['pm1f', '1e1']]) {
    const odd = ws(seed);
    const sOdd = seedStep(odd.deps, odd.wid, seed, `${HEADER},Ferienübertrag\n${rowA()},${text}\n`);
    const po = must(call(odd.deps, 'migration_preview_step', { workspaceId: odd.wid, planId: sOdd.planId, stepId: sOdd.stepId }), 'preview');
    assert.ok(po.errors.length === 1 && po.errors[0].includes('holidayCarryoverDays'), `${text}: ${JSON.stringify(po.errors)}`);
  }
});

test('payroll_master: re-import over a second plan creates nobody (idempotent on rows), and §H-TENANT keeps another workspace apart', () => {
  const { deps, wid } = ws('pm2');
  const csv = csvOf(rowA(), rowB());
  const s1 = seedStep(deps, wid, 'pm2a', csv);
  trial(deps, wid, s1, 'pm2a-trial');
  must(call(deps, 'migration_commit_step', { workspaceId: wid, planId: s1.planId, stepId: s1.stepId, idempotencyKey: 'pm2a-commit' }), 'commit');
  must(call(deps, 'migration_commit_step', { workspaceId: wid, planId: s1.planId, stepId: s1.stepId, idempotencyKey: 'pm2a-commit' }), 'replay');
  assert.equal(count(deps, wid, 'employee'), 2);

  const s2 = seedStep(deps, wid, 'pm2b', csv);
  const preview = must(call(deps, 'migration_preview_step', { workspaceId: wid, planId: s2.planId, stepId: s2.stepId }), 'preview');
  assert.deepEqual([preview.willCreate, preview.willSkip], [0, 2]);
  trial(deps, wid, s2, 'pm2b-trial');
  const again = must(call(deps, 'migration_commit_step', { workspaceId: wid, planId: s2.planId, stepId: s2.stepId, idempotencyKey: 'pm2b-commit' }), 'recommit');
  assert.deepEqual([again.created.length, again.skipped.length], [0, 2]);
  assert.equal(count(deps, wid, 'employee'), 2, 'a re-import duplicated employees');

  // Another workspace of the same store: the same AHV numbers match nothing there and nothing here moves.
  const other = mintWorkspace(deps, 'Andere AG', 'pm2-other').workspaceId;
  const s3 = seedStep(deps, other, 'pm2c', csv);
  const p3 = must(call(deps, 'migration_preview_step', { workspaceId: other, planId: s3.planId, stepId: s3.stepId }), 'preview other');
  assert.deepEqual([p3.willCreate, p3.willSkip], [2, 0], 'another workspace must not see these employees');
  trial(deps, other, s3, 'pm2c-trial');
  must(call(deps, 'migration_commit_step', { workspaceId: other, planId: s3.planId, stepId: s3.stepId, idempotencyKey: 'pm2c-commit' }), 'commit other');
  assert.equal(count(deps, other, 'employee'), 2);
  assert.equal(count(deps, wid, 'employee'), 2, 'the first workspace moved');
});

test('payroll_master: a wrong AHV check digit refuses the whole file before any write, and the value is never echoed', () => {
  const { deps, wid } = ws('pm3');
  const bad = typo(AHV_B);
  const s = seedStep(deps, wid, 'pm3', csvOf(rowA(), rowB({ ahv: bad })));
  const preview = must(call(deps, 'migration_preview_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId }), 'preview');
  assert.ok(preview.errors.includes('row:1:invalid_ahv:ahvNr'), JSON.stringify(preview.errors));
  trial(deps, wid, s, 'pm3-trial');
  const refused = call(deps, 'migration_commit_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, idempotencyKey: 'pm3-commit' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'rows_refused');
  assert.equal(count(deps, wid, 'employee'), 0, 'the good row must not be written either (refuse is the default)');
  assert.ok(!JSON.stringify(refused).includes(bad) && !JSON.stringify(preview.errors).includes(bad), 'the AHV number was echoed');
});

test('payroll_master: IBAN rules, CH/LI only by default, any valid IBAN under the setting, never a QR-IBAN', () => {
  const { deps, wid } = ws('pm4');
  const s = seedStep(deps, wid, 'pm4', csvOf(rowA({ iban: IBAN_DE }), rowB({ iban: IBAN_QR })));
  const p1 = must(call(deps, 'migration_preview_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId }), 'preview');
  assert.ok(p1.errors.includes('row:0:iban_not_ch_li:iban'), JSON.stringify(p1.errors));
  assert.ok(p1.errors.includes('row:1:qr_iban_not_for_salary:iban'), JSON.stringify(p1.errors));

  must(call(deps, 'settings_set', { workspaceId: wid, key: 'migration.payroll_iban_scope', value: 'any', idempotencyKey: 'pm4-set' }), 'settings_set');
  const p2 = must(call(deps, 'migration_preview_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId }), 'preview any');
  assert.ok(!p2.errors.some((e) => e.startsWith('row:0:')), 'under any, the German sample IBAN is admitted');
  assert.ok(p2.errors.includes('row:1:qr_iban_not_for_salary:iban'), 'a QR-IBAN stays refused under any');

  // A malformed IBAN is invalid_iban.
  const s2 = seedStep(deps, wid, 'pm4b', csvOf(rowA({ iban: 'CH9300762011623852958' })));
  const p3 = must(call(deps, 'migration_preview_step', { workspaceId: wid, planId: s2.planId, stepId: s2.stepId }), 'preview bad');
  assert.ok(p3.errors.includes('row:0:invalid_iban:iban'), JSON.stringify(p3.errors));
});

test('payroll_master: migration.payroll_error_rows = skip takes over the good rows and names the bad one', () => {
  const { deps, wid } = ws('pm5');
  must(call(deps, 'settings_set', { workspaceId: wid, key: 'migration.payroll_error_rows', value: 'skip', idempotencyKey: 'pm5-set' }), 'settings_set');
  const s = seedStep(deps, wid, 'pm5', csvOf(rowA(), rowB({ ahv: typo(AHV_B) })));
  trial(deps, wid, s, 'pm5-trial');
  const res = must(call(deps, 'migration_commit_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, idempotencyKey: 'pm5-commit' }), 'commit');
  assert.equal(res.created.length, 1);
  assert.deepEqual(res.failed, [{ ref: 'row:1', reason: 'invalid_ahv:ahvNr' }]);
  assert.equal(count(deps, wid, 'employee'), 1);
});

test('payroll_master: a job share with decimals is taken as a percent or as a part, a third decimal is refused', () => {
  const { deps, wid } = ws('pm-pct');
  must(call(deps, 'settings_set', { workspaceId: wid, key: 'migration.payroll_error_rows', value: 'skip', idempotencyKey: 'pm-pct-set' }), 'settings_set');
  const s = seedStep(deps, wid, 'pm-pct', 'Vorname;Nachname;Eintritt;Pensum\nRuna;Erste;2024-01-01;62,5 %\nRuna;Zweite;2024-01-01;0.625\nRuna;Dritte;2024-01-01;62.555\nRuna;Vierte;2024-01-01;0.625 %\nRuna;Fünfte;2024-01-01;1.25\nRuna;Sechste;2024-01-01;62.5004\nRuna;Siebte;2024-01-01;1.00\n');
  trial(deps, wid, s, 'pm-pct-trial');
  const res = must(call(deps, 'migration_commit_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, idempotencyKey: 'pm-pct-commit' }), 'commit');
  assert.deepEqual([res.created.length, res.failed], [3, ['row:2', 'row:3', 'row:4', 'row:5'].map((ref) => ({ ref, reason: 'invalid_pct:employmentPct' }))]);
});

test('payroll_master (security): without hr.read nothing is previewed, trial-loaded or committed, and no employee id leaks', () => {
  const { deps, wid } = ws('pm6');
  // An employee already in E02 with AHV_A: the oracle question is "does this AHV number exist here?"
  must(call(deps, 'hr_employee_upsert', { workspaceId: wid, employee: { firstName: 'Lina', lastName: 'Beispiel', startsOn: '2024-03-01', employmentPct: 80, ahvNr: AHV_A }, idempotencyKey: 'pm6-emp' }), 'seed employee');
  const s = seedStep(deps, wid, 'pm6', csvOf(rowA()));
  const blind = ctxWithout(deps, wid, ['hr.read']);
  const answers = [
    previewStep(blind, { planId: s.planId, stepId: s.stepId }),
    trialLoadStep(blind, { planId: s.planId, stepId: s.stepId, idempotencyKey: 'pm6-trial' }),
    commitStep(blind, { planId: s.planId, stepId: s.stepId, idempotencyKey: 'pm6-commit' }),
  ];
  for (const a of answers) {
    assert.deepEqual([a.ok, a.error, a.capability], [false, 'forbidden', 'hr.read'], JSON.stringify(a));
    assert.ok(!JSON.stringify(a).includes('emp_'), `an employee id leaked: ${JSON.stringify(a)}`);
    assert.ok(!('willSkip' in a) && !('sample' in a), 'no classification reaches an actor without hr.read');
  }

  // With hr.read but without hr.manage: previewable, never committed.
  trial(deps, wid, s, 'pm6-trial-ok');
  const noManage = commitStep(ctxWithout(deps, wid, ['hr.manage']), { planId: s.planId, stepId: s.stepId, idempotencyKey: 'pm6-commit2' });
  assert.deepEqual([noManage.ok, noManage.error, noManage.capability], [false, 'forbidden', 'hr.manage'], JSON.stringify(noManage));
  assert.equal(count(deps, wid, 'employee'), 1);
});

test('payroll_master (security): the preview sample is masked by capability, column by column', () => {
  const { deps, wid } = ws('pm7');
  const s = seedStep(deps, wid, 'pm7', csvOf(rowA()));
  const cell = (p, header) => p.sample[0][header];

  // Every right held: the mapped columns show; the column no field reads ("Notiz") is masked anyway.
  const full = must(previewStep(ctxWithout(deps, wid, []), { planId: s.planId, stepId: s.stepId }), 'preview full');
  assert.equal(cell(full, 'Vorname'), 'Lina');
  assert.equal(cell(full, 'AHV-Nr'), AHV_A);
  assert.equal(cell(full, 'IBAN'), IBAN_CH);
  assert.equal(cell(full, 'Notiz'), '***', 'an unrecognised column must never be shown as if harmless');

  // Without hr.sensitive: the AHV number and the Q04-sensitive fields are masked; the rest shows.
  const noSens = must(previewStep(ctxWithout(deps, wid, ['hr.sensitive']), { planId: s.planId, stepId: s.stepId }), 'preview no sensitive');
  for (const h of ['AHV-Nr', 'Geburtsdatum', 'Geschlecht', 'Zivilstand']) assert.equal(cell(noSens, h), '***', h);
  for (const [h, v] of [['Vorname', 'Lina'], ['Wohnkanton', 'zh'], ['IBAN', IBAN_CH]]) assert.equal(cell(noSens, h), v, h);
  assert.ok(!JSON.stringify(noSens).includes(AHV_A), 'the AHV number reached an actor without hr.sensitive');

  // Without hr.payroll: the IBAN is masked.
  const noPay = must(previewStep(ctxWithout(deps, wid, ['hr.payroll']), { planId: s.planId, stepId: s.stepId }), 'preview no payroll');
  assert.equal(cell(noPay, 'IBAN'), '***');
  assert.ok(!JSON.stringify(noPay).includes(IBAN_CH), 'the IBAN reached an actor without hr.payroll');
});

test('payroll_master: a commit without hr.sensitive / hr.payroll leaves those fields out and names them', () => {
  const { deps, wid } = ws('pm8');
  const s = seedStep(deps, wid, 'pm8', csvOf(rowA()));
  trial(deps, wid, s, 'pm8-trial');
  const res = must(commitStep(ctxWithout(deps, wid, ['hr.sensitive', 'hr.payroll']), { planId: s.planId, stepId: s.stepId, idempotencyKey: 'pm8-commit' }), 'commit');
  assert.equal(res.created.length, 1);
  assert.deepEqual([...res.sensitiveExcluded['row:0']].sort(), ['ahvNr', 'birthDate', 'civilStatus', 'sex']);
  assert.deepEqual(res.ibanExcluded, ['row:0']);
  const emp = deps.store.db.prepare('SELECT id, ahv_nr FROM employee WHERE workspace_id = ?').get(wid);
  assert.equal(emp.ahv_nr, null);
  assert.equal(count(deps, wid, 'payroll_payout_profiles'), 0);
  const profile = JSON.parse(deps.store.db.prepare('SELECT data FROM payroll_profile WHERE workspace_id = ? AND employee_id = ?').get(wid, emp.id).data);
  assert.deepEqual(Object.keys(profile).sort(), ['personnelNumber', 'residenceCanton']);
});

test('payroll_master (security): setMap refuses a column target no class reads', () => {
  const { deps, wid } = ws('pm9');
  const s = seedStep(deps, wid, 'pm9', csvOf(rowA()));
  const refused = call(deps, 'migration_set_map', { workspaceId: wid, planId: s.planId, kind: 'column', entries: [{ source: 'AHV-Nr', target: 'harmless' }], idempotencyKey: 'pm9-map' });
  assert.deepEqual([refused.ok, refused.error, refused.target], [false, 'unknown_column_target', 'harmless'], JSON.stringify(refused));
  // A real field id is admitted (the vocabulary is the classes' own fields).
  must(call(deps, 'migration_set_map', { workspaceId: wid, planId: s.planId, kind: 'column', entries: [{ source: 'Vorname', target: 'firstName' }], idempotencyKey: 'pm9-map2' }), 'set_map');
});

test('payroll_master (security): remapping the AHV column to a harmless field neither unmasks it nor carries it into a readable field', () => {
  const { deps, wid } = ws('pm10');
  const s = seedStep(deps, wid, 'pm10', csvOf(rowA()));
  must(
    call(deps, 'migration_set_map', {
      workspaceId: wid,
      planId: s.planId,
      kind: 'column',
      entries: [{ source: 'AHV-Nr', target: 'lastName' }, { source: 'IBAN', target: 'workCanton' }],
      idempotencyKey: 'pm10-map',
    }),
    'set_map',
  );
  const limited = ctxWithout(deps, wid, ['hr.sensitive', 'hr.payroll']);
  const noSens = must(previewStep(limited, { planId: s.planId, stepId: s.stepId }), 'preview');
  assert.equal(noSens.sample[0]['AHV-Nr'], '***', 'the alias reading (ahvNr) must mask the column whatever the map says');
  assert.equal(noSens.sample[0].IBAN, '***');
  assert.ok(!JSON.stringify(noSens).includes(AHV_A) && !JSON.stringify(noSens).includes(IBAN_CH));

  // The commit must not carry the number into lastName (readable without hr.sensitive) either.
  trial(deps, wid, s, 'pm10-trial');
  must(commitStep(limited, { planId: s.planId, stepId: s.stepId, idempotencyKey: 'pm10-commit' }), 'commit');
  const stored =
    JSON.stringify(deps.store.db.prepare('SELECT * FROM employee WHERE workspace_id = ?').all(wid)) +
    JSON.stringify(deps.store.db.prepare('SELECT * FROM payroll_profile WHERE workspace_id = ?').all(wid));
  assert.ok(!stored.includes(AHV_A), 'the AHV number reached a field readable without hr.sensitive');
  assert.ok(!stored.includes(IBAN_CH), 'the IBAN reached a field readable without hr.payroll');
  assert.equal(deps.store.db.prepare('SELECT last_name FROM employee WHERE workspace_id = ?').get(wid).last_name, 'Beispiel');
});

test('payroll_master (security): a stored map target no field knows (a legacy row) counts as unrecognised and is masked', () => {
  const { deps, wid } = ws('pm11');
  const s = seedStep(deps, wid, 'pm11', csvOf(rowA()));
  must(call(deps, 'migration_set_map', { workspaceId: wid, planId: s.planId, kind: 'column', entries: [{ source: 'Vorname', target: 'firstName' }], idempotencyKey: 'pm11-map' }), 'set_map');
  deps.store.db
    .prepare("UPDATE migration_map SET entries = ? WHERE plan_id = ? AND kind = 'column'")
    .run(JSON.stringify([{ source: 'AHV-Nr', target: 'harmless' }, { source: 'Notiz', target: 'note' }]), s.planId);
  const full = must(previewStep(ctxWithout(deps, wid, []), { planId: s.planId, stepId: s.stepId }), 'preview');
  assert.equal(full.sample[0]['AHV-Nr'], '***');
  assert.equal(full.sample[0].Notiz, '***');
});

// Critic S1: Q04 hides another employee's profile from a seat with hr.read but no hr.manage, so the preview
// must not answer "does personnel number P-777 exist here?" through a skip or a conflict.
test('payroll_master (security): without hr.manage a personnel number is not matched; its row reads exactly like a fresh row', () => {
  const { deps, wid } = ws('pm-s1');
  const emp = must(call(deps, 'hr_employee_upsert', { workspaceId: wid, employee: { firstName: 'Mira', lastName: 'Erfunden', startsOn: '2023-02-01', employmentPct: 100 }, idempotencyKey: 's1-emp' }), 'emp');
  must(call(deps, 'payroll_profile_set', { workspaceId: wid, employeeId: emp.employeeId, profile: { personnelNumber: 'P-777' }, idempotencyKey: 's1-prof' }), 'profile');
  const reader = ctxWithout(deps, wid, ['hr.manage']);
  assert.equal(getPayrollProfile(reader, { employeeId: emp.employeeId }).ok, false, 'precondition: Q04 hides the profile from this seat');

  const s = seedStep(deps, wid, 'pm-s1', 'Vorname,Nachname,Eintritt,Pensum,Personalnummer\nProbe,Person,2020-01-01,50,P-777\nProbe,Person,2020-01-01,50,P-778\n');
  const p = must(previewStep(reader, { planId: s.planId, stepId: s.stepId }), 'preview');
  assert.equal(p.willConflict.length, 0, JSON.stringify(p.willConflict));
  assert.deepEqual([p.willCreate, p.willSkip], [2, 0]);
  assert.deepEqual(p.errors, [], 'no error tells the two rows apart');
  assert.ok(!JSON.stringify(p).includes(emp.employeeId), 'an employee id leaked');

  // With hr.manage the match stands: the same number under another name is a conflict to resolve.
  const manager = must(previewStep(ctxWithout(deps, wid, []), { planId: s.planId, stepId: s.stepId }), 'preview manager');
  assert.equal(manager.willConflict.length, 1, JSON.stringify(manager));
});

// S3 for the AHV number: masked for a seat without hr.sensitive, so a wrong check digit must not come back.
test('payroll_master (security): without hr.sensitive the AHV number is neither validated nor committed, and no error names it', () => {
  const { deps, wid } = ws('pm-s3a');
  const bad = typo(AHV_A);
  const s = seedStep(deps, wid, 'pm-s3a', `Vorname,Nachname,Eintritt,Pensum,AHV-Nr\nLia,Erfunden,2024-01-01,80,${bad}\nMax,Erfunden,2024-01-01,80,${AHV_B}\n`);
  const noSens = ctxWithout(deps, wid, ['hr.sensitive']);
  const p = must(previewStep(noSens, { planId: s.planId, stepId: s.stepId }), 'preview');
  assert.deepEqual(p.errors, [], JSON.stringify(p.errors));
  assert.equal(p.willCreate, 2);
  const text = JSON.stringify(p);
  for (const leak of [bad, AHV_B, 'invalid_ahv']) assert.ok(!text.includes(leak), `${leak} reached a seat without hr.sensitive`);

  trial(deps, wid, s, 'pm-s3a-trial');
  const res = must(commitStep(noSens, { planId: s.planId, stepId: s.stepId, idempotencyKey: 'pm-s3a-commit' }), 'commit');
  assert.equal(res.created.length, 2);
  assert.deepEqual(res.sensitiveExcluded, { 'row:0': ['ahvNr'], 'row:1': ['ahvNr'] });
  assert.ok(!JSON.stringify(res).includes('invalid_ahv'));
  const ahvs = deps.store.db.prepare('SELECT ahv_nr FROM employee WHERE workspace_id = ?').all(wid).map((r) => r.ahv_nr);
  assert.deepEqual(ahvs, [null, null], 'no AHV number was committed');

  // With hr.sensitive the check digit refuses as before (pm3 covers the whole-file refusal).
  const s2 = seedStep(deps, wid, 'pm-s3a2', `Vorname,Nachname,Eintritt,Pensum,AHV-Nr\nLia,Anders,2024-01-01,80,${bad}\n`);
  const p2 = must(previewStep(ctxWithout(deps, wid, []), { planId: s2.planId, stepId: s2.stepId }), 'preview sensitive');
  assert.ok(p2.errors.includes('row:0:invalid_ahv:ahvNr'), JSON.stringify(p2.errors));
});

// Critic S3: the IBAN is masked for a seat without hr.payroll, so nothing about it may come back either.
test('payroll_master (security): without hr.payroll the IBAN is neither validated nor committed, and no error names it', () => {
  const { deps, wid } = ws('pm-s3');
  const s = seedStep(deps, wid, 'pm-s3', `Vorname,Nachname,Eintritt,Pensum,IBAN\nLia,Erfunden,2024-01-01,80,${IBAN_DE}\nMax,Erfunden,2024-01-01,80,${IBAN_QR}\n`);
  const noPay = ctxWithout(deps, wid, ['hr.payroll']);
  const p = must(previewStep(noPay, { planId: s.planId, stepId: s.stepId }), 'preview');
  assert.deepEqual(p.errors, [], JSON.stringify(p.errors));
  assert.equal(p.willCreate, 2);
  const text = JSON.stringify(p);
  for (const leak of [IBAN_DE, IBAN_QR, '"DE"', 'iban_not_ch_li', 'qr_iban', 'invalid_iban']) assert.ok(!text.includes(leak), `${leak} reached a seat without hr.payroll`);

  trial(deps, wid, s, 'pm-s3-trial');
  const res = must(commitStep(noPay, { planId: s.planId, stepId: s.stepId, idempotencyKey: 'pm-s3-commit' }), 'commit');
  assert.equal(res.created.length, 2);
  assert.deepEqual(res.ibanExcluded, ['row:0', 'row:1']);
  assert.equal(count(deps, wid, 'payroll_payout_profiles'), 0, 'no IBAN was committed');
  assert.ok(!JSON.stringify(res).includes('DE'), JSON.stringify(res));

  // With hr.payroll, validation and migration.payroll_iban_scope apply as before.
  const s2 = seedStep(deps, wid, 'pm-s3b', `Vorname,Nachname,Eintritt,Pensum,IBAN\nLia,Anders,2024-01-01,80,${IBAN_DE}\n`);
  const p2 = must(previewStep(ctxWithout(deps, wid, []), { planId: s2.planId, stepId: s2.stepId }), 'preview payroll');
  assert.ok(p2.errors.includes('row:0:iban_not_ch_li:iban'), JSON.stringify(p2.errors));
});

// Critic S2: the uploaded personnel file is the raw employee master. Once discovery tags it payroll_master it
// reads back through E00 only under every personnel right its columns need, like the payroll hand-off.
test('payroll_master (security): the tagged source file reads back only under hr.read + hr.manage + hr.sensitive + hr.payroll', () => {
  const { deps, wid } = ws('pm-s2');
  const csv = csvOf(rowA());
  const up = must(
    call(deps, 'files_upload', { workspaceId: wid, title: 'Personal s2', filename: 's2.csv', mime: 'text/csv', contentBase64: Buffer.from(csv).toString('base64'), idempotencyKey: 's2-up' }),
    'files_upload',
  );
  // Before discovery it is an ordinary file; nothing yet says what it carries.
  assert.equal(getFileContent(ctxWithout(deps, wid, ['hr.read', 'hr.manage', 'hr.sensitive', 'hr.payroll']), { fileId: up.file.id }).ok, true);
  const planId = must(call(deps, 'migration_create_plan', { workspaceId: wid, sourceSystem: 'csv', cutoverDate: '2026-01-01', localePack: 'ch', idempotencyKey: 's2-plan' }), 'plan').planId;
  must(call(deps, 'migration_discover_source', { workspaceId: wid, fileIds: [up.file.id], planId }), 'discover');
  const scope = must(call(deps, 'migration_set_scope', { workspaceId: wid, planId, classes: [{ dataClass: 'payroll_master', include: true }], idempotencyKey: 's2-scope' }), 'scope');
  const stepId = scope.steps[0].stepId;

  // A seat with the file-content right but no hr.* (and each single right missing) gets no byte back.
  for (const denied of [['hr.read', 'hr.manage', 'hr.sensitive', 'hr.payroll'], ['hr.manage'], ['hr.sensitive'], ['hr.payroll']]) {
    const seat = ctxWithout(deps, wid, denied);
    const res = getFileContent(seat, { fileId: up.file.id });
    assert.deepEqual([res.ok, res.error, res.entityKind], [false, 'forbidden', 'payroll_master_source'], `${denied}: ${JSON.stringify(res)}`);
    assert.ok(!JSON.stringify(res).includes(AHV_A) && !JSON.stringify(res).includes(IBAN_CH));
    // The attach seam and the Vorschlag preview ask the same gate.
    assert.notEqual(fileContentRefusal(seat, storedFileRow(seat, up.file.id)), null, `${denied}: the shared gate let the file through`);
  }
  const full = getFileContent(ctxWithout(deps, wid, []), { fileId: up.file.id });
  assert.equal(full.ok, true);
  assert.ok(Buffer.from(full.contentBase64, 'base64').toString('utf8').includes(AHV_A));

  // G09's own reader still works for hr.read without hr.sensitive / hr.payroll: masked sample, intact check.
  const reader = ctxWithout(deps, wid, ['hr.manage', 'hr.sensitive', 'hr.payroll']);
  const p = must(previewStep(reader, { planId, stepId }), 'preview');
  assert.equal(p.willCreate, 1);
  assert.equal(p.sample[0]['AHV-Nr'], '***');
  const checked = must(checkStepVerb(reader, { planId, stepId, idempotencyKey: 's2-check' }), 'check');
  const integrity = checked.controls.filter((c) => c.kind === 'document_integrity');
  assert.ok(integrity.length > 0 && integrity.every((c) => c.status === 'passed'), JSON.stringify(integrity));
  // Without hr.read the class reader has no bypass either: the class refuses first.
  assert.equal(previewStep(ctxWithout(deps, wid, ['hr.read']), { planId, stepId }).error, 'forbidden');

  // A new version of the tagged file inherits the gate (it was never discovered itself).
  const v2 = must(
    call(deps, 'files_new_version', { workspaceId: wid, fileId: up.file.id, contentBase64: Buffer.from(csvOf(rowA({ pn: '103' }))).toString('base64'), idempotencyKey: 's2-v2' }),
    'files_new_version',
  );
  assert.notEqual(v2.file.id, up.file.id);
  const blindV2 = getFileContent(ctxWithout(deps, wid, ['hr.read', 'hr.manage', 'hr.sensitive', 'hr.payroll']), { fileId: v2.file.id });
  assert.deepEqual([blindV2.ok, blindV2.error, blindV2.entityKind], [false, 'forbidden', 'payroll_master_source'], JSON.stringify(blindV2));
  assert.equal(getFileContent(ctxWithout(deps, wid, []), { fileId: v2.file.id }).ok, true);

  // The new version carries the mark on its own row: no walk needed.
  const mark = deps.store.db.prepare('SELECT marked_by FROM migration_personnel_source WHERE workspace_id = ? AND file_id = ?').get(wid, v2.file.id);
  assert.equal(mark?.marked_by, 'version');

  // An untagged file stays an ordinary file: discovery has not classified it.
  const other = must(
    call(deps, 'files_upload', { workspaceId: wid, title: 'Notiz', filename: 'notiz.csv', mime: 'text/csv', contentBase64: Buffer.from('a,b\n1,2\n').toString('base64'), idempotencyKey: 's2-other' }),
    'files_upload',
  );
  assert.equal(getFileContent(ctxWithout(deps, wid, ['hr.read', 'hr.manage', 'hr.sensitive', 'hr.payroll']), { fileId: other.file.id }).ok, true);
});

// Security review: a version chain that predates the mark is walked as a fallback, and the walk FAILS CLOSED.
test('payroll_master (security): a version chain longer than the walk bound reads as tagged, never as open', () => {
  const { deps, wid } = ws('pm-walk');
  const b64 = (t) => Buffer.from(t).toString('base64');
  const v1 = must(call(deps, 'files_upload', { workspaceId: wid, title: 'Personal walk', filename: 'walk.csv', mime: 'text/csv', contentBase64: b64(csvOf(rowA())), idempotencyKey: 'walk-up' }), 'upload');
  // Versions minted BEFORE discovery tags v1: none of them carries the mark, as a chain from before the mark.
  const ids = [v1.file.id];
  for (let i = 0; i < 4; i += 1) {
    const v = must(call(deps, 'files_new_version', { workspaceId: wid, fileId: ids[ids.length - 1], contentBase64: b64(csvOf(rowA({ pn: `2${i}` }))), idempotencyKey: `walk-v${i}` }), 'new version');
    ids.push(v.file.id);
  }
  const blind = ctxWithout(deps, wid, ['hr.read', 'hr.manage', 'hr.sensitive', 'hr.payroll']);
  const head = ids[ids.length - 1];
  assert.equal(getFileContent(blind, { fileId: head }).ok, true, 'precondition: nothing is tagged yet');
  const planId = must(call(deps, 'migration_create_plan', { workspaceId: wid, sourceSystem: 'csv', cutoverDate: '2026-01-01', localePack: 'ch', idempotencyKey: 'walk-plan' }), 'plan').planId;
  must(call(deps, 'migration_discover_source', { workspaceId: wid, fileIds: [ids[0]], planId }), 'discover v1');
  const unmarked = deps.store.db.prepare('SELECT COUNT(*) AS n FROM migration_personnel_source WHERE workspace_id = ? AND file_id != ?').get(wid, ids[0]).n;
  assert.equal(unmarked, 0, 'only v1 is marked: the later versions rely on the fallback walk');

  const saved = PAYROLL_SOURCE_WALK.bound;
  try {
    // Within the bound the walk finds v1 four hops up.
    assert.equal(getFileContent(blind, { fileId: head }).error, 'forbidden');
    // Bound lowered below the chain: the walk stops with the chain still going and refuses (fail closed).
    PAYROLL_SOURCE_WALK.bound = 2;
    const capped = getFileContent(blind, { fileId: head });
    assert.deepEqual([capped.ok, capped.error, capped.entityKind], [false, 'forbidden', 'payroll_master_source'], JSON.stringify(capped));
    // A short untagged chain that ends inside the bound stays an ordinary file.
    const plain = must(call(deps, 'files_upload', { workspaceId: wid, title: 'Notiz', filename: 'n.csv', mime: 'text/csv', contentBase64: b64('a,b\n1,2\n'), idempotencyKey: 'walk-plain' }), 'plain');
    const plain2 = must(call(deps, 'files_new_version', { workspaceId: wid, fileId: plain.file.id, contentBase64: b64('a,b\n1,3\n'), idempotencyKey: 'walk-plain-v2' }), 'plain v2');
    assert.equal(getFileContent(blind, { fileId: plain2.file.id }).ok, true);
  } finally {
    PAYROLL_SOURCE_WALK.bound = saved;
  }

  // A version minted now copies the mark onto its own row: no walk at all.
  const v6 = must(call(deps, 'files_new_version', { workspaceId: wid, fileId: head, contentBase64: b64(csvOf(rowA({ pn: '99' }))), idempotencyKey: 'walk-v6' }), 'v6');
  assert.equal(deps.store.db.prepare('SELECT marked_by FROM migration_personnel_source WHERE workspace_id = ? AND file_id = ?').get(wid, v6.file.id)?.marked_by, 'version');
});
