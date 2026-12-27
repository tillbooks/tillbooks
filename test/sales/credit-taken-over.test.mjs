/**
 * W9 (A13, G21): a credit note on an invoice taken over from another program.
 *
 * MEASURED before: `create_credit_note` answered `invoice_not_posted`, because the invoice posted nothing in TILL (its
 * amount stands in the opening entry), so goods sent back in January could not be credited at all. Every expected figure
 * here is counted by hand from net and rate. Invented figures.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { NONE, SALDO, SAME, VAT, line, start } from '../support/taken-over-book.mjs';
import { c } from '../support/year-end-book.mjs';

const refused = (answer, reason) => assert.deepEqual([answer.ok, answer.error, answer.reason], [false, 'invoice_not_creditable', reason], JSON.stringify(answer));
const box = (ret, ziffer) => JSON.stringify(ret).includes(`"${ziffer}"`);

test('effective method: the credit books revenue, tax and receivable, and the opening entry stays as it is', () => {
  const s = start();
  const before = s.b.journal();
  const doc = s.credit(SAME);
  assert.deepEqual([doc.subtotalMinor, doc.taxMinor, doc.totalMinor], [c(1000), c(81), c(1081)]);
  assert.deepEqual(s.legs(doc.id), [
    { account: '3200', amount: c(1000), code: 'UST81', base: -c(1000), tax: -c(81) },
    { account: '2200', amount: c(81), code: null, base: null, tax: null },
    { account: '1100', amount: -c(1081), code: null, base: null, tax: null },
  ]);
  assert.equal(s.b.net('1100'), 0);
  const open = s.open();
  assert.deepEqual([open.baseTotalOpenMinor, open.reconciled], [0, true]);
  assert.ok(s.b.journal().startsWith(before.slice(0, -1)));
  const ret = s.b.must('vat_return', { periodStart: '2027-01-01', periodEnd: '2027-03-31' });
  assert.equal(ret.totalTaxDueMinor, -c(81));
  assert.equal(box(ret, '200'), true);
});

test('Saldo method: the tax given back is 6.2 % of 1081.00, the tax that was declared', () => {
  const s = start({ method: 'saldo' });
  s.credit(SALDO());
  assert.equal(s.b.must('vat_return', { periodStart: '2027-01-01', periodEnd: '2027-06-30' }).totalTaxDueMinor, -6702);
});

test('three parts close the invoice to the Rappen, on the account of the first', () => {
  const s = start();
  const account = s.b.acc('3400');
  const parts = [s.credit({ ...SAME, mode: 'partial', amountMinor: 33333, revenueAccountId: account }), ...[33333, 33334].map((amountMinor) => s.credit({ ...SAME, mode: 'partial', amountMinor }))];
  assert.deepEqual(parts.map((p) => p.taxMinor), [2700, 2700, 2700]);
  assert.deepEqual([s.b.net('1100'), s.b.net('3400'), s.b.net('3200')], [0, c(1000), 0]);
  assert.equal(s.draft({ ...SAME, mode: 'partial', amountMinor: 1 }).ok, false);
});

test('a later part on another account than the first is refused', () => {
  const s = start();
  s.credit({ ...SAME, mode: 'partial', amountMinor: c(100) });
  const other = s.draft({ ...SAME, mode: 'partial', amountMinor: c(100), revenueAccountId: s.b.acc('3400') });
  assert.deepEqual([other.error, other.reason, other.accountId], ['invalid_input', 'account_of_the_first_credit', s.b.acc('3200')]);
});

test('another program rounded otherwise: up to five Rappen go with the last credit, more is refused with both figures', () => {
  for (const tax of [8103, 8095, 8105]) {
    const s = start({ lines: [line(c(1000), tax, 'UST81')] });
    const first = s.credit({ ...SAME, mode: 'partial', amountMinor: c(500) });
    const last = s.credit({ ...SAME, mode: 'partial', amountMinor: c(500) });
    assert.deepEqual([first.taxMinor + last.taxMinor, s.b.net('1100'), s.b.net('2200')], [tax, 0, tax], String(tax));
  }
  for (const tax of [8106, 8094]) {
    const answer = start({ lines: [line(c(1000), tax, 'UST81')] }).draft(SAME);
    refused(answer, 'vat_not_clear');
    assert.deepEqual([answer.invoiceVatMinor, answer.computedVatMinor], [tax, 8100]);
  }
});

test('a small amount at another rate is no rounding', () => {
  // 1.00 at 8.1 % is 0.08; 0.03 is what 2.6 % gives.
  refused(start({ lines: [line(100, 3, 'UST81')] }).draft(SAME), 'vat_not_clear');
});

test('two rates and a rounding line without a code: each rate closes by itself; with a Rappen between them it is refused', () => {
  const lines = (tax) => [line(c(100), 810, 'UST81'), line(c(100), tax, 'UST26'), line(2, 0)];
  const s = start({ lines: lines(260) });
  const doc = s.credit(SAME);
  assert.deepEqual([doc.taxMinor, doc.totalMinor, s.b.net('1100')], [1070, 21072, 0]);
  assert.deepEqual(s.legs(doc.id).filter((l) => l.code !== null).map((l) => [l.code, l.tax]), [['UST81', -810], ['UST26', -260]]);
  refused(start({ lines: lines(261) }).draft(SAME), 'vat_not_clear');
});

test('how the VAT was reported is asked, never assumed; every refusal says what to do and gives nothing away', () => {
  for (const [opts, right, wrong] of [[{}, SAME, [NONE, SALDO(), SALDO(810)]], [{ method: 'saldo' }, SALDO(), [NONE, SAME, SALDO(530)]]]) {
    const s = start(opts);
    const asked = s.draft();
    refused(asked, 'vat_reported_needed');
    assert.deepEqual([asked.field, asked.allowed], ['vatReported', ['as_invoiced', 'none', 'saldo']]);
    for (const answer of wrong) {
      const no = s.draft(answer);
      refused(no, 'vat_reported_differs');
      // Neither TILL's amount nor its rate or method, or the next answer is the one that fits.
      assert.doesNotMatch(JSON.stringify(no).replaceAll(s.id, ''), /67\.?02|81\.?00|6\.2|620|effektiv|[Mm]inor/);
      assert.match(no.hint, /by hand/);
    }
    assert.equal(s.b.db.prepare("SELECT COUNT(*) AS n FROM document WHERE type = 'credit_note'").get().n, 0);
    assert.equal(s.draft(right).ok, true);
  }
  const s = start();
  for (const [answer, field] of [[{ vatReported: 'yes' }, 'vatReported'], [{ vatReported: 'saldo' }, 'vatReportedSaldoRateBp'], [{ ...SAME, vatReportedSaldoRateBp: 620 }, 'vatReportedSaldoRateBp'], [SALDO(6.2), 'vatReportedSaldoRateBp'], [{ vatReportedSaldoRateBp: 620 }, 'vatReportedSaldoRateBp']]) {
    const no = s.draft(answer);
    assert.deepEqual([no.error, no.field], ['invalid_input', field]);
  }
});

test('the draft and its issue say how it was reported, who said so and what is given back; the trial leaves nothing', () => {
  const s = start({ method: 'saldo' });
  const before = s.b.journal();
  const made = s.draft({ ...SALDO(), mode: 'partial', amountMinor: c(500) });
  const said = { vatReported: 'saldo', vatReportedSaldoRateBp: 620, givesBackMinor: 3351 };
  const { answeredBy, ...rest } = made.takenOver;
  assert.deepEqual([rest.vatReported, rest.vatReportedSaldoRateBp, rest.givesBackMinor, typeof answeredBy], [...Object.values(said), 'string']);
  assert.deepEqual([s.b.journal(), made.document.number, made.document.status, made.document.totalMinor], [before, null, 'draft', made.document.subtotalMinor]);
  assert.deepEqual(s.b.must('get_document', { documentId: made.document.id }).takenOver, { ...said, answeredBy });
  assert.deepEqual(s.issue(made).takenOver, { ...said, answeredBy });
  // Who may not read the VAT return sees how it was reported and by whom, not the rate and the amount.
  const { roleId } = s.b.must('define_role', { name: 'Verkauf', capabilities: ['read_sales'] });
  const { token } = s.b.must('invite_member', { email: 'verkauf@example.invalid', role: roleId });
  assert.equal(s.b.callAs('p:verkauf', 'accept_invite', { token }).ok, true);
  assert.deepEqual(s.b.callAs('p:verkauf', 'get_document', { documentId: made.document.id }).takenOver, { vatReported: 'saldo', answeredBy });
});

test('the answer has to lead to the amount: to the Rappen, and within one under Saldo', () => {
  const lines = [line(c(100), 810, 'UST81')]; // 108.10 with VAT
  assert.equal(start({ lines }).draft(SALDO(749)).ok, true); // 8.10
  refused(start({ lines }).draft(SALDO(750)), 'vat_reported_differs'); // 8.11
  assert.equal(start({ lines, method: 'saldo' }).draft(SALDO(619)).ok, true); // 6.69 against 6.70
  for (const rate of [618, 622]) refused(start({ lines, method: 'saldo' }).draft(SALDO(rate)), 'vat_reported_differs'); // 6.68, 6.72
});

test('two parts drafted side by side: the rounding the last one carries is no change', () => {
  for (const net of [1001, 1138, 1275, 1412]) {
    const s = start({ lines: [line(net, Math.round(net * 0.081), 'UST81')] });
    const half = Math.floor(net / 2);
    const drafts = [half, net - half].map((amountMinor) => s.draft({ ...SAME, mode: 'partial', amountMinor }));
    for (const made of drafts) {
      const issued = s.issue(made);
      assert.equal(issued.ok, true, String(net));
      // What it says it gives back is what it booked, whatever the draft said; who answered stays.
      const { document, takenOver } = s.b.must('get_document', { documentId: made.document.id });
      assert.deepEqual([issued.takenOver.givesBackMinor, takenOver.givesBackMinor, takenOver.answeredBy], [document.taxMinor, document.taxMinor, made.takenOver.answeredBy]);
    }
    assert.deepEqual([s.b.net('1100'), s.b.net('2200')], [0, Math.round(net * 0.081)]);
  }
});

test('parts drafted side by side carry the rounding of the old program and of each rate', () => {
  const two = [line(1005, 81, 'UST81'), line(1005, 26, 'UST26')];
  for (const [lines, parts] of [[[line(c(1000), 8105, 'UST81')], [c(500), c(500)]], [[line(c(1000), 8095, 'UST81')], [c(500), c(500)]], [two, [670, 670, 670]]]) {
    const s = start({ lines });
    const drafts = parts.map((amountMinor) => s.draft({ ...SAME, mode: 'partial', amountMinor }));
    const booked = drafts.map((made) => {
      const issued = s.issue(made);
      assert.equal(issued.ok, true, JSON.stringify(issued));
      return issued.takenOver.givesBackMinor;
    });
    const tax = lines.reduce((n, l) => n + l.taxMinor, 0);
    assert.deepEqual([booked.reduce((a, b) => a + b, 0), s.b.net('1100'), s.b.net('2200')], [tax, 0, tax]);
  }
});

test('twenty parts drafted side by side: each says the VAT it booked', () => {
  const s = start({ lines: [line(2600, 211, 'UST81')] });
  const drafts = Array.from({ length: 20 }, () => s.draft({ ...SAME, mode: 'partial', amountMinor: 130 }));
  const booked = drafts.map((made) => {
    const issued = s.issue(made);
    assert.equal(issued.ok, true, JSON.stringify(issued));
    assert.equal(issued.takenOver.givesBackMinor, s.b.must('get_document', { documentId: made.document.id }).document.taxMinor);
    return issued.takenOver.givesBackMinor;
  });
  assert.equal(booked.reduce((a, b) => a + b, 0), 211);
  assert.ok(booked.at(-1) !== drafts.at(-1).takenOver.givesBackMinor, 'the last part carries the rounding');
});

test('a company without VAT is not asked, and books no tax', () => {
  const s = start({ method: 'none', lines: [line(c(1000), 0)] });
  const doc = s.credit();
  assert.deepEqual(s.legs(doc.id).map((l) => [l.account, l.amount, l.code]), [['3200', c(1000), null], ['1100', -c(1000), null]]);
});

test('an invoice without VAT and without a code in a registered company: the person says that it carried none', () => {
  for (const vat of [{}, { timing: 'ist' }]) {
    const s = start({ lines: [line(c(1081), 0)], vat });
    refused(s.draft(), 'vat_reported_needed');
    refused(s.draft(SAME), 'vat_not_clear');
    const doc = s.credit(NONE);
    assert.deepEqual([doc.taxMinor, s.b.net('3200'), s.b.net('2200'), s.b.net('1100')], [0, c(1081), 0, 0]);
  }
});

test('received consideration, a foreign currency and an invoice settled in the old program are refused by name', () => {
  refused(start({ vat: { timing: 'ist' } }).draft(SAME), 'on_payment_not_supported');
  const settled = start({ row: { settled: true } });
  refused(settled.draft(SAME), 'settled_before_start');
  const euro = start({ row: { currency: 'EUR' } });
  refused(euro.draft(SAME), 'foreign_currency_not_supported');
});

test('a change of method that came in after the draft: refused at the issue, and the figures follow the return', () => {
  const s = start({ method: 'saldo' });
  const made = s.draft(SALDO());
  assert.equal(made.ok, true, JSON.stringify(made));
  change(s, 'effektiv', '2027-01-01');
  const late = s.issue(made);
  refused(late, 'vat_changed_since_draft');
  assert.deepEqual([late.documentId, s.b.net('1100')], [made.document.id, c(1081)]);
  // Reported at the Saldo rate, the return would give back 81.00 today: by hand.
  refused(s.draft(SALDO()), 'vat_reported_differs');
  // No VAT method any more: the draft shows no VAT it would not book, and says why.
  change(s, 'none', undefined, { methodCorrection: { reason: 'Nie registriert', validFrom: 'start' } });
  const sheet = s.b.must('document_sheet', { documentId: made.document.id });
  assert.equal(sheet.warnings.find((w) => w.code === 'issue_refused')?.refusal.reason, 'vat_not_clear');
  assert.equal(JSON.stringify(sheet.pages).includes('81.00'), false);
});

test('the account must be one for revenue', () => {
  const s = start();
  const wrong = s.draft({ ...SAME, revenueAccountId: s.b.acc('4200') });
  assert.deepEqual([wrong.error, wrong.reason], ['invalid_input', 'account_not_class_3']);
  assert.ok(wrong.allowedAccountIds.includes(s.b.acc('3200')));
});

const TWO = {
  saldoRates: [{ rateBp: 620 }, { rateBp: 370 }],
  saldoActivities: [
    { activityId: 'handel', name: 'Handel', rateBp: 620, accounts: ['3200'] },
    { activityId: 'service', name: 'Service', rateBp: 370, accounts: ['3400'] },
  ],
};
const TWO_YEAR = { periodStart: '2027-01-01', periodEnd: '2027-06-30' };

test('Saldo with two activities: the account decides the rate, so it is asked for and never assumed', () => {
  const s = start({ method: 'saldo', vat: TWO });
  const asked = s.draft(SALDO(370));
  refused(asked, 'revenue_account_needed');
  assert.deepEqual([...asked.allowedAccountIds].sort(), [s.b.acc('3200'), s.b.acc('3400')].sort());
  assert.equal(s.draft({ ...SALDO(370), revenueAccountId: s.b.acc('3000') }).reason, 'account_not_in_activity');
  s.credit({ ...SALDO(370), mode: 'partial', amountMinor: c(500), revenueAccountId: s.b.acc('3400') });
  s.credit({ ...SALDO(370), mode: 'partial', amountMinor: c(500) });
  // 3.7 % of 1081.00, worked out per activity: 39.997.
  assert.equal(s.b.must('vat_return', { periodStart: '2027-01-01', periodEnd: '2027-06-30' }).totalTaxDueMinor, -4000);
});

const change = (s, method, validFrom, more = {}) => s.b.must('vat_configure', { method, ...VAT, ...(method === 'none' ? { registered: false } : {}), ...(validFrom === undefined ? {} : { methodChange: { validFrom } }), ...more });

test('a change of method still ahead changes nothing today; the question stays', () => {
  for (const ahead of ['effektiv', 'none']) {
    const s = start({ method: 'saldo' });
    change(s, ahead, '2028-01-01');
    refused(s.draft(), 'vat_reported_needed');
    s.credit(SALDO());
    assert.equal(s.b.must('vat_return', { periodStart: '2027-01-01', periodEnd: '2027-06-30' }).totalTaxDueMinor, -6702);
  }
});

test('after a change of method the answer stands only where today\'s return gives back the same', () => {
  // Invoiced under the effective method, credited under Saldo, whichever day the supply counts for; and the other way round.
  for (const supplyDate of ['2027-01-15', '2026-12-05']) {
    const s = start({ lines: [line(c(1000), c(81), 'UST81', { supplyDate })] });
    change(s, 'saldo', '2027-01-01', { saldoRates: [{ rateBp: 620 }] });
    refused(s.draft(SAME), 'vat_reported_differs');
  }
  // Not registered when it was invoiced: nothing was reported, so 81.00 may not be given back.
  const s = start({ method: 'none' });
  change(s, 'effektiv', '2027-01-01');
  refused(s.draft(NONE), 'vat_reported_differs');
});

test('the method, the rate or the registration put right after the draft: the question is asked anew', () => {
  const cases = [
    [{}, (s) => change(s, 'saldo', undefined, { saldoRates: [{ rateBp: 620 }] }), SAME],
    [{ method: 'saldo' }, (s) => change(s, 'saldo', undefined, { saldoRates: [{ rateBp: 530 }], saldoCorrection: true }), SALDO()],
    [{ method: 'none', lines: [line(c(1000), 0)] }, (s) => change(s, 'effektiv'), {}],
  ];
  for (const [opts, put, answer] of cases) {
    const s = start(opts);
    const made = s.draft(answer);
    assert.equal(made.ok, true, JSON.stringify(made));
    put(s);
    refused(s.issue(made), 'vat_changed_since_draft');
    assert.equal(s.b.net('1100') > 0, true);
  }
});

test('Saldo at the highest rate, elected for one year: what counts is the rate it was reported at', () => {
  const elect = (s, taxPeriod) => s.b.must('vat_saldo_declaration_basis', { taxPeriod, basis: 'highest_rate' });
  const at = (s, rateBp) => ({ ...SALDO(rateBp), revenueAccountId: s.b.acc('3400') });
  const s = start({ method: 'saldo', vat: TWO });
  const before = s.draft(at(s, 370));
  assert.equal(before.ok, true, JSON.stringify(before));
  elect(s, '2027');
  refused(s.issue(before), 'vat_changed_since_draft');
  refused(s.draft(at(s, 370)), 'vat_reported_differs');
  s.credit(at(s, 620));
  assert.equal(s.b.must('vat_return', TWO_YEAR).totalTaxDueMinor, -6702);
  // Elected for 2026 only: 67.02 was reported, 40.00 would be given back.
  const other = start({ method: 'saldo', vat: TWO });
  elect(other, '2026');
  refused(other.draft(at(other, 620)), 'vat_reported_differs');
});

test('what the VAT account and the return would move by differently is refused', () => {
  // Two Saldo rates before, the effective method from 2027: 81.00 would leave the VAT account, the return gives back nothing.
  const s = start({ method: 'saldo', vat: TWO, lines: [line(c(1000), c(81), 'UST81', { supplyDate: '2024-05-05' })] });
  change(s, 'effektiv', '2027-01-01');
  for (const answer of [NONE, SAME, SALDO()]) refused(s.draft({ ...answer, revenueAccountId: s.b.acc('3400') }), 'vat_account_would_differ');
});

test('an exempt supply from before 2024 would stop the Saldo return: refused, and the return still works', () => {
  const s = start({ method: 'saldo', lines: [line(c(500), 0, 'AUSGENOMMEN', { supplyDate: '2023-12-20' })] });
  s.b.must('post_entry', { date: '2027-01-05', description: 'Verkauf', source: 'manual', lines: [{ account: '1100', debit: c(1081) }, { account: '3200', credit: c(1000), taxCode: 'UST81', supplyDate: '2027-01-05' }, { account: '2200', credit: c(81) }] });
  refused(s.draft(NONE), 'vat_return_would_stop');
  assert.equal(s.b.must('vat_return', TWO_YEAR).totalTaxDueMinor, 6702);
});

test('the account archived between the draft and its issue: the refusal says to make the draft again', () => {
  const s = start();
  const made = s.draft({ ...SAME, revenueAccountId: s.b.acc('3400') });
  s.b.must('archive_account', { accountId: s.b.acc('3400') });
  const late = s.issue(made);
  assert.deepEqual([late.ok, late.reason], [false, 'account_not_found']);
  assert.match(late.hint, /discard the draft/);
});

test('VAT on a line without a code is not a rounding', () => {
  refused(start({ lines: [line(c(100), 810, 'UST81'), line(150, 4)] }).draft(SAME), 'vat_not_clear');
});

test('exempt and zero-rated invoices: nothing is given back, by any method that has a return and after a change of it', () => {
  for (const code of ['EXPORT0', 'AUSGENOMMEN']) {
    const lines = [line(c(500), 0, code)];
    for (const [i, make] of [() => start({ lines }), () => start({ lines, method: 'saldo' }), () => {
      const s = start({ lines });
      change(s, 'saldo', '2027-01-01', { saldoRates: [{ rateBp: 620 }] });
      return s;
    }].entries()) {
      const s = make();
      refused(s.draft(), 'vat_reported_needed');
      const doc = s.credit(i === 1 ? SALDO() : NONE);
      assert.deepEqual([doc.taxMinor, s.b.net('1100'), s.b.net('2200')], [0, 0, 0], `${code} ${i}`);
      assert.equal(s.b.must('vat_return', { periodStart: '2027-01-01', periodEnd: i === 0 ? '2027-03-31' : '2027-06-30' }).totalTaxDueMinor, 0, `${code} ${i}`);
    }
    refused(start({ lines, vat: { timing: 'ist' } }).draft(NONE), 'on_payment_not_supported');
  }
});

test('the way by hand works as the refusal says: the receivable is gone, the lists agree, no VAT moves', () => {
  for (const vat of [{}, { timing: 'ist' }]) {
    const s = start({ vat });
    const no = s.draft(NONE);
    assert.match(no.hint, /without a tax code/);
    s.b.must('transition_document', { documentId: s.id, to: 'cancelled' });
    s.b.must('post_entry', { ...s.b.entry('2027-01-10', '3200', '1100', 1081) });
    const open = s.open();
    assert.deepEqual([s.b.net('1100'), open.baseTotalOpenMinor, open.reconciled], [0, 0, true]);
    if (vat.timing !== 'ist') assert.equal(s.b.must('vat_return', { periodStart: '2027-01-01', periodEnd: '2027-03-31' }).totalTaxDueMinor, 0);
  }
});

test('the account of the first part stays, also when it was archived; a cancelled part decides nothing', () => {
  const s = start();
  const service = s.b.acc('3400');
  s.credit({ ...SAME, mode: 'partial', amountMinor: c(100), revenueAccountId: service });
  s.b.must('archive_account', { accountId: service });
  s.credit({ ...SAME, mode: 'partial', amountMinor: c(100) });
  assert.equal(s.b.net('3400'), c(200));
  const other = start();
  const first = other.credit({ ...SAME, mode: 'partial', amountMinor: c(100), revenueAccountId: other.b.acc('3400') });
  other.b.must('transition_document', { documentId: first.id, to: 'cancelled' });
  other.credit(SAME);
  assert.deepEqual([other.b.net('3400'), other.b.net('3200')], [0, c(1000)]);
});

test('paid in TILL first, then credited: the customer has the money to come, and the refund closes it', () => {
  const s = start();
  assert.equal(s.pay(c(1081)).ok, true);
  const doc = s.credit(SAME);
  assert.equal(s.b.net('1100'), -c(1081));
  assert.equal(s.pay(c(1081), { direction: 'outgoing' }, {}, doc.id).ok, true);
  assert.deepEqual([s.b.net('1100'), s.open().reconciled], [0, true]);
});

test('credited in part, paid in part, the rest written off: 78.00 of tax in all, and no more than the rest can be credited', () => {
  const s = start();
  s.credit({ ...SAME, mode: 'partial', amountMinor: c(500) });
  const paid = s.pay(c(40), {}, { ...SAME, writeOffMinor: c(500.5) });
  assert.equal(paid.ok, true, JSON.stringify(paid));
  assert.deepEqual([s.b.net('1100'), s.b.net('2200')], [0, c(78)]);
  const over = s.draft({ ...SAME, mode: 'partial', amountMinor: c(38) });
  assert.deepEqual([over.error, over.remainingNetMinor], ['invalid_input', c(37)]);
});

test('the credit cancelled and made again; the invoice cannot be cancelled under it', () => {
  const s = start();
  const doc = s.credit(SAME);
  assert.equal(s.b.call('transition_document', { documentId: s.id, to: 'cancelled' }).error, 'has_credit_notes');
  s.b.must('transition_document', { documentId: doc.id, to: 'cancelled' });
  assert.equal(s.b.net('1100'), c(1081));
  s.credit(SAME);
  assert.equal(s.b.net('1100'), 0);
});

test('one key is one draft; another company finds nothing; a locked month takes nothing', () => {
  const s = start();
  const twice = [1, 2].map(() => s.draft({ ...SAME, idempotencyKey: 'same' }).document.id);
  assert.equal(twice[0], twice[1]);
  const other = start({ beside: s.b });
  assert.equal(other.b.call('create_credit_note', { fromInvoiceId: s.id, mode: 'full', ...SAME }).error, 'not_found');
  assert.equal(other.draft({ ...SAME, revenueAccountId: s.b.acc('3200') }).reason, 'account_not_found');
  s.b.must('lock_period', { period: '2027-01', kind: 'hard' });
  const locked = s.issue({ document: { id: twice[0] } });
  assert.deepEqual([locked.ok, s.b.net('1100')], [false, c(1081)]);
  assert.equal(s.b.db.prepare('SELECT status FROM document WHERE id = ?').get(twice[0]).status, 'draft');
  // Nothing can be measured in a locked month, so no draft is made either.
  assert.equal(s.draft(SAME).error, 'period_locked');
});

test('an invoice made in TILL takes neither question', () => {
  const s = start();
  const made = s.b.must('create_document', { type: 'invoice', contactId: s.customer, lines: [{ description: 'Ware', quantityMilli: 1000, unitPriceMinor: c(100), taxCode: 'UST81', supplyDate: '2027-01-04' }] });
  s.b.must('issue_invoice', { documentId: made.document.id, invoiceId: made.document.id });
  const answer = s.b.call('create_credit_note', { fromInvoiceId: made.document.id, mode: 'full', ...SAME });
  assert.deepEqual([answer.error, answer.field, answer.reason], ['invalid_input', 'vatReported', 'only_for_an_invoice_taken_over']);
});

test('random invoices: the same credits on a native and on a taken-over invoice leave the same balances and the same VAT', () => {
  let seed = 7;
  const rnd = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (let i = 0; i < 25; i += 1) {
    const nets = Array.from({ length: 1 + rnd(3) }, () => ({ net: 100 + rnd(200000), code: ['UST81', 'UST26'][rnd(2)] }));
    const rate = { UST81: 81, UST26: 26 };
    const s = start({ lines: nets.map(({ net, code }) => line(net, Math.round((net * rate[code]) / 1000), code)) });
    const native = s.b.must('create_document', { type: 'invoice', contactId: s.customer, lines: nets.map(({ net, code }) => ({ description: 'Ware', quantityMilli: 1000, unitPriceMinor: net, taxCode: code, supplyDate: '2027-01-04' })) });
    const issued = s.b.must('issue_invoice', { invoiceId: native.document.id });
    const total = nets.reduce((n, l) => n + l.net, 0);
    const amounts = [];
    for (let left = total; left > 0; ) {
      const part = amounts.length === 3 ? left : 1 + rnd(left);
      amounts.push(part);
      left -= part;
    }
    const run = (from, extra) =>
      amounts.map((amountMinor) => {
        const made = s.b.must('create_credit_note', { fromInvoiceId: from, mode: 'partial', amountMinor, ...extra });
        const doc = s.b.must('issue_credit_note', { creditNoteId: made.document.id }).document;
        return [doc.subtotalMinor, doc.taxMinor, s.legs(doc.id).filter((l) => l.code !== null).map((l) => [l.code, l.base, l.tax])];
      });
    assert.deepEqual(run(s.id, SAME), run(native.document.id, {}), JSON.stringify({ nets, amounts }));
    assert.equal(s.b.net('1100'), 0, String(issued.ok));
  }
});
