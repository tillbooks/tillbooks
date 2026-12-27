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

test('propose: a waiting draft of a Serie billed in advance defers nothing; once the closing date is past its ended period is earned', () => {
  const w = world('ye3');
  setSetting(w, 'recurring.year_end_accrual', 'propose');
  serie(w, { interval: 'monthly', anchorDate: '2026-12-01' });
  tick(w, '2026-12-01');
  const asked = (day) => call(on(w, day), 'recurring_year_end_accruals', { workspaceId: w.workspaceId, closingDate: '2026-12-31' }).proposals.map((p) => [p.kind, p.periodKey, p.amountMinor]);
  assert.deepEqual([asked('2026-12-05'), asked('2026-12-31')], [[], []], 'it can still be issued in time');
  assert.deepEqual(asked('2027-01-01'), [['accrued_income', '2026-12-01', 42000]]);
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

// The first critic's six findings (24.12.2026): what changes between the accrual and the invoice.
const accountId = (w, number) => w.deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(w.workspaceId, number).id;
const must = (w, day, verb, input) => {
  const res = call(on(w, day), verb, { workspaceId: w.workspaceId, idempotencyKey: `${verb}-${day}-${JSON.stringify(input).length}-${w.n = (w.n ?? 0) + 1}`, ...input });
  assert.equal(res.ok, true, `${verb}: ${JSON.stringify(res)}`);
  return res;
};
const lateBook = (seed) => {
  const w = world(seed);
  creditor(w);
  setSetting(w, 'recurring.year_end_accrual', 'propose');
  return w;
};
const drafted = (w, s, n = 0) => settled(w, s.id)[n].document_id;
const income = (w, from, to) =>
  w.deps.store.db
    .prepare("SELECT COALESCE(SUM(l.base_credit_minor - l.base_debit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? AND e.status = 'posted' AND a.type = 'income' AND e.date BETWEEN ? AND ?")
    .get(w.workspaceId, from, to).n;
/** Book everything on offer, the way a person who takes each proposal does. */
const take = (w, day, closingDate) => {
  for (const p of propose(w, closingDate).proposals) {
    if (p.accrualCreate === null) continue;
    const a = must(w, day, 'accrual_create', p.accrualCreate).accrual;
    if (a.status === 'draft') must(w, day, 'accrual_post', { accrualId: a.id });
  }
};
const accounts = (w, ...numbers) => numbers.map((n) => w.deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(w.workspaceId, n).id);

test('W5: the accrual made before the invoice answers again after it, and is never booked twice', () => {
  const w = lateBook('two1');
  const s = serie(w, { anchorDate: '2026-12-01', billingTiming: 'arrears' });
  take(w, '2027-01-02');
  const id = propose(w).proposals[0].accrualId;
  assert.ok(id);
  for (const step of [() => tick(w, '2027-01-04'), () => issueIn(w, '2027-01-04', drafted(w, s), 'two1-i'), () => must(w, '2027-01-05', 'update_recurring_schedule', { scheduleId: s.id, patch: { name: 'Neuer Name' } })]) {
    step();
    const p = propose(w).proposals[0];
    assert.deepEqual([p.accrualId, p.staleAccrual, p.existingAccrual.status], [id, null, 'posted']);
    assert.equal(must(w, '2027-01-06', 'accrual_create', p.accrualCreate).accrual.id, id);
  }
  take(w, '2027-01-07');
  assert.equal(income(w, '2026-01-01', '2026-12-31'), 42000);
});

test('W5: the account or the amount changed before the invoice: the accrual that stands is named, no second one is offered', () => {
  const w = lateBook('two2');
  const [to3400, to3200] = accounts(w, '3400', '3200');
  const made = must(w, '2026-11-01', 'create_item', { name: 'Pflege', type: 'service', defaultUnitPriceMinor: 60000, revenueAccountId: to3400 });
  const itemId = (made.item ?? made).id;
  const s = serie(w, { anchorDate: '2026-12-01', billingTiming: 'arrears', lines: [{ itemId, description: 'Pflege', unitPriceMinor: 60000 }] });
  take(w, '2027-01-02');
  must(w, '2027-01-03', 'update_item', { itemId, patch: { revenueAccountId: to3200 } });
  const named = () => propose(w).proposals.map((p) => [p.contraAccount, p.amountMinor, p.staleAccrual?.contraAccount, p.staleAccrual?.amountMinor, p.accrualCreate]);
  assert.deepEqual(named(), [['3200', 60000, '3400', 60000, null]], 'not billed yet');
  tick(w, '2027-01-04');
  assert.deepEqual(named(), [['3200', 60000, '3400', 60000, null]], 'the draft reads the account of its item');
  issueIn(w, '2027-01-04', drafted(w, s), 'two2-i');
  assert.deepEqual(named(), [['3200', 60000, '3400', 60000, null]], 'billed');
  take(w, '2027-01-05');
  assert.equal(income(w, '2026-01-01', '2026-12-31'), 60000);

  // Reversed as the answer says, the right one is offered.
  must(w, '2027-01-06', 'accrual_reverse', { accrualId: propose(w).proposals[0].staleAccrual.id, reason: 'anderes Konto' });
  take(w, '2027-01-06');
  assert.equal(income(w, '2026-01-01', '2026-12-31'), 60000);
  assert.equal(propose(w).proposals[0].staleAccrual, null);

  const x = lateBook('two3');
  const t = serie(x, { anchorDate: '2026-12-01', billingTiming: 'arrears' });
  take(x, '2027-01-02');
  tick(x, '2027-01-04');
  must(x, '2027-01-05', 'update_document', { documentId: drafted(x, t), patch: { lines: [{ description: 'Pflege', unitPriceMinor: 50000 }] } });
  assert.deepEqual(propose(x).proposals.map((p) => [p.amountMinor, p.staleAccrual?.amountMinor, p.accrualCreate]), [[50000, 42000, null]]);
});

test('W5: a Mandat accrues the fee on its invoice, not the fee it has today', () => {
  const w = lateBook('fee1');
  const m = must(w, '2026-12-01', 'retainer_create', { contactId: w.contactId, period: 'monthly', feeRappen: 150000, startsOn: '2026-12-01' }).retainer;
  const inv = must(w, '2027-01-04', 'retainer_generate_invoice', { retainerId: m.id, periodKey: '2026-12' });
  must(w, '2027-01-05', 'retainer_update', { retainerId: m.id, patch: { feeRappen: 200000 } });
  assert.deepEqual(shown(w), [['accrued_income', '2026-12', 150000, 1, 1]], 'the draft');
  issueIn(w, '2027-01-06', inv.invoiceId, 'fee1-i');
  assert.deepEqual(shown(w), [['accrued_income', '2026-12', 150000, 1, 1]], 'the invoice');
  take(w, '2027-01-07');
  assert.deepEqual([income(w, '2026-01-01', '2026-12-31'), income(w, '2027-01-01', '2027-12-31')], [150000, 0]);
});

test('W5: a new rhythm in January leaves December as it was billed; where nobody can tell, it is named and not guessed', () => {
  const w = lateBook('rhythm1');
  const s = serie(w, { anchorDate: '2026-12-01', billingTiming: 'arrears' });
  const y = serie(w, { interval: 'yearly', anchorDate: '2026-12-01', lines: [{ description: 'Wartungsvertrag', unitPriceMinor: 120000 }] });
  tick(w, '2027-01-04');
  issueIn(w, '2027-01-04', drafted(w, s), 'rh-1');
  issueIn(w, '2027-01-04', drafted(w, y), 'rh-2');
  const sum = () => shown(w).map((p) => p.slice(1)).sort((a, b) => a[1] - b[1]);
  const RIGHT = [['2026-12-01', 10000, 1, 12], ['2026-12-01', 42000, 1, 1]];
  assert.deepEqual(sum(), RIGHT);
  must(w, '2027-01-10', 'update_recurring_schedule', { scheduleId: s.id, patch: { interval: 'yearly', anchorDate: '2027-03-01' } });
  must(w, '2027-01-10', 'update_recurring_schedule', { scheduleId: y.id, patch: { interval: 'monthly', anchorDate: '2027-02-01' } });
  assert.deepEqual(sum(), RIGHT);
  // A row from before the end was kept.
  w.deps.store.db.prepare("UPDATE recurring_run_log SET note = NULL WHERE workspace_id = ?").run(w.workspaceId);
  const old = propose(w);
  assert.deepEqual([old.proposals, old.skipped.map((x) => [x.periodKey, x.reason])], [[], [['2026-12-01', 'period_end_unknown'], ['2026-12-01', 'period_end_unknown']]]);
  assert.deepEqual(propose(w, '2028-12-31').skipped.map((x) => x.id).sort(), [s.id, y.id].sort(), 'one line each, for as long as nobody can tell');
});

test('W5: a period from the middle of the month is shared by days, on both sides of the date', () => {
  const w = lateBook('mid1');
  const late = serie(w, { anchorDate: '2026-12-15', billingTiming: 'arrears' });
  tick(w, '2027-01-15');
  issueIn(w, '2027-01-15', drafted(w, late), 'mid1-i');
  assert.deepEqual(shown(w), [['accrued_income', '2026-12-15', 23032, 17, 31]]);

  const x = lateBook('mid2');
  const early = serie(x, { anchorDate: '2026-12-15' });
  tick(x, '2026-12-15');
  issueIn(x, '2026-12-15', drafted(x, early), 'mid2-i');
  assert.deepEqual(shown(x), [['deferred_income', '2026-12-15', 18968, 14, 31]]);
});

test('W5: work dated outside the period belongs to its own day', () => {
  const w = lateBook('dated1');
  const s = serie(w, { anchorDate: '2026-12-01', billingTiming: 'arrears' });
  tick(w, '2027-01-04');
  must(w, '2027-01-05', 'update_document', {
    documentId: drafted(w, s),
    patch: { lines: [{ description: 'Pflege', unitPriceMinor: 42000, supplyDate: '2026-12-01' }, { description: 'Schnitt', unitPriceMinor: 30000, supplyDate: '2027-01-05' }, { description: 'Laub', unitPriceMinor: 5000, supplyDate: '2026-11-20' }] },
  });
  assert.deepEqual(shown(w), [['accrued_income', '2026-12-01', 47000, 1, 1]], 'January is not December, November is not next year');
  issueIn(w, '2027-01-05', drafted(w, s), 'dated1-i');
  assert.deepEqual(shown(w), [['accrued_income', '2026-12-01', 47000, 1, 1]]);
});

test('W5: what will not be billed is not proposed: after the end date, past the last run, a skipped period; a planned price is', () => {
  const w = lateBook('ends1');
  serie(w, { anchorDate: '2026-10-01', billingTiming: 'arrears', endDate: '2026-10-31' });
  assert.deepEqual(shown(w).map((p) => p[1]), ['2026-10-01']);
  const x = lateBook('ends2');
  serie(x, { anchorDate: '2026-10-01', billingTiming: 'arrears', maxOccurrences: 2 });
  assert.deepEqual(shown(x).map((p) => p[1]), ['2026-10-01', '2026-11-01']);
  const y = lateBook('ends3');
  const s = serie(y, { anchorDate: '2026-11-01', billingTiming: 'arrears' });
  must(y, '2026-11-10', 'skip_recurring_period', { scheduleId: s.id, period: '2026-11-01', reason: 'Ferien' });
  must(y, '2026-11-10', 'update_recurring_schedule', { scheduleId: s.id, patch: { lines: [{ description: 'Pflege', unitPriceMinor: 50000 }] }, effectiveFrom: '2026-12-01' });
  assert.deepEqual(shown(y).map((p) => [p[1], p[2]]), [['2026-12-01', 50000]]);
});

test('W5: a cancellation before the date was no booking at it, a draft of a running period is nothing yet, another company sees nothing', () => {
  const w = lateBook('edge1');
  const s = serie(w, { interval: 'yearly', anchorDate: '2026-10-01' });
  tick(w, '2026-10-01');
  issueIn(w, '2026-10-01', drafted(w, s), 'edge1-i');
  must(w, '2026-12-20', 'transition_document', { documentId: drafted(w, s), to: 'cancelled' });
  assert.deepEqual(shown(w), []);

  const x = lateBook('edge2');
  const q = serie(x, { anchorDate: '2026-11-01', interval: 'quarterly', billingTiming: 'arrears' });
  tick(x, '2027-02-01');
  assert.deepEqual(shown(x), [], 'a draft of November to January');
  issueIn(x, '2027-02-01', drafted(x, q), 'edge2-i');
  assert.deepEqual(shown(x), [['accrued_income', '2026-11-01', 28000, 2, 3]]);
  const other = call(on(x, '2027-02-01'), 'create_workspace', { name: 'Zweite Muster GmbH', idempotencyKey: 'edge2-w' });
  const z = { ...x, workspaceId: other.workspaceId };
  setSetting(z, 'recurring.year_end_accrual', 'propose');
  assert.deepEqual(propose(z).proposals, []);
});

const left = (w, closingDate) => propose(w, closingDate).unsupported.map((u) => [u.contraAccount, u.amountMinor, u.reason]);
const pflege = (w, number, price = 60000) => {
  const made = must(w, '2026-11-01', 'create_item', { name: `Pflege ${number}`, type: 'service', defaultUnitPriceMinor: price, revenueAccountId: accounts(w, number)[0] });
  return { itemId: (made.item ?? made).id, description: `Pflege ${number}`, unitPriceMinor: price };
};

test('W5: an accrual nothing is due for any more is named, never passed over in silence', () => {
  // Accrued early, then billed in time after all.
  const w = lateBook('left1');
  const s = serie(w, { anchorDate: '2026-11-01', billingTiming: 'arrears', endDate: '2026-11-30' });
  take(w, '2026-12-20');
  assert.deepEqual(left(w), []);
  tick(w, '2026-12-22');
  issueIn(w, '2026-12-22', drafted(w, s), 'left1-i');
  assert.deepEqual([shown(w), left(w)], [[], [['3200', 42000, 'not_due']]]);
  must(w, '2027-01-05', 'accrual_reverse', { accrualId: propose(w).unsupported[0].accrualId, reason: 'im Dezember verrechnet' });
  assert.deepEqual([left(w), income(w, '2026-01-01', '2026-12-31')], [[], 42000]);

  // Two accounts accrued, one line leaves the draft: the other proposal stands and the leftover is still named.
  const x = lateBook('left2');
  const [a, b] = [pflege(x, '3400'), pflege(x, '3200', 40000)];
  const t = serie(x, { anchorDate: '2026-12-01', billingTiming: 'arrears', lines: [a, b] });
  take(x, '2027-01-02');
  tick(x, '2027-01-04');
  assert.deepEqual(propose(x).proposals.map((p) => [p.contraAccount, p.amountMinor, p.staleAccrual]), [['3400', 60000, null], ['3200', 40000, null]], 'the draft reads the account of its items');
  must(x, '2027-01-04', 'update_document', { documentId: drafted(x, t), patch: { lines: [a] } });
  assert.deepEqual([propose(x).proposals[0].staleAccrual, left(x)], [null, [['3200', 40000, 'not_due']]]);

  // Cancelled in February; and the same reference in another company or at another date is none of ours.
  const y = lateBook('left3');
  const u = serie(y, { anchorDate: '2026-11-01', billingTiming: 'arrears', endDate: '2026-11-30' });
  const [offer] = propose(y).proposals;
  const other = call(on(y, '2027-01-02'), 'create_workspace', { name: 'Zweite Muster GmbH', idempotencyKey: 'left3-w' });
  must({ ...y, workspaceId: other.workspaceId }, '2027-01-02', 'accrual_create', offer.accrualCreate);
  take(y, '2027-01-02', '2026-11-30');
  assert.deepEqual([propose(y).proposals[0].existingAccrual, left(y)], [null, []]);
  take(y, '2027-01-02');
  tick(y, '2027-01-04');
  issueIn(y, '2027-01-04', drafted(y, u), 'left3-i');
  must(y, '2027-02-01', 'transition_document', { documentId: drafted(y, u), to: 'cancelled' });
  assert.deepEqual([shown(y), left(y), left(y, '2026-11-30')], [[], [['3200', 42000, 'not_billed_here']], [['3200', 42000, 'not_billed_here']]]);
});

test('W5: where the period cannot be told, the accrual that stands says so too; a period longer than a year is listed', () => {
  const w = lateBook('long1');
  const s = serie(w, { interval: 'yearly', intervalCount: 2, anchorDate: '2025-06-01', lines: [{ description: 'Wartungsvertrag', unitPriceMinor: 240000 }] });
  tick(w, '2025-06-01');
  issueIn(w, '2025-06-01', drafted(w, s), 'long1-i');
  assert.deepEqual(shown(w), [['deferred_income', '2025-06-01', 50000, 5, 24]]);
  take(w, '2027-01-02');
  w.deps.store.db.prepare('UPDATE recurring_run_log SET note = NULL WHERE workspace_id = ?').run(w.workspaceId);
  must(w, '2027-01-03', 'update_recurring_schedule', { scheduleId: s.id, patch: { interval: 'monthly', intervalCount: null, anchorDate: '2027-06-15' } });
  const res = propose(w);
  assert.deepEqual([res.proposals, res.skipped.map((k) => [k.periodKey, k.reason]), left(w)], [[], [['2025-06-01', 'period_end_unknown']], [['3200', 50000, 'unknown']]]);
});

test('W5: December work on the January invoice of a Serie billed in advance', () => {
  const w = lateBook('adv1');
  const s = serie(w, { anchorDate: '2027-01-01' });
  tick(w, '2027-01-02');
  must(w, '2027-01-03', 'update_document', { documentId: drafted(w, s), patch: { lines: [{ description: 'Januar', unitPriceMinor: 42000, supplyDate: '2027-01-01' }, { description: 'Notdienst', unitPriceMinor: 30000, supplyDate: '2026-12-28' }] } });
  issueIn(w, '2027-01-03', drafted(w, s), 'adv1-i');
  assert.deepEqual(shown(w).map((p) => [p[0], p[2]]), [['accrued_income', 30000]]);
  take(w, '2027-01-04');
  assert.deepEqual([income(w, '2026-01-01', '2026-12-31'), income(w, '2027-01-01', '2027-12-31')], [30000, 42000]);
});

test('W5: a draft that a locked month held back is one proposal, with the end its period had when it was drafted', () => {
  const w = lateBook('held1');
  const s = serie(w, { anchorDate: '2026-12-01', billingTiming: 'arrears', autoIssue: true });
  must(w, '2027-01-04', 'lock_period', { period: '2027-01', kind: 'soft' });
  tick(w, '2027-01-04');
  assert.deepEqual(shown(w), [['accrued_income', '2026-12-01', 42000, 1, 1]]);
  const { d } = w.deps.store.db.prepare('SELECT document_id AS d FROM recurring_run_log WHERE schedule_id = ? AND document_id IS NOT NULL').get(s.id);
  must(w, '2027-01-10', 'update_recurring_schedule', { scheduleId: s.id, patch: { interval: 'yearly' } });
  must(w, '2027-02-01', 'unlock_period', { period: '2027-01', reason: 'offen' });
  issueIn(w, '2027-02-02', d, 'held1-i');
  tick(w, '2027-02-03');
  assert.deepEqual(shown(w).filter((p) => p[1] === '2026-12-01'), [['accrued_income', '2026-12-01', 42000, 1, 1]]);
});

test('W5: one-off lines ride the first period only, a resume that skips leaves nothing due', () => {
  const w = lateBook('ride1');
  const s = serie(w, { anchorDate: '2026-11-01', billingTiming: 'arrears' });
  must(w, '2026-11-02', 'update_recurring_schedule', { scheduleId: s.id, patch: {}, nextOnly: [{ description: 'Zusatz', unitPriceMinor: 8000 }] });
  assert.deepEqual(shown(w).map((p) => p[2]), [50000, 42000]);
  must(w, '2026-11-03', 'pause_recurring_schedule', { scheduleId: s.id });
  must(w, '2027-01-05', 'resume_recurring_schedule', { scheduleId: s.id, missed: 'skip', reason: 'Pause' });
  assert.deepEqual(shown(w), []);
});

// The paper of 24.12.2026 (docs/planning/lane-rulings/year-end-paper-late-bill.md), rule by rule.
const leftOn = (w, day) => call(on(w, day), 'recurring_year_end_accruals', { workspaceId: w.workspaceId, closingDate: '2026-12-31' });
const reasons = (w) => left(w).map((u) => u[2]);

test('W5 paper: the timing of the Serie does not decide, switched either way, with no draft, a draft and a booked invoice', () => {
  for (const [from, to] of [['arrears', 'advance'], ['advance', 'arrears']]) {
    const w = lateBook(`turn-${from}`);
    const s = serie(w, { anchorDate: '2026-12-01', billingTiming: from });
    take(w, '2027-01-02');
    const [first] = propose(w).proposals;
    assert.equal(first.amountMinor, 42000);
    must(w, '2027-01-03', 'update_recurring_schedule', { scheduleId: s.id, patch: { billingTiming: to } });
    for (const step of [() => {}, () => tick(w, '2027-01-04'), () => issueIn(w, '2027-01-05', drafted(w, s), `turn-${from}-i`)]) {
      step();
      assert.deepEqual([propose(w).proposals.map((p) => p.accrualId).filter(Boolean), left(w)], [[first.accrualId], []]);
    }
    take(w, '2027-01-06');
    assert.equal(income(w, '2026-01-01', '2026-12-31'), 42000);
  }
});

test('W5 paper: a paused Serie is named and not proposed, and its accrual is not advised away', () => {
  const w = lateBook('paused1');
  const s = serie(w, { anchorDate: '2026-07-01' });
  tick(w, '2026-07-01');
  issueIn(w, '2026-07-01', drafted(w, s), 'paused1-i');
  must(w, '2026-07-20', 'pause_recurring_schedule', { scheduleId: s.id });
  const res = propose(w);
  assert.deepEqual([res.proposals, res.skipped.map((k) => [k.periodKey, k.reason])], [[], [['2026-08-01', 'paused']]]);

  const x = lateBook('paused2');
  const t = serie(x, { anchorDate: '2026-12-01', billingTiming: 'arrears' });
  take(x, '2027-01-02');
  must(x, '2027-01-03', 'pause_recurring_schedule', { scheduleId: t.id });
  assert.deepEqual([shown(x), reasons(x)], [[], ['unknown']]);
  must(x, '2027-01-04', 'resume_recurring_schedule', { scheduleId: t.id, missed: 'skip', reason: 'Pause' });
  assert.deepEqual([shown(x), reasons(x)], [[], ['not_billed_here']]);
});

test('W5 paper: a resume that skips is read as the run reads it, also for a Serie billed in advance', () => {
  const w = lateBook('resume1');
  const s = serie(w, { anchorDate: '2026-11-01' });
  must(w, '2026-11-01', 'pause_recurring_schedule', { scheduleId: s.id });
  must(w, '2026-12-15', 'resume_recurring_schedule', { scheduleId: s.id, missed: 'skip', reason: 'Pause' });
  assert.deepEqual(shown(w), [], 'December fell due on the 1st, before the resume');
});

test('W5 paper: work this Serie will not bill is not advised away as if it were in the year', () => {
  // Accrued, invoiced, cancelled, and billed again by hand: the accrual is right.
  const w = lateBook('hand1');
  const s = serie(w, { anchorDate: '2026-12-01', billingTiming: 'arrears', endDate: '2026-12-31' });
  take(w, '2027-01-02');
  tick(w, '2027-01-04');
  issueIn(w, '2027-01-04', drafted(w, s), 'hand1-i');
  must(w, '2027-01-06', 'transition_document', { documentId: drafted(w, s), to: 'cancelled' });
  assert.deepEqual([shown(w), reasons(w)], [[], ['not_billed_here']]);

  const changes = {
    end: (x, id) => must(x, '2027-01-03', 'end_recurring_schedule', { scheduleId: id, confirm: true }),
    skip: (x, id) => must(x, '2027-01-03', 'skip_recurring_period', { scheduleId: id, period: '2026-12-01', reason: 'Ferien' }),
    rhythm: (x, id) => must(x, '2027-01-03', 'update_recurring_schedule', { scheduleId: id, patch: { interval: 'quarterly', anchorDate: '2027-02-01' } }),
    gone: (x, id) => must(x, '2027-01-03', 'delete_recurring_schedule', { scheduleId: id }),
  };
  for (const [name, change] of Object.entries(changes)) {
    const x = lateBook(`stop-${name}`);
    const { id } = serie(x, { anchorDate: '2026-12-01', billingTiming: 'arrears' });
    take(x, '2027-01-02');
    change(x, id);
    assert.deepEqual([shown(x), reasons(x)], [[], ['not_billed_here']], name);
  }

  // An end date set in January before December; taken back, December is due again.
  const y = lateBook('stop-date');
  const { id } = serie(y, { anchorDate: '2026-11-01', billingTiming: 'arrears' });
  tick(y, '2026-12-01');
  issueIn(y, '2026-12-01', drafted(y, { id }), 'stop-date-i');
  take(y, '2027-01-02');
  must(y, '2027-01-03', 'update_recurring_schedule', { scheduleId: id, patch: { endDate: '2026-11-30' } });
  assert.deepEqual([shown(y), reasons(y)], [[], ['not_billed_here']]);
  must(y, '2027-01-04', 'update_recurring_schedule', { scheduleId: id, patch: { endDate: null } });
  assert.deepEqual([shown(y).length, reasons(y)], [1, []]);
});

test('W5 paper: a Serie that ended with its last draft waiting: the draft speaks, not the end', () => {
  const w = lateBook('last1');
  serie(w, { anchorDate: '2026-12-01', billingTiming: 'arrears', maxOccurrences: 1 });
  take(w, '2027-01-02');
  tick(w, '2027-01-04');
  assert.deepEqual([propose(w).proposals.map((p) => [p.amountMinor, p.staleAccrual]), left(w)], [[[42000, null]], []]);
  w.deps.store.db.prepare("UPDATE document SET currency = 'EUR' WHERE workspace_id = ?").run(w.workspaceId);
  assert.deepEqual([shown(w), reasons(w)], [[], ['unknown']]);
});

test('W5 paper: a line taken out before any invoice leaves its accrual not due; a draft asked about too early leaves it unknown', () => {
  const w = lateBook('line1');
  const [a, b] = [pflege(w, '3200'), pflege(w, '3400', 40000)];
  const s = serie(w, { anchorDate: '2026-12-01', billingTiming: 'arrears', lines: [a, b] });
  take(w, '2027-01-02');
  must(w, '2027-01-03', 'update_recurring_schedule', { scheduleId: s.id, patch: { lines: [a] } });
  assert.deepEqual([shown(w).map((p) => p[2]), left(w)], [[60000], [['3400', 40000, 'not_due']]]);

  const x = lateBook('line2');
  const t = serie(x, { anchorDate: '2026-11-01', billingTiming: 'arrears' });
  must(x, '2026-12-05', 'accrual_create', propose(x).proposals[0].accrualCreate);
  tick(x, '2026-12-06');
  must(x, '2026-12-07', 'update_recurring_schedule', { scheduleId: t.id, patch: { billingTiming: 'advance' } });
  assert.deepEqual(leftOn(x, '2026-12-08').unsupported.map((u) => u.reason), ['unknown'], 'the draft waits and the year runs on');
  assert.deepEqual([propose(x).proposals.map((p) => [p.periodKey, p.accrualId !== null]), left(x)], [[['2026-11-01', true], ['2026-12-01', false]], []]);
});

test('W5 paper: every invoice whose period cannot be told is named; a reference typed by hand is nobody\'s', () => {
  const w = lateBook('told1');
  const s = serie(w, { interval: 'yearly', anchorDate: '2026-02-01', lines: [{ description: 'Wartungsvertrag', unitPriceMinor: 120000 }] });
  tick(w, '2026-02-01');
  issueIn(w, '2026-02-01', drafted(w, s), 'told1-a');
  must(w, '2026-06-20', 'update_recurring_schedule', { scheduleId: s.id, patch: { interval: 'monthly', anchorDate: '2026-07-01' } });
  tick(w, '2027-02-01');
  const docs = settled(w, s.id).map((r) => r.document_id);
  w.deps.store.db.prepare('UPDATE recurring_run_log SET note = NULL WHERE workspace_id = ?').run(w.workspaceId);
  must(w, '2027-02-02', 'update_recurring_schedule', { scheduleId: s.id, patch: { interval: 'quarterly', anchorDate: '2027-05-15' } });
  const named = propose(w).skipped.filter((k) => k.reason === 'period_end_unknown').flatMap((k) => k.documentIds);
  assert.ok(named.includes(docs[0]), 'the yearly invoice that crosses the date');
  const [contra] = accounts(w, '3200');
  for (const sourceRef of ['Mandat: Huber', 'SERIE:9', 'sales_order:so_1', 'serienbrief']) {
    must(w, '2027-02-03', 'accrual_create', { kind: 'accrued_income', periodEnd: '2026-12-31', amountMinor: 100, contraAccount: contra, description: sourceRef, sourceRef });
  }
  assert.deepEqual(left(w), []);
});

test('W5 paper: a Mandat accrual is listed, as a draft too, and only for who may read the Mandate; another kind is not the one proposed', () => {
  const w = lateBook('mandat-left');
  const m = must(w, '2026-11-20', 'retainer_create', { contactId: w.contactId, period: 'monthly', feeRappen: 80000, startsOn: '2026-12-01' }).retainer;
  const [offer] = propose(w).proposals;
  const made = must(w, '2027-01-02', 'accrual_create', offer.accrualCreate).accrual;
  assert.equal(propose(w).proposals[0].accrualId, made.id);
  w.deps.store.db.prepare("UPDATE accrual SET kind = 'deferred_income' WHERE id = ?").run(made.id);
  assert.deepEqual([propose(w).proposals[0].accrualId, propose(w).proposals[0].staleAccrual.id], [null, made.id]);
  w.deps.store.db.prepare("UPDATE accrual SET kind = 'accrued_income' WHERE id = ?").run(made.id);
  w.deps.store.db.prepare("UPDATE retainer SET ends_on = '2026-11-30' WHERE id = ?").run(m.id);
  assert.deepEqual([shown(w), left(w)], [[], [['3200', 80000, 'not_billed_here']]]);
});

// A draft that waits for a locked month has a run row for its first period only, and a line for each period it bills.
const heldAhead = (seed) => {
  const w = lateBook(seed);
  setSetting(w, 'recurring.prebill', 'on');
  must(w, '2026-12-23', 'lock_period', { period: '2026-12', kind: 'soft' });
  const s = serie(w, { anchorDate: '2026-11-01', billingTiming: 'advance', prebillPeriods: 3, autoIssue: true });
  tick(w, '2026-12-28');
  must(w, '2026-12-29', 'unlock_period', { period: '2026-12', reason: 'Abschluss' });
  const rows = w.deps.store.db.prepare('SELECT period_key, outcome, document_id FROM recurring_run_log WHERE schedule_id = ?').all(s.id);
  assert.deepEqual(rows.map((r) => [r.period_key, r.outcome]), [['2026-11-01', 'skipped_locked']]);
  return { w, s, d: rows[0].document_id };
};
const NOV_DEC = [['accrued_income', '2026-11-01', 42000, 1, 1], ['accrued_income', '2026-12-01', 42000, 1, 1]];
const billed = (w) => w.deps.store.db.prepare("SELECT l.supply_date AS day FROM document_line l JOIN document d ON d.id = l.document_id WHERE d.type = 'invoice' ORDER BY l.supply_date").all().map((l) => l.day);

test('W5 paper: a draft for several periods that waits is one proposal per period, however it goes on from there', () => {
  const acts = {
    waits: () => {},
    'edited by hand': ({ w, d }) => {
      must(w, '2026-12-30', 'update_document', { documentId: d, patch: { notes: 'Danke' } });
      tick(w, '2027-01-02');
    },
    'issued by hand, no run since': ({ w, d }) => issueIn(w, '2027-01-02', d, 'hand'),
    'timing switched': ({ w, s }) => must(w, '2027-01-02', 'update_recurring_schedule', { scheduleId: s.id, patch: { billingTiming: 'arrears' } }),
    'rhythm changed': ({ w, s }) => must(w, '2027-01-02', 'update_recurring_schedule', { scheduleId: s.id, patch: { interval: 'yearly' } }),
    'drafted before the row named its periods': ({ w }) => w.deps.store.db.prepare("UPDATE recurring_run_log SET note = json_remove(note, '$.waitsFor')").run(),
  };
  for (const [name, act] of Object.entries(acts)) {
    const held = heldAhead(`ahead-${name.replace(/\W/g, '')}`);
    act(held);
    assert.deepEqual(shown(held.w), NOV_DEC, name);
    take(held.w, '2027-01-05');
    assert.equal(income(held.w, '2026-01-01', '2026-12-31'), 84000, name);
    assert.deepEqual(left(held.w), [], name);
  }
});

test('W5 paper: a draft for several periods issued by hand in time defers what lies after the date, before any run has settled it', () => {
  const { w, d } = heldAhead('ahead-intime');
  issueIn(w, '2026-12-30', d, 'intime');
  assert.deepEqual(shown(w), [['deferred_income', '2027-01-01', 42000, 1, 1]]);
});

test('W5 paper: a line taken out of the waiting draft is read as the run will treat its period', () => {
  const only = (w, d, lines) => must(w, '2026-12-30', 'update_document', { documentId: d, patch: { lines } });
  const nov = { description: 'November', unitPriceMinor: 42000, supplyDate: '2026-11-01' };
  // One period per invoice from now on: the draft keeps the periods it was made for (US-A12.38), so no other invoice comes for December.
  const own = heldAhead('out-own');
  must(own.w, '2026-12-30', 'update_recurring_schedule', { scheduleId: own.s.id, patch: { prebillPeriods: 1 } });
  take(own.w, '2027-01-02');
  only(own.w, own.d, [nov]);
  assert.deepEqual([shown(own.w), left(own.w)], [[NOV_DEC[0]], [['3200', 42000, 'not_due']]]);
  issueIn(own.w, '2027-01-04', own.d, 'out-own');
  tick(own.w, '2027-01-04');
  tick(own.w, '2027-02-01');
  assert.deepEqual([billed(own.w), shown(own.w), left(own.w), income(own.w, '2026-01-01', '2026-12-31')], [['2026-11-01', '2027-02-01'], [NOV_DEC[0]], [['3200', 42000, 'not_due']], 84000], 'the accrual of December stands until somebody undoes it, and is named');
  // Nothing else changed: the run settles December with this invoice, which bills nothing for it.
  const gone = heldAhead('out-gone');
  only(gone.w, gone.d, [nov]);
  assert.deepEqual(shown(gone.w), [NOV_DEC[0]]);
  // Merged into one line: that line is all there is, on its own day.
  const merged = heldAhead('out-merged');
  only(merged.w, merged.d, [{ ...nov, description: 'November bis Januar', unitPriceMinor: 126000 }]);
  assert.deepEqual(shown(merged.w), [['accrued_income', '2026-11-01', 126000, 1, 1]]);
});

test('W5 paper: an invoice the run no longer comes to answers for its own lines only', () => {
  const w = lateBook('passed-by');
  setSetting(w, 'recurring.prebill', 'on');
  must(w, '2026-12-01', 'lock_period', { period: '2026-12', kind: 'soft' });
  const s = serie(w, { anchorDate: '2026-12-01', billingTiming: 'advance', prebillPeriods: 4, autoIssue: true });
  tick(w, '2026-12-02');
  must(w, '2026-12-03', 'update_recurring_schedule', { scheduleId: s.id, patch: { interval: 'weekly' } });
  assert.deepEqual(shown(w).map((p) => [p[1], p[2]]), [['2026-12-01', 42000], ['2026-12-08', 42000], ['2026-12-15', 42000], ['2026-12-22', 42000]]);

  const { w: v, s: t, d } = heldAhead('passed-skip');
  must(v, '2026-12-29', 'pause_recurring_schedule', { scheduleId: t.id });
  must(v, '2026-12-30', 'resume_recurring_schedule', { scheduleId: t.id, missed: 'skip', reason: 'Pause' });
  take(v, '2027-01-05');
  must(v, '2027-01-05', 'update_document', { documentId: d, patch: { lines: [{ description: 'November', unitPriceMinor: 42000, supplyDate: '2026-11-01' }] } });
  assert.deepEqual([shown(v).map((p) => p[1]), left(v)], [['2026-11-01'], [['3200', 42000, 'not_due']]]);
});

test('US-A12.38: an invoice whose run was cut off before it wrote its rows is read by the periods kept with the draft', () => {
  const w = lateBook('cutoff');
  setSetting(w, 'recurring.prebill', 'on');
  const s = serie(w, { anchorDate: '2026-12-01', billingTiming: 'advance', prebillPeriods: 3, autoIssue: true });
  tick(w, '2026-12-01');
  const before = propose(w).proposals.map((p) => [p.kind, p.periodKey, p.amountMinor]);
  assert.deepEqual(before, [['deferred_income', '2027-01-01', 42000], ['deferred_income', '2027-02-01', 42000]]);
  w.deps.store.db.prepare('DELETE FROM recurring_run_log WHERE schedule_id = ?').run(s.id);
  w.deps.store.db.prepare("UPDATE recurring_schedule SET next_run_date = '2026-12-01', occurrences_done = 0 WHERE id = ?").run(s.id);
  assert.deepEqual(propose(w).proposals.map((p) => [p.kind, p.periodKey, p.amountMinor]), before, 'and nothing is accrued beside it');
});

test('W5 paper: a draft held by an earlier version is read by its lines, also after a changed setting or with a line out', () => {
  const { w, s, d } = heldAhead('oldrow');
  w.deps.store.db.prepare("UPDATE recurring_run_log SET note = json_remove(note, '$.waitsFor')").run();
  must(w, '2026-12-30', 'update_recurring_schedule', { scheduleId: s.id, patch: { prebillPeriods: 1 } });
  assert.deepEqual(shown(w), NOV_DEC);
  must(w, '2026-12-30', 'update_document', { documentId: d, patch: { lines: ['2026-11-01', '2026-12-01'].map((supplyDate) => ({ description: supplyDate, unitPriceMinor: 42000, supplyDate })) } });
  assert.deepEqual(shown(w), NOV_DEC);
});

test('W5 paper: a daily Serie with more than 400 open days names every one', () => {
  const w = lateBook('daily518');
  serie(w, { interval: 'custom', customDays: 1, anchorDate: '2025-08-01', billingTiming: 'arrears' });
  assert.equal(shown(w).length, 518);
});

test('W5 paper: past the last run an accrual is not billed here; in another currency nothing is said about it', () => {
  const w = lateBook('lastrun');
  const s = serie(w, { anchorDate: '2026-11-01', billingTiming: 'arrears' });
  take(w, '2027-01-02');
  must(w, '2027-01-03', 'update_recurring_schedule', { scheduleId: s.id, patch: { maxOccurrences: 1 } });
  assert.deepEqual([shown(w).map((p) => p[1]), left(w)], [['2026-11-01'], [['3200', 42000, 'not_billed_here']]]);
  w.deps.store.db.prepare("UPDATE recurring_schedule SET currency = 'EUR' WHERE id = ?").run(s.id);
  assert.deepEqual(left(w).map((u) => u[2]), ['unknown', 'not_billed_here']);
});

test('a malformed closing date refuses', () => {
  const w = world('ye5');
  assert.equal(call(w.deps, 'recurring_year_end_accruals', { workspaceId: w.workspaceId, closingDate: '31.12.2026' }).field, 'closingDate');
});

test('W19: a credit note booked by the closing date lowers the deferral of the line it credits; a later one does not', () => {
  const credit = (w, doc, day, how) => {
    const made = must(w, day, 'create_credit_note', { fromInvoiceId: doc, ...how }).document.id;
    return () => must(w, day, 'issue_credit_note', { creditNoteId: made });
  };
  const { w, doc } = yearlySerie('cn1');
  setSetting(w, 'recurring.year_end_accrual', 'propose');
  const before = propose(w).proposals[0];
  must(w, '2027-01-05', 'accrual_create', before.accrualCreate);
  const issue = credit(w, doc, '2026-12-20', { mode: 'partial', amountMinor: 120000 });
  assert.equal(propose(w).totalMinor, 180000, 'a draft has taken off nothing yet');
  issue();
  const half = propose(w);
  assert.equal(half.totalMinor, 90000, 'nine of twelve months of the half that is left');
  assert.equal(half.proposals[0].staleAccrual.amountMinor, 180000, 'the accrual made before is named');
  credit(w, doc, '2027-01-04', { mode: 'partial', amountMinor: 60000 })();
  assert.equal(propose(w).totalMinor, 90000, 'a credit note of January is of January');
  credit(w, doc, '2026-12-30', { mode: 'partial', amountMinor: 60000 })();
  assert.equal(propose(w).totalMinor, 45000);
});

test('W20: a Mandat ended without billing its last period proposes it no more, and an accrual made for it is named', () => {
  const w = world('skip1');
  setSetting(w, 'recurring.year_end_accrual', 'propose');
  const m = must(w, '2026-12-01', 'retainer_create', { contactId: w.contactId, period: 'monthly', feeRappen: 150000, startsOn: '2026-12-01' }).retainer;
  const open = propose(w).proposals;
  assert.deepEqual(open.map((p) => [p.periodKey, p.amountMinor]), [['2026-12', 150000]]);
  must(w, '2027-01-05', 'accrual_create', open[0].accrualCreate);
  must(w, '2027-01-05', 'retainer_close', { retainerId: m.id, skipFinal: true, confirm: true, reason: 'Test' });
  const res = propose(w);
  assert.deepEqual([res.proposals, res.unsupported.map((u) => u.reason)], [[], ['not_billed_here']]);
});

test('W19: only the credited line gets less, beside another account that keeps its share', () => {
  const w = world('cn2');
  setSetting(w, 'recurring.year_end_accrual', 'propose');
  creditor(w);
  const item = must(w, '2026-10-01', 'create_item', { name: 'Lizenz', type: 'service', defaultUnitPriceMinor: 120000, revenueAccountId: accountId(w, '3000') }).item;
  const s = serie(w, { interval: 'yearly', anchorDate: '2026-10-01', lines: [{ description: 'Wartung', unitPriceMinor: 240000 }, { itemId: item.id, description: 'Lizenz', unitPriceMinor: 120000 }] });
  tick(w, '2026-10-01');
  const doc = settled(w, s.id)[0].document_id;
  must(w, '2026-10-01', 'issue_invoice', { invoiceId: doc });
  const credit = must(w, '2026-12-20', 'create_credit_note', { fromInvoiceId: doc, mode: 'partial', lines: [{ position: 2, quantityMilli: 500 }] }).document.id;
  must(w, '2026-12-20', 'issue_credit_note', { creditNoteId: credit });
  assert.deepEqual(Object.fromEntries(propose(w).proposals.map((p) => [p.contraAccount, p.amountMinor])), { 3200: 180000, 3000: 45000 });
});

test('W20: a Mandat period billed in January stays proposed when the Mandat ends after it', () => {
  const w = world('skip2');
  setSetting(w, 'recurring.year_end_accrual', 'propose');
  const m = must(w, '2026-12-01', 'retainer_create', { contactId: w.contactId, period: 'monthly', feeRappen: 150000, startsOn: '2026-12-01' }).retainer;
  const inv = must(w, '2027-01-04', 'retainer_generate_invoice', { retainerId: m.id, periodKey: '2026-12' });
  must(w, '2027-01-04', 'issue_invoice', { invoiceId: inv.invoiceId ?? inv.document?.id });
  must(w, '2027-01-05', 'retainer_close', { retainerId: m.id, skipFinal: true, confirm: true, reason: 'Test' });
  assert.deepEqual(propose(w).proposals.map((p) => [p.periodKey, p.amountMinor]), [['2026-12', 150000]]);
});

/** A yearly Serie in advance from 1 October 2026 on 3200: 1200.00 under one cost centre, 600.00 under another, 600.00 under none. */
function centred(seed, input = {}) {
  const w = world(seed);
  setSetting(w, 'recurring.year_end_accrual', 'propose');
  creditor(w);
  const [laden, werk] = ['LAD', 'WRK'].map((code) => must(w, '2026-10-01', 'create_cost_center', { code, name: code }).costCenterId);
  const lines = [[120000, laden], [60000, werk], [60000, undefined]].map(([unitPriceMinor, costCenterId], i) => ({ description: `Teil ${i}`, unitPriceMinor, ...(costCenterId === undefined ? {} : { costCenterId }) }));
  const s = serie(w, { interval: 'yearly', anchorDate: '2026-10-01', lines, ...input });
  return { w, s, laden, werk };
}
const byCentre = (w) => propose(w).proposals.map((p) => [p.costCenterId, p.accrualCreate?.costCenterId ?? null, p.contraAccount, p.amountMinor]);

test('W28: an accrual stands under the cost centre its lines are booked under, invoiced or not', () => {
  const { w, s, laden, werk } = centred('ccx1');
  const expected = [[laden, laden, '3200', 90000], [werk, werk, '3200', 45000], [null, null, '3200', 45000]];
  tick(w, '2026-10-01');
  must(w, '2026-10-01', 'issue_invoice', { invoiceId: settled(w, s.id)[0].document_id });
  assert.deepEqual(byCentre(w), expected);
  for (const p of propose(w).proposals) must(w, '2027-01-05', 'accrual_create', p.accrualCreate);
  const made = propose(w);
  assert.deepEqual([made.proposals.map((p) => p.accrualId !== null && p.staleAccrual === null), made.unsupported], [[true, true, true], []]);
  const later = centred('ccx2', { interval: 'monthly', anchorDate: '2026-12-01', billingTiming: 'arrears' });
  assert.deepEqual(byCentre(later.w), [[later.laden, later.laden, '3200', 120000], [later.werk, later.werk, '3200', 60000], [null, null, '3200', 60000]]);
});

test('W28: the accrual of the whole amount without a cost centre, made before, stands and is not asked for again', () => {
  const { w, s } = centred('ccx3');
  tick(w, '2026-10-01');
  must(w, '2026-10-01', 'issue_invoice', { invoiceId: settled(w, s.id)[0].document_id });
  const documentId = settled(w, s.id)[0].document_id;
  const old = must(w, '2027-01-05', 'accrual_create', { kind: 'deferred_income', periodEnd: '2026-12-31', amountMinor: 180000, contraAccount: '3200', description: 'Abgrenzung', sourceRef: `serie:${documentId}:3200` });
  const res = propose(w);
  assert.deepEqual([res.proposals.length, res.proposals[0].costCenterId, res.proposals[0].accrualId, res.proposals[0].staleAccrual, res.unsupported], [1, null, old.accrual.id, null, []]);
  must(w, '2027-01-05', 'accrual_discard', { accrualId: old.accrual.id });
  assert.equal(propose(w).proposals.length, 3, 'once it is taken back, each cost centre gets its own');
});

const issued = (w, s, day = '2026-10-01') => {
  const id = settled(w, s.id)[0].document_id;
  must(w, day, 'issue_invoice', { invoiceId: id });
  return id;
};
const amounts = (w) => propose(w).proposals.map((p) => [p.costCenterId, p.amountMinor]);

test('W28: the cost centre a person gives an accrual or takes off never makes it stale', () => {
  const { w, s, laden, werk } = centred('ccx4');
  tick(w, '2026-10-01');
  const documentId = issued(w, s);
  const whole = must(w, '2027-01-05', 'accrual_create', { kind: 'deferred_income', periodEnd: '2026-12-31', amountMinor: 180000, contraAccount: '3200', costCenterId: werk, description: 'Abgrenzung', sourceRef: `serie:${documentId}:3200` }).accrual;
  assert.deepEqual(propose(w).proposals.map((p) => [p.accrualId, p.staleAccrual, p.existingAccrual.costCenterId]), [[whole.id, null, werk]]);
  must(w, '2027-01-05', 'accrual_discard', { accrualId: whole.id });
  const made = propose(w).proposals.map((p) => must(w, '2027-01-05', 'accrual_create', p.accrualCreate).accrual);
  assert.deepEqual(made.map((a) => a.description.split(', ').at(-1)), ['Kostenstelle LAD', 'Kostenstelle WRK', 'im Voraus verrechnet']);
  w.deps.store.db.prepare('UPDATE accrual SET cost_center_id = NULL WHERE id = ?').run(made[0].id);
  assert.deepEqual(propose(w).proposals.map((p) => p.staleAccrual), [null, null, null]);
  // A Mandat proposes none; one given by hand stays.
  const m = must(w, '2026-12-01', 'retainer_create', { contactId: w.contactId, period: 'monthly', feeRappen: 150000, startsOn: '2026-12-01' }).retainer;
  const mine = () => propose(w).proposals.find((p) => p.retainerId === m.id);
  const fee = must(w, '2027-01-05', 'accrual_create', { ...mine().accrualCreate, costCenterId: laden }).accrual;
  assert.deepEqual([mine().accrualId, mine().staleAccrual], [fee.id, null]);
});

test('W28: the document\'s cost centre counts where a line has none, and one changed before the issue is named', () => {
  const { w, s, laden, werk } = centred('ccx5', { interval: 'monthly', anchorDate: '2026-12-01', billingTiming: 'arrears', lines: [{ description: 'Pflege', unitPriceMinor: 42000 }] });
  tick(w, '2027-01-01');
  const documentId = drafted(w, s);
  must(w, '2027-01-02', 'update_document', { documentId, patch: { costCenterId: laden } });
  assert.deepEqual(amounts(w), [[laden, 42000]]);
  const made = must(w, '2027-01-05', 'accrual_create', propose(w).proposals[0].accrualCreate).accrual;
  must(w, '2027-01-05', 'update_document', { documentId, patch: { costCenterId: werk } });
  const { proposals } = propose(w);
  assert.deepEqual([proposals[0].costCenterId, proposals[0].staleAccrual, proposals[0].accrualCreate], [werk, { id: made.id, amountMinor: 42000, contraAccount: '3200', costCenterId: laden }, null]);
});

test('W28: dated work counts whole for its cost centre, and one credited in full gets nothing', () => {
  const { w, s, laden, werk } = centred('ccx6');
  tick(w, '2026-10-01');
  const documentId = drafted(w, s);
  must(w, '2026-10-01', 'update_document', { documentId, patch: { lines: [
    { description: 'Vertrag', unitPriceMinor: 120000, costCenterId: laden, supplyDate: '2026-10-01' },
    { description: 'Einsatz', unitPriceMinor: 60000, costCenterId: werk, supplyDate: '2027-11-15' },
  ] } });
  issued(w, s);
  assert.deepEqual(amounts(w), [[laden, 90000], [werk, 60000]], 'nine of twelve months, and the whole job of the next year');
  const credit = must(w, '2026-12-20', 'create_credit_note', { fromInvoiceId: documentId, mode: 'partial', lines: [{ position: 1, quantityMilli: 1000 }] }).document.id;
  must(w, '2026-12-20', 'issue_credit_note', { creditNoteId: credit });
  assert.deepEqual(amounts(w), [[werk, 60000]]);
});

test('W28: billed after the date, each cost centre gets the part before it, and earlier dated work whole', () => {
  const { w, s, laden, werk } = centred('ccx8', { interval: 'quarterly', anchorDate: '2026-11-01', billingTiming: 'arrears' });
  tick(w, '2027-02-01');
  const documentId = drafted(w, s);
  must(w, '2027-02-01', 'update_document', { documentId, patch: { lines: [
    { description: 'Pflege', unitPriceMinor: 120000, costCenterId: laden, supplyDate: '2026-11-01' },
    { description: 'Einsatz', unitPriceMinor: 60000, costCenterId: werk, supplyDate: '2026-06-15' },
  ] } });
  issueIn(w, '2027-02-01', documentId, 'ccx8-i');
  assert.deepEqual(amounts(w), [[laden, 80000], [werk, 60000]], 'two of three months, and the whole job of June');
});

test('W28: the parts add up to the Rappen', () => {
  const { w, s } = centred('ccx7');
  must(w, '2026-10-01', 'update_recurring_schedule', { scheduleId: s.id, patch: { lines: JSON.parse(w.deps.store.db.prepare('SELECT lines_json AS j FROM recurring_schedule WHERE id = ?').get(s.id).j).map((l) => ({ ...l, unitPriceMinor: 10002 })) } });
  tick(w, '2026-10-01');
  issued(w, s);
  const parts = amounts(w).map(([, n]) => n);
  assert.deepEqual([parts.length, parts.reduce((a, b) => a + b, 0)], [3, 22505], 'nine of twelve months of 300.06, rounded once: 225.045');
});

// A draft of two periods waits, the rhythm changes, and only then a run settles the second one under the new rhythm.
const rhythmChanged = (seed, { from, to, first, second, issuedBefore }) => {
  const w = lateBook(seed);
  setSetting(w, 'recurring.prebill', 'on');
  must(w, first, 'lock_period', { period: first.slice(0, 7), kind: 'soft' });
  const s = serie(w, { interval: from, anchorDate: first, billingTiming: 'advance', autoIssue: true, prebillPeriods: 2, lines: [{ description: 'Pflege', unitPriceMinor: 90000 }] });
  tick(w, first);
  must(w, first, 'unlock_period', { period: first.slice(0, 7), reason: 'Abschluss' });
  const d = w.deps.store.db.prepare('SELECT document_id FROM recurring_run_log WHERE schedule_id = ?').pluck().get(s.id);
  if (issuedBefore) issueIn(w, '2026-11-15', d, `${seed}-hand`);
  must(w, '2026-11-20', 'update_recurring_schedule', { scheduleId: s.id, patch: { interval: to, anchorDate: second } });
  const before = shown(w);
  tick(w, '2026-12-02');
  assert.ok(settled(w, s.id).some((r) => r.period_key === second && r.document_id === d), 'the run settled the second period on the same invoice');
  return { before, after: shown(w) };
};

test('W5 paper: a rhythm changed while a draft for several periods waits does not move the share of what it billed', () => {
  const longer = rhythmChanged('rhythm-short', { from: 'quarterly', to: 'monthly', first: '2026-09-01', second: '2026-12-01', issuedBefore: true });
  assert.deepEqual(longer.before, [['deferred_income', '2026-12-01', 60000, 2, 3]]);
  assert.deepEqual(longer.after, longer.before, 'quarterly, then monthly');
  const shorter = rhythmChanged('rhythm-long', { from: 'monthly', to: 'quarterly', first: '2026-11-01', second: '2026-12-01', issuedBefore: true });
  assert.deepEqual([shorter.before, shorter.after], [[], []], 'monthly, then quarterly');
});

test('W5 paper: the number of periods billed ahead changed while a draft waits, the year-end still reads the periods of the draft', () => {
  for (const pause of [false, true]) {
    for (const prebillPeriods of [1, 6]) {
      for (const merged of [false, true]) {
        const w = lateBook(`ahead-count-${pause}-${prebillPeriods}-${merged}`);
        setSetting(w, 'recurring.prebill', 'on');
        const s = serie(w, { anchorDate: '2026-09-01', billingTiming: 'advance', prebillPeriods: 2, autoIssue: true });
        tick(w, '2026-09-01');
        must(w, '2026-12-23', 'lock_period', { period: '2026-12', kind: 'soft' });
        tick(w, '2026-12-28');
        must(w, '2026-12-29', 'unlock_period', { period: '2026-12', reason: 'Abschluss' });
        const [d] = w.deps.store.db.prepare("SELECT id FROM document WHERE type = 'invoice' AND status = 'draft'").pluck().all();
        // A person put both months into one line: no line names December any more, the draft still stands for it.
        if (merged) must(w, '2026-12-30', 'update_document', { documentId: d, patch: { lines: [{ description: 'Pflege November und Dezember', unitPriceMinor: 84000, supplyDate: '2026-11-01' }] } });
        if (pause) setSetting(w, 'recurring.unpaid_policy', 'pause');
        must(w, '2027-01-02', 'update_recurring_schedule', { scheduleId: s.id, patch: { prebillPeriods } });
        const name = `${prebillPeriods} ahead, unpaid pause ${pause}, one line ${merged}`;
        assert.equal(shown(w).reduce((sum, p) => sum + p[2], 0), 84000, name);
        if (!merged) assert.deepEqual(shown(w), NOV_DEC, name);
        assert.deepEqual(reasons(w), [], name);
      }
    }
  }
});
