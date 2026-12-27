/**
 * A40 (wied-1 to wied-3): the cash plan counts the invoices a Serie really makes. It once read the cadence by itself
 * and knew neither «every N months», nor a change planned from a day, nor billing after the period, nor a skip.
 * The oracle is the Serie's own answer (`get_recurring_schedule.upcoming`). Synthetic data, clock 2026-07-16.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function world(name = 'Beispiel GmbH', deps = freshDeps(), key = 'ws') {
  const { workspaceId, accId } = mintWorkspace(deps, name, key);
  const call = (tool, input = {}) => getAction(tool).run(deps, { workspaceId, ...input });
  call('vat_seed_defaults', {});
  assert.equal(call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' }).ok, true);
  assert.equal(call('create_bank_account', { ledgerAccountId: accId('1020'), name: 'Bank', iban: 'CH93 0076 2011 6238 5295 7', currency: 'CHF', idempotencyKey: `${key}-b` }).ok, true);
  const customer = call('create_contact', { partyRole: 'customer', name: 'Gärtnerei Lindenhof', idempotencyKey: `${key}-c` }).contact.id;
  return { deps, workspaceId, call, customer };
}

function serie(w, over = {}) {
  const r = w.call('create_recurring_schedule', {
    contactId: w.customer, interval: 'monthly', anchorDate: '2026-08-01', dueDays: 10,
    lines: [{ description: 'Wartung', unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: 'serie', ...over,
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.schedule.id;
}

/** The plan's Serien flows as [period, amount], a year ahead. */
function plan(w, over = {}) {
  const f = w.call('liquidity_forecast', { horizonDays: 365, ...over });
  assert.equal(f.ok, true, JSON.stringify(f));
  return { f, rows: f.flows.filter((x) => x.kind === 'recurring').map((x) => [x.ref.split('@')[1], x.amountMinor, x.date]) };
}

const periods = (rows) => rows.map((r) => r[0]);

test('wied-1: a Serie every six months pays twice a year, not every month', () => {
  const w = world();
  const id = serie(w, { intervalCount: 6 });
  const { rows } = plan(w);
  assert.deepEqual(rows.map((r) => r.slice(0, 2)), [['2026-08-01', 10810], ['2027-02-01', 10810]]);
  const up = w.call('get_recurring_schedule', { scheduleId: id }).schedule ?? {};
  assert.equal(up.intervalCount, 6);
});

test('wied-1: the day rule of the month is the Serie\'s own', () => {
  const w = world();
  serie(w, { anchorDate: '2026-08-31', monthlyRule: 'last_day' });
  assert.deepEqual(periods(plan(w, { horizonDays: 120 }).rows), ['2026-08-31', '2026-09-30', '2026-10-31']);
});

test('wied-2: a change planned from a day counts from that day, its lines and its due days', () => {
  const w = world();
  const id = serie(w);
  const u = w.call('update_recurring_schedule', {
    scheduleId: id, effectiveFrom: '2026-10-01',
    patch: { dueDays: 40, lines: [{ description: 'Wartung', unitPriceMinor: 20000, taxCode: 'UST81' }] },
  });
  assert.equal(u.ok, true, JSON.stringify(u));
  const { rows } = plan(w, { horizonDays: 150 });
  assert.deepEqual(rows.map((r) => r.slice(0, 2)), [['2026-08-01', 10810], ['2026-09-01', 10810], ['2026-10-01', 21620], ['2026-11-01', 21620]]);
  const day = (p) => rows.find((r) => r[0] === p)[2];
  assert.ok(day('2026-09-01') < '2026-09-20' && day('2026-10-01') >= '2026-11-10', JSON.stringify(rows));
});

test('wied-3: a Serie billed after the period pays after it', () => {
  const w = world();
  serie(w, { interval: 'quarterly', billingTiming: 'arrears', anchorDate: '2026-10-01', dueDays: 10 });
  const { rows } = plan(w, { horizonDays: 200 });
  assert.equal(rows[0][0], '2026-10-01');
  assert.ok(rows[0][2] >= '2027-01-11' && rows[0][2] < '2027-01-20', JSON.stringify(rows));
  assert.equal(rows.length, 1);
});

