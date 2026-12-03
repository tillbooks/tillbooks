// Q01 (D242), Lohn im Hauptbuch: the four A34 defects, the wage month, the project tag, the wage file as a gated
// Beleg, and the payroll settlements. Money-path invariants are asserted on ROWS: preview writes nothing, a replay
// posts no second entry, the side tables are append-only, and another workspace sees nothing (§H-TENANT).
// Fixtures are synthetic by construction (invented amounts, the shipped KMU chart).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  wageJournalPost,
  listPayrollHandoffs,
  wageFileUpload,
  payrollSettlementPost,
  listPayrollSettlements,
} from '../../dist/core/payroll/index.js';
import { uploadFile, getFileContent } from '../../dist/core/files/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { createAccount } from '../../dist/core/accounts/index.js';
import { createProject } from '../../dist/core/projects/projects.js';
import { createContact } from '../../dist/core/sales/index.js';
import { setup, capCtx, counts, wageLines, secondWorkspace } from './support.mjs';

const DATE = '2026-07-25';
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const must = (res, what = 'call') => {
  assert.equal(res.ok, true, `${what}: ${JSON.stringify(res)}`);
  return res;
};
const set = (t, key, value) => must(settingsSet(t.ctx, { key, value, reason: 'Testfall', idempotencyKey: `set-${key}-${value}` }), `set ${key}`);
const csv = (...rows) => ['account_number,debit_rappen,credit_rappen,description,date', ...rows].join('\n');
const description = (t, id) => t.store.db.prepare('SELECT description FROM journal_entry WHERE id = ?').get(id).description;

// --- the four A34 defects -----------------------------------------------------------------------------------

test('Q01 lo-use-date-column (Fix): a row dated outside the wage month is refused date_mismatch and writes nothing', () => {
  const t = setup();
  const file = must(wageFileUpload(t.ctx, {
    contentBase64: b64(csv('5000,500000,0,Bruttolohn,2026-07-31', '5700,50000,0,AG,2026-06-30', '2260,0,550000,Netto,2026-07-31')),
    filename: 'lohn.csv',
    idempotencyKey: 'wf-1',
  }));
  const before = counts(t.store, t.workspaceId);
  const res = wageJournalPost(t.ctx, { fileRef: file.fileRef, entryDate: DATE, confirm: true, idempotencyKey: 'wjp-dm' });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'date_mismatch');
  assert.equal(res.index, 1, 'names the offending row');
  assert.equal(res.wageMonth, '2026-07');
  assert.deepEqual(counts(t.store, t.workspaceId), before, 'nothing was written');
  // the same rows in the month post
  const lines = wageLines().map((l) => ({ ...l, date: '2026-07-31' }));
  must(wageJournalPost(t.ctx, { lines, entryDate: DATE, confirm: true, idempotencyKey: 'wjp-ok' }), 'in-month rows post');
  const bad = wageJournalPost(t.ctx, { lines: [{ ...lines[0], date: '31.07.2026' }, ...lines.slice(1)], entryDate: DATE, idempotencyKey: 'wjp-bad' });
  assert.equal(bad.error, 'invalid_line', 'a row date is YYYY-MM-DD');
});

test('Q01 lo-use-line-text (Fix): the preview shows the exact description the entry keeps; drop shows and keeps none', () => {
  const t = setup();
  set(t, 'payroll.line_text', 'entry_description');
  const preview = must(wageJournalPost(t.ctx, { lines: wageLines(), entryDate: DATE, description: 'Lohn Juli', idempotencyKey: 'lt-1' }));
  const posted = must(wageJournalPost(t.ctx, { lines: wageLines(), entryDate: DATE, description: 'Lohn Juli', confirm: true, idempotencyKey: 'lt-1' }));
  assert.equal(description(t, posted.postedEntryId), preview.preview.entryDescription, 'what the preview promised is what posted');
  assert.match(preview.preview.entryDescription, /Bruttolohn/);
  assert.equal(preview.preview.lines[0].description, 'Bruttolohn');

  set(t, 'payroll.line_text', 'drop');
  set(t, 'payroll.month_guard', 'off');
  const p2 = must(wageJournalPost(t.ctx, { lines: wageLines(), entryDate: DATE, description: 'Lohn Juli', idempotencyKey: 'lt-2' }));
  assert.equal(p2.preview.entryDescription, 'Lohn Juli');
  assert.equal(p2.preview.lines[0].description, null, 'under drop the preview shows no line text, because none is kept');
  const posted2 = must(wageJournalPost(t.ctx, { lines: wageLines(), entryDate: DATE, description: 'Lohn Juli', confirm: true, idempotencyKey: 'lt-2' }));
  assert.equal(description(t, posted2.postedEntryId), 'Lohn Juli');
});

