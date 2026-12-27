/**
 * D344 part 2 (US-A16.22): more time on an invoice already sent.
 *
 * What must hold: the invoice does not change by a byte; one append-only row beside it moves the day everything that
 * asks "is it late" counts from; a list as of an earlier day still says what was known then; a proposed reminder drops
 * or restates, an issued one stands; the interest note follows the setting; nothing is ever posted by it.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { getAction, wiredContext } from '../../dist/api/registry.js';
import { readDelayHistory } from '../../dist/core/liquidity/delay.js';
import { book, letterText, must, FEE } from './case-support.mjs';

const GROSS = 108100;
const LEVELS = [{ daysOverdue: 5, feeMinor: FEE }, { daysOverdue: 10 }, { daysOverdue: 20 }];

function world() {
  const w = book({ day: '2026-06-02' });
  const customer = w.customer('Nord');
  const documentId = w.invoice(customer); // due 2026-06-01, issued on the 2nd, today 2026-06-10
  w.at('2026-06-10');
  return { w, customer, documentId };
}
const extend = (w, documentId, newDueDate, more = {}) => w.act('extend_invoice_due_date', { documentId, newDueDate, ...more });

test('the agreed day moves the open item, never the invoice, and nothing is posted', () => {
  const { w, customer, documentId } = world();
  assert.equal(w.item(documentId).daysOverdue, 9);
  const row = () => JSON.stringify(w.store.db.prepare('SELECT * FROM document WHERE id = ?').get(documentId));
  const before = { row: row(), entries: w.entries(), pdf: must(w.call('document_sheet', { documentId })) };

  const res = must(extend(w, documentId, '2026-06-20', { reason: 'Telefonisch vereinbart' }));
  assert.equal(res.originalDueDate, '2026-06-01');
  assert.equal(res.dueDate, '2026-06-20');
  assert.equal(res.extensions.length, 1);
  assert.equal(res.extensions[0].reason, 'Telefonisch vereinbart');

  const item = w.item(documentId);
  assert.deepEqual(
    [item.dueDate, item.originalDueDate, item.dueExtended, item.daysOverdue, item.overdue, item.openMinor],
    ['2026-06-20', '2026-06-01', true, 0, false, GROSS],
  );
  assert.equal(row(), before.row, 'the invoice row is as issued');
  assert.deepEqual(must(w.call('document_sheet', { documentId })), before.pdf, 'the PDF is byte for byte the same');
  assert.equal(w.entries(), before.entries, 'nothing posted');
  const view = must(w.call('get_document', { documentId })).document;
  assert.deepEqual([view.dueDate, view.effectiveDueDate], ['2026-06-01', '2026-06-20']);
  const listed = must(w.call('list_documents', { type: 'invoice' })).documents.find((d) => d.id === documentId);
  assert.equal(listed.effectiveDueDate, '2026-06-20');
  w.at('2026-06-25');
  assert.equal(w.item(documentId).daysOverdue, 5, 'late from the agreed day');
  assert.equal(must(w.call('customer_balance', { customerId: customer })).ok, true);
  w.ties('2026-06-25');
});

test('a book without an extension carries no new day anywhere', () => {
  const { w, documentId } = world();
  const item = w.item(documentId);
  assert.deepEqual([item.dueDate, item.originalDueDate, item.dueExtended], ['2026-06-01', '2026-06-01', false]);
  assert.equal('effectiveDueDate' in must(w.call('get_document', { documentId })).document, false);
});

test('a list as of an earlier day says what was known then; the newest agreement counts; taking it back is a new row', () => {
  const { w, documentId } = world();
  must(extend(w, documentId, '2026-06-20')); // known from 2026-06-10
  w.at('2026-06-15');
  must(extend(w, documentId, '2026-06-30'));
  assert.equal(w.item(documentId, '2026-06-09').daysOverdue, 8, 'before the agreement nobody knew of it');
  assert.equal(w.item(documentId, '2026-06-12').dueDate, '2026-06-20');
  assert.equal(w.item(documentId, '2026-06-15').dueDate, '2026-06-30');
  // A shorter agreement replaces a longer one.
  must(extend(w, documentId, '2026-06-18'));
  assert.equal(w.item(documentId).dueDate, '2026-06-18');
  w.at('2026-06-16');
  const back = must(w.act('extend_invoice_due_date', { documentId, takeBack: true }));
  assert.deepEqual([back.dueDate, back.extended, back.extensions.length], ['2026-06-01', false, 4]);
  assert.equal(w.item(documentId).daysOverdue, 15);
  assert.equal(w.item(documentId, '2026-06-12').dueDate, '2026-06-20', 'the past stays the past');
  assert.equal(w.act('extend_invoice_due_date', { documentId, takeBack: true }).error, 'nothing_to_take_back');
});

test('the day an agreement is known from is the day of the book, not the UTC day', () => {
  const { w, documentId } = world();
  w.at('2026-06-14T22:30:00.000Z'); // 00:30 on the 15th in Zurich
  must(extend(w, documentId, '2026-06-30'));
  assert.equal(w.item(documentId, '2026-06-14').dueDate, '2026-06-01');
  assert.equal(w.item(documentId, '2026-06-15').dueDate, '2026-06-30');
});

test('the refusals write nothing', () => {
  const { w, customer, documentId } = world();
  const draft = must(w.act('create_document', { type: 'invoice', contactId: customer, currency: 'CHF', dueDate: '2026-06-01', lines: [{ description: 'Entwurf', unitPriceMinor: 100, taxCode: 'UST81' }] })).document.id;
  const quote = must(w.act('create_document', { type: 'quote', contactId: customer, currency: 'CHF', lines: [{ description: 'Offerte', unitPriceMinor: 100, taxCode: 'UST81' }] })).document.id;
  const paid = w.invoice(customer);
  w.pay(customer, paid, GROSS, '2026-06-10');
  const cancelled = w.invoice(customer);
  must(w.act('transition_document', { documentId: cancelled, to: 'cancelled' }), 'cancel');
  const refused = (input, error) => assert.equal(w.act('extend_invoice_due_date', input).error, error, JSON.stringify(input));
  refused({ documentId, newDueDate: '2026-05-31' }, 'before_original_due_date');
  refused({ documentId, newDueDate: '2026-06-01' }, 'already_due_then');
  refused({ documentId }, 'invalid_input');
  refused({ documentId, newDueDate: '2026-02-30' }, 'invalid_input');
  refused({ documentId, newDueDate: '2026-06-20', interestDay: 'someday' }, 'invalid_input');
  refused({ documentId, newDueDate: '2026-06-20', takeBack: true }, 'invalid_input');
  refused({ documentId: draft, newDueDate: '2026-06-20' }, 'not_issued');
  refused({ documentId: quote, newDueDate: '2026-06-20' }, 'not_an_invoice');
  refused({ documentId: paid, newDueDate: '2026-06-20' }, 'nothing_open');
  refused({ documentId: cancelled, newDueDate: '2026-06-20' }, 'nothing_open');
  refused({ documentId: 'doc_missing', newDueDate: '2026-06-20' }, 'not_found');
  w.set('invoices.extension_max_days', 30);
  refused({ documentId, newDueDate: '2026-07-02' }, 'extension_too_long');
  assert.equal(w.count('invoice_due_extension'), 0);
  must(extend(w, documentId, '2026-07-01'));
});

test('idempotent on rows, append-only, and another workspace sees nothing', () => {
  const { w, documentId } = world();
  const input = { documentId, newDueDate: '2026-06-20', idempotencyKey: 'once' };
  const first = must(w.call('extend_invoice_due_date', input));
  assert.deepEqual(w.call('extend_invoice_due_date', input), first);
  assert.equal(extend(w, documentId, '2026-06-20').error, 'already_due_then', 'the same day under a new key adds no row');
  assert.equal(w.count('invoice_due_extension'), 1);
  assert.throws(() => w.store.db.prepare("UPDATE invoice_due_extension SET new_due_date = '2030-01-01'").run(), /append-only/);
  assert.throws(() => w.store.db.prepare('DELETE FROM invoice_due_extension').run(), /append-only/);
  const other = book({ shared: w, name: 'Fremdbuch AG' });
  assert.equal(other.act('extend_invoice_due_date', { documentId, newDueDate: '2026-07-20' }).error, 'not_found');
  assert.equal(other.call('list_invoice_due_extensions', { documentId }).error, 'not_found');
  assert.equal(must(w.call('list_invoice_due_extensions', { documentId })).extensions.length, 1);
});

test('a reminder run proposes by the agreed day, also when it looks back to a day before the agreement', () => {
  const { w, documentId } = world();
  w.policy(LEVELS);
  must(extend(w, documentId, '2026-06-20'));
  assert.equal(must(w.act('propose_dunning_run')).runId, null, 'not late any more');
  assert.equal(must(w.act('propose_dunning_run', { asOf: '2026-06-09' })).runId, null, 'a run dated before the agreement does not chase it either');
  w.at('2026-06-26');
  const run = must(w.act('propose_dunning_run'));
  assert.deepEqual([run.items[0].dueDate, run.items[0].daysOverdue], ['2026-06-20', 6]);
});

test('an item already proposed drops at issue, or names the agreed day; no fee books for a dropped one', () => {
  const { w, customer, documentId } = world();
  w.policy(LEVELS);
  const second = w.invoice(customer);
  const run = must(w.act('propose_dunning_run'));
  assert.equal(run.items.length, 2);
  must(extend(w, documentId, '2026-06-20'));
  const issued = must(w.act('issue_dunning_run', { runId: run.runId, confirmed: true }));
  assert.deepEqual(issued.droppedMoreTime, [documentId]);
  assert.deepEqual(issued.items.map((i) => i.documentId), [second]);
  assert.equal(w.item(documentId).dunningFeeMinor, 0);
  assert.equal(w.item(second).dunningFeeMinor, FEE);
  w.ties('2026-06-10');

  // Still late enough on the letter's day: it goes out with the agreed day.
  const x = world();
  x.w.policy(LEVELS);
  const xr = must(x.w.act('propose_dunning_run'));
  must(extend(x.w, x.documentId, '2026-06-04'));
  const xi = must(x.w.act('issue_dunning_run', { runId: xr.runId, confirmed: true }));
  assert.deepEqual([xi.items[0].dueDate, xi.items[0].daysOverdue], ['2026-06-04', 6]);
  assert.match(letterText(x.w, xr.runId, x.customer), /04\.06\.2026/);

  // The only item gets more time: nothing to issue, and the run is still a proposal.
  const y = world();
  y.w.policy(LEVELS);
  const yr = must(y.w.act('propose_dunning_run'));
  must(extend(y.w, y.documentId, '2026-06-20'));
  const refused = y.w.act('issue_dunning_run', { runId: yr.runId, confirmed: true });
  assert.equal(refused.error, 'nothing_to_issue');
  assert.deepEqual(refused.droppedMoreTime, [y.documentId]);
});

test('an issued reminder not sent yet is held, also after the new day has passed; giving the time back frees it', () => {
  const { w, customer, documentId } = world();
  w.policy(LEVELS);
  const run = must(w.act('propose_dunning_run'));
  must(w.act('issue_dunning_run', { runId: run.runId, confirmed: true }));
  const letter = letterText(w, run.runId, customer);
  w.at('2026-06-11');
  must(extend(w, documentId, '2026-06-20'));
  const held = must(w.call('get_dunning_run', { runId: run.runId }));
  assert.equal(held.debtors[0].changeReason, 'more_time');
  assert.equal(held.items[0].level, 1);
  assert.equal(held.items[0].demandedFeeMinor, FEE);
  assert.equal(w.item(documentId).dunningLevel, 1);
  assert.equal(letterText(w, run.runId, customer), letter, 'the letter is the letter that was issued');
  w.at('2026-06-21');
  assert.equal(must(w.call('get_dunning_run', { runId: run.runId })).debtors[0].changeReason, 'more_time', 'the letter still names the old day');
  must(w.act('extend_invoice_due_date', { documentId, takeBack: true }));
  assert.equal(must(w.call('get_dunning_run', { runId: run.runId })).debtors[0].changedSinceIssue, false);
});

test('interest after more time: no day up to the new one by default, the old start as a setting or for one invoice', () => {
  const start = (mode, setting, interestDay) => {
    const w = book();
    const customer = w.customer('Zins');
    w.set('dunning.interest_from', mode);
    if (setting !== undefined) w.set('dunning.interest_after_extension', setting);
    const documentId = w.invoice(customer);
    w.policy([{ daysOverdue: 5 }, { daysOverdue: 6, showInterest: true }, { daysOverdue: 90 }]);
    const first = must(w.act('propose_dunning_run')); // letter 10.06., pay by 20.06.
    must(w.act('issue_dunning_run', { runId: first.runId, confirmed: true }));
    must(w.act('mark_dunning_letter_posted', { runId: first.runId, debtorId: customer }));
    if (interestDay !== null) must(extend(w, documentId, '2026-06-30', interestDay === undefined ? {} : { interestDay }));
    w.at('2026-07-15');
    const run = must(w.act('propose_dunning_run'));
    const issued = must(w.act('issue_dunning_run', { runId: run.runId, confirmed: true }));
    assert.equal(issued.items[0].level, 2);
    assert.equal(run.items[0].interestFrom, issued.items[0].interestFrom, 'proposal and issue agree');
    return [issued.items[0].interestFrom, issued.items[0].interestDays];
  };
  // Without an extension: as today.
  assert.deepEqual(start('due_date', undefined, null), ['2026-06-02', 44]);
  assert.deepEqual(start('first_reminder_deadline', undefined, null), ['2026-06-21', 25]);
  // With one: the new day, whichever start is set.
  assert.deepEqual(start('due_date'), ['2026-07-01', 15]);
  assert.deepEqual(start('first_reminder_deadline'), ['2026-07-01', 15]);
  assert.deepEqual(start('due_date', 'original_day'), ['2026-06-02', 44]);
  assert.deepEqual(start('first_reminder_deadline', 'original_day'), ['2026-06-21', 25]);
  // One agreement decides it for itself.
  assert.deepEqual(start('due_date', undefined, 'original_day'), ['2026-06-02', 44]);
  assert.deepEqual(start('due_date', 'original_day', 'new_day'), ['2026-07-01', 15]);
});

test('an agent proposes, a person approves; an agreement made in between makes an approved reminder issue ask again', () => {
  const { w, documentId } = world();
  w.policy(LEVELS);
  const run = must(w.act('propose_dunning_run'));
  const agent = { ...w.deps, actor: 'agent' };
  const asked = handleRest('issue_dunning_run', { workspaceId: w.workspaceId, runId: run.runId, confirmed: true, idempotencyKey: 'a-i' }, agent).body;
  assert.equal(asked.drafted, true, JSON.stringify(asked));
  const { actionId } = asked;
  must(extend(w, documentId, '2026-06-03'));
  const decided = getAction('approve_drafted_action').run({ ...w.deps, actor: 'studio' }, { workspaceId: w.workspaceId, actionId, idempotencyKey: 'a-d' });
  assert.equal(decided.error, 'vorschlag_stale', JSON.stringify(decided));

  const mine = handleRest('extend_invoice_due_date', { workspaceId: w.workspaceId, documentId, newDueDate: '2026-06-25', idempotencyKey: 'a-e' }, agent).body;
  assert.equal(w.item(documentId).dueDate, '2026-06-03', `nothing moves before a person approves: ${JSON.stringify(mine)}`);
});

test('the portal names the agreed day beside the printed one', () => {
  const { w, customer, documentId } = world();
  must(extend(w, documentId, '2026-06-20'));
  const grant = must(w.act('portal_grant_create', { contactId: customer, scopes: [{ kind: 'all_invoices' }], expiresAt: '2026-07-10' }), 'grant');
  must(w.act('portal_grant_send', { grantId: grant.grantId ?? grant.grant.id, confirmed: true }), 'send');
  const seen = must(getAction('portal_resolve').run(w.deps, { token: grant.tokenOnce }), 'resolve');
  const invoice = (seen.invoices ?? seen.portal.invoices).find((i) => i.id === documentId);
  assert.deepEqual([invoice.dueDate, invoice.originalDueDate], ['2026-06-20', '2026-06-01']);
});

test('a customer who paid on the agreed day paid on time in the payment habits', () => {
  const { w, customer, documentId } = world();
  const other = w.invoice(customer);
  must(extend(w, documentId, '2026-06-20'));
  w.at('2026-06-20');
  w.pay(customer, documentId, GROSS, '2026-06-20');
  w.pay(customer, other, GROSS, '2026-06-20');
  const history = readDelayHistory(wiredContext(w.deps, w.workspaceId), '2026-06-30');
  assert.deepEqual([...history.pooled].sort((a, b) => a - b), [0, 19]);
});