test('a skipped period brings no money, a one-off line brings its own once', () => {
  const w = world();
  const id = serie(w);
  assert.equal(w.call('skip_recurring_period', { scheduleId: id, period: '2026-09-01', reason: 'Ferien', idempotencyKey: 'sk' }).ok, true);
  const u = w.call('update_recurring_schedule', { scheduleId: id, patch: {}, nextOnly: [{ description: 'Einmalig', unitPriceMinor: 5000, taxCode: 'UST81' }] });
  assert.equal(u.ok, true, JSON.stringify(u));
  assert.deepEqual(plan(w, { horizonDays: 120 }).rows.map((r) => r.slice(0, 2)), [['2026-08-01', 16215], ['2026-10-01', 10810], ['2026-11-01', 10810]]);
});

test('a run whose day has passed is made today and its due days count from today', () => {
  const w = world();
  serie(w, { anchorDate: '2026-07-01', maxOccurrences: 1, dueDays: 30 });
  const { rows } = plan(w);
  assert.equal(rows.length, 1);
  assert.ok(rows[0][2] >= '2026-08-15', JSON.stringify(rows));
});

test('a Serie the run would refuse is said beside the plan, never counted', () => {
  const w = world();
  const id = serie(w, { maxOccurrences: 1 });
  w.deps.store.db.prepare('UPDATE workspace SET vat_registered = 1 WHERE id = ?').run(w.workspaceId);
  w.deps.store.db.prepare('UPDATE recurring_schedule SET lines_json = ? WHERE id = ?').run(JSON.stringify([{ description: 'Wartung', unitPriceMinor: 10000 }]), id);
  const { f, rows } = plan(w);
  assert.equal(rows.length, 0);
  assert.deepEqual(f.excluded.filter((x) => x.kind === 'recurring').map((x) => x.reason), ['serie_refused']);
});

test('the plan writes nothing and sees no other book (§H-TENANT)', () => {
  const w = world();
  const id = serie(w, { intervalCount: 2 });
  const row = () => JSON.stringify(w.deps.store.db.prepare('SELECT * FROM recurring_schedule WHERE id = ?').get(id));
  const before = row();
  plan(w);
  assert.equal(row(), before);
  const other = world('Andere GmbH', w.deps, 'other');
  assert.equal(plan(other).rows.length, 0);
});

test('wied-3: its VAT is owed with the quarter of the invoice, not of the period it bills', () => {
  const w = world();
  serie(w, { interval: 'quarterly', billingTiming: 'arrears', anchorDate: '2026-10-01', dueDays: 10, maxOccurrences: 1 });
  const vat = plan(w, { horizonDays: 365 }).f.flows.filter((x) => x.kind === 'vat').map((x) => [x.date.slice(0, 7), x.amountMinor]);
  assert.deepEqual(vat, [['2027-05', -810]], 'invoiced on 01.01.2027: the first quarter, paid by the end of May');
});

/** A Serie that issues by itself with July locked: its first draft was made and waits (US-A12.10). */
function waitingDraft(w) {
  const id = serie(w, { anchorDate: '2026-07-01', autoIssue: true });
  assert.equal(w.call('close_month', { period: '2026-07', idempotencyKey: 'close' }).ok, true);
  const run = w.call('run_due_recurring', {});
  assert.deepEqual(run.results.map((r) => r.outcome), ['skipped_locked'], JSON.stringify(run));
  return { id, documentId: run.results[0].documentId };
}
const inBook = (w, patch, documentId) => {
  const r = w.call('update_document', { documentId, patch, idempotencyKey: 'draft' });
  assert.equal(r.ok, true, JSON.stringify(r));
};

test('a period whose draft waits counts once, at the draft\'s own amount and VAT', () => {
  const w = world();
  const { documentId } = waitingDraft(w);
  assert.deepEqual(plan(w, { horizonDays: 40 }).rows.map((r) => r.slice(0, 2)), [['2026-07-01', 10810], ['2026-08-01', 10810]]);
  const line = w.call('get_document', { documentId }).lines[0];
  inBook(w, { lines: [{ id: line.id, description: line.description, quantityMilli: 2000, unitPriceMinor: 15000, taxCode: 'UST81' }] }, documentId);
  const { f, rows } = plan(w);
  assert.deepEqual(rows.slice(0, 2).map((r) => r.slice(0, 2)), [['2026-07-01', 32430], ['2026-08-01', 10810]]);
  const thirdQuarter = f.flows.filter((x) => x.kind === 'vat').map((x) => x.amountMinor)[0];
  assert.equal(thirdQuarter, -(2430 + 810 + 810), 'the draft\'s tax, August\'s and September\'s');
});

