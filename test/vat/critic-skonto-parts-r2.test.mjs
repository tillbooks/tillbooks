// @ts-nocheck
/**
 * Second non-author money check of V1 as rebuilt from the paper: head 603aac532, the repair of the first check's points
 * (`docs/critics/skonto-parts-r1.md`: M1, L1 to L4) on top of fadc51c11. Report: `docs/critics/skonto-parts-r2.md`.
 *
 * Every test here is `CONFIRMED ...`: it passes and pins what was measured. This check found no wrong figure and no
 * wrong refusal, so it carries no `DEFECT` test; its low points are words (report, L1 to L4) and a test that fails on
 * purpose would only redden the gate of a change that may land. Invented data only: Velowerk Sihl (Saldo, Reparatur
 * 5,3 % on 3400, Handel 2,1 % on 3200), Atelier Lindenhof GmbH (effektiv), Kundin Muster AG, Lieferant Muster GmbH.
 * 1'000.00 on each account at 8,1 % is 2'162.00.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { handleRest } from '../../dist/api/rest.js';
import { velowerk, book, must } from './velowerk-world.mjs';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const TWO = [['3400', 100_000], ['3200', 100_000]];
const DAY = '2026-05-25';
const parts = (w) =>
  w.store.db
    .prepare(
      `SELECT a.number AS n, p.net_minor AS net, p.tax_minor AS tax, p.base_net_minor AS bnet, p.base_tax_minor AS btax, p.line_positions AS pos,
              p.given_reason AS reason, p.journal_line_id AS line, p.allocation_id AS alloc, p.target_id AS target
         FROM payment_skonto_part p JOIN account a ON a.id = p.account_id WHERE p.workspace_id = ? ORDER BY p.rowid`,
    )
    .all(w.workspaceId);
const short = (w) => parts(w).map((p) => `${p.n} ${p.net}/${p.tax}`);
const bal = (w, number) =>
  w.store.db
    .prepare('SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS b FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.workspace_id = ? AND a.number = ?')
    .get(w.workspaceId, number).b;
/** Everything a payment can write, counted: a refusal leaves every figure as it was. */
const written = (w) =>
  JSON.stringify(
    ['payment', 'payment_allocation', 'payment_skonto_part', 'journal_entry', 'audit_log'].map((t) => w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE workspace_id = ?`).get(w.workspaceId).n),
  );
const credit = (w, id, position, quantityMilli) => {
  const c = w.do('create_credit_note', { fromInvoiceId: id, mode: 'partial', lines: [{ position, quantityMilli }], reason: 'Retour' });
  w.do('issue_credit_note', { creditNoteId: c.document.id });
  return c.document.id;
};
const suggest = (w, id, amountMinor, more = {}) => w.call('suggest_payment_matches', { documentIds: [id], amountMinor, rest: 'skonto', counterpartyId: w.customer, date: DAY, ...more });
const dueOf = (w, id, more = {}) => must(suggest(w, id, 1, { rest: 'open', ...more }), 'due').settlement.dueMinor;
const incoming = (w, allocations, more = {}) => ({
  direction: 'incoming',
  date: DAY,
  amountMinor: allocations.reduce((n, a) => n + a.amountMinor, 0),
  bankAccountId: w.acc('1020'),
  counterpartyKind: 'customer',
  counterpartyId: w.customer,
  intent: 'post_payment',
  allocations,
  ...more,
});
const ONLY = ['invalid_input', 'only_for_a_customer_skonto'];

// --- M1 ------------------------------------------------------------------------------------------------------------

test('CONFIRMED M1: the payroll guard\'s golden backup names the new table, empty, beside payment_vat_piece', () => {
  // `test/payroll/inhouse-guard.test.mjs` is 16 of 16 on this head. The golden's diff is the table twice (0 rows) and the
  // two schema fingerprints, nothing of payroll.
  const golden = JSON.parse(readFileSync(join(ROOT, 'test/payroll/goldens/handoff-backup.json'), 'utf8'));
  const empty = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'; // SHA-256 of nothing
  assert.equal(golden.snapshot.payment_skonto_part, `0:${empty}`);
  assert.equal(golden.snapshot.payment_vat_piece, `0:${empty}`);
});

// --- L1 ------------------------------------------------------------------------------------------------------------

test('CONFIRMED L1: skontoAccountId outside a customer\'s Skonto is invalid_input on record and preview, nothing is written, and the same calls without it do what they did', () => {
  // A supplier bill in an effektiv book: 1'081.00, paid 1'070.19 with a Skonto of 10.00 net and 0.81 input tax.
  const e = book().sales();
  const supplier = e.do('create_contact', { partyRole: 'vendor', name: 'Lieferant Muster GmbH' }).contact.id;
  const bill = e.do('record_expense', { vendorId: supplier, billDate: '2026-05-10', dueDate: '2026-06-10', amountMinor: 108_100, amountIsGross: true, expenseAccountId: e.acc('4400'), description: 'Material', taxCode: 'VST-M' }).vendorBillId;
  const outgoing = (more) => ({ direction: 'outgoing', date: DAY, amountMinor: 107_019, bankAccountId: e.acc('1020'), counterpartyKind: 'supplier', counterpartyId: supplier, intent: 'post_payment', allocations: [{ vendorBillId: bill, amountMinor: 107_019, skontoMinor: 1_000, ...more }] });
  const named = { skontoAccountId: e.acc('3400'), skontoReason: 'gewährt' };
  let before = written(e);
  const refused = e.try('record_payment', outgoing(named));
  assert.deepEqual([refused.ok, refused.error, refused.reason, refused.field], [false, ...ONLY, 'allocations[0].skontoAccountId']);
  const previewed = e.call('preview_payment', outgoing(named));
  assert.deepEqual([previewed.ok, previewed.error, previewed.reason], [false, ...ONLY]);
  // The REST door answers the same, as a refusal.
  const rest = handleRest('record_payment', { workspaceId: e.workspaceId, idempotencyKey: 'r2-rest-bill', ...outgoing(named) }, e.deps());
  assert.deepEqual([rest.status, rest.body.error, rest.body.reason], [422, ...ONLY]);
  assert.equal(written(e), before, 'three refusals wrote nothing');
  // Without the field the bill's Skonto books as it always did: 10.00 off 4400 and 0.81 off the input tax.
  const paid = must(e.try('record_payment', outgoing({})), 'purchase Skonto');
  assert.deepEqual(e.journal(paid.entryId).filter((l) => /^(4400|1170) /.test(l)), ['4400 -1000 VST-M', '1170 -81']);
  assert.deepEqual(short(e), [], 'a purchase Skonto stores no part of a customer\'s Skonto');

  // Velowerk: a credit note, a booked Mahngebühr, money going out on an invoice, and the verb that posts nothing.
  const w = velowerk();
  must(w.try('set_creditor_profile', { creditorName: 'Velowerk Sihl', address: { street: 'Sihlquai', buildingNo: '1', zip: '8005', town: 'Zürich', country: 'CH' }, qrIban: 'CH4431999123000889012' }), 'profile');
  const id = w.invoice(TWO);
  const late = w.invoice([['3400', 10_000]], '2026-03-01', { dueDate: '2026-03-10' });
  must(w.try('set_dunning_config', { levels: [{ level: 1, daysOverdue: 10, feeMinor: 2_000, bookFee: true, feeIncomeAccountId: w.acc('3400') }, { level: 2, daysOverdue: 20, feeMinor: 0 }, { level: 3, daysOverdue: 30, feeMinor: 0 }] }), 'dunning config');
  const run = must(w.try('propose_dunning_run', {}), 'propose');
  const fee = must(w.try('issue_dunning_run', { runId: run.runId, confirmed: true }), 'issue').items.find((i) => i.documentId === late && i.feeBooked);
  assert.ok(fee, 'a booked Mahngebühr');
  const note = credit(w, id, 2, 100);
  const parked = must(w.try('record_payment', incoming(w, [], { amountMinor: 5_000 })), 'parked');
  const acc = { skontoAccountId: w.acc('3400'), skontoReason: 'gehört zur Reparatur' };
  before = written(w);
  const cases = {
    'a credit note, incoming': incoming(w, [{ documentId: note, amountMinor: 100, skontoMinor: 10, ...acc }]),
    'a credit note, outgoing': incoming(w, [{ documentId: note, amountMinor: 100, skontoMinor: 10, ...acc }], { direction: 'outgoing' }),
    'a Mahngebühr': incoming(w, [{ dunningItemId: fee.id, amountMinor: 1_900, skontoMinor: 100, ...acc }], { date: '2026-06-20' }),
    'an invoice, money going out': incoming(w, [{ documentId: id, amountMinor: 100, skontoMinor: 10, ...acc }], { direction: 'outgoing' }),
  };
  for (const [name, input] of Object.entries(cases)) {
    for (const verb of ['record_payment', 'preview_payment']) {
      const r = verb === 'record_payment' ? w.try(verb, input) : w.call(verb, input);
      assert.deepEqual([r.ok, r.error, r.reason, r.field], [false, ...ONLY, 'allocations[0].skontoAccountId'], `${name}, ${verb}`);
    }
  }
  // `allocate_payment` posts nothing and takes neither a Skonto nor an account for one.
  const withSkonto = w.try('allocate_payment', { paymentId: parked.paymentId, intent: 'allocate_payment', allocations: [{ documentId: id, amountMinor: 100, skontoMinor: 10, ...acc }] });
  assert.deepEqual([withSkonto.ok, withSkonto.error, withSkonto.reason], [false, 'unsupported', 'skonto_and_write_off_belong_to_record_payment']);
  const accountOnly = w.try('allocate_payment', { paymentId: parked.paymentId, intent: 'allocate_payment', allocations: [{ documentId: id, amountMinor: 100, ...acc }] });
  assert.deepEqual([accountOnly.ok, accountOnly.error, accountOnly.reason], [false, 'invalid_input', 'override_needs_a_skonto']);
  assert.equal(written(w), before, 'ten refusals wrote nothing');

  // What was refused for its own reason before is still refused for that reason where the field is absent.
  const out = w.try('record_payment', incoming(w, [{ documentId: id, amountMinor: 100, skontoMinor: 10 }], { direction: 'outgoing' }));
  assert.deepEqual([out.error, out.reason], ['unsupported', 'skonto_only_on_incoming_invoice_payments']);
  // The legitimate call: a customer's invoice, money coming in, a Skonto and the field. And the fee is paid as ever.
  must(w.try('record_payment', incoming(w, [{ documentId: id, amountMinor: 10_000, skontoMinor: 1_000, ...acc }])), 'named');
  assert.deepEqual(parts(w).map((p) => [p.n, p.net, p.tax, p.reason]), [['3400', 1_000, 81, 'gehört zur Reparatur']]);
  must(w.try('record_payment', incoming(w, [{ dunningItemId: fee.id, amountMinor: 2_000 }], { date: '2026-06-20' })), 'fee');
  // A preview on the invoice honours the field and writes nothing.
  before = written(w);
  const preview = w.call('preview_payment', incoming(w, [{ documentId: id, amountMinor: 10_000, skontoMinor: 1_000, skontoAccountId: w.acc('3200'), skontoReason: 'Vorschau' }]));
  assert.deepEqual(preview.legs.filter((l) => l.accountNumber === '3200').map((l) => l.debitMinor), [1_000]);
  assert.equal(written(w), before);
});

test('CONFIRMED (REST): record_payment through handleRest books the call\'s own account and a split Skonto with their rows', () => {
  const w = velowerk();
  const id = w.invoice(TWO);
  const post = (key, allocation) => handleRest('record_payment', { workspaceId: w.workspaceId, idempotencyKey: key, ...incoming(w, [allocation]) }, w.deps());
  // Split by TILL: 10.00 net over 1'000 : 1'000. Twice 5.00 would carry 0.41 + 0.41 = 0.82; one rounding is 0.81, so one
  // Rappen of net moves: 4.99 (0.40) and 5.01 (0.41).
  const split = post('r2-rest-split', { documentId: id, amountMinor: 10_000, skontoMinor: 1_000 });
  assert.deepEqual([split.status, split.body.ok], [200, true]);
  const named = post('r2-rest-named', { documentId: id, amountMinor: 10_000, skontoMinor: 1_000, skontoAccountId: w.acc('3200'), skontoReason: 'über REST' });
  assert.deepEqual([named.status, named.body.ok], [200, true]);
  assert.deepEqual(parts(w).map((p) => [p.n, p.net, p.tax, p.reason]), [['3400', 499, 40, null], ['3200', 501, 41, null], ['3200', 1_000, 81, 'über REST']]);
  // The same key again over REST: the same payment, no further row.
  const again = post('r2-rest-named', { documentId: id, amountMinor: 10_000, skontoMinor: 1_000, skontoAccountId: w.acc('3200'), skontoReason: 'über REST' });
  assert.equal(again.body.paymentId, named.body.paymentId);
  assert.equal(parts(w).length, 3);
});

// --- L2 ------------------------------------------------------------------------------------------------------------

test('CONFIRMED L2: the story as corrected is what happens. The bound holds the move; a Skonto above what credit notes left is refused since N40', () => {
  // 0.05 net left on Handel (the paper's G7): whatever the Skonto, Handel carries at most those 0.05.
  const w = velowerk();
  const id = w.invoice([['3400', 100_000], ['3200', 99_995], ['3200', 5]]);
  credit(w, id, 2, 1000);
  assert.deepEqual(w.acts(), [['Reparatur', 108_100], ['Handel', 5]]);
  for (const skonto of [3_000, 50_000, 99_000, 99_900, 100_000]) {
    const p = w.call('preview_payment', incoming(w, [{ documentId: id, amountMinor: 100, skontoMinor: skonto }]));
    assert.equal(p.ok, true);
    const handel = p.legs.filter((l) => l.accountNumber === '3200').reduce((n, l) => n + l.debitMinor, 0);
    assert.ok(handel <= 5, `Skonto ${skonto}: 3200 takes ${handel}`);
    assert.equal(p.legs.filter((l) => /^3/.test(l.accountNumber)).reduce((n, l) => n + l.debitMinor, 0), skonto);
  }
  // 999.00 net: 998.96 (80.92) on 3400 and 0.04 (0.00) on 3200. Reparatur 1'081.00 - 1'079.88 = 1.12, Handel 0.05 - 0.04.
  must(w.payIn(id, 100, { skontoMinor: 99_900 }), 'nearly all');
  assert.deepEqual(short(w), ['3400 99896/8092', '3200 4/0']);
  assert.deepEqual(w.acts(), [['Reparatur', 112], ['Handel', 1]]);

  // The older door, open when this check measured it, closed by N40 (US-A14.32) on 26.12.2026. Credit notes leave 10.00 net on each line, 21.62 still due. A payment of 1.00 with a Skonto of 30.00
  // net was taken: 15.00 and 15.00 (each 1.22 of tax, 16.22), both activities at 10.81 - 16.22 = -5.41. The merge base
  // 2eb534c3c took the same call (there `3800 3000 UST81`, `2200 243`, 1100 credited by 33.43): measured, not new here.
  const o = velowerk();
  const io = o.invoice(TWO);
  credit(o, io, 1, 990);
  credit(o, io, 2, 990);
  assert.equal(dueOf(o, io), 2_162);
  // The proposal never offers it: it knows what is still due.
  assert.ok((must(suggest(o, io, 100), 'suggest').settlement.allocations[0].skontoMinor ?? 0) <= 2_000, 'a proposed Skonto with its tax fits into the 21.62');
  const above = o.payIn(io, 100, { skontoMinor: 3_000 });
  assert.deepEqual([above.error, above.openMinor, short(o)], ['skonto_exceeds_open', 2_162, []]);
  assert.deepEqual(o.acts(), [['Reparatur', 1_081], ['Handel', 1_081]]);
  // Above the invoice itself the door is shut, as before.
  assert.equal(velowerkRefusal(), 'skonto_exceeds_open');
});

function velowerkRefusal() {
  const w = velowerk();
  const id = w.invoice(TWO);
  return w.payIn(id, 100, { skontoMinor: 250_000 }).error;
}

// --- L3 ------------------------------------------------------------------------------------------------------------

test('CONFIRMED L3 (read, not run): the pay line sends its form\'s day, always a string where it asks, and the question\'s key holds it', () => {
  // The Studio's packages are not installed in this container, so its own tests did not run in this check.
  const source = readFileSync(join(ROOT, 'app/src/surfaces/OpenItems/PayLine.tsx'), 'utf8');
  const effect = source.slice(source.indexOf('const asked = JSON.stringify('), source.indexOf('}, [client, asked, ready, reads, frozen]);'));
  assert.ok(effect.length > 0, 'the effect that asks is keyed by `asked`');
  assert.match(source, /const ready = [^;]*date !== null/, '`ready` needs a day');
  assert.match(effect, /^const asked = JSON\.stringify\(\[[^\]]*\bdate\b/, 'the key holds the day');
  assert.match(effect, /if \(!ready \|\| !reads \|\| frozen\) return;/, 'nothing is asked before `ready`');
  const call = effect.slice(effect.indexOf("client.call('suggest_payment_matches', {"));
  assert.match(call.slice(0, call.indexOf('});')), /\bdate: date as string,/);
});

// --- L4 ------------------------------------------------------------------------------------------------------------

test('CONFIRMED L4: the proposal\'s date left out or null is today; anything else that is no day is invalid_input', () => {
  const w = velowerk({ at: '2026-05-25T09:00:00.000Z' });
  const id = w.invoice(TWO);
  const ask = (more) => w.call('suggest_payment_matches', { documentIds: [id], amountMinor: 216_200 - 3_243, rest: 'skonto', counterpartyId: w.customer, ...more });
  const today = JSON.stringify(must(ask({ date: DAY }), 'today').settlement);
  // 32.43 deducted: 30.00 net and 2.43.
  assert.deepEqual(JSON.parse(today).allocations.map((a) => [a.amountMinor, a.skontoMinor]), [[212_957, 3_000]]);
  assert.equal(JSON.stringify(must(ask({}), 'left out').settlement), today);
  assert.equal(JSON.stringify(must(ask({ date: null }), 'null').settlement), today);
  assert.equal(handleRest('suggest_payment_matches', { workspaceId: w.workspaceId, documentIds: [id], amountMinor: 212_957, rest: 'skonto', counterpartyId: w.customer, date: null }, w.deps()).body.ok, true);
  for (const date of ['banana', '', '2026-5-25', '2026-02-29', '25.05.2026', 0, 20260525, false, {}, []]) {
    const r = ask({ date });
    assert.deepEqual([r.ok, r.error, r.field], [false, 'invalid_input', 'date'], `date ${JSON.stringify(date)}`);
  }
});

test('CONFIRMED L4 (the story\'s «To know»): under the highest rate TILL books on 3800 by itself, refuses 3800 when named, and takes a named account of a Tätigkeit', () => {
  const w = velowerk();
  const id = w.invoice(TWO);
  w.do('vat_saldo_declaration_basis', { taxPeriod: '2026', basis: 'highest_rate' });
  const refused = w.payIn(id, 10_000, { skontoMinor: 1_000, skontoAccountId: w.acc('3800'), skontoReason: 'wie TILL selbst' });
  assert.deepEqual([refused.error, refused.field, refused.reason], ['invalid_input', 'allocations[0].skontoAccountId', 'account_not_in_activity']);
  const outside = w.payIn(id, 10_000, { skontoMinor: 1_000, skontoAccountId: w.acc('1020'), skontoReason: 'kein Ertrag' });
  assert.deepEqual([outside.error, outside.reason], ['invalid_input', 'write_off_account_not_class_3']);
  must(w.payIn(id, 10_000, { skontoMinor: 1_000 }), 'by itself');
  must(w.payIn(id, 10_000, { skontoMinor: 1_000, skontoAccountId: w.acc('3400'), skontoReason: 'Reparatur' }), 'named');
  assert.deepEqual(short(w), ['3800 1000/81', '3400 1000/81']);
});

test('CONFIRMED L4 (an older bullet, measured): one account and two accounts are offered a Skonto on the same deducted amounts to 3.00, bar 0.07 and 0.08', () => {
  // One account: 0.07 net carries 0.01, so 0.08 is offered and 0.07 is not. Two accounts: 0.04 and 0.03 carry no tax and
  // no move of net gives the one Rappen, so 0.07 is offered and 0.08 is not. The story says «bar one amount under 0.20»;
  // it is one amount in each direction (report, L3).
  const one = velowerk();
  const i1 = one.invoice([['3400', 200_000]]);
  const two = velowerk();
  const i2 = two.invoice(TWO);
  const offered = (w, id, gross) => must(suggest(w, id, 216_200 - gross), 'suggest').settlement.restOptions.includes('skonto');
  const differ = [];
  for (let gross = 1; gross <= 300; gross += 1) {
    const [a, b] = [offered(one, i1, gross), offered(two, i2, gross)];
    if (a !== b) differ.push([gross, a, b]);
  }
  assert.deepEqual(differ, [[7, false, true], [8, true, false]]);
});

// --- A small sweep of my own ---------------------------------------------------------------------------------------------

test('CONFIRMED sweep: what the proposal offers is what books; the parts are the journal, sum to the Skonto and lower each activity by exactly themselves; a replay writes nothing; a reversal gives all back', () => {
  const activityOf = { 3400: 'Reparatur', 3200: 'Handel', 3600: 'Handel' };
  const shapes = {
    'two accounts': { extra: {}, lines: TWO, left: { 3400: 100_000, 3200: 100_000 } },
    'uneven': { extra: {}, lines: [['3400', 73_335], ['3200', 12_345]], left: { 3400: 73_335, 3200: 12_345 } },
    'three accounts': { extra: { handel: ['3600'] }, lines: [['3400', 100_000], ['3200', 50_000], ['3600', 77_700]], left: { 3400: 100_000, 3200: 50_000, 3600: 77_700 } },
    'three quarters of Handel credited': { extra: {}, lines: TWO, after: (w, id) => credit(w, id, 2, 750), left: { 3400: 100_000, 3200: 25_000 } },
  };
  let booked = 0;
  for (const [name, shape] of Object.entries(shapes)) {
    for (const deducted of [1, 13, 41, 541, 1_081, 3_243, 10_810]) {
      const at = `${name}, ${deducted} deducted`;
      const w = velowerk({}, shape.extra);
      const id = w.invoice(shape.lines);
      shape.after?.(w, id);
      const before = Object.fromEntries(w.acts());
      const due = dueOf(w, id);
      const s = must(suggest(w, id, due - deducted), 'suggest').settlement;
      assert.equal(s.restOptions.includes('skonto'), true, at);
      const input = incoming(w, [{ documentId: id, amountMinor: s.allocations[0].amountMinor, skontoMinor: s.allocations[0].skontoMinor }]);
      const paid = must(w.call('record_payment', { idempotencyKey: 'r2-sweep', ...input }), at);
      booked += 1;
      assert.equal(paid.documents[0].status, 'settled', at);
      assert.equal(bal(w, '1100'), 0, at);
      const rows = parts(w);
      const stored = w.store.db.prepare('SELECT skonto_minor AS s, skonto_vat_minor AS v FROM payment_allocation WHERE workspace_id = ?').get(w.workspaceId);
      const net = rows.reduce((n, p) => n + p.net, 0);
      const tax = rows.reduce((n, p) => n + p.tax, 0);
      assert.deepEqual([net, tax, net + tax], [stored.s, stored.v, deducted], at);
      const weight = Object.values(shape.left).reduce((n, x) => n + x, 0);
      const expected = { ...before };
      for (const p of rows) {
        // Each part alone at 8,1 %, within the move (0.50) of its share by what is left, never above what is left.
        assert.equal(p.tax, Math.round(p.net * 0.081), `${at}: tax of ${p.n}`);
        assert.ok(p.net > 0 && p.net <= shape.left[p.n], `${at}: ${p.n} ${p.net}`);
        assert.ok(Math.abs(p.net - (net * shape.left[p.n]) / weight) <= 51, `${at}: ${p.n} ${p.net} against its share`);
        const line = w.store.db.prepare('SELECT a.number AS n, l.debit_minor AS d, l.tax_code AS t FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.id = ?').get(p.line);
        assert.deepEqual([line.n, line.d, line.t], [p.n, p.net, 'UST81'], at);
        expected[activityOf[p.n]] -= p.net + p.tax;
      }
      assert.deepEqual(Object.fromEntries(w.acts()), expected, `${at}: the return`);
      // The same key again.
      const count = written(w);
      assert.equal(must(w.call('record_payment', { idempotencyKey: 'r2-sweep', ...input }), 'replay').paymentId, paid.paymentId);
      assert.equal(written(w), count, `${at}: the replay wrote`);
      if (deducted % 3 !== 1) continue;
      // Reversed: the rows stand, the activities and the proposal are what they were.
      const asBooked = JSON.stringify(rows);
      must(w.try('reverse_payment', { paymentId: paid.paymentId, intent: 'reverse_payment', date: '2026-05-26' }), 'reverse');
      assert.equal(JSON.stringify(parts(w)), asBooked, at);
      assert.deepEqual(Object.fromEntries(w.acts()), before, `${at}: reversed`);
      assert.deepEqual(must(suggest(w, id, due - deducted), 'suggest').settlement.allocations, s.allocations, at);
    }
  }
  assert.equal(booked, 28);
});

test('CONFIRMED sweep in EUR: two part payments with Skonto at another rate than the invoice\'s, a reversal or an election between, then the rest: 1100 ends at 0.00', () => {
  for (const [invoiced, paidAt] of [['0.9377', '0.9512'], ['1.0421', '0.9688']]) {
    for (const skonto of [7, 13, 533, 2_666]) {
      for (const extra of [{}, { handel: ['3600'] }]) {
        const at = `${invoiced} then ${paidAt}, Skonto ${skonto}, ${extra.handel ? 'three' : 'two'} accounts`;
        const w = velowerk({}, extra);
        const rate = (r, asOf) => w.do('record_exchange_rate', { baseCurrency: 'EUR', rate: r, asOf, source: 'manual', method: 'daily', provenance: 'invented' });
        rate(invoiced, '2026-06-18');
        const id = w.invoice(extra.handel ? [['3400', 100_000], ['3200', 50_000], ['3600', 77_700]] : TWO, '2026-05-17', { currency: 'EUR' });
        rate(paidAt, '2026-06-20');
        const pay = (amountMinor, more = {}) => w.try('record_payment', incoming(w, [{ documentId: id, amountMinor, ...more }], { date: '2026-06-20', currency: 'EUR' }));
        must(pay(40_000, { skontoMinor: skonto }), 'first');
        const second = must(pay(30_000, { skontoMinor: skonto + 1 }), 'second');
        for (const allocation of new Set(parts(w).map((p) => p.alloc))) {
          const rows = parts(w).filter((p) => p.alloc === allocation);
          const a = w.store.db.prepare('SELECT skonto_minor AS s, skonto_vat_minor AS v, journal_entry_id AS e FROM payment_allocation WHERE id = ?').get(allocation);
          assert.deepEqual([rows.reduce((n, p) => n + p.net, 0), rows.reduce((n, p) => n + p.tax, 0)], [a.s, a.v], at);
          const vat = w.store.db.prepare("SELECT COALESCE(SUM(l.base_debit_minor), 0) AS t FROM journal_line l JOIN account c ON c.id = l.account_id WHERE l.entry_id = ? AND c.number = '2200'").get(a.e).t;
          assert.equal(rows.reduce((n, p) => n + p.btax, 0), vat, `${at}: the rows' tax in CHF is the entry's 2200`);
        }
        if (skonto === 13) must(w.try('reverse_payment', { paymentId: second.paymentId, intent: 'reverse_payment', date: '2026-06-20' }), 'reverse');
        if (skonto === 533) w.do('vat_saldo_declaration_basis', { taxPeriod: '2026', basis: 'highest_rate' });
        assert.equal(must(w.call('list_open_items', {}), 'open items').reconciled, true, at);
        const rest = must(pay(dueOf(w, id, { date: '2026-06-20', currency: 'EUR' })), 'rest');
        assert.equal(rest.documents[0].status, 'settled', at);
        assert.equal(bal(w, '1100'), 0, `${at}: 1100 in CHF`);
      }
    }
  }
});

test('CONFIRMED: one payment over three invoices, each with a Skonto: every part lies on its own allocation and line, the reason on its own part, one audit line', () => {
  const w = velowerk({}, { handel: ['3600'] });
  const a = w.invoice(TWO);
  const b = w.invoice([['3600', 77_700], ['3400', 100_000], ['3200', 50_000]]);
  const c = w.invoice([['3400', 200_000]]);
  // a: 30.00 net, one rounding 2.43; twice 15.00 would be 2.44, so 14.99 (1.21) and 15.01 (1.22).
  // b: 2'277.00 net is 2'461.44. Skonto 22.77: shares 7.77 / 10.00 / 5.00 carry 0.63 + 0.81 + 0.41 = 1.85, one rounding
  //    is 1.84: one Rappen of net moves from 3200 to 3600: 7.78 (0.63), 10.00 (0.81), 4.99 (0.40).
  // c: 10.00 net named on 3400 with a reason.
  const paid = must(
    w.try('record_payment', incoming(w, [
      { documentId: a, amountMinor: 216_200 - 3_243, skontoMinor: 3_000 },
      { documentId: b, amountMinor: 246_144 - 2_277 - 184, skontoMinor: 2_277 },
      { documentId: c, amountMinor: 216_200 - 1_081, skontoMinor: 1_000, skontoAccountId: w.acc('3400'), skontoReason: 'Reparatur, ausdrücklich' },
    ])),
    'three invoices',
  );
  assert.deepEqual(paid.documents.map((d) => d.status), ['settled', 'settled', 'settled']);
  assert.equal(bal(w, '1100'), 0);
  assert.deepEqual(
    parts(w).map((p) => [p.target, p.n, p.net, p.tax, p.pos, p.reason]),
    [
      [a, '3400', 1_499, 121, '[1]', null],
      [a, '3200', 1_501, 122, '[2]', null],
      [b, '3600', 778, 63, '[1]', null],
      [b, '3400', 1_000, 81, '[2]', null],
      [b, '3200', 499, 40, '[3]', null],
      [c, '3400', 1_000, 81, '[]', 'Reparatur, ausdrücklich'],
    ],
  );
  for (const p of parts(w)) {
    const line = w.store.db.prepare('SELECT a.number AS n, l.debit_minor AS d FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.id = ?').get(p.line);
    assert.deepEqual([line.n, line.d], [p.n, p.net]);
    assert.equal(w.store.db.prepare('SELECT target_id AS t FROM payment_allocation WHERE id = ?').get(p.alloc).t, p.target);
  }
  assert.equal(w.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND action = 'skonto_account_override'").get(w.workspaceId).n, 1);
  // Reparatur 4'324.00 less 16.20 + 10.81 + 10.81; Handel 2'461.44 less 16.23 + 8.41 + 5.39.
  assert.deepEqual(w.acts(), [['Reparatur', 428_618], ['Handel', 243_141]]);
});

test('CONFIRMED: a Skonto and a write-off in one allocation after a credit note both follow what is left (1\'000 : 500)', () => {
  const w = velowerk();
  const id = w.invoice(TWO);
  credit(w, id, 2, 500);
  const due = dueOf(w, id);
  assert.equal(due, 162_150);
  // Skonto 30.00 net: 20.00 (1.62) and 10.00 (0.81). Write-off 0.50 gross: 0.33 and 0.17, net 0.31 and 0.16, tax 0.03.
  const paid = must(w.payIn(id, due - 3_243 - 50, { skontoMinor: 3_000, writeOffMinor: 50 }), 'both');
  assert.equal(paid.documents[0].status, 'settled');
  assert.deepEqual(short(w), ['3400 2000/162', '3200 1000/81']);
  assert.deepEqual(w.journal(paid.entryId), ['1020 158857', '1100 -162150', '3400 2000 UST81', '3200 1000 UST81', '2200 162', '2200 81', '3400 31 UST81', '3200 16 UST81', '2200 3']);
  assert.equal(bal(w, '1100'), 0);
});

test('CONFIRMED: in an effektiv book the call\'s own account changes the account and nothing on the return', () => {
  const figures = [];
  for (const named of [false, true]) {
    const w = book().sales();
    const id = w.invoice(TWO);
    const paid = must(w.payIn(id, 216_200 - 3_243, { skontoMinor: 3_000, ...(named ? { skontoAccountId: w.acc('3400'), skontoReason: 'auf Reparatur' } : {}) }), 'effektiv');
    assert.deepEqual(short(w), [named ? '3400 3000/243' : '3800 3000/243']);
    figures.push(JSON.stringify([w.ziffern(), paid.documents[0].status, bal(w, '1100')]));
  }
  // 2'000.00 less 30.00 at 8,1 %: 1'970.00 and 159.57.
  assert.equal(figures[0], figures[1]);
  assert.deepEqual(JSON.parse(figures[0])[0]['303'], [197_000, 15_957]);
});

// --- Every road that books a customer's Skonto -------------------------------------------------------------------------

test('CONFIRMED: one writer. Every road that posts a payment goes through recordPayment, which writes the parts; the bank roads carry no Skonto; an allocation with a Skonto is never released', () => {
  const read = (path) => readFileSync(join(ROOT, path), 'utf8');
  const payment = read('src/core/payments/payment.ts');
  // The parts are written in the same transaction as the allocation row, once, in recordPayment.
  assert.equal(payment.split('writeSkontoParts(ctx, {').length - 1, 1);
  assert.match(payment, /const allocationId = writeAllocationRow\(ctx, paymentId, row, entryId\);\s+writeCorrectionPieces\([^\n]+\n\s+writeSkontoParts\(ctx, \{ paymentId, allocationId, row/);
  // The other writer of allocation rows (`allocate_payment`) refuses a Skonto before it plans.
  assert.match(payment, /reason: 'skonto_and_write_off_belong_to_record_payment'/);
  // The callers that build allocations themselves (bank inbox, QR and camt matching, a sale paid at once, expense claims
  // and advances) never name a Skonto: a road that starts to must come past this line and prove its rows.
  for (const path of ['src/core/banking/bankBooking.ts', 'src/core/banking/qrMatch.ts', 'src/core/banking/camtReconcile.ts', 'src/core/settlement/saleInvoice.ts', 'src/core/hr/claims.ts', 'src/core/hr/advances.ts']) {
    assert.equal(/skontoMinor|skonto_minor/.test(read(path)), false, `${path} names a Skonto`);
  }
  // Measured: taking the payment off the invoice is refused where the allocation carries a Skonto.
  const w = velowerk();
  const id = w.invoice(TWO);
  must(w.payIn(id, 10_000, { skontoMinor: 1_000 }), 'payment');
  const allocation = parts(w)[0].alloc;
  const released = w.try('release_payment_allocation', { allocationId: allocation, intent: 'release_allocation', reason: 'falsche Rechnung' });
  assert.deepEqual([released.ok, released.error, released.why], [false, 'release_not_possible', 'skonto']);
});
