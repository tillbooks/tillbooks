// A46 K5: what is open over the companies of a group (US-A46.16), what two companies owe each other (US-A46.123) and
// where the two sides disagree (US-A46.124). Every company, person, account and amount is invented.
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, grant, seatPerson, auditRows, journalCounts } from './fixture.mjs';
import { STUDIO, k2World, accountId, hideFrom, groupKey, setDepth } from './k2-fixture.mjs';

let n = 0;
const key = (p) => `${p}-${(n += 1)}`;
const must = (w, company, verb, input) => {
  const r = call(STUDIO(w.deps), verb, { workspaceId: company, ...input });
  assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
  return r;
};
const read = (w, verb, input = {}, actor = 'studio') => call({ ...w.deps, actor }, verb, { groupId: w.g, ...input });
const ok = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};
const contact = (w, company, name, partyRole = 'both') =>
  must(w, company, 'create_contact', { partyRole, name, address: { street: 'Beispielgasse', houseNo: '2', zip: '3000', city: 'Bern', country: 'CH' }, idempotencyKey: key('c') }).contact.id;
const link = (w, company, partner, contactId, at) => ok(call({ ...STUDIO(w.deps), ...(at === undefined ? {} : { clock: { now: () => at } }) }, 'ic_partner_set', { groupId: w.g, companyWorkspaceId: company, partnerCompanyId: partner, contactId, idempotencyKey: key('l') }));