test('Q01 lo-use-file-gate (Fix): the wage file reads back only under hr.manage (or hr.sensitive), also a plain upload once posted', () => {
  const t = setup();
  const clerk = capCtx(t, 'clerk', ['manage_files', 'read_books', 'post']);
  const hr = capCtx(t, 'hr', ['manage_files', 'hr.manage', 'hr.read']);
  // upload needs hr.manage
  const refused = wageFileUpload(clerk, { contentBase64: b64(csv('5000,1,0,x,')), idempotencyKey: 'wf-c' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'forbidden');
  const file = must(wageFileUpload(t.ctx, { contentBase64: b64(csv('5000,500000,0,Brutto,', '2260,0,500000,Netto,')), idempotencyKey: 'wf-g' }));
  assert.equal(getFileContent(clerk, { fileId: file.fileRef }).error, 'forbidden', 'the ordinary file right does not read it');
  must(getFileContent(hr, { fileId: file.fileRef }), 'hr.manage reads it');
  set(t, 'payroll.wage_file_gate', 'hr.sensitive');
  assert.equal(getFileContent(hr, { fileId: file.fileRef }).error, 'forbidden', 'hr.sensitive gate');

  // a file that came in the plain way is linked to its gated record when the journal posts
  const plain = must(uploadFile(t.ctx, { contentBase64: b64(csv('5000,500000,0,Brutto,', '2260,0,500000,Netto,')), mime: 'text/csv', filename: 'p.csv' }));
  must(getFileContent(clerk, { fileId: plain.file.id }), 'before posting it is an ordinary file');
  const posted = must(wageJournalPost(t.ctx, { fileRef: plain.file.id, entryDate: DATE, confirm: true, idempotencyKey: 'wjp-plain' }));
  assert.equal(posted.sourceFileId, plain.file.id, 'lo-use-source-beleg: the file is the posting Beleg');
  assert.equal(getFileContent(clerk, { fileId: plain.file.id }).error, 'forbidden', 'after posting the gate holds');
  const row = listPayrollHandoffs(t.ctx, {}).handoffs.find((h) => h.type === 'posting');
  assert.equal(row.sourceFileId, plain.file.id, 'the history names the Beleg');
});

test('Q01 lo-imp-empty (Fix): a header-only file and an empty lines[] answer no_rows, not unbalanced', () => {
  const t = setup();
  const file = must(wageFileUpload(t.ctx, { contentBase64: b64('account_number,debit_rappen,credit_rappen\n'), idempotencyKey: 'wf-e' }));
  assert.equal(wageJournalPost(t.ctx, { fileRef: file.fileRef, entryDate: DATE, idempotencyKey: 'e-1' }).error, 'no_rows');
  assert.equal(wageJournalPost(t.ctx, { lines: [], entryDate: DATE, idempotencyKey: 'e-2' }).error, 'no_rows');
  assert.equal(wageJournalPost(t.ctx, { lines: wageLines().slice(0, 1), entryDate: DATE, idempotencyKey: 'e-3' }).error, 'unbalanced', 'one line stays unbalanced');
});

// --- wage month and project ---------------------------------------------------------------------------------

test('Q01 lo-use-wage-month: off by default (refused, not ignored); own_field books November in December and the guard counts November', () => {
  const t = setup();
  const off = wageJournalPost(t.ctx, { lines: wageLines(), entryDate: '2026-12-02', wageMonth: '2026-11', idempotencyKey: 'wm-0' });
  assert.equal(off.error, 'feature_off');
  set(t, 'payroll.wage_month_from', 'own_field');
  const nov = must(wageJournalPost(t.ctx, { lines: wageLines().map((l) => ({ ...l, date: '2026-11-30' })), entryDate: '2026-12-02', wageMonth: '2026-11', confirm: true, idempotencyKey: 'wm-1' }));
  assert.equal(nov.wageMonth, '2026-11');
  assert.match(description(t, nov.postedEntryId), /Lohnmonat 2026-11/);
  const second = wageJournalPost(t.ctx, { lines: wageLines(), entryDate: '2026-11-28', confirm: true, idempotencyKey: 'wm-2' });
  assert.equal(second.error, 'month_already_posted', 'November stands, booked in December');
  must(wageJournalPost(t.ctx, { lines: wageLines(), entryDate: '2026-12-24', confirm: true, idempotencyKey: 'wm-3' }), 'December is still free');
  assert.equal(listPayrollHandoffs(t.ctx, {}).handoffs.find((h) => h.postedEntryId === nov.postedEntryId).wageMonth, '2026-11');
});

test('Q01 lo-use-project: off by default (a project column is refused); on, the line carries the project as a reporting tag', () => {
  const t = setup();
  const contactId = must(createContact(t.ctx, { partyRole: 'customer', name: 'Bauherr AG', idempotencyKey: 'c-prj' })).contact.id;
  const pid = must(createProject(t.ctx, { name: 'Umbau', code: 'P-100', contactId, idempotencyKey: 'prj-1' })).project?.id
    ?? t.store.db.prepare("SELECT id FROM project WHERE workspace_id = ? AND code = 'P-100'").get(t.workspaceId).id;
  const lines = wageLines().map((l, i) => (i === 0 ? { ...l, project: 'P-100' } : l));
  assert.equal(wageJournalPost(t.ctx, { lines, entryDate: DATE, idempotencyKey: 'pr-0' }).error, 'feature_off');
  set(t, 'payroll.line_project', 'on');
  assert.equal(wageJournalPost(t.ctx, { lines: [{ ...lines[0], project: 'P-999' }, ...lines.slice(1)], entryDate: DATE, idempotencyKey: 'pr-x' }).error, 'unknown_project');
  const posted = must(wageJournalPost(t.ctx, { lines, entryDate: DATE, confirm: true, idempotencyKey: 'pr-1' }));
  const tag = t.store.db.prepare('SELECT * FROM wage_journal_line_project WHERE workspace_id = ? AND wage_journal_post_id = ?').all(t.workspaceId, posted.wageJournalPostId);
  assert.equal(tag.length, 1);
  assert.equal(tag[0].project_id, pid);
  assert.equal(tag[0].debit_minor, 500000);
  assert.throws(() => t.store.db.prepare('DELETE FROM wage_journal_line_project').run(), /immutable/, 'append-only');
  assert.throws(() => t.store.db.prepare('UPDATE wage_journal_post_detail SET wage_month = NULL').run(), /immutable/, 'append-only');
});

// --- settlements ---------------------------------------------------------------------------------------------

function seedPayrollAccounts(t) {
  for (const [number, type, name] of [['2270', 'liability', 'Sozialversicherungen'], ['2279', 'liability', 'Quellensteuer']]) {
    const exists = t.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(t.workspaceId, number);
    if (exists === undefined) must(createAccount(t.ctx, { number, type, name, idempotencyKey: `acc-${number}` }), `account ${number}`);
  }
}
const legsOf = (t, entryId) =>
  t.store.db
    .prepare('SELECT a.number, l.debit_minor AS d, l.credit_minor AS c FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY a.number, l.debit_minor DESC')
    .all(entryId)
    .map((r) => `${r.number}:${r.d}:${r.c}`);

test('Q01 lo-use-settlement + lo-use-fak-offset + lo-use-vk-cost: an AK bill clears 2270, offsets the allowances, books the VK apart', () => {
  const t = setup();
  seedPayrollAccounts(t);
  const input = { kind: 'insurer_bill', insurer: 'ak', period: '2026-07', entryDate: DATE, contributionsMinor: 120000, allowancesMinor: 43000, adminCostMinor: 2500, payableMinor: 79500, idempotencyKey: 'st-1' };
  const before = counts(t.store, t.workspaceId);
  const preview = must(payrollSettlementPost(t.ctx, input));
  assert.equal(preview.preview.balanced, true);
  assert.deepEqual(counts(t.store, t.workspaceId), before, 'the preview wrote nothing');
  const posted = must(payrollSettlementPost(t.ctx, { ...input, confirm: true }));
  assert.deepEqual(legsOf(t, posted.postedEntryId), ['1020:0:79500', '2270:120000:0', '2270:0:43000', '5700:2500:0']);
  const again = must(payrollSettlementPost(t.ctx, { ...input, confirm: true }));
  assert.equal(again.postedEntryId, posted.postedEntryId, 'a replay returns the first entry');
  assert.equal(counts(t.store, t.workspaceId).entries, before.entries + 1, 'exactly one entry on ROWS');
  const mismatch = payrollSettlementPost(t.ctx, { ...input, payableMinor: 80000, idempotencyKey: 'st-mm' });
  assert.equal(mismatch.error, 'statement_mismatch');
  assert.equal(mismatch.diffRappen, 500);
  assert.throws(() => t.store.db.prepare('UPDATE payroll_settlements SET kind = kind').run(), /immutable/);
});

test('Q01 lo-use-ak-final: the Schlussabrechnung books the difference to the Akonto against 2270, both directions', () => {
  const t = setup();
  seedPayrollAccounts(t);
  const owe = must(payrollSettlementPost(t.ctx, { kind: 'insurer_final', insurer: 'ak', period: '2026', entryDate: '2027-02-10', finalTotalMinor: 1500000, akontoBilledMinor: 1440000, confirm: true, idempotencyKey: 'fin-1' }));
  assert.deepEqual(legsOf(t, owe.postedEntryId), ['1020:0:60000', '2270:60000:0']);
  const back = must(payrollSettlementPost(t.ctx, { kind: 'insurer_final', insurer: 'uvg', period: '2026', entryDate: '2027-02-11', finalTotalMinor: 90000, akontoBilledMinor: 100000, confirm: true, idempotencyKey: 'fin-2' }));
  assert.deepEqual(legsOf(t, back.postedEntryId), ['1020:10000:0', '2270:0:10000']);
  assert.equal(payrollSettlementPost(t.ctx, { kind: 'insurer_final', insurer: 'bvg', entryDate: '2027-02-12', finalTotalMinor: 5, akontoBilledMinor: 5, idempotencyKey: 'fin-3' }).error, 'nothing_to_post');
});

test('Q01 lo-qst-settlement + lo-qst-correction: off by default; the remittance keeps the commission as income; a correction books against 2279', () => {
  const t = setup();
  seedPayrollAccounts(t);
  const base = { kind: 'qst_remittance', entryDate: DATE, taxMinor: 300000, idempotencyKey: 'q-1' };
  assert.equal(payrollSettlementPost(t.ctx, base).error, 'feature_off');
  set(t, 'payroll.qst_settlement', 'on');
  assert.equal(payrollSettlementPost(t.ctx, base).error, 'needs_commission', 'no figure, no rate, no canton: never guessed');
  const be = must(payrollSettlementPost(t.ctx, { ...base, canton: 'BE', channel: 'elm', confirm: true }));
  assert.deepEqual(legsOf(t, be.postedEntryId), ['1020:0:294000', '2279:300000:0', '3600:0:6000'], 'BE ELM 2 % from the dated table');
  const stated = must(payrollSettlementPost(t.ctx, { ...base, commissionMinor: 4500, canton: 'BE', channel: 'elm', idempotencyKey: 'q-2' }));
  assert.equal(stated.preview.commissionMinor, 4500, 'the statement figure wins');
  assert.equal(stated.preview.warnings[0].code, 'commission_differs');
  const capital = must(payrollSettlementPost(t.ctx, { ...base, taxMinor: 9000000, capitalPayment: true, idempotencyKey: 'q-3' }));
  assert.equal(capital.preview.commissionMinor, 5000, 'capital payments: 1 %, at most CHF 50');
  const corr = must(payrollSettlementPost(t.ctx, { kind: 'qst_correction', entryDate: '2027-03-01', amountMinor: 12000, direction: 'payable', confirm: true, idempotencyKey: 'q-4' }));
  assert.deepEqual(legsOf(t, corr.postedEntryId), ['2279:0:12000', '5000:12000:0']);
});

test('Q01 lo-abs-eo-refund + lo-abs-kae: off by default; a refund books against the wage cost', () => {
  const t = setup();
  const input = { kind: 'eo_refund', entryDate: DATE, amountMinor: 88000, idempotencyKey: 'r-1' };
  assert.equal(payrollSettlementPost(t.ctx, input).error, 'feature_off');
  set(t, 'payroll.refunds', 'on');
  const eo = must(payrollSettlementPost(t.ctx, { ...input, confirm: true }));
  assert.deepEqual(legsOf(t, eo.postedEntryId), ['1020:88000:0', '5000:0:88000']);
  const kae = must(payrollSettlementPost(t.ctx, { kind: 'kae_refund', entryDate: DATE, amountMinor: 50000, counterAccount: '1020', confirm: true, idempotencyKey: 'r-2' }));
  assert.deepEqual(legsOf(t, kae.postedEntryId), ['1020:50000:0', '5000:0:50000']);
  assert.equal(listPayrollSettlements(t.ctx, {}).total, 2);
});

test('Q01: a missing account is named with its role; posting needs post; another workspace sees nothing (§H-TENANT)', () => {
  const t = setup();
  const res = payrollSettlementPost(t.ctx, { kind: 'insurer_bill', insurer: 'bvg', entryDate: DATE, contributionsMinor: 1000, idempotencyKey: 'n-1' });
  if (res.ok === false) {
    assert.equal(res.error, 'unknown_account');
    assert.equal(res.accountNumber, '2270');
  }
  seedPayrollAccounts(t);
  const noPost = capCtx(t, 'viewer', ['read_books']);
  const refused = payrollSettlementPost(noPost, { kind: 'insurer_bill', insurer: 'bvg', entryDate: DATE, contributionsMinor: 1000, confirm: true, idempotencyKey: 'n-2' });
  assert.equal(refused.ok, false);
  must(payrollSettlementPost(t.ctx, { kind: 'insurer_bill', insurer: 'bvg', entryDate: DATE, contributionsMinor: 1000, confirm: true, idempotencyKey: 'n-3' }));
  const other = secondWorkspace(t);
  assert.equal(listPayrollSettlements(other.ctx ?? other, {}).total, 0, 'the second workspace lists none');
});

test('Q05 lo-imp-saved-mapping wired into wage_journal_post: a saved mapping supplies the columns, an archived one is refused, a label stays a label', async () => {
  const { savePayrollMapping, archivePayrollMapping } = await import('../../dist/core/payroll/mappings.js');
  const t = setup();
  const saved = must(savePayrollMapping(t.ctx, { name: 'Lohnprogramm Beispiel', columnMap: { account_number: 'Konto', debit_rappen: 'Soll', credit_rappen: 'Haben', description: 'Text' }, idempotencyKey: 'map-1' }));
  const file = must(wageFileUpload(t.ctx, { contentBase64: b64('Konto,Soll,Haben,Text\n5000,500000,0,Brutto\n2260,0,500000,Netto\n'), idempotencyKey: 'wf-map' }));
  assert.equal(wageJournalPost(t.ctx, { fileRef: file.fileRef, entryDate: DATE, idempotencyKey: 'mp-0' }).error, 'missing_columns', 'without the mapping the provider headers are unknown');
  const pv = must(wageJournalPost(t.ctx, { fileRef: file.fileRef, entryDate: DATE, mappingId: saved.mappingId, idempotencyKey: 'mp-1' }));
  assert.equal(pv.preview.totalDebitMinor, 500000);
  const label = wageJournalPost(t.ctx, { fileRef: file.fileRef, entryDate: DATE, mappingId: 'Lohnlauf Provider X', idempotencyKey: 'mp-2' });
  assert.equal(label.error, 'missing_columns', 'an unknown mappingId stays a provenance label (A34), it maps nothing');
  must(archivePayrollMapping(t.ctx, { mappingId: saved.mappingId, idempotencyKey: 'map-arch' }));
  assert.equal(wageJournalPost(t.ctx, { fileRef: file.fileRef, entryDate: DATE, mappingId: saved.mappingId, idempotencyKey: 'mp-3' }).error, 'mapping_archived');
});

// --- critic 25.11.2026, area 12 (D242) ---------------------------------------------------------------------

test('Q01 (critic 25.11): a credit statement never passes as a payable: payableMinor is compared signed', () => {
  const t = setup();
  seedPayrollAccounts(t);
  // allowances above the contributions: the AK owes the company 10000, a credit, not a payable
  const credit = payrollSettlementPost(t.ctx, { kind: 'insurer_bill', insurer: 'ak', entryDate: DATE, contributionsMinor: 30000, allowancesMinor: 40000, payableMinor: 10000, idempotencyKey: 'cr-1' });
  assert.equal(credit.ok, false);
  assert.equal(credit.error, 'statement_mismatch');
  assert.equal(credit.computedMinor, -10000);
  const final = payrollSettlementPost(t.ctx, { kind: 'insurer_final', insurer: 'uvg', entryDate: DATE, finalTotalMinor: 90000, akontoBilledMinor: 100000, payableMinor: 10000, idempotencyKey: 'cr-2' });
  assert.equal(final.error, 'statement_mismatch');
  // without payableMinor the credit books the other way, as before
  must(payrollSettlementPost(t.ctx, { kind: 'insurer_bill', insurer: 'ak', entryDate: DATE, contributionsMinor: 30000, allowancesMinor: 40000, idempotencyKey: 'cr-3' }));
});

test('Q01 (critic 25.11): payroll.line_text defaults to drop, so no line text sits beside the amounts', () => {
  const t = setup();
  const p = must(wageJournalPost(t.ctx, { lines: wageLines(), entryDate: DATE, description: 'Lohn Juli', idempotencyKey: 'ltd-1' }));
  assert.equal(p.preview.entryDescription, 'Lohn Juli');
  assert.equal(p.preview.lines[0].description, null);
});
