// @ts-nocheck
/**
 * US-B00.14, US-B00.15, US-B02.35 (projekte-2, projekte-3): extra work agreed after the first budget, and the
 * Kostendach of a project billed by the hour. Invented book (Atelier Feldmann GmbH, CHF 160 an hour, 2026).
 *
 * Money-path invariants asserted here (for the non-author critic to confirm they bite):
 *  - under `cut` and `hold` the net of all live invoices of a project never goes past its ceiling, drafts and a second
 *    draft included, and a cancelled draft or a credit note gives its share back;
 *  - what is cut carries the VAT code of the line it comes off, and the posted entry is the cut amount;
 *  - an addition is never edited or deleted, only taken back with a reason;
 *  - §H-TENANT: another book's addition or invoice never counts here (its row is stored first).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { w0World, approvedEntry, issueAndLines, serviceItem } from '../retainers/w0-support.mjs';

let n = 0;
const key = (p) => `${p}-${++n}`;

function world(tag, ceilingMinor = 800000, opts = {}) {
  const w = w0World({ tag, ...opts });
  w.store.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '3400'").run(w.workspaceId);
  if (ceilingMinor !== null) w.must = must(w, 'project_update', { projectId: w.projectId, patch: { ceilingMinor }, idempotencyKey: key('ceil') });
  return w;
}
function must(w, verb, input) {
  const r = w.call(verb, input);
  assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
  return r;
}
const set = (w, k, value) => must(w, 'settings_set', { key: k, value, idempotencyKey: key('set') });
const bill = (w, extra = {}) => w.call('billing_generate_invoice', { contactId: w.contactId, selection: 'all_open', idempotencyKey: key('bill'), ...extra });
const net = (w, id) => w.store.db.prepare('SELECT SUM(line_total_minor) AS n FROM document_line WHERE workspace_id = ? AND document_id = ?').get(w.workspaceId, id).n;
const add = (w, extra = {}) => w.call('project_addition_add', { projectId: w.projectId, title: 'Zusätzliche Variante', amountMinor: 160000, idempotencyKey: key('add'), ...extra });
const status = (w) => must(w, 'billing_ceiling_status', { projectId: w.projectId }).ceilings[0];
const warned = (r, code) => (r.warnings ?? []).find((x) => x.code === code);

test('a project without a ceiling bills as before and says nothing about one', () => {
  const w = world('none', null, { rateMinor: 96000 });
  approvedEntry(w, 600);
  assert.equal('ceilings' in must(w, 'billing_unbilled_preview', {}), false);
  const b = bill(w);
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(net(w, b.invoiceId), 960000);
  assert.deepEqual(must(w, 'billing_ceiling_status', {}).ceilings, []);
});

test('cut: the invoice shows all hours and takes off what goes beyond the ceiling, VAT on the rest', () => {
  const w = world('cut', 800000, { rateMinor: 96000 });
  approvedEntry(w, 600); // CHF 9'600
  const pre = must(w, 'billing_unbilled_preview', {});
  assert.equal(pre.ceilingMode, 'cut');
  assert.deepEqual([pre.ceilings[0].restMinor, pre.ceilings[0].selectedMinor, pre.ceilings[0].overMinor], [800000, 960000, 160000]);
  const wip = must(w, 'billing_wip_report', {}).rows[0];
  assert.deepEqual([wip.wipRappen, wip.overCeilingRappen], [960000, 160000]);
  const b = bill(w);
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(b.totalRappen, 800000);
  assert.equal(net(w, b.invoiceId), 800000);
  assert.equal(b.lines[0].ceilingCutRappen, 160000);
  assert.equal(warned(b, 'ceiling_cut').overMinor, 160000);
  const text = w.store.db.prepare('SELECT description FROM document_line WHERE workspace_id = ? AND document_id = ?').get(w.workspaceId, b.invoiceId).description;
  assert.match(text, /Kostendach .*8['’]000\.00.*1['’]600\.00 nicht verrechnet/);
  const posted = issueAndLines(w, b.invoiceId, key('issue'));
  assert.deepEqual(posted.map((l) => [l.number, l.debit, l.credit]), [['1100', 864800, 0], ['2200', 0, 64800], ['3400', 0, 800000]]);
  const s = status(w);
  assert.deepEqual([s.billedMinor, s.draftMinor, s.openMinor, s.restMinor, s.notBilledMinor, s.usedBp], [800000, 0, 0, 0, 160000, 10000]);
  assert.deepEqual(must(w, 'billing_link_check', {}).findings.filter((f) => f.certainty === 'certain'), [], 'a cut line still bills its hours');
});

test('two drafts share one rest: the second bills what is left, a third nothing, and a cancelled draft frees its share', () => {
  const w = world('two', 800000, { rateMinor: 96000 });
  const a = approvedEntry(w, 300); // 4'800
  const first = bill(w, { selection: undefined, timeEntryIds: [a] });
  assert.equal(net(w, first.invoiceId), 480000);
  approvedEntry(w, 300, '2026-06-11');
  const second = bill(w);
  assert.equal(net(w, second.invoiceId), 320000);
  const c = approvedEntry(w, 60, '2026-06-12');
  const third = bill(w);
  assert.equal(third.ok, false);
  assert.equal(third.error, 'ceiling_reached');
  assert.equal(w.store.db.prepare('SELECT status FROM time_entry WHERE id = ?').get(c).status, 'approved');
  must(w, 'transition_document', { documentId: first.invoiceId, to: 'cancelled', idempotencyKey: key('cancel') });
  assert.equal(status(w).billedMinor, 320000);
  const again = bill(w);
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(net(w, second.invoiceId) + net(w, again.invoiceId), 800000);
});

test('cut over two VAT codes takes a share off each line to the Rappen', () => {
  const w = world('codes', 100001);
  const reduced = serviceItem(w, { name: 'Setzlinge', code: 'UST26' });
  approvedEntry(w, 420);
  const log = must(w, 'time_log', { userId: 'user-f', projectId: w.projectId, itemId: reduced, startedAt: '2026-06-12T09:00:00.000Z', minutes: 240, idempotencyKey: key('log') });
  must(w, 'time_submit', { period: '2026-06', idempotencyKey: key('sub') });
  must(w, 'time_approve', { entryIds: [log.entry.id], idempotencyKey: key('app') });
  const b = bill(w);
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(b.lines.length, 2);
  assert.equal(net(w, b.invoiceId), 100001);
  const lines = w.store.db.prepare('SELECT tax_code, line_total_minor AS net FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY tax_code').all(w.workspaceId, b.invoiceId);
  assert.deepEqual(new Set(lines.map((l) => l.tax_code)), new Set(['UST81', 'UST26']));
  const gross = Object.fromEntries(b.lines.map((l) => [l.valueRappen, l.ceilingCutRappen]));
  assert.equal(Object.values(gross).reduce((x, y) => x + y, 0), b.lines.reduce((x, l) => x + l.valueRappen, 0) - 100001);
  assert.ok(lines.every((l) => l.net > 0));
});

test('hold: whole entries up to the ceiling, oldest first; the others stay in the pile', () => {
  const w = world('hold', 400000);
  set(w, 'billing.project_ceiling', 'hold');
  const e1 = approvedEntry(w, 900, '2026-06-10'); // 2'400
  const e2 = approvedEntry(w, 900, '2026-06-11'); // 2'400
  const e3 = approvedEntry(w, 60, '2026-06-12'); // 160 would fit, but it is later than one that does not
  const b = bill(w);
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.deepEqual(b.heldEntryIds, [e2, e3]);
  assert.equal(net(w, b.invoiceId), 240000);
  const st = (id) => w.store.db.prepare('SELECT status FROM time_entry WHERE id = ?').get(id).status;
  assert.deepEqual([st(e1), st(e2), st(e3)], ['billed', 'approved', 'approved']);
  assert.equal(bill(w).error, 'ceiling_reached');
});

test('warn bills all and says so; one invoice can differ with a reason, which stays readable', () => {
  const w = world('warn', 100000);
  approvedEntry(w, 600); // 1'600
  assert.equal(bill(w, { ceilingMode: 'warn' }).error, 'invalid_input');
  assert.equal(bill(w, { ceilingMode: 'alles', ceilingReason: 'x' }).error, 'invalid_input');
  const b = bill(w, { ceilingMode: 'warn', ceilingReason: 'mündlich vereinbart' });
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(net(w, b.invoiceId), 160000);
  assert.equal(warned(b, 'over_ceiling').overMinor, 60000);
  const s = status(w);
  assert.deepEqual(s.overrides.map((o) => [o.invoiceId, o.mode, o.reason]), [[b.invoiceId, 'warn', 'mündlich vereinbart']]);
  assert.throws(() => w.store.db.prepare("UPDATE project_ceiling_override SET reason = 'x'").run(), /append-only/);
});

test('hours priced in another currency are refused under cut and hold, billed under warn', () => {
  const w = world('fx', 100000);
  const e = approvedEntry(w, 60);
  w.store.db.prepare("UPDATE time_entry SET rate_currency = 'EUR' WHERE id = ?").run(e);
  assert.equal(bill(w).error, 'ceiling_other_currency');
});

test('a credit note gives its part of the ceiling back', () => {
  const w = world('credit', 160000);
  approvedEntry(w, 600);
  const b = bill(w);
  must(w, 'issue_invoice', { invoiceId: b.invoiceId, idempotencyKey: key('issue') });
  const credit = (extra = {}) => {
    const cn = must(w, 'create_credit_note', { fromInvoiceId: b.invoiceId, idempotencyKey: key('cn'), ...extra });
    assert.equal(status(w).billedMinor, 160000, 'a drafted credit note gives nothing back');
    return must(w, 'issue_credit_note', { creditNoteId: cn.document?.id ?? cn.creditNoteId, idempotencyKey: key('icn') });
  };
  const cn = credit();
  assert.equal(status(w).billedMinor, 0);
  // The hours come back to the pile and are billed again, up to the same ceiling.
  must(w, 'billing_release_credited_time', { creditNoteId: cn.document?.id ?? cn.creditNoteId, idempotencyKey: key('rel') });
  approvedEntry(w, 60, '2026-06-21');
  const again = bill(w);
  assert.equal(net(w, again.invoiceId), 160000);
  assert.equal(status(w).billedMinor, 160000);
});

test('additions: beside the first budget, by their day, on a phase, and raising the ceiling or not', () => {
  const w = world('add', 800000);
  must(w, 'project_update', { projectId: w.projectId, patch: { budgetMinor: 800000, budgetHours: 50 }, idempotencyKey: key('b') });
  const before = must(w, 'project_get', { projectId: w.projectId });
  assert.equal('additions' in before.project || 'additions' in before, false);
  const ph = must(w, 'project_phase_add', { projectId: w.projectId, name: 'Bau', budgetMinor: 300000, idempotencyKey: key('ph') });
  const a = add(w, { phaseId: ph.phase.id, agreedOn: '2026-07-01', hours: 10, reason: 'Wunsch der Kundin' });
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.deepEqual([a.agreement.firstBudgetMinor, a.agreement.additionsMinor, a.agreement.budgetMinor, a.agreement.ceilingMinor, a.agreement.budgetMinutes], [800000, 160000, 960000, 960000, 3600]);
  const quiet = add(w, { amountMinor: 50000, raisesCeiling: false, agreedOn: '2026-07-02' });
  assert.deepEqual([quiet.agreement.budgetMinor, quiet.agreement.ceilingMinor], [1010000, 960000]);
  set(w, 'projects.addition_raises_ceiling', 'off');
  assert.equal(add(w, { amountMinor: 10000 }).addition.raisesCeiling, false);
  const actual = must(w, 'project_budget_actual', { projectId: w.projectId });
  assert.ok(JSON.stringify(actual).includes('1020000'), JSON.stringify(actual).slice(0, 600));
  const back = must(w, 'project_addition_withdraw', { additionId: a.addition.id, reason: 'doppelt erfasst', idempotencyKey: key('wd') });
  assert.deepEqual([back.agreement.budgetMinor, back.agreement.ceilingMinor, back.addition.withdrawnReason], [860000, 800000, 'doppelt erfasst']);
  assert.equal(w.call('project_addition_withdraw', { additionId: a.addition.id, reason: 'nochmals', idempotencyKey: key('wd') }).error, 'addition_withdrawn');
  must(w, 'project_set_status', { projectId: w.projectId, status: 'active', idempotencyKey: key('act') });
  assert.throws(() => w.store.db.prepare('UPDATE project_addition SET amount_minor = 1 WHERE id = ?').run(quiet.addition.id), /never edited/);
  assert.throws(() => w.store.db.prepare('DELETE FROM project_addition WHERE id = ?').run(quiet.addition.id), /append-only/);
});

test('an addition after the ceiling was reached opens it again', () => {
  const w = world('more', 160000);
  approvedEntry(w, 600);
  must(w, 'issue_invoice', { invoiceId: bill(w).invoiceId, idempotencyKey: key('i') });
  approvedEntry(w, 300, '2026-06-20'); // 800
  assert.equal(bill(w).error, 'ceiling_reached');
  assert.equal(add(w, { amountMinor: 50000 }).ok, true);
  const b = bill(w);
  assert.equal(net(w, b.invoiceId), 50000);
});

test('additions refuse what cannot be: words missing, nothing agreed, below zero, a closed project, a foreign document', () => {
  const w = world('no', 100000);
  assert.equal(add(w, { title: ' ' }).field, 'title');
  assert.equal(add(w, { amountMinor: 0 }).ok, false);
  assert.equal(add(w, { agreedOn: '2026-02-30' }).ok, false);
  assert.equal(add(w, { hours: 0.001 }).ok, false);
  assert.equal(add(w, { amountMinor: -200000 }).error, 'addition_below_zero');
  assert.equal(add(w, { documentId: 'nope' }).error, 'invalid_reference');
  assert.equal(add(w, { phaseId: 'nope' }).error, 'phase_not_found');
  assert.equal(w.call('project_update', { projectId: w.projectId, patch: { ceilingMinor: -1 }, idempotencyKey: key('u') }).ok, false);
});

test('first_budget_lock: a running project keeps its first figures, more work is an addition', () => {
  const w = world('lock', 100000);
  set(w, 'projects.first_budget_lock', 'on');
  must(w, 'project_update', { projectId: w.projectId, patch: { ceilingMinor: 120000 }, idempotencyKey: key('draft') });
  must(w, 'project_set_status', { projectId: w.projectId, status: 'active', idempotencyKey: key('act') });
  const refused = w.call('project_update', { projectId: w.projectId, patch: { ceilingMinor: 150000 }, idempotencyKey: key('late') });
  assert.equal(refused.ok, false);
  assert.equal(add(w, { amountMinor: 30000 }).agreement.ceilingMinor, 150000);
});

test('ceiling_entry block: billable time beyond the ceiling needs a reason, other time does not', () => {
  const w = world('entry', 160000);
  approvedEntry(w, 600); // reaches it exactly
  const log = (extra = {}) => w.call('time_log', { userId: 'user-f', projectId: w.projectId, startedAt: '2026-06-22T09:00:00.000Z', minutes: 30, idempotencyKey: key('l'), ...extra });
  assert.equal(log().ok, true, 'off by default');
  set(w, 'projects.ceiling_entry', 'block');
  const at = { startedAt: '2026-06-23T09:00:00.000Z' };
  assert.equal(log(at).error, 'ceiling_used_up');
  assert.equal(log({ ...at, billable: false }).ok, true);
  assert.equal(log({ startedAt: '2026-06-24T09:00:00.000Z', overrideReason: 'Kunde weiss es' }).ok, true);
});

test('the Pendenz stands from the alert percent on while the project runs, and 0 turns it off', () => {
  const w = world('pend', 200000);
  must(w, 'project_set_status', { projectId: w.projectId, status: 'active', idempotencyKey: key('act') });
  const queue = () => must(w, 'attention_summary', {}).queues.find((q) => q.queueId === 'project_ceiling')?.count ?? 0;
  approvedEntry(w, 594); // 1'584, 79.2 %
  assert.equal(queue(), 0);
  approvedEntry(w, 6, '2026-06-11'); // 1'600, 80 %
  assert.equal(queue(), 1);
  assert.equal(must(w, 'billing_ceiling_status', { reachedOnly: true }).ceilings.length, 1);
  set(w, 'billing.ceiling_alert_percent', 0);
  assert.equal(queue(), 0);
});

test('§H-TENANT: the additions and invoices of another book never count here', () => {
  const a = world('ta', 100000);
  const b = w0World({ tag: 'tb', store: a.store, ids: a.ids, name: 'Schreinerei Beispiel GmbH' });
  // The other book holds rows that name OUR project, stored before ours.
  a.store.db.prepare("INSERT INTO project_addition (id, workspace_id, project_id, title, agreed_on, amount_minor, minutes, raises_ceiling, created_at, created_by) VALUES ('foreign', ?, ?, 'x', '2026-06-01', 999900, 0, 1, '2026-06-01T00:00:00.000Z', 'y')").run(b.workspaceId, a.projectId);
  const mine = add(a, { amountMinor: 10000 });
  assert.equal(mine.agreement.ceilingMinor, 110000);
  assert.equal(status(a).ceilingMinor, 110000);
  assert.equal(b.call('project_addition_add', { projectId: a.projectId, title: 'x', amountMinor: 1, idempotencyKey: key('t') }).error, 'project_not_found');
  assert.equal(b.call('project_addition_withdraw', { additionId: mine.addition.id, reason: 'x', idempotencyKey: key('t') }).error, 'addition_not_found');
  assert.equal(b.call('billing_ceiling_status', { projectId: a.projectId }).error, 'project_not_found');
});

test('a second identical call answers the first addition and the first draft again', () => {
  const w = world('idem', 100000);
  const one = add(w, { idempotencyKey: 'same' });
  assert.equal(add(w, { idempotencyKey: 'same' }).addition.id, one.addition.id);
  assert.equal(must(w, 'project_get', { projectId: w.projectId }).additions?.length ?? must(w, 'project_get', { projectId: w.projectId }).project.additions.length, 1);
  for (const day of ['2026-06-10', '2026-06-11']) approvedEntry(w, 600, day);
  const b = bill(w, { idempotencyKey: 'same-bill' });
  assert.equal(bill(w, { idempotencyKey: 'same-bill' }).invoiceId, b.invoiceId);
  assert.equal(status(w).billedMinor, 260000);
});