/** Three companies without VAT; P and S know each other, H knows nobody. */
function world({ depth = 'intercompany', linked = true, members = 3 } = {}) {
  const w = k2World({ n: members, depth: 'intercompany' });
  for (const c of [w.P, w.H, w.S]) {
    must(w, c, 'vat_seed_defaults', {});
    must(w, c, 'vat_configure', { method: 'none', timing: 'soll', registered: false, idempotencyKey: key('v') });
    must(w, c, 'set_creditor_profile', { creditorName: 'Muster AG', address: { street: 'Musterweg', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' }, qrIban: 'CH4431999123000889012' });
  }
  w.today = ok(read(w, 'group_get')).asOf;
  w.inP = contact(w, w.P, 'Muster Service GmbH');
  w.inS = contact(w, w.S, 'Muster Holding AG');
  if (linked) {
    link(w, w.P, w.S, w.inP);
    link(w, w.S, w.P, w.inS);
  }
  if (depth !== 'intercompany') setDepth(w.deps, w.g, depth, key('depth'));
  return w;
}
const invoice = (w, company, contactId, amount, currency = 'CHF') => {
  const id = must(w, company, 'create_document', { type: 'invoice', contactId, currency, lines: [{ description: 'Konzernleistung', unitPriceMinor: amount }], idempotencyKey: key('d') }).document.id;
  must(w, company, 'issue_invoice', { invoiceId: id, idempotencyKey: key('i') });
  return id;
};
const bill = (w, company, vendorId, amount, currency = 'CHF', billDate = w.today) => {
  const r = must(w, company, 'create_vendor_bill', { vendorId, billDate, vendorReference: key('R'), amountMinor: amount, currency, expenseAccountId: accountId(w.deps, company, '6500'), idempotencyKey: key('vb') });
  const id = r.vendorBillId ?? r.bill?.id ?? r.id;
  must(w, company, 'post_vendor_bill', { vendorBillId: id, idempotencyKey: key('p') });
  return id;
};
const eurRate = (w, company, rate) => must(w, company, 'record_exchange_rate', { baseCurrency: 'EUR', rate, asOf: w.today, source: 'manual', idempotencyKey: key('fx') });
const pair = (r, a, b) => r.pairs.find((p) => p.claimantCompanyId === a && p.debtorCompanyId === b);
const line = (over) => ({ currency: 'CHF', claimMinor: 0, debtMinor: 0, differenceMinor: 0, ...over });

test('US-A46.123: what P claims from S against what S owes P, and one list of every open item of all companies', () => {
  const w = world();
  invoice(w, w.P, w.inP, 480000);
  bill(w, w.S, w.inS, 480000);
  invoice(w, w.H, contact(w, w.H, 'Beispiel Garten GmbH'), 12000);
  const before = journalCounts(w.deps, w.companies);
  const audit = w.companies.map((c) => auditRows(w.deps, c).length);
  const r = ok(read(w, 'group_open_items'));
  assert.deepEqual(r.pairs, [{ claimantCompanyId: w.P, debtorCompanyId: w.S, linked: { claimant: true, debtor: true }, lines: [line({ claimMinor: 480000, debtMinor: 480000 })] }]);
  assert.deepEqual(r.items.map((i) => [i.company, i.side, i.openMinor, i.partnerCompanyId]).sort(), [[w.P, 'receivable', 480000, w.S], [w.S, 'payable', 480000, w.P], [w.H, 'receivable', 12000, null]].sort());
  assert.deepEqual(r.total, { currency: 'CHF', receivableMinor: 492000, payableMinor: 480000 });
  assert.deepEqual([r.hidden, r.companiesRead], [0, 3]);
  // Each figure is the company's own: its open-item list and its aging say the same.
  assert.equal(r.companies.find((c) => c.company === w.S).payableMinor, must(w, w.S, 'vendor_aging', {}).totalMinor);
  assert.equal(r.companies.find((c) => c.company === w.P).receivableMinor, must(w, w.P, 'list_open_items', {}).baseTotalOpenMinor);
  assert.equal(ok(read(w, 'group_open_items', { withinGroup: true })).items.length, 2);
  assert.deepEqual(ok(read(w, 'group_open_items')), r, 'the same call, the same answer');
  assert.deepEqual(w.companies.map((c, i) => auditRows(w.deps, c).length - audit[i]), [3, 3, 3], 'one audit row per company and call');
  assert.deepEqual(journalCounts(w.deps, w.companies), before);
});

test('US-A46.123: two currencies are two lines, a credit note, a payment on account and a past day count as in the own lists', () => {
  const w = world();
  for (const c of [w.P, w.S]) eurRate(w, c, '0.95');
  invoice(w, w.P, w.inP, 100000);
  invoice(w, w.P, w.inP, 40000, 'EUR');
  bill(w, w.S, w.inS, 90000);
  bill(w, w.S, w.inS, 40000, 'EUR');
  const p = pair(ok(read(w, 'group_open_items')), w.P, w.S);
  assert.deepEqual(p.lines, [line({ claimMinor: 100000, debtMinor: 90000, differenceMinor: 10000 }), line({ currency: 'EUR', claimMinor: 40000, debtMinor: 40000 })]);
  const euro = ok(read(w, 'group_open_items')).items.filter((i) => i.currency === 'EUR');
  assert.deepEqual(euro.map((i) => [i.baseCurrency, i.baseOpenMinor]), [['CHF', 38000], ['CHF', 38000]]);
  // S sends CHF 300.00 without a bill: it lowers what S says it owes, as in the statement of the supplier.
  must(w, w.S, 'record_payment', { direction: 'outgoing', counterpartyKind: 'supplier', bankAccountId: accountId(w.deps, w.S, '1020'), date: w.today, amountMinor: 30000, currency: 'CHF', counterpartyId: w.inS, allocations: [], intent: 'post_payment', idempotencyKey: key('pay') });
  const after = ok(read(w, 'group_open_items'));
  assert.deepEqual(pair(after, w.P, w.S).lines[0], line({ claimMinor: 100000, debtMinor: 60000, differenceMinor: 40000 }));
  const statement = must(w, w.S, 'vendor_statement', { vendorId: w.inS });
  assert.deepEqual(statement.balanceByCurrency, { CHF: 60000, EUR: 40000 });
  assert.equal(Object.keys(statement.items[0]).includes('baseOpenMinor'), false, 'the statement answers as before');
  assert.equal(after.companies.find((c) => c.company === w.S).payableMinor, 60000 + 38000);
  // The day before nothing was open.
  assert.deepEqual(ok(read(w, 'group_open_items', { asOf: '2026-01-31' })).items, []);
  assert.deepEqual(ok(read(w, 'group_open_items', { asOf: '2026-01-31' })).pairs, []);
});

test('US-A46.123: a contact counts for the partner its newest link names; a merged one too; a name alone never', () => {
  const w = world({ linked: false });
  invoice(w, w.P, w.inP, 50000);
  bill(w, w.S, w.inS, 50000);
  assert.deepEqual(ok(read(w, 'group_open_items')).pairs, [], 'the name of the other company is no link');
  link(w, w.P, w.S, w.inP);
  const half = ok(read(w, 'ic_diff_report')).pairs[0];
  assert.deepEqual([half.linked, half.lines[0].status, half.agreed], [{ claimant: true, debtor: false }, 'not_linked', false]);
  link(w, w.S, w.P, w.inS);
  const survivor = contact(w, w.S, 'Muster Holding AG, Zürich');
  must(w, w.S, 'contacts_merge', { sourceId: w.inS, targetId: survivor, idempotencyKey: key('m') });
  assert.equal(ok(read(w, 'ic_diff_report')).agreed, true, 'the bill of the merged contact stays the partner\'s');
  // P's contact moves to H: the invoice follows the newest link, never both.
  link(w, w.P, w.S, null);
  link(w, w.P, w.H, w.inP, `${w.today}T23:59:00.000Z`);
  const moved = ok(read(w, 'group_open_items'));
  assert.equal(pair(moved, w.P, w.S).lines[0].claimMinor, 0);
  assert.equal(pair(moved, w.P, w.H).lines[0].claimMinor, 50000);
  // The link ends: what is open stays the partner's it last named.
  link(w, w.P, w.H, null);
  assert.equal(pair(ok(read(w, 'group_open_items')), w.P, w.H).lines[0].claimMinor, 50000);
});

test('US-A46.123, .124: contacts of two partners merged into one stand for nobody, whatever becomes of the links, and that is no agreement', () => {
  const w = world();
  const inH = contact(w, w.P, 'Beispiel Handel AG');
  link(w, w.P, w.H, inH);
  link(w, w.H, w.P, contact(w, w.H, 'Muster Holding AG'));
  invoice(w, w.P, w.inP, 480000);
  assert.equal(ok(read(w, 'ic_diff_report')).pairs[0].lines[0].status, 'difference');
  must(w, w.P, 'contacts_merge', { sourceId: inH, targetId: w.inP, idempotencyKey: key('m') });
  const unclear = [{ companyWorkspaceId: w.P, contactId: w.inP, contactName: 'Muster Service GmbH', items: 1 }];
  const seen = () => {
    const d = ok(read(w, 'ic_diff_report'));
    return [d.agreed, d.pairs, d.unclear, d.notLinked];
  };
  assert.deepEqual(seen(), [false, [], unclear, []]);
  // S's bill still finds P, and P did link S: nobody is told to set a link that stands.
  bill(w, w.S, w.inS, 480000);
  assert.deepEqual(pair(ok(read(w, 'group_open_items')), w.P, w.S).linked, { claimant: true, debtor: true });
  // One link ends, then the other: whose the invoice was is not written down anywhere, before or after.
  link(w, w.P, w.H, null, `${w.today}T22:00:00.000Z`);
  assert.deepEqual(ok(read(w, 'ic_diff_report')).unclear, unclear);
  link(w, w.P, w.S, null, `${w.today}T23:00:00.000Z`);
  assert.deepEqual(ok(read(w, 'ic_diff_report')).unclear, unclear);
  // Linking what is left of the two contacts to one of them decides nothing about yesterday's invoices either.
  link(w, w.P, w.H, w.inP, `${w.today}T23:30:00.000Z`);
  assert.deepEqual([ok(read(w, 'ic_diff_report')).unclear, ok(read(w, 'ic_diff_report')).agreed], [unclear, false]);
  // Who may see one of the two hears of it; who may see neither reads an item without a partner, and no word why.
  for (const c of [w.P, w.H]) seatPerson(w.deps, c, 'p-anna', 'anna@muster-holding.ch', 'bookkeeper');
  hideFrom(w.deps, w.S, 'p-anna', 'anna@muster-holding.ch');
  seatPerson(w.deps, w.P, 'p-ben', 'ben@muster-holding.ch', 'bookkeeper');
  for (const c of [w.H, w.S]) hideFrom(w.deps, c, 'p-ben', 'ben@muster-holding.ch');
  for (const who of ['p-anna', 'p-ben']) grant(w.deps, w.g, who);
  assert.equal(ok(read(w, 'group_open_items', {}, 'p-anna')).unclear.length, 1);
  assert.deepEqual([ok(read(w, 'group_open_items', {}, 'p-ben')).unclear, ok(read(w, 'group_open_items', {}, 'p-ben')).hidden], [[], 2]);
});

test('US-A46.123: the surviving contact\'s own old partner counts too, when it is linked anew after the merge', () => {
  const w = world();
  const inH = contact(w, w.P, 'Beispiel Handel AG');
  link(w, w.P, w.H, inH);
  link(w, w.H, w.P, contact(w, w.H, 'Muster Holding AG'));
  invoice(w, w.P, inH, 480000);
  bill(w, w.S, w.inS, 480000);
  assert.equal(ok(read(w, 'ic_diff_report')).pairs.length, 2, 'H has not booked it, S holds one it was never sent');
  must(w, w.P, 'contacts_merge', { sourceId: w.inP, targetId: inH, idempotencyKey: key('m') });
  link(w, w.P, w.H, contact(w, w.P, 'Beispiel Handel AG, neu'), `${w.today}T22:00:00.000Z`);
  link(w, w.P, w.S, inH, `${w.today}T23:00:00.000Z`);
  const d = ok(read(w, 'ic_diff_report'));
  assert.deepEqual([d.agreed, d.unclear.map((u) => u.contactId), d.pairs[0].lines[0].claimMinor], [false, [inH], 0]);
});

test('US-A46.124: a company that never linked the one that links it is named, and nothing reads agreed until it does', () => {
  const w = world({ linked: false });
  assert.equal(ok(read(w, 'ic_diff_report')).agreed, true, 'nobody is linked, nothing is claimed');
  link(w, w.P, w.S, w.inP);
  bill(w, w.S, w.inS, 480000);
  const d = ok(read(w, 'ic_diff_report'));
  assert.deepEqual([d.agreed, d.pairs, d.notLinked], [false, [], [{ companyWorkspaceId: w.S, partnerCompanyId: w.P }]]);
  link(w, w.S, w.P, w.inS);
  const after = ok(read(w, 'ic_diff_report'));
  assert.deepEqual([after.notLinked, after.pairs[0].lines[0].differenceMinor, after.pairs[0].lines[0].status], [[], -480000, 'difference']);
  // The link ends: what S books with P from now on would be nobody's, so it is named again.
  link(w, w.S, w.P, null);
  assert.deepEqual([ok(read(w, 'ic_diff_report')).agreed, ok(read(w, 'ic_diff_report')).notLinked], [false, d.notLinked]);
});

test('ERP error, the statement of a supplier: a credit voided, or a payment reversed, before its own date stands as its reversal alone on the days between, as account 2000 has it', () => {
  const w = world();
  bill(w, w.S, w.inS, 100000, 'CHF', '2026-07-01');
  const credit = must(w, w.S, 'create_vendor_credit', { vendorId: w.inS, creditDate: '2026-07-13', vendorReference: 'GS-1', amountMinor: 20000, currency: 'CHF', expenseAccountId: accountId(w.deps, w.S, '6500'), idempotencyKey: key('vc') });
  const creditId = credit.vendorCreditId ?? credit.credit?.id ?? credit.id;
  must(w, w.S, 'post_vendor_credit', { vendorCreditId: creditId, idempotencyKey: key('pc') });
  must(w, w.S, 'void_vendor_credit', { vendorCreditId: creditId, voidDate: '2026-07-11', date: '2026-07-11', reason: 'Falsch', idempotencyKey: key('xc') });
  const on = (asOf) => [must(w, w.S, 'vendor_statement', { vendorId: w.inS, asOf }).balanceByCurrency.CHF, ok(read(w, 'group_open_items', { asOf })).total.payableMinor, must(w, w.S, 'vendor_aging', { asOf }).payablesBalanceMinor];
  assert.deepEqual(['2026-07-10', '2026-07-12', '2026-07-13'].map(on), [[100000, 100000, 100000], [120000, 120000, 120000], [100000, 100000, 100000]]);
  // Money on account reversed on a day before its own date: the same.
  const paid = must(w, w.S, 'record_payment', { direction: 'outgoing', counterpartyKind: 'supplier', bankAccountId: accountId(w.deps, w.S, '1020'), date: '2026-07-09', amountMinor: 30000, currency: 'CHF', counterpartyId: w.inS, allocations: [], intent: 'post_payment', idempotencyKey: key('pay') });
  must(w, w.S, 'reverse_payment', { paymentId: paid.paymentId ?? paid.payment?.id, date: '2026-07-07', reason: 'Falsch', intent: 'reverse_payment', idempotencyKey: key('rp') });
  assert.deepEqual(['2026-07-06', '2026-07-08', '2026-07-09'].map(on), [[100000, 100000, 100000], [130000, 130000, 130000], [100000, 100000, 100000]]);
});

test('US-A46.124: CHF 1240.00 shows with its items; the tolerance judges after translation, and a missing rate never agrees', () => {
  const w = world();
  for (const c of [w.P, w.S]) eurRate(w, c, '0.95');
  invoice(w, w.P, w.inP, 200000);
  bill(w, w.S, w.inS, 76000);
  invoice(w, w.P, w.inP, 10000, 'EUR');
  bill(w, w.S, w.inS, 9000, 'EUR');
  const of = () => Object.fromEntries(ok(read(w, 'ic_diff_report')).pairs[0].lines.map((l) => [l.currency, l]));
  let l = of();
  assert.deepEqual([l.CHF.differenceMinor, l.CHF.differenceGroupMinor, l.CHF.status], [124000, 124000, 'difference']);
  assert.deepEqual([l.EUR.differenceMinor, l.EUR.differenceGroupMinor, l.EUR.status, l.EUR.hint], [1000, null, 'difference', 'missing_fx_rate']);
  assert.equal(ok(read(w, 'ic_diff_report')).pairs[0].items.length, 4);
  // EUR 10.00 are CHF 9.40 at the group rate: a tolerance of CHF 9.50 covers them only after translation.
  groupKey(w.deps, w.g, 'group.ic_tolerance_minor', 950);
  assert.equal(of().EUR.status, 'difference', 'without a rate it stays a difference');
  ok(call(STUDIO(w.deps), 'group_rate_set', { groupId: w.g, baseCurrency: 'EUR', asOf: w.today, rate: '0.94', idempotencyKey: key('gr') }));
  l = of();
  assert.deepEqual([l.EUR.differenceGroupMinor, l.EUR.status, l.EUR.hint], [940, 'agreed', undefined]);
  assert.deepEqual(ok(read(w, 'ic_diff_report')).pairs[0].items.map((i) => i.currency), ['CHF', 'CHF'], 'what agrees is not repeated');
  groupKey(w.deps, w.g, 'group.ic_tolerance_currency', 'document');
  assert.equal(of().EUR.status, 'difference', 'EUR 10.00 against 9.50 in the document\'s currency');
  groupKey(w.deps, w.g, 'group.ic_tolerance_minor', 100000);
  assert.equal(of().CHF.status, 'difference', 'CHF 1240.00 is above the largest tolerance');
  // S claims too much instead: the sign turns, the judgement does not.
  bill(w, w.S, w.inS, 300000);
  assert.deepEqual([of().CHF.differenceMinor, of().CHF.status], [-176000, 'difference']);
});

test('US-A46.123, .124: a company the person cannot read is absent with its pairs, and only counted; no grant reads nothing', () => {
  const w = world();
  invoice(w, w.P, w.inP, 480000);
  bill(w, w.S, w.inS, 480000);
  for (const c of [w.P, w.H]) seatPerson(w.deps, c, 'p-anna', 'anna@muster-holding.ch', 'bookkeeper');
  hideFrom(w.deps, w.S, 'p-anna', 'anna@muster-holding.ch');
  assert.equal(read(w, 'group_open_items', {}, 'p-anna').error, 'permission_denied');
  assert.equal(read(w, 'ic_diff_report', {}, 'agent').error, 'permission_denied');
  grant(w.deps, w.g, 'p-anna');
  const rows = auditRows(w.deps, w.S).length;
  const r = ok(read(w, 'group_open_items', {}, 'p-anna'));
  assert.deepEqual([r.hidden, r.pairs, r.companies.length], [1, [], 2]);
  assert.deepEqual(r.items.map((i) => [i.company, i.partnerCompanyId]), [[w.P, null]]);
  const d = ok(read(w, 'ic_diff_report', {}, 'p-anna'));
  assert.deepEqual([d.hidden, d.pairs], [1, []]);
  for (const answer of [r, d]) assert.equal(JSON.stringify(answer).includes(w.S), false, 'the hidden company is never named');
  assert.equal(auditRows(w.deps, w.S).length, rows, 'and nothing was read there');
});

test('US-A46.1, .123: the depth opens them; a day to come and a wrong flag are refused', () => {
  const w = world();
  assert.deepEqual([read(w, 'group_open_items', { asOf: '2099-01-01' }).field, read(w, 'ic_diff_report', { asOf: 'morgen' }).field, read(w, 'group_open_items', { withinGroup: 'ja' }).field], ['asOf', 'asOf', 'withinGroup']);
  assert.deepEqual([ok(read(w, 'ic_diff_report')).pairs, ok(read(w, 'ic_diff_report')).agreed], [[], true]);
  setDepth(w.deps, w.g, 'view', key('depth'));
  assert.equal(ok(read(w, 'group_open_items')).pairs, null);
  assert.deepEqual([read(w, 'ic_diff_report').field, read(w, 'ic_diff_report').needs], ['group.depth', 'intercompany']);
  setDepth(w.deps, w.g, 'off', key('depth'));
  assert.equal(read(w, 'group_open_items').reason, 'group_depth');
});

test('US-A46.124: no agreement without proof: what a list does not explain of its account is said with its amount', () => {
  const w = world();
  invoice(w, w.P, w.inP, 50000);
  bill(w, w.S, w.inS, 50000);
  const d = ok(read(w, 'ic_diff_report'));
  assert.deepEqual([d.agreed, d.reasons, d.notTied], [true, [], []]);
  // A hand booking on 2000: no item of any supplier, so it could be anybody's.
  const line = (number, side, amount) => ({ account: accountId(w.deps, w.S, number), [side]: amount });
  must(w, w.S, 'post_entry', { date: w.today, description: 'Umbuchung', source: 'manual', lines: [line('6500', 'debit', 700), line('2000', 'credit', 700)], idempotencyKey: key('je') });
  const left = [{ companyWorkspaceId: w.S, side: 'payable', differenceMinor: -700, currency: 'CHF' }];
  const after = ok(read(w, 'ic_diff_report'));
  assert.deepEqual([after.agreed, after.reasons, after.notTied, after.pairs[0].agreed], [false, ['not_tied'], left, true]);
  assert.deepEqual(ok(read(w, 'group_open_items')).notTied, left);
});

test('US-A49.4, US-A46.124: a credit set off against a bill that is dated later stays open until that day, in every list and on account 2000', () => {
  const w = world();
  const credit = must(w, w.S, 'create_vendor_credit', { vendorId: w.inS, creditDate: '2026-07-10', vendorReference: 'GS-2', amountMinor: 20000, currency: 'CHF', expenseAccountId: accountId(w.deps, w.S, '6500'), idempotencyKey: key('vc') });
  const creditId = credit.vendorCreditId ?? credit.credit?.id ?? credit.id;
  must(w, w.S, 'post_vendor_credit', { vendorCreditId: creditId, idempotencyKey: key('pc') });
  const later = bill(w, w.S, w.inS, 50000, 'CHF', '2026-07-15');
  must(w, w.S, 'apply_vendor_credit', { vendorCreditId: creditId, applications: [{ vendorBillId: later, amountMinor: 20000 }], date: '2026-07-12', idempotencyKey: key('ac') });
  const on = (asOf) => {
    const aging = must(w, w.S, 'vendor_aging', { asOf });
    const d = ok(read(w, 'ic_diff_report', { asOf }));
    return [must(w, w.S, 'vendor_statement', { vendorId: w.inS, asOf }).balanceByCurrency.CHF, aging.payablesBalanceMinor, aging.reconciled, d.pairs[0]?.lines[0].debtMinor, d.reasons];
  };
  assert.deepEqual(on('2026-07-13'), [-20000, -20000, true, -20000, ['difference']]);
  assert.deepEqual(on('2026-07-15'), [30000, 30000, true, 30000, ['difference']]);
});
