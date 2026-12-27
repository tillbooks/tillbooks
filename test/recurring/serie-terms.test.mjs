/**
 * A12: what a Serie puts on its invoices beside the lines (US-A12.15 the customer's reference, US-A12.39 the service
 * period) and the notice before it bills a year (US-A12.31). Invented data.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { call, world, serie, on, tick, settled, setSetting } from './w2-support.mjs';
import { judgeEventForRule } from '../../dist/core/automation/disclosure.js';
import { mintWorkspace } from '../api/support.mjs';
import { wiredContext } from '../../dist/api/registry.js';
import { recurringAttentionProvider } from '../../dist/core/recurring/attentionProvider.js';
import { comingInvoices } from '../../dist/core/recurring/recurring.js';
import { renewalSoonTickSource } from '../../dist/core/recurring/renewal.js';

let serial = 0;
const key = () => `st-${(serial += 1)}`;
const send = (w, verb, input) => call(w.deps, verb, { workspaceId: w.workspaceId, ...input });
const must = (w, verb, input) => {
  const res = send(w, verb, input);
  assert.equal(res.ok, true, `${verb} ${JSON.stringify(res)}`);
  return res;
};
const patch = (w, s, p, more = {}) => must(w, 'update_recurring_schedule', { scheduleId: s.id, patch: p, ...more });
const read = (w, s) => must(w, 'get_recurring_schedule', { scheduleId: s.id }).schedule;
const invoice = (w, s, period) => {
  const run = settled(w, s.id).find((r) => r.period_key === period);
  return must(w, 'get_document', { documentId: run.document_id }).document;
};
const invoiceLines = (w, s, period) => must(w, 'get_document', { documentId: settled(w, s.id).find((r) => r.period_key === period).document_id }).lines;

// --- US-A12.15 ---------------------------------------------------------------------------------------------------------

test("the customer's reference stands on every invoice of the Serie, and one without has none", () => {
  const w = world('ref');
  const s = serie(w, { anchorDate: '2026-07-01', customerReference: '  PO 4711 ' });
  const plain = serie(w, { anchorDate: '2026-07-01' });
  assert.equal(s.customerReference, 'PO 4711');
  assert.equal(plain.customerReference, null);
  assert.equal(must(w, 'preview_recurring_invoice', { scheduleId: s.id }).reference, 'PO 4711');
  tick(w, '2026-07-02');
  assert.equal(invoice(w, s, '2026-07-01').reference, 'PO 4711');
  assert.equal(invoice(w, plain, '2026-07-01').reference, null);
  patch(w, s, { customerReference: ' ' });
  assert.equal(read(w, s).customerReference, null);
  assert.equal(send(w, 'update_recurring_schedule', { scheduleId: s.id, patch: { customerReference: 12 } }).field, 'customerReference');
});

test('a reference from a date on: the invoices before keep the old one, the one of that day has the new one', () => {
  const w = world('ref-from');
  const s = serie(w, { anchorDate: '2026-07-01', customerReference: 'PO 2026' });
  patch(w, s, { customerReference: 'PO 2027' }, { effectiveFrom: '2026-08-01' });
  assert.equal(read(w, s).pendingChange.customerReference, 'PO 2027');
  tick(w, '2026-07-02');
  tick(w, '2026-08-02');
  assert.deepEqual(['2026-07-01', '2026-08-01'].map((p) => invoice(w, s, p).reference), ['PO 2026', 'PO 2027']);
  assert.equal(read(w, s).customerReference, 'PO 2027');
});

test("the reference is the customer's own: it never moves to another customer, by a change or by a copy", () => {
  const w = world('ref-other');
  const other = must(w, 'create_contact', { name: 'Schreinerei Muster', partyRole: 'customer', idempotencyKey: key() }).contact.id;
  const s = serie(w, { anchorDate: '2026-07-01', customerReference: 'PO 4711' });
  const copy = (more) => must(w, 'duplicate_recurring_schedule', { scheduleId: s.id, idempotencyKey: key(), ...more }).schedule.customerReference;
  assert.deepEqual([copy({}), copy({ contactId: other })], ['PO 4711', null]);
  patch(w, s, { customerReference: 'PO 5000', notes: 'Neu' }, { effectiveFrom: '2026-09-01' });
  patch(w, s, { contactId: other });
  const now = read(w, s);
  assert.deepEqual([now.customerReference, now.pendingChange.customerReference, now.pendingChange.notes], [null, undefined, 'Neu']);
  patch(w, s, { contactId: s.contactId, customerReference: 'PO 6000' });
  assert.equal(read(w, s).customerReference, 'PO 6000');
});

for (const own of ['PO 9000', null]) {
  test(`a planned reference of the old customer goes with them, also when the change names ${own === null ? 'none' : 'the new one'}`, () => {
    const w = world(`ref-planned-${own}`);
    const other = must(w, 'create_contact', { name: 'Schreinerei Muster', partyRole: 'customer', idempotencyKey: key() }).contact.id;
    const s = serie(w, { anchorDate: '2026-07-01', customerReference: 'PO 2026' });
    patch(w, s, { customerReference: 'PO 2027' }, { effectiveFrom: '2026-08-01' });
    patch(w, s, { contactId: other, customerReference: own });
    assert.equal(read(w, s).pendingChange, null);
    for (const day of ['2026-07-02', '2026-08-02']) tick(w, day);
    assert.deepEqual(['2026-07-01', '2026-08-01'].map((p) => invoice(w, s, p).reference), [own, own]);
  });
}

test('naming the merged-away row of the same customer keeps the reference and the planned one', () => {
  const w = world('ref-merged');
  const person = { ...w, deps: { ...w.deps, actor: 'studio' } };
  const s = serie(w, { anchorDate: '2026-07-01', customerReference: 'PO 2026' });
  patch(w, s, { customerReference: 'PO 2027' }, { effectiveFrom: '2026-08-01' });
  const twin = must(w, 'create_contact', { name: 'Gärtnerei Lindenhof AG', partyRole: 'customer', idempotencyKey: key() }).contact.id;
  must(person, 'contacts_merge', { sourceId: s.contactId, targetId: twin, idempotencyKey: key() });
  assert.equal(must(w, 'duplicate_recurring_schedule', { scheduleId: s.id, contactId: s.contactId, idempotencyKey: key() }).schedule.customerReference, 'PO 2026', 'a copy for the same customer too');
  patch(w, s, { contactId: s.contactId });
  assert.deepEqual([read(w, s).customerReference, read(w, s).pendingChange.customerReference], ['PO 2026', 'PO 2027']);
});

test('invoices of one Serie are no duplicates of each other; one written by hand with the same reference and amount is', () => {
  const w = world('twins');
  setSetting(w, 'invoices.duplicate_check', 'warn');
  const s = serie(w, { anchorDate: '2026-07-01', autoIssue: true, customerReference: 'PO 4711' });
  for (const day of ['2026-07-02', '2026-08-02', '2026-09-02']) tick(w, day, { confirm: true });
  assert.deepEqual(settled(w, s.id).map((r) => r.outcome), ['issued', 'issued', 'issued']);
  assert.doesNotMatch(JSON.stringify(w.deps.store.db.prepare('SELECT * FROM recurring_run_log').all()), /possible_duplicate/);
  const byHand = must(w, 'create_document', { type: 'invoice', contactId: s.contactId, reference: 'PO 4711', lines: [{ description: 'Gartenpflege', unitPriceMinor: 42000, taxCode: 'UST81', supplyDate: '2026-09-01' }], idempotencyKey: key() }).document.id;
  const res = send({ ...w, deps: on(w, '2026-09-03') }, 'issue_invoice', { invoiceId: byHand, idempotencyKey: key() });
  assert.equal(res.ok, true);
  assert.match(JSON.stringify(res), /possible_duplicate/);
});

// --- US-A12.39 ---------------------------------------------------------------------------------------------------------

test('from_to: each line of a period names its first and last day, also the ones billed ahead; a one-off line its day only', () => {
  const w = world('span');
  setSetting(w, 'recurring.prebill', 'on');
  setSetting(w, 'recurring.line_service_period', 'from_to');
  const s = serie(w, { anchorDate: '2026-07-01', prebillPeriods: 2 });
  must(w, 'update_recurring_schedule', { scheduleId: s.id, patch: {}, nextOnly: [{ description: 'Anfahrt', unitPriceMinor: 2000, taxCode: 'UST81' }] });
  const days = (lines) => lines.map((l) => [l.supplyDate, l.supplyPeriodEnd ?? null]);
  const expected = [['2026-07-01', '2026-07-31'], ['2026-07-01', null], ['2026-08-01', '2026-08-31']];
  assert.deepEqual(days(must(w, 'preview_recurring_invoice', { scheduleId: s.id }).lines), expected);
  tick(w, '2026-07-02');
  assert.deepEqual(days(invoiceLines(w, s, '2026-07-01')), expected);
});

test('first_day (the default) states the first day alone, as before', () => {
  const w = world('day');
  const s = serie(w, { anchorDate: '2026-07-01' });
  tick(w, '2026-07-02');
  assert.deepEqual(invoiceLines(w, s, '2026-07-01').map((l) => [l.supplyDate, l.supplyPeriodEnd ?? null]), [['2026-07-01', null]]);
});

test('from_to: a period in which the VAT rate changes is refused by the preview and the run alike, and drafts nothing', () => {
  const w = world('rate');
  setSetting(w, 'recurring.line_service_period', 'from_to');
  const s = serie(w, { anchorDate: '2023-12-15' });
  assert.equal(send(w, 'preview_recurring_invoice', { scheduleId: s.id }).error, 'period_spans_rate_change');
  const [dry] = tick(w, '2023-12-16', { dryRun: true }).results;
  const [run] = tick(w, '2023-12-16').results;
  assert.deepEqual([dry.outcome, dry.error], [run.outcome, run.error]);
  assert.deepEqual([run.outcome, run.error], ['failed', 'period_spans_rate_change']);
  assert.equal(w.deps.store.db.prepare('SELECT COUNT(*) FROM document WHERE workspace_id = ?').pluck().get(w.workspaceId), 0);
});

test('a one-off line waiting for the refused period rides the next invoice, in the forecast and in the run', () => {
  const w = world('rate-extra');
  setSetting(w, 'recurring.line_service_period', 'from_to');
  const s = serie(w, { anchorDate: '2023-12-15' });
  patch(w, s, {}, { nextOnly: [{ description: 'Anfahrt', unitPriceMinor: 2000, taxCode: 'UST81' }] });
  const coming = comingInvoices(ctxOn(w, '2023-12-16'), '2024-01-31').find((run) => run.outcome === 'due');
  must(w, 'skip_recurring_period', { scheduleId: s.id, period: '2023-12-15', reason: 'Satzwechsel', idempotencyKey: key() });
  tick(w, '2024-01-16');
  assert.deepEqual([coming.periodKey, coming.lines.map((l) => l.unitPriceMinor)], ['2024-01-15', invoiceLines(w, s, '2024-01-15').map((l) => l.unitPriceMinor)]);
});

// --- US-A12.31 ---------------------------------------------------------------------------------------------------------

const ctxOn = (w, day) => wiredContext(on(w, day), w.workspaceId);
const events = (w, day) => renewalSoonTickSource.due(ctxOn(w, day), {}, null, day);
const items = (w, day) => recurringAttentionProvider.list(ctxOn(w, day), { limit: 20 }).filter((i) => i.reasonCode === 'renewal_soon');

test('30 days before a yearly invoice: one item, one occurrence per run date, and both leave with the run', () => {
  const w = world('year');
  const s = serie(w, { anchorDate: '2026-09-01', interval: 'yearly' });
  const monthly = serie(w, { anchorDate: '2026-09-01' });
  const twelve = serie(w, { anchorDate: '2026-09-05', intervalCount: 12 });
  assert.deepEqual([events(w, '2026-08-20'), items(w, '2026-08-20')], [[], []], 'off by default');
  setSetting(w, 'recurring.renewal_notice_days', 30);
  assert.deepEqual(events(w, '2026-08-01'), []);
  assert.deepEqual(events(w, '2026-08-02').map((e) => e.eventRef), [`recurring.renewal_soon:${s.id}:2026-09-01`]);
  assert.deepEqual(events(w, '2026-08-20').map((e) => e.entityId), [s.id, twelve.id]);
  assert.equal(events(w, '2026-08-20').some((e) => e.entityId === monthly.id), false);
  const { renewal } = events(w, '2026-08-20')[0].payload;
  assert.deepEqual([renewal.periodKey, renewal.periodEnd, renewal.dueOn, renewal.contactId], ['2026-09-01', '2027-08-31', '2026-09-01', s.contactId]);
  assert.ok(renewal.amountMinor > 0);
  assert.deepEqual(items(w, '2026-08-20').map((i) => [i.titleParams.date, i.since]), [['2026-09-01', '2026-08-02'], ['2026-09-05', '2026-08-06']]);
  tick(w, '2026-09-01');
  assert.deepEqual(events(w, '2026-09-02').map((e) => e.entityId), [twelve.id]);
});

test('a yearly invoice whose draft was made early and waits gives no notice', () => {
  const w = world('year-waits');
  setSetting(w, 'recurring.renewal_notice_days', 30);
  const s = serie(w, { anchorDate: '2026-08-10', interval: 'yearly', autoIssue: true });
  const early = (deps) => call(deps, 'run_due_recurring', { workspaceId: w.workspaceId, until: '2026-08-10', scheduleIds: [s.id] });
  assert.equal(events(w, '2026-07-16').length, 1);
  must(w, 'close_month', { period: '2026-07', idempotencyKey: key() });
  const run = early(on(w, '2026-07-16'));
  assert.equal(run.ok, true, JSON.stringify(run));
  assert.ok(comingInvoices(wiredContext(on(w, '2026-07-16'), w.workspaceId), '2026-08-10', true).some((r) => r.waiting === true), JSON.stringify(run.results));
  assert.deepEqual([events(w, '2026-07-16'), items(w, '2026-07-16')], [[], []]);
});

test('a Serie without a name is called by its customer', () => {
  const w = world('noname');
  setSetting(w, 'recurring.renewal_notice_days', 30);
  serie(w, { anchorDate: '2026-09-01', interval: 'yearly', name: ' ' });
  assert.deepEqual(items(w, '2026-08-20').map((i) => i.titleParams.serie), ['Gärtnerei Lindenhof']);
});

test('a skipped year and a paused Serie give no notice, and another company sees nothing', () => {
  const w = world('quiet');
  const other = { ...w, workspaceId: mintWorkspace(w.deps, 'Schreinerei Beispiel', 'other-ws').workspaceId };
  setSetting(w, 'recurring.renewal_notice_days', 30);
  setSetting(other, 'recurring.renewal_notice_days', 30);
  const skipped = serie(w, { anchorDate: '2026-09-01', interval: 'yearly' });
  const paused = serie(w, { anchorDate: '2026-09-01', interval: 'yearly' });
  assert.equal(events(w, '2026-08-20').length, 2);
  assert.deepEqual(events(other, '2026-08-20'), []);
  must(w, 'skip_recurring_period', { scheduleId: skipped.id, period: '2026-09-01', reason: 'Umbau', idempotencyKey: key() });
  must(w, 'pause_recurring_schedule', { scheduleId: paused.id });
  assert.deepEqual(events(w, '2026-08-20'), []);
});

test('a rule on recurring.renewal_soon runs once per run date, and may read the Serie, its customer and the day', () => {
  const w = world('rule');
  setSetting(w, 'recurring.renewal_notice_days', 30);
  const s = serie(w, { anchorDate: '2026-09-01', interval: 'yearly', name: 'Wartung' });
  must(w, 'create_automation_rule', {
    name: 'Kunde informieren',
    trigger: { event: 'recurring.renewal_soon' },
    action: { tool: 'tasks_create', inputTemplate: { title: '{{renewal.name}} ab {{renewal.dueOn}} ankündigen', assigneeUserId: 'studio', idempotencyKey: '{{renewal.scheduleId}}-{{renewal.dueOn}}' } },
    idempotencyKey: key(),
  });
  w.deps.store.db.prepare("UPDATE automation_rule SET enabled = 1 WHERE workspace_id = ? AND trigger_event = 'recurring.renewal_soon'").run(w.workspaceId);
  for (const day of ['2026-08-20', '2026-08-21']) must({ ...w, deps: on(w, day) }, 'run_due_automations', {});
  const ran = w.deps.store.db.prepare("SELECT event_ref, status, error_code FROM automation_run WHERE workspace_id = ? AND trigger_event = 'recurring.renewal_soon'").all(w.workspaceId);
  assert.deepEqual(ran, [{ event_ref: `recurring.renewal_soon:${s.id}:2026-09-01`, status: 'ok', error_code: null }]);
  assert.deepEqual(w.deps.store.db.prepare("SELECT title FROM task WHERE title LIKE 'Wartung%'").pluck().all(), ['Wartung ab 2026-09-01 ankündigen']);
});

test('a rule whose author may not read sales gets nothing of the coming year', () => {
  const w = world('rights');
  setSetting(w, 'recurring.renewal_notice_days', 30);
  serie(w, { anchorDate: '2026-09-01', interval: 'yearly' });
  // The first invitation is what makes the rights of a company count (D50).
  must({ ...w, deps: { ...w.deps, actor: 'studio' } }, 'invite_member', { email: 'team@muster.example', role: 'owner', idempotencyKey: key() });
  const ctx = ctxOn(w, '2026-08-20');
  const [ev] = events(w, '2026-08-20');
  const verdict = (actor, condition, template) => judgeEventForRule(ctx, actor, ev, condition, template).withheldBy;
  assert.equal(verdict('niemand', null, { title: '{{renewal.contactName}}' }), 'read_sales');
  assert.equal(verdict('niemand', null, { title: '{{result.renewal.name}}' }), 'read_sales');
  assert.equal(verdict('niemand', { all: [{ field: 'renewal.amountMinor', op: 'gt', value: 0 }] }, { title: 'Bald' }), 'read_sales', 'a condition reads too');
  assert.equal(verdict('niemand', null, { title: 'Bald ist es soweit' }), null, 'a rule that reads nothing of it runs');
  assert.equal(verdict('studio', null, { title: '{{renewal.contactName}}' }), null);
});
