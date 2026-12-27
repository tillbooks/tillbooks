/**
 * A07 §15: the periods the OLD system filed are sealed when the books go productive and when its VAT history is taken over. An export
 * made in TILL says nothing about those files, so it never holds a seal back. Synthetic by construction, through the registry.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { fixedClock } from '../../dist/core/clock.js';
import { updateCompanyProfile } from '../../dist/core/setup/companyProfile.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { book, credit, invoice, must as held, setLine } from '../vat/reductions-line-world.mjs';

let n = 0;
const caller = (deps, workspaceId) => {
  const call = (name, input = {}, ws = workspaceId) => {
    const action = getAction(name);
    return action.run(deps, { workspaceId: ws, ...(action.kind === 'read' ? {} : { idempotencyKey: `old-${(n += 1)}` }), ...input });
  };
  const must = (name, input, ws) => {
    const r = call(name, input, ws);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  return { call, must };
};
const recordExport = (must, period, ws) => {
  const { runId } = must('checklist_start', { templateId: 'vat_period', period }, ws);
  for (const itemId of ['vat_return_computed', 'abstimmung_reviewed', 'ech0217_exported']) must('checklist_item_complete', { runId, itemId }, ws);
};

test('going productive seals every period before the Stichtag, whatever an export in the Testmandant showed', () => {
  for (const way of ['in_200', 'own_line']) {
    const deps = freshDeps();
    deps.actor = 'studio';
    deps.clock = fixedClock('2024-05-02T08:00:00.000Z');
    const { workspaceId } = mintWorkspace(deps, 'Muster Quelle GmbH', 'quelle');
    const { call, must } = caller(deps, workspaceId);
    const { planId } = must('migration_create_plan', { sourceSystem: 'csv', cutoverDate: '2024-07-01', localePack: 'ch' });
    const tm = must('migration_create_testmandant', { planId }).workspaceId;
    must('update_company_profile', { legalForm: 'gmbh', uid: 'CHE-116.281.271', mwstNo: 'CHE-116.281.271 MWST' }, tm);
    must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, vatNumber: 'CHE-116.281.271 MWST' }, tm);
    must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' }, tm);
    const contactId = must('create_contact', { name: 'Kunde Muster AG', partyRole: 'customer' }, tm).contact.id;
    const inv = must('create_document', { type: 'invoice', contactId, lines: [{ description: 'Arbeit', unitPriceMinor: 100000, taxCode: 'UST81' }] }, tm).document;
    must('issue_invoice', { invoiceId: inv.id }, tm);
    const cn = must('create_credit_note', { fromInvoiceId: inv.id, mode: 'partial', amountMinor: 25000 }, tm).document;
    must('transition_document', { documentId: cn.id, to: 'issued' }, tm);
    deps.clock = fixedClock('2024-07-10T08:00:00.000Z');
    recordExport(must, '2024-Q2', tm);
    must('settings_set', { key: 'vat.reductions_line', value: way }, tm);
    const confirmedName = must('get_company_profile', {}, tm).profile.name;
    const live = must('go_productive', { planId, confirmedName });
    assert.deepEqual([live.frozenPeriods.at(-1), live.periodsLeftOpen], ['2024-Q2', undefined], way);
    assert.deepEqual(must('vat_periods', { year: '2024' }, tm).periods.map((p) => p.filed), [true, true, false, false]);
    // US-A07.33: every sealed period keeps its return, and says that the move to TILL sealed it.
    assert.deepEqual(deps.store.db.prepare('SELECT period, origin, seq, reductions_line AS line FROM vat_return_kept WHERE workspace_id = ? ORDER BY period').all(tm), live.frozenPeriods.map((period) => ({ period, origin: 'cutover', seq: 1, line: way })));
    const owed = must('vat_return', { periodStart: '2024-04-01', periodEnd: '2024-06-30' }, tm);
    assert.equal(owed.payableMinor, 6075);
    assert.equal(owed.lines.find((l) => l.code === '235')?.baseMinor, way === 'own_line' ? 25000 : undefined);
    const acc = (number) => must('list_accounts', {}, tm).accounts.find((a) => a.number === number).id;
    const late = call('post_entry', { date: '2024-05-20', source: 'manual', lines: [{ account: acc('1020'), debit: 10810 }, { account: acc('3200'), credit: 10000, taxCode: 'UST81' }, { account: acc('2200'), credit: 810 }] }, tm);
    assert.equal(late.error, 'period_locked');
  }
});

test('the VAT history of the old system is taken over, whatever an export in TILL showed', () => {
  const t = book();
  held(updateCompanyProfile(t.ctx, { uid: 'CHE-116.281.271' }), 'profile');
  credit(t, '2026-07-10', invoice(t, '2026-07-02', [[100000, 'UST81']]), 25000);
  const deps = { store: t.store, clock: t.on('2027-01-15').clock, ids: t.ids, actor: 'studio', backupDir: mkdtempSync(join(tmpdir(), 'vat-history-')) };
  const { call, must } = caller(deps, t.workspaceId);
  recordExport(must, '2026-Q3');
  setLine(t, 'own_line');
  const { file } = must('files_upload', { title: 'Perioden', filename: 'perioden.csv', mime: 'text/csv', contentBase64: Buffer.from('period\n2026-Q3\n').toString('base64') });
  const { planId } = must('migration_create_plan', { sourceSystem: 'csv', cutoverDate: '2026-10-01', localePack: 'ch' });
  call('migration_discover_source', { fileIds: [file.id], planId });
  const { stepId } = must('migration_set_scope', { planId, classes: [{ dataClass: 'vat_history', include: true }] }).steps.find((s) => s.dataClass === 'vat_history');
  must('migration_trial_load_step', { planId, stepId });
  const { checkHash } = must('migration_commit_step', { planId, stepId });
  must('migration_record_approval', { planId, stepId, checkHash });
  must('create_backup', { planId });
  const done = must('migration_commit_step', { planId, stepId });
  assert.deepEqual([done.created, done.failed], [['2026-Q3'], []]);
  assert.deepEqual(t.store.db.prepare('SELECT period, origin, outcome FROM vat_return_kept WHERE workspace_id = ?').all(t.workspaceId), [{ period: '2026-Q3', origin: 'cutover', outcome: 'figures' }]);
  assert.deepEqual(t.store.db.prepare("SELECT DISTINCT vat_reductions_line AS v FROM period_lock WHERE workspace_id = ? AND reason = 'vat_filed'").all(t.workspaceId).map((r) => r.v), ['own_line']);
});
