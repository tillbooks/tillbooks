// @ts-nocheck
/**
 * D234 W3, A12 US-A12.37 (row acct-accrual, Add now, off): the year-end Abgrenzung of Serien and Mandate, proposed
 * by `recurring_year_end_accruals` and created through A38's own `accrual_create`. With `recurring.year_end_accrual`
 * = `off` (default) nothing is proposed. A yearly CHF 2'400.00 Serie from 01.10.2026, issued, proposes CHF 1'800.00
 * on 2300 at 31.12.2026 (nine of twelve months); an ended, unbilled December Mandat period proposes its fee on 1300.
 * Synthetic book (Atelier Feldmann GmbH, Gärtnerei Lindenhof).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, world, on, setSetting, serie, tick, settled } from './w2-support.mjs';

function creditor(w) {
  const res = call(w.deps, 'set_creditor_profile', {
    workspaceId: w.workspaceId,
    creditorName: 'Atelier Feldmann GmbH',
    address: { street: 'Seestrasse', buildingNo: '12', zip: '8002', town: 'Zürich', country: 'CH' },
    qrIban: 'CH4431999123000889012',
  });
  assert.equal(res.ok, true, JSON.stringify(res));
}

function yearlySerie(seed) {
  const w = world(seed);
  creditor(w);
  const s = serie(w, { interval: 'yearly', anchorDate: '2026-10-01', lines: [{ description: 'Wartungsvertrag', unitPriceMinor: 240000 }] });
  tick(w, '2026-10-01');
  const doc = settled(w, s.id)[0].document_id;
  const issued = call(on(w, '2026-10-01'), 'issue_invoice', { workspaceId: w.workspaceId, invoiceId: doc, idempotencyKey: `${seed}-iss` });
  assert.equal(issued.ok, true, JSON.stringify(issued));
  return { w, s, doc };
}

const propose = (w, closingDate = '2026-12-31') => {
  const res = call(on(w, '2027-01-05'), 'recurring_year_end_accruals', { workspaceId: w.workspaceId, closingDate });
  assert.equal(res.ok, true, JSON.stringify(res));
  return res;
};

test('off (default): nothing is proposed', () => {
  const { w } = yearlySerie('ye1');
  const res = propose(w);
  assert.equal(res.setting, 'off');
  assert.deepEqual(res.proposals, []);
});

test('propose: a yearly CHF 2400 Serie from 01.10.2026 defers CHF 1800 on 2300 at 31.12.2026, and A38 drafts it', () => {
  const { w, s, doc } = yearlySerie('ye2');
  setSetting(w, 'recurring.year_end_accrual', 'propose');
  const res = propose(w);
  assert.equal(res.proposals.length, 1, JSON.stringify(res));
  const p = res.proposals[0];
  assert.deepEqual(
    { source: p.source, scheduleId: p.scheduleId, documentId: p.documentId, kind: p.kind, balanceAccount: p.balanceAccount, contra: p.contraAccount, amount: p.amountMinor, basis: p.basis, share: p.share },
    { source: 'serie', scheduleId: s.id, documentId: doc, kind: 'deferred_income', balanceAccount: '2300', contra: '3200', amount: 180000, basis: 'months', share: { part: 9, whole: 12 } },
  );
  assert.equal(res.totalMinor, 180000);
  assert.equal(p.accrualCreate.periodEnd, '2026-12-31');
  const created = call(w.deps, 'accrual_create', { workspaceId: w.workspaceId, ...p.accrualCreate });
  assert.equal(created.ok, true, JSON.stringify(created));
  // Asked twice, the same key replays the same A38 draft (§H-IDEMPOTENT): no second Abgrenzung.
  const again = call(w.deps, 'accrual_create', { workspaceId: w.workspaceId, ...propose(w).proposals[0].accrualCreate });
  assert.equal(again.ok, true);
  assert.equal(w.deps.store.db.prepare('SELECT COUNT(*) AS n FROM accrual WHERE workspace_id = ?').get(w.workspaceId).n, 1);
});

test('propose: a Serie whose period ends by the closing date, and a draft never issued, defer nothing', () => {
  const w = world('ye3');
  setSetting(w, 'recurring.year_end_accrual', 'propose');
  serie(w, { interval: 'monthly', anchorDate: '2026-12-01' });
  tick(w, '2026-12-01');
  assert.deepEqual(propose(w).proposals, [], 'a December period ends with the year; its draft is not issued');
});

test('propose: an ended, unbilled December Mandat period proposes its fee on 1300; a billed one does not', () => {
  const w = world('ye4');
  setSetting(w, 'recurring.year_end_accrual', 'propose');
  const m = call(on(w, '2026-11-01'), 'retainer_create', { workspaceId: w.workspaceId, contactId: w.contactId, period: 'monthly', feeRappen: 150000, startsOn: '2026-11-01', idempotencyKey: 'ye4-m' });
  assert.equal(m.ok, true, JSON.stringify(m));
  const before = propose(w);
  assert.deepEqual(
    before.proposals.map((p) => [p.source, p.periodKey, p.kind, p.balanceAccount, p.amountMinor]),
    [
      ['mandat', '2026-11', 'accrued_income', '1300', 150000],
      ['mandat', '2026-12', 'accrued_income', '1300', 150000],
    ],
  );
  creditor(w);
  const nov = call(on(w, '2026-12-02'), 'retainer_generate_invoice', { workspaceId: w.workspaceId, retainerId: m.retainer.id, periodKey: '2026-11', idempotencyKey: 'ye4-g' });
  assert.equal(nov.ok, true, JSON.stringify(nov));
  assert.equal(call(on(w, '2026-12-02'), 'issue_invoice', { workspaceId: w.workspaceId, invoiceId: nov.invoiceId, idempotencyKey: 'ye4-i' }).ok, true);
  const after = propose(w);
  assert.deepEqual(after.proposals.map((p) => p.periodKey), ['2026-12'], 'November is on a posted invoice');
  const created = call(w.deps, 'accrual_create', { workspaceId: w.workspaceId, ...after.proposals[0].accrualCreate });
  assert.equal(created.ok, true, JSON.stringify(created));
});

test('propose: an unbilled Serie period accrues quantity times price, a line without a quantity counting once', () => {
  const w = world('ye6');
  setSetting(w, 'recurring.year_end_accrual', 'propose');
  serie(w, { anchorDate: '2026-12-01', billingTiming: 'arrears', lines: [{ description: 'Pflege', unitPriceMinor: 42000 }, { description: 'Stunden', quantityMilli: 1500, unitPriceMinor: 20000 }] });
  // 1 x 420.00 + 1.5 x 200.00 = 720.00.
  assert.deepEqual(propose(w).proposals.map((p) => [p.periodKey, p.amountMinor]), [['2026-12-01', 72000]]);
});

// W5 of the walk over the turn of the year: the January invoice is why the year needs the accrual, not why it does not.
const issueIn = (w, day, invoiceId, key) => {
  const res = call(on(w, day), 'issue_invoice', { workspaceId: w.workspaceId, invoiceId, idempotencyKey: key });
  assert.equal(res.ok, true, JSON.stringify(res));
};
const shown = (w, closingDate) => propose(w, closingDate).proposals.map((p) => [p.kind, p.periodKey, p.amountMinor, p.share.part, p.share.whole]);

test('W5: December billed in January stays proposed, as a draft and booked, under the one key; for the next year it is nothing', () => {
  const w = world('late1');
  creditor(w);
  setSetting(w, 'recurring.year_end_accrual', 'propose');
  const s = serie(w, { anchorDate: '2026-12-01', billingTiming: 'arrears' });
  const DECEMBER = [['accrued_income', '2026-12-01', 42000, 1, 1]];
  const key = () => propose(w).proposals[0].accrualCreate.idempotencyKey;
  assert.deepEqual(shown(w), DECEMBER);
  const first = key();
  tick(w, '2027-01-04');
  assert.deepEqual(shown(w), DECEMBER, 'the draft of January');
  assert.equal(key(), first);
  issueIn(w, '2027-01-04', settled(w, s.id)[0].document_id, 'late1-i');
  assert.deepEqual(shown(w), DECEMBER, 'the invoice of January');
  assert.equal(key(), first, 'the accrual made before the invoice is found again, never doubled');
  assert.deepEqual(shown(w, '2027-01-31').filter((p) => p[1] === '2026-12-01'), [], 'by the end of January it is billed');

  const a = call(on(w, '2027-01-05'), 'accrual_create', { workspaceId: w.workspaceId, ...propose(w).proposals[0].accrualCreate });
  assert.equal(call(on(w, '2027-01-05'), 'accrual_post', { workspaceId: w.workspaceId, accrualId: a.accrual.id, idempotencyKey: 'late1-p' }).ok, true);
  const revenue = (from, to) =>
    w.deps.store.db
      .prepare("SELECT COALESCE(SUM(l.base_credit_minor - l.base_debit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? AND e.status = 'posted' AND a.type = 'income' AND e.date BETWEEN ? AND ?")
      .get(w.workspaceId, from, to).n;
  assert.deepEqual([revenue('2026-01-01', '2026-12-31'), revenue('2027-01-01', '2027-12-31')], [42000, 0], 'December holds its revenue once');
});

test('W5: a yearly Serie billed late: the months before the closing date are earned, and nothing of it is deferred', () => {
  const w = world('late2');
  creditor(w);
  setSetting(w, 'recurring.year_end_accrual', 'propose');
  const s = serie(w, { interval: 'yearly', anchorDate: '2026-12-01', lines: [{ description: 'Wartungsvertrag', unitPriceMinor: 100000 }] });
  tick(w, '2027-01-04');
  assert.deepEqual(shown(w), [], 'a draft billed in advance is nothing yet');
  issueIn(w, '2027-01-04', settled(w, s.id)[0].document_id, 'late2-i');
  assert.deepEqual(shown(w), [['accrued_income', '2026-12-01', 8333, 1, 12]]);
  assert.deepEqual(shown(w, '2027-01-31'), [['deferred_income', '2026-12-01', 83333, 10, 12]], 'at the end of January it is booked');
});

test('W5: a Mandat period billed in January stays proposed for December', () => {
  const w = world('late3');
  creditor(w);
  setSetting(w, 'recurring.year_end_accrual', 'propose');
  const m = call(on(w, '2026-12-01'), 'retainer_create', { workspaceId: w.workspaceId, contactId: w.contactId, period: 'monthly', feeRappen: 150000, startsOn: '2026-12-01', idempotencyKey: 'late3-m' });
  const inv = call(on(w, '2027-01-04'), 'retainer_generate_invoice', { workspaceId: w.workspaceId, retainerId: m.retainer.id, periodKey: '2026-12', idempotencyKey: 'late3-g' });
  assert.equal(inv.ok, true, JSON.stringify(inv));
  issueIn(w, '2027-01-04', inv.invoiceId, 'late3-i');
  assert.deepEqual(shown(w), [['accrued_income', '2026-12', 150000, 1, 1]]);
  assert.deepEqual(shown(w, '2027-01-31').filter((p) => p[1] === '2026-12'), []);
});

test('W5: an invoice of December cancelled in January was booked at the closing date', () => {
  const { w, doc } = yearlySerie('late4');
  setSetting(w, 'recurring.year_end_accrual', 'propose');
  const res = call(on(w, '2027-01-04'), 'transition_document', { workspaceId: w.workspaceId, documentId: doc, to: 'cancelled', idempotencyKey: 'late4-x' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(shown(w), [['deferred_income', '2026-10-01', 180000, 9, 12]]);
});

test('a malformed closing date refuses', () => {
  const w = world('ye5');
  assert.equal(call(w.deps, 'recurring_year_end_accruals', { workspaceId: w.workspaceId, closingDate: '31.12.2026' }).field, 'closingDate');
});
