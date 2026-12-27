/**
 * D354 (A55, US-A55.9, buy-bonus): how far we are towards the yearly bonus, and the claim of the step reached. The figure
 * shown is the figure claimed. SYNTHETIC BY CONSTRUCTION (muster.example).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { bonusOn } from '../../dist/core/procurement/supplierBonus.js';
import { handleRest } from '../../dist/api/rest.js';
import { mintWorkspace } from '../api/support.mjs';
import { world } from '../purchase/purchase-world.mjs';

const YEAR = (s) => Number(String(s.deps.clock.now()).slice(0, 4));

function bonusWorld(key, o = {}) {
  const s = world(key, { factor: 1, price: 10_000, ...o });
  const expense = s.one("SELECT id FROM account WHERE workspace_id = ? AND number = '4200'", s.workspaceId).id;
  const bill = (amountMinor, more = {}) => {
    const { vendorBillId } = s.must('create_vendor_bill', { vendorId: s.vendor, billDate: `${YEAR(s)}-03-10`, amountMinor, amountIsGross: false, taxCode: 'VST-M', expenseAccountId: expense, ...more });
    s.must('post_vendor_bill', { vendorBillId });
    return vendorBillId;
  };
  const agree = (more = {}) => s.must('supplier_bonus_agreement_set', { supplierContactId: s.vendor, year: YEAR(s), rateBp: 200, ...more }).agreement;
  const progress = (more = {}) => s.read('supplier_bonus_progress', { supplierContactId: s.vendor, ...more }).progress[0];
  const claim = (agreementId) => s.must('supplier_return_create', { kind: 'bonus', agreementId, returnDate: String(s.deps.clock.now()).slice(0, 10) }).supplierReturn;
  return { ...s, bill, agree, progress, claim };
}
const STEPS = [{ fromRappen: 1_000_000, rateBp: 300 }, { fromRappen: 2_000_000, rateBp: 500 }];

test('no steps: one rate from its volume on, as before; the progress says what is missing', () => {
  const s = bonusWorld('one');
  const a = s.agree({ thresholdRappen: 500_000 });
  assert.deepEqual([a.steps, a.stepBasis], [[], 'whole']);
  s.bill(400_000);
  let p = s.progress();
  assert.deepEqual([p.billedRappen, p.reached, p.next.missingRappen, p.bonusNetRappen], [400_000, null, 100_000, 0]);
  assert.equal(s.run('supplier_return_create', { kind: 'bonus', agreementId: a.id, returnDate: `${YEAR(s)}-06-30`, idempotencyKey: 'low' }).error, 'bonus_threshold_not_met');
  s.bill(100_000);
  p = s.progress();
  assert.deepEqual([p.reached.rateBp, p.next, p.bonusNetRappen], [200, null, 10_000]);
  assert.equal(s.claim(a.id).expectedNetMinor, 10_000);
  assert.equal(typeof s.progress().returnId, 'string', 'the request is named');
});

test('whole: the step reached counts for the whole volume, exactly at its first Rappen', () => {
  const s = bonusWorld('wh');
  const a = s.agree({ steps: STEPS });
  s.bill(999_999);
  assert.deepEqual([s.progress().reached.rateBp, s.progress().next.missingRappen], [200, 1]);
  s.bill(1);
  const p = s.progress();
  assert.deepEqual([p.reached, p.next.fromRappen, p.next.missingRappen, p.bonusNetRappen], [STEPS[0], 2_000_000, 1_000_000, 30_000]);
  assert.equal(s.claim(a.id).expectedNetMinor, 30_000);
});

test('above: every rate on its own part, split over the VAT codes by volume', () => {
  const s = bonusWorld('ab');
  const a = s.agree({ thresholdRappen: 100_000, steps: STEPS, stepBasis: 'above' });
  s.bill(2_000_000);
  s.bill(500_000, { taxCode: 'VST-M26' });
  // 900'000 at 2 % + 1'000'000 at 3 % + 500'000 at 5 % = 18'000 + 30'000 + 25'000
  assert.equal(s.progress().bonusNetRappen, 73_000);
  const r = s.read('supplier_return_get', { returnId: s.claim(a.id).id });
  assert.deepEqual(r.lines.map((l) => [l.taxCode, l.expectedNetMinor]).sort(), [['VST-M', 58_400], ['VST-M26', 14_600]]);
});

test('the split never loses more than its rounding, and no volume earns nothing', () => {
  const terms = { rate_bp: 125, threshold_rappen: 0, steps_json: JSON.stringify(STEPS), step_basis: 'above' };
  for (const volume of [1, 999_999, 1_000_001, 2_345_679, 999_999_999_999]) {
    const third = Math.floor(volume / 3);
    const parts = [third, third, volume - 2 * third].map((v) => bonusOn(terms, volume, v));
    assert.ok(Math.abs(parts.reduce((x, y) => x + y, 0) - bonusOn(terms, volume, volume)) <= 1.5, String(volume));
  }
  assert.equal(bonusOn(terms, 0, 0), 0);
  assert.equal(bonusOn({ rate_bp: 10_000, threshold_rappen: 0 }, 900_000_000_000, 900_000_000_000), 900_000_000_000, 'beyond 2^53 in between');
});

test('ordered and not billed: open orders of this year, no draft, no agreement, no cancelled one', () => {
  const s = bonusWorld('or');
  s.agree({ steps: STEPS });
  s.bill(700_000);
  s.draft({ qty: 9 });
  s.order({ qty: 20 });
  s.agreement({ qty: 500 });
  const gone = s.order({ qty: 7 });
  s.must('po_cancel', { poId: gone });
  s.order({ qty: 11 }, { expectedOn: `${YEAR(s) + 1}-02-01` });
  let p = s.progress();
  assert.deepEqual([p.orderedRappen, p.next.missingRappen, p.next.missingWithOrdersRappen], [200_000, 300_000, 100_000]);
  const part = s.order({ qty: 10 });
  s.receive(part, 4);
  s.must('po_close_short', { poId: part });
  p = s.progress();
  assert.equal(p.orderedRappen, 240_000, 'a closed order still owes the bill for the four that came');
  assert.equal(p.bonusNetRappen, 14_000, 'what is only ordered earns nothing yet');
  assert.equal(s.read('supplier_bonus_progress', { year: YEAR(s) - 1 }).progress.length, 0);
});

test('steps that do not rise are refused and write nothing; left out they stay, [] takes them away', () => {
  const s = bonusWorld('st');
  s.agree({ thresholdRappen: 500, steps: STEPS, stepBasis: 'above' });
  const rows = () => JSON.stringify(s.all('SELECT * FROM supplier_bonus_agreement'));
  const before = rows();
  const set = (o, k) => s.run('supplier_bonus_agreement_set', { supplierContactId: s.vendor, year: YEAR(s), rateBp: 200, idempotencyKey: `st-${k}`, ...o });
  const bad = [[{ fromRappen: 0, rateBp: 100 }], [STEPS[1], STEPS[0]], [STEPS[0], STEPS[0]], [{ fromRappen: 900, rateBp: 0 }], [{ fromRappen: 900.5, rateBp: 100 }]];
  bad.forEach((steps, i) => assert.equal(set({ steps }, i).error, 'invalid_input'));
  assert.equal(set({ stepBasis: 'halb' }, 'b').error, 'invalid_input');
  assert.equal(set({ thresholdRappen: 1_500_000 }, 't').error, 'invalid_input', 'kept steps must still lie above the threshold');
  assert.equal(rows(), before);
  const kept = s.must('supplier_bonus_agreement_set', { supplierContactId: s.vendor, year: YEAR(s), rateBp: 250 }).agreement;
  assert.deepEqual([kept.steps, kept.stepBasis, kept.rateBp], [STEPS, 'above', 250]);
  assert.deepEqual(s.must('supplier_bonus_agreement_set', { supplierContactId: s.vendor, year: YEAR(s), rateBp: 250, steps: [] }).agreement.steps, []);
});

test('another company sees no agreement and no volume', () => {
  const s = bonusWorld('tn');
  s.agree();
  s.bill(100_000);
  const other = mintWorkspace({ ...s.deps, actor: 'studio' }, 'Beispiel Holz AG', 'bt-other').workspaceId;
  const ask = (input) => handleRest('supplier_bonus_progress', { workspaceId: other, ...input }, { ...s.deps, actor: 'studio' }).body;
  assert.deepEqual(ask({}).progress, []);
  assert.equal(ask({ supplierContactId: s.vendor }).error, 'not_found');
});

test('without steps the basis is gone too: the one rate counts for the whole volume again, and the note stays', () => {
  const s = bonusWorld('gone');
  s.agree({ thresholdRappen: 100_000, steps: STEPS, stepBasis: 'above', note: 'Gespräch vom Mai' });
  const a = s.agree({ thresholdRappen: 100_000, steps: [] });
  assert.deepEqual([a.steps, a.stepBasis, a.note], [[], 'whole', 'Gespräch vom Mai']);
  s.bill(500_000);
  assert.equal(s.progress().bonusNetRappen, 10_000);
  assert.equal(s.claim(a.id).expectedNetMinor, 10_000);
  const r = s.run('supplier_bonus_agreement_set', { supplierContactId: s.vendor2, year: YEAR(s), rateBp: 200, stepBasis: 'above', idempotencyKey: 'alone' });
  assert.deepEqual([r.error, r.reason], ['invalid_input', 'needs_steps']);
});

test('ordered counts in the year the goods are expected: confirmed before wished, a later day of the line before both', () => {
  const y = YEAR(bonusWorld('day0'));
  const cases = [
    [{ expectedOn: `${y}-12-28` }, {}, `${y + 1}-02-10`, [0, 50_000]],
    [{ expectedOn: `${y + 1}-01-10` }, {}, `${y}-12-30`, [50_000, 0]],
    [{}, { expectedOn: `${y + 1}-02-10` }, null, [0, 50_000]],
    [{}, {}, null, [50_000, 0]],
  ];
  cases.forEach(([header, line, confirmed, want], i) => {
    const s = bonusWorld(`day${i + 1}`);
    s.agree();
    s.agree({ year: y + 1 });
    const poId = s.order({ qty: 5, unitPriceRappen: 10_000, ...line }, header);
    if (confirmed !== null) s.must('po_confirm_record', { poId, confirmedOn: String(s.deps.clock.now()).slice(0, 10), confirmedDeliveryOn: confirmed });
    assert.deepEqual([s.progress().orderedRappen, s.progress({ year: y + 1 }).orderedRappen], want, `case ${i + 1}`);
  });
});

test('a part of a unit is ordered at its part of the price', () => {
  for (const [key, qtyMilli, unitPriceRappen, want] of [['part', 100, 500_000, 50_000], ['half', 2500, 10_000, 25_000]]) {
    const s = bonusWorld(key);
    s.agree();
    const poId = s.must('po_upsert', { supplierContactId: s.vendor, lines: [{ description: 'Beratung', qtyMilli, unitPriceRappen, taxCode: 'VST-M' }] }).poId;
    s.must('po_send', { poId });
    assert.equal(s.read('po_get', { poId }).po.netRappen, want);
    assert.equal(s.progress().orderedRappen, want);
  }
});

const merge = (s, from, into) => s.must('contacts_merge', { sourceId: from, targetId: into, confirm: true });

test('merged suppliers: an agreement with the contact that went counts the whole supplier, and changing it makes no second one', () => {
  const s = bonusWorld('merge');
  const a = s.agree({ steps: STEPS });
  s.bill(600_000);
  s.bill(500_000, { vendorId: s.vendor2 });
  merge(s, s.vendor, s.vendor2);
  s.bill(50_000, { vendorId: s.vendor2 });
  s.order({ qty: 1, unitPriceRappen: 10_000 }, { supplierContactId: s.vendor2 });
  const of = () => s.read('supplier_bonus_progress', { supplierContactId: s.vendor2 }).progress;
  assert.deepEqual(of().map((p) => [p.agreementId, p.supplierContactId, p.billedRappen, p.orderedRappen, p.bonusNetRappen]), [[a.id, s.vendor2, 1_150_000, 10_000, 34_500]]);
  const changed = s.must('supplier_bonus_agreement_set', { supplierContactId: s.vendor2, year: YEAR(s), rateBp: 100 }).agreement;
  assert.equal(changed.id, a.id);
  assert.equal(s.count('supplier_bonus_agreement'), 1);
  assert.equal(s.claim(a.id).expectedNetMinor, 34_500);
});

test('merged suppliers that both had an agreement: the one that remains counts, and the bonus is claimed once', () => {
  const s = bonusWorld('both');
  const gone = s.agree();
  const stays = s.agree({ supplierContactId: s.vendor2, rateBp: 400 });
  s.bill(600_000);
  s.bill(400_000, { vendorId: s.vendor2 });
  merge(s, s.vendor, s.vendor2);
  const list = s.read('supplier_bonus_progress', {});
  assert.deepEqual([list.progress.map((p) => [p.agreementId, p.bonusNetRappen]), list.unsettled], [[[stays.id, 40_000]], []]);
  const ask = (agreementId, key) => s.run('supplier_return_create', { kind: 'bonus', agreementId, returnDate: String(s.deps.clock.now()).slice(0, 10), idempotencyKey: key });
  assert.deepEqual([ask(gone.id, 'g1').error, ask(gone.id, 'g1').countingAgreementId], ['bonus_agreement_not_counting', stays.id]);
  assert.equal(s.claim(stays.id).expectedNetMinor, 40_000);
  assert.equal(ask(gone.id, 'g2').error, 'bonus_already_requested');
});

test('a bonus claimed before the merge is not claimed again by the other agreement', () => {
  const s = bonusWorld('before');
  const gone = s.agree();
  const stays = s.agree({ supplierContactId: s.vendor2 });
  s.bill(600_000);
  s.bill(400_000, { vendorId: s.vendor2 });
  s.claim(gone.id);
  merge(s, s.vendor, s.vendor2);
  assert.equal(s.run('supplier_return_create', { kind: 'bonus', agreementId: stays.id, returnDate: String(s.deps.clock.now()).slice(0, 10), idempotencyKey: 'twice' }).error, 'bonus_already_requested');
});

test('two agreements of contacts that both went: nothing is guessed until one is set for the supplier', () => {
  const s = bonusWorld('third');
  const third = s.must('create_contact', { partyRole: 'vendor', name: 'Muster Handel AG', email: 'handel@muster.example' }).contact.id;
  const ids = [s.agree().id, s.agree({ supplierContactId: s.vendor2 }).id];
  s.bill(600_000);
  merge(s, s.vendor, third);
  merge(s, s.vendor2, third);
  const read = () => s.read('supplier_bonus_progress', { supplierContactId: third });
  assert.deepEqual([read().progress, read().unsettled.map((u) => [...u.agreementIds].sort())], [[], [ids.sort()]]);
  const own = s.must('supplier_bonus_agreement_set', { supplierContactId: third, year: YEAR(s), rateBp: 300 }).agreement;
  assert.deepEqual([read().progress.map((p) => [p.agreementId, p.bonusNetRappen]), read().unsettled], [[[own.id, 18_000]], []]);
});

test('two requests drafted before the merge: the one that counts goes out, the other never', () => {
  const s = bonusWorld('drafts');
  const ids = [s.agree().id, s.agree({ supplierContactId: s.vendor2 }).id];
  s.bill(600_000);
  s.bill(400_000, { vendorId: s.vendor2 });
  const drafts = ids.map((id) => s.claim(id).id);
  merge(s, s.vendor, s.vendor2);
  const send = (i, idempotencyKey) => s.run('supplier_return_send', { returnId: drafts[i], idempotencyKey });
  // The agreement that no longer counts: its draft never goes out.
  assert.deepEqual([send(0, 'gone').error, send(0, 'gone').countingAgreementId], ['bonus_agreement_not_counting', ids[1]]);
  assert.equal(send(1, 'stays').ok, true);
  assert.deepEqual([send(0, 'again').error, send(0, 'again').returnId], ['bonus_already_requested', drafts[1]]);
});

test('a drafted request goes out at the volume of the day it is sent, and not at all below the threshold', () => {
  const s = bonusWorld('dr');
  const a = s.agree({ thresholdRappen: 500_000 });
  s.bill(800_000);
  const later = s.bill(200_000);
  const draft = s.claim(a.id);
  assert.equal(draft.expectedNetMinor, 20_000);
  // The volume a book of generation 66 had drafted from: a discount counted on top.
  s.deps.store.db.prepare('UPDATE supplier_return_line SET volume_base_rappen = 1200000, expected_net_minor = 24000, expected_tax_minor = 1944, expected_gross_minor = 25944, base_net_rappen = 24000 WHERE return_id = ?').run(draft.id);
  s.deps.store.db.prepare('UPDATE supplier_return SET expected_net_minor = 24000, expected_tax_minor = 1944, expected_gross_minor = 25944, expected_base_net_rappen = 24000 WHERE id = ?').run(draft.id);
  const shown = () => {
    const { supplierReturn: one, lines } = s.read('supplier_return_get', { returnId: draft.id });
    const [listed] = s.read('supplier_return_list', { kind: 'bonus' }).supplierReturns;
    assert.deepEqual([listed.expectedNetMinor, listed.expectedTaxMinor, listed.expectedGrossMinor, listed.lineCount], [one.expectedNetMinor, one.expectedTaxMinor, one.expectedGrossMinor, lines.length]);
    return [one.expectedNetMinor, one.expectedGrossMinor, ...lines.map((l) => [l.lineNo, l.taxCode, l.volumeBaseRappen, l.expectedNetMinor])];
  };
  assert.deepEqual(shown(), [20_000, 21_620, [1, 'VST-M', 1_000_000, 20_000]], 'the draft shows what would go out');
  const reduced = s.bill(100_000, { taxCode: 'VST-M26' });
  assert.deepEqual(shown().slice(2), [[1, 'VST-M', 1_000_000, 20_000], [2, 'VST-M26', 100_000, 2_000]]);
  s.must('void_vendor_bill', { vendorBillId: reduced });
  s.must('void_vendor_bill', { vendorBillId: later });
  const before = shown();
  const sent = s.must('supplier_return_send', { returnId: draft.id }).supplierReturn;
  assert.deepEqual([sent.status, sent.expectedNetMinor, sent.expectedGrossMinor], ['sent', 16_000, 17_296]);
  assert.deepEqual(shown(), before, 'what was shown went out');
  s.bill(300_000);
  assert.deepEqual(shown(), before, 'a sent request stays as it went out');
  const lines = s.deps.store.db.prepare('SELECT line_no, volume_base_rappen AS v, expected_net_minor AS n, base_net_rappen AS b FROM supplier_return_line WHERE return_id = ?').all(draft.id).map((l) => ({ ...l }));
  assert.deepEqual(lines, [{ line_no: 1, v: 800_000, n: 16_000, b: 16_000 }]);

  const low = bonusWorld('lo');
  const b = low.agree({ thresholdRappen: 500_000 });
  const only = low.bill(500_000);
  low.bill(100_000);
  const waiting = low.claim(b.id);
  low.must('void_vendor_bill', { vendorBillId: only });
  assert.equal(low.run('supplier_return_send', { returnId: waiting.id, idempotencyKey: 'low-send' }).error, 'bonus_threshold_not_met');
  assert.equal(low.deps.store.db.prepare('SELECT status FROM supplier_return WHERE id = ?').get(waiting.id).status, 'draft');
});

test('an approved bonus is the one the person saw: a bill, a rate or a void in between asks again', () => {
  const cases = {
    nothing: [() => {}, true],
    'a bill': [(s) => s.bill(400_000), false],
    'the rate': [(s) => s.agree({ rateBp: 500 }), false],
    'a void': [(s, bills) => s.must('void_vendor_bill', { vendorBillId: bills[1] }), false],
    'a bill of another year': [(s) => s.bill(400_000, { billDate: `${YEAR(s) - 1}-12-31` }), true],
  };
  for (const [name, [act, goes]] of Object.entries(cases)) {
    const s = bonusWorld(`ap${name}`);
    const a = s.agree();
    const bills = [s.bill(600_000), s.bill(100_000)];
    const { id: returnId } = s.claim(a.id);
    s.run('supplier_return_send', { returnId, idempotencyKey: 'agent-send' }, 'agent');
    const { id: actionId } = s.one('SELECT id FROM agent_action ORDER BY rowid DESC LIMIT 1');
    act(s, bills);
    const answer = s.run('approve_drafted_action', { actionId });
    const { status, net } = s.one('SELECT status, expected_net_minor AS net FROM supplier_return WHERE id = ?', returnId);
    if (goes) assert.deepEqual([answer.ok, status, net], [true, 'sent', 14_000], name);
    else assert.deepEqual([answer.error, status], ['vorschlag_stale', 'draft'], name);
  }
});