test('the due day a person wrote on a waiting draft counts, the stamp of the run does not', () => {
  const w = world();
  const { documentId } = waitingDraft(w);
  const july = () => plan(w, { horizonDays: 120 }).rows.find((r) => r[0] === '2026-07-01')[2];
  const stamped = july();
  inBook(w, { dueDate: '2026-09-30' }, documentId);
  assert.ok(stamped < '2026-09-01' && july() >= '2026-09-30', `${stamped} ${july()}`);
});

test('a waiting draft whose due day a person emptied falls due by the terms of the issue; a change of terms from its period counts', () => {
  const july = (w) => plan(w, { horizonDays: 120 }).rows.find((r) => r[0] === '2026-07-01')[2];
  const emptied = world();
  const { documentId } = waitingDraft(emptied);
  const stamped = july(emptied);
  inBook(emptied, { dueDate: null }, documentId);
  assert.ok(stamped < '2026-08-01' && july(emptied) >= '2026-08-15', `${stamped} ${july(emptied)}`);
  const changed = world();
  const { id } = waitingDraft(changed);
  const u = changed.call('update_recurring_schedule', { scheduleId: id, effectiveFrom: '2026-07-01', patch: { dueDays: 60 } });
  assert.equal(u.ok, true, JSON.stringify(u));
  assert.ok(july(changed) >= '2026-09-14', july(changed));
});

test('a waiting draft a person moved to another customer or currency is planned as it stands', () => {
  const w = world();
  const { documentId } = waitingDraft(w);
  inBook(w, { currency: 'EUR' }, documentId);
  const { f, rows } = plan(w, { horizonDays: 40 });
  assert.deepEqual(rows.map((r) => r[0]), ['2026-08-01']);
  assert.deepEqual(f.excluded.filter((x) => x.kind === 'recurring').map((x) => [x.reason, x.currency]), [['other_currency', 'EUR']]);
});

test('a period whose draft a person issued is a receivable and not a coming invoice too; one thrown away is neither', () => {
  for (const [to, receivables] of [['issued', 1], ['cancelled', 0]]) {
    const w = world();
    const { documentId } = waitingDraft(w);
    if (to === 'issued') {
      assert.equal(w.call('reopen_month', { period: '2026-07', idempotencyKey: 'open' }).ok, true);
      const r = w.call('issue_invoice', { invoiceId: documentId, idempotencyKey: 'issue' });
      assert.equal(r.ok, true, JSON.stringify(r));
    } else {
      const r = w.call('transition_document', { documentId, to: 'cancelled', idempotencyKey: 'cancel' });
      assert.equal(r.ok, true, JSON.stringify(r));
    }
    const { f, rows } = plan(w, { horizonDays: 40 });
    assert.deepEqual(rows.map((r) => r[0]), ['2026-08-01'], to);
    assert.equal(f.flows.filter((x) => x.kind === 'receivable').length, receivables, to);
    assert.deepEqual(f.excluded.filter((x) => x.kind === 'recurring'), [], to);
  }
});

test('a Serie without its own days falls due by the customer\'s rule, a waiting draft whose day was emptied too', () => {
  const w = world();
  const set = w.call('update_contact', { contactId: w.customer, patch: { paymentTermsDays: 10, paymentTermsRule: 'month_end_days' }, idempotencyKey: 'rule' });
  assert.equal(set.ok, true, JSON.stringify(set));
  serie(w, { dueDays: undefined, maxOccurrences: 1 });
  // From 01.08.: the end of August plus 10 days, never 30 days from the first.
  const day = plan(w).rows[0][2];
  assert.ok(day >= '2026-09-10' && day < '2026-09-20', day);
  const other = world();
  assert.equal(other.call('update_contact', { contactId: other.customer, patch: { paymentTermsDays: 10, paymentTermsRule: 'month_end_days' }, idempotencyKey: 'rule' }).ok, true);
  const { documentId } = waitingDraft(other);
  inBook(other, { dueDate: null }, documentId);
  const july = plan(other, { horizonDays: 120 }).rows.find((r) => r[0] === '2026-07-01')[2];
  assert.ok(july >= '2026-08-10' && july < '2026-08-20', july);
});
