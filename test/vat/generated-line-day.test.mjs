/**
 * A05 US-A05.9 (critic K1 to K4 of 24.12.2026): a generated line (Serie, Mandat, hours) bears the VAT of its own day. A Serie saved in
 * December for a book that enters the MWST on the 1 January holds its code from the save on; its December invoice shows no VAT, because
 * VAT that is shown is owed (MWSTG Art. 27 Abs. 2). A book that leaves the MWST bills January without. Invented figures only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { fixedClock } from '../../dist/core/clock.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { must } from '../settlement/support.mjs';

const EFF = { method: 'effektiv', timing: 'soll', registered: true };
const NONE = { method: 'none', timing: 'soll', registered: false };
let n = 0;
const key = () => `gld-${(n += 1)}`;

function book(from, to) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const b = { deps, at: (day) => (deps.clock = fixedClock(`${day}T09:00:00.000Z`)) };
  b.at('2026-12-05');
  b.workspaceId = mintWorkspace(deps, 'Muster Velos GmbH', key()).workspaceId;
  b.run = (name, input = {}) => getAction(name).run(deps, { workspaceId: b.workspaceId, idempotencyKey: key(), ...input });
  b.must = (name, input) => must(b.run(name, input), name);
  b.must('vat_configure', from);
  b.must('vat_seed_defaults');
  if (to !== undefined) b.must('vat_configure', { ...to, methodChange: { validFrom: '2027-01-01' } });
  b.contactId = b.must('create_contact', { partyRole: 'customer', name: 'Gärtnerei Lindenhof' }).contact.id;
  b.lines = () =>
    deps.store.db
      .prepare("SELECT l.supply_date AS day, l.tax_code AS code FROM document_line l JOIN document d ON d.id = l.document_id WHERE d.workspace_id = ? AND d.type = 'invoice' ORDER BY l.supply_date, l.position")
      .all(b.workspaceId)
      .map((r) => [r.day, r.code]);
  b.issue = () => {
    for (const { id } of deps.store.db.prepare("SELECT id FROM document WHERE workspace_id = ? AND type = 'invoice' AND status = 'draft'").all(b.workspaceId)) b.must('issue_invoice', { invoiceId: id });
  };
  b.vat = () =>
    deps.store.db
      .prepare("SELECT COALESCE(SUM(l.base_credit_minor - l.base_debit_minor), 0) AS vat FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? AND a.number = '2200'")
      .get(b.workspaceId).vat;
  return b;
}

const serie = (b, extra = {}) =>
  b.must('create_recurring_schedule', { contactId: b.contactId, lines: [{ description: 'Wartung', unitPriceMinor: 10000, taxCode: 'UST81' }], interval: 'monthly', anchorDate: '2026-12-01', autoIssue: true, ...extra });

for (const [name, from, to, expected] of [
  ['enters', NONE, EFF, [['2026-12-01', 'none'], ['2027-01-01', 'UST81']]],
  ['leaves', EFF, NONE, [['2026-12-01', 'UST81'], ['2027-01-01', 'none']]],
]) {
  test(`Serie of a book that ${name} the MWST on the 1 January: each month by its own day, billed ahead and one by one`, () => {
    const ahead = book(from, to);
    ahead.must('settings_set', { key: 'recurring.prebill', value: 'on' });
    serie(ahead, { prebillPeriods: 2 });
    ahead.must('run_due_recurring');
    assert.deepEqual([ahead.lines(), ahead.vat()], [expected, 810]);

    const monthly = book(from, to);
    const scheduleId = serie(monthly).schedule.id;
    for (const day of ['2026-12-05', '2027-01-05']) {
      monthly.at(day);
      const preview = monthly.must('preview_recurring_invoice', { scheduleId });
      assert.equal(preview.taxMinor, expected[day < '2027' ? 0 : 1][1] === 'none' ? 0 : 810, `preview on ${day}`);
      monthly.must('run_due_recurring');
    }
    assert.deepEqual([monthly.lines(), monthly.vat()], [expected, 810]);
  });

  test(`Mandat of a book that ${name} the MWST on the 1 January: the fee of December and that of January`, () => {
    const b = book(from, to);
    const made = b.must('retainer_create', { contactId: b.contactId, period: 'monthly', feeRappen: 10000, startsOn: '2026-12-01', taxCode: 'UST81' });
    b.at('2027-02-02');
    for (const periodKey of ['2026-12', '2027-01']) b.must('retainer_generate_invoice', { retainerId: made.retainer.id, periodKey });
    b.issue();
    assert.deepEqual([b.lines(), b.vat()], [[['2026-12-31', expected[0][1]], ['2027-01-31', expected[1][1]]], 810]);
  });
}

test('hours of December and January on one invoice, registered from the 1 January: two lines, only January with a code', () => {
  const b = book(NONE, EFF);
  const income = b.must('list_accounts').accounts.find((a) => a.number === '3400');
  b.must('update_account', { accountId: income.id, vatCodeDefault: 'UST81' });
  const projectId = b.must('project_create', { name: 'Umbau', contactId: b.contactId }).project.id;
  b.must('rate_card_upsert', { scope: 'default', rateMinor: 15000, validFrom: '2026-01-01' });
  const log = (day) => b.must('time_log', { userId: 'u', projectId, startedAt: `${day}T09:00:00.000Z`, minutes: 60 }).entry.id;
  const december = log('2026-12-04');
  b.at('2027-01-05');
  const ids = [december, log('2027-01-04')];
  for (const period of ['2026-12', '2027-01']) b.must('time_submit', { period });
  b.must('time_approve', { entryIds: ids });
  b.must('billing_generate_invoice', { contactId: b.contactId, timeEntryIds: ids });
  b.issue();
  // 150.00 of January at 8.1 % is 12.15.
  assert.deepEqual([b.lines(), b.vat()], [[['2026-12-04', 'none'], ['2027-01-04', 'UST81']], 1215]);
});

test('a book that was never registered keeps the code a person put on its Serie', () => {
  const b = book(NONE);
  serie(b);
  b.must('run_due_recurring');
  assert.deepEqual(b.lines().map(([, code]) => code), ['UST81']);
});
