/**
 * D353 (A55, US-A55.8, buy-back): a return agreed with the supplier before it is sent. The credit we expect is the agreed
 * one, the goods leave at the cost they came in at. SYNTHETIC BY CONSTRUCTION (muster.example).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { withinAutomationFire } from '../../dist/core/access/accessWrite.js';
import { mintWorkspace } from '../api/support.mjs';
import { world } from '../purchase/purchase-world.mjs';

/** Ten pieces at 2.00, received and in stock, and a draft that sends `qty` of them back. */
function returnWorld(key, mode = 'required', qty = 5) {
  const s = world(key, { factor: 1, price: 200, settings: mode === null ? {} : { 'supplier_returns.agreement': mode } });
  const poId = s.order({ qty: 10 });
  const { grId, grLineId } = s.receive(poId, 10);
  const draft = (n = qty) => s.must('supplier_return_create', { grId, returnDate: String(s.deps.clock.now()).slice(0, 10), lines: [{ grLineId, qty: n }] }).supplierReturn.id;
  const get = (returnId) => s.read('supplier_return_get', { returnId });
  const trail = (returnId) => get(returnId).events.map((e) => e.eventType);
  const rows = () => JSON.stringify(['supplier_return', 'supplier_return_line', 'supplier_return_event', 'stock_movement', 'audit_log'].map((t) => s.all(`SELECT * FROM ${t}`)));
  return { ...s, poId, grId, grLineId, draft, get, trail, rows };
}

test('off (the default) sends a return as before, and nothing can be asked', () => {
  const s = returnWorld('of', null);
  const id = s.draft();
  for (const verb of ['supplier_return_ask', 'supplier_return_agree', 'supplier_return_decline']) assert.equal(s.run(verb, { returnId: id, idempotencyKey: verb }).error, 'setting_off');
  assert.equal(s.get(id).supplierReturn.agreement, null);
  s.must('supplier_return_send', { returnId: id });
  assert.equal(s.stock(), 5);
});

test('required: the goods wait for the yes; the agreed price is the credit, the stock leaves at its cost', () => {
  const s = returnWorld('rq');
  const id = s.draft();
  const before = s.rows();
  assert.equal(s.run('supplier_return_send', { returnId: id, idempotencyKey: 'early' }).error, 'agreement_required');
  assert.equal(s.rows(), before, 'a refusal writes nothing');
  s.must('supplier_return_ask', { returnId: id, note: 'Per Telefon' });
  assert.equal(s.run('supplier_return_send', { returnId: id, idempotencyKey: 'asked' }).error, 'agreement_required');
  const agreed = s.must('supplier_return_agree', { returnId: id, supplierRef: 'RMA-77', lines: [{ grLineId: s.grLineId, qty: 3, unitPriceMicro: 1_500_000 }] });
  assert.deepEqual([agreed.supplierReturn.agreement.state, agreed.supplierReturn.agreement.supplierRef], ['agreed', 'RMA-77']);
  const [line] = agreed.lines;
  assert.deepEqual([line.qty, line.askedQty, line.expectedNetMinor, line.baseNetRappen], [3, 5, 450, 600]);
  assert.equal(agreed.supplierReturn.expectedNetMinor, 450);
  assert.equal(line.expectedTaxMinor, Math.round(450 * 0.081));
  const sent = s.must('supplier_return_send', { returnId: id });
  assert.deepEqual([sent.supplierReturn.status, sent.lines[0].expectedNetMinor], ['sent', 450], 'the send keeps the agreed credit');
  const out = s.one("SELECT qty, total_cost_minor AS v FROM stock_movement WHERE movement_type = 'return'");
  assert.deepEqual([out.qty, Math.abs(out.v)], [-3, 600]);
  s.must('supplier_return_link_credit', { returnId: id, creditRef: 'GS-1', amountMinor: sent.supplierReturn.expectedGrossMinor });
  assert.equal(s.get(id).supplierReturn.status, 'credited');
  assert.deepEqual(s.trail(id), ['created', 'asked', 'agreed', 'sent', 'credit_linked', 'credited']);
});

test('agreed as asked: the figures stay, and a later return takes its own share of the order', () => {
  const s = returnWorld('as');
  const id = s.draft();
  const was = s.get(id).supplierReturn;
  const now = s.must('supplier_return_agree', { returnId: id }).supplierReturn;
  assert.deepEqual([now.expectedNetMinor, now.expectedGrossMinor, now.expectedBaseNetRappen], [was.expectedNetMinor, was.expectedGrossMinor, was.expectedBaseNetRappen]);
  s.must('supplier_return_send', { returnId: id });
  const low = s.draft(3);
  s.must('supplier_return_agree', { returnId: low, lines: [{ grLineId: s.grLineId, unitPriceMicro: 0 }] });
  assert.equal(s.must('supplier_return_send', { returnId: low }).supplierReturn.status, 'closed', 'nothing to be credited');
  assert.equal(s.get(s.draft(2)).supplierReturn.expectedNetMinor, 400, 'two pieces at 2.00, not what the others left over');
});

test('another quantity voids the agreement, the same lines or a new note keep it', () => {
  const s = returnWorld('vo');
  const id = s.draft();
  const line = { grLineId: s.grLineId, unitPriceMicro: 1_000_000 };
  s.must('supplier_return_agree', { returnId: id, supplierRef: 'RMA-1', lines: [line] });
  s.must('supplier_return_update', { returnId: id, note: 'Zwei Kisten', lines: [{ grLineId: s.grLineId, qty: 5 }] });
  let r = s.get(id);
  assert.deepEqual([r.supplierReturn.agreement.state, r.supplierReturn.expectedNetMinor], ['agreed', 500]);
  s.must('supplier_return_update', { returnId: id, lines: [{ grLineId: s.grLineId, qty: 6 }] });
  r = s.get(id);
  assert.deepEqual([r.supplierReturn.agreement, r.supplierReturn.expectedNetMinor, r.lines[0].agreedUnitPriceMicro], [null, 1_200, null]);
  assert.equal(s.run('supplier_return_send', { returnId: id, idempotencyKey: 'v' }).error, 'agreement_required');
  s.must('supplier_return_agree', { returnId: id, lines: [line] });
  const again = s.must('supplier_return_ask', { returnId: id });
  assert.deepEqual([again.supplierReturn.agreement.state, again.supplierReturn.expectedNetMinor], ['asked', 1_200], 'asked again: their price is gone');
  s.must('supplier_return_agree', { returnId: id, lines: [{ ...line, qty: 2 }] });
  assert.match(s.get(id).events.at(-1).reason, /6 → 2 à 1\.00/);
  assert.equal(s.must('supplier_return_ask', { returnId: id }).lines[0].qty, 6, 'the draft is again what was asked for');
});

test('a no is not sent over, unless a person says so once; `required_reason` asks why', () => {
  const s = returnWorld('no', 'optional');
  const free = s.draft(1);
  s.must('supplier_return_send', { returnId: free });
  const id = s.draft(2);
  s.must('supplier_return_decline', { returnId: id, reason: 'Sonderanfertigung' });
  assert.equal(s.run('supplier_return_send', { returnId: id, idempotencyKey: 'd1' }).error, 'return_declined');
  s.set('supplier_returns.agreement', 'required_reason');
  assert.equal(s.run('supplier_return_send', { returnId: id, withoutAgreement: true, idempotencyKey: 'd2' }).error, 'reason_required');
  const byRule = withinAutomationFire('automation_rule', () => s.run('supplier_return_send', { returnId: id, withoutAgreement: true, overrideReason: 'x', idempotencyKey: 'd3' }));
  assert.equal(byRule.override, 'person_only');
  assert.equal(s.get(id).supplierReturn.status, 'draft');
  s.must('supplier_return_send', { returnId: id, withoutAgreement: true, overrideReason: 'Ware ist defekt' });
  assert.equal(s.one('SELECT agreement_override_reason AS r FROM supplier_return WHERE id = ?', id).r, 'Ware ist defekt');
  assert.equal(s.one("SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND action = 'override'", id).n, 1);
  const seen = s.get(id);
  assert.deepEqual([seen.supplierReturn.agreementOverrideReason, seen.events.find((e) => e.eventType === 'sent').reason], ['Ware ist defekt', 'Ware ist defekt']);
});

test('an agent that may send on its own still does not pass over the supplier', () => {
  const s = returnWorld('ag');
  s.must('set_agent_dial', { capability: 'stock', level: 'auto' });
  const id = s.draft(2);
  const send = (input, key) => s.run('supplier_return_send', { returnId: id, idempotencyKey: key, ...input }, 'agent');
  assert.equal(send({ withoutAgreement: true }, 'g1').override, 'person_only');
  s.must('supplier_return_decline', { returnId: id });
  assert.equal(send({ withoutAgreement: true, overrideReason: 'x' }, 'g2').override, 'person_only');
  assert.equal(s.get(id).supplierReturn.status, 'draft');
  s.must('supplier_return_agree', { returnId: id });
  assert.equal(send({}, 'g3').supplierReturn.status, 'sent', 'with their yes it goes');
});

test('a price agreed for one return is no rounding the next one makes up', () => {
  for (const micro of [490_000, 510_000]) {
    const s = world(`nx${micro}`, { factor: 1, price: 50, settings: { 'supplier_returns.agreement': 'optional' } });
    const { grId, grLineId } = s.receive(s.order({ qty: 20 }), 20);
    const draft = (qty) => s.must('supplier_return_create', { grId, returnDate: String(s.deps.clock.now()).slice(0, 10), lines: [{ grLineId, qty }] }).supplierReturn;
    for (let i = 0; i < 4; i += 1) {
      const { id } = draft(1);
      s.must('supplier_return_agree', { returnId: id, lines: [{ grLineId, unitPriceMicro: micro }] });
      assert.equal(s.must('supplier_return_send', { returnId: id }).supplierReturn.expectedNetMinor, micro / 10_000);
    }
    const last = draft(1);
    assert.equal(last.expectedNetMinor, 50);
    assert.equal(s.must('supplier_return_send', { returnId: last.id }).supplierReturn.expectedNetMinor, 50);
    assert.equal(draft(3).expectedNetMinor, 150);
  }
  // 3 units for 10.00: the first at an agreed price, the other two still take their share of the line.
  const s = world('nx3', { factor: 1, price: 333, settings: { 'supplier_returns.agreement': 'optional' } });
  const poId = s.must('po_upsert', { supplierContactId: s.vendor, lines: [{ itemId: s.item, qtyMilli: 3_000, unitPriceMicro: 3_333_333, taxCode: 'VST-M' }] }).poId;
  s.must('po_send', { poId });
  const { grId, grLineId } = s.receive(poId, 3);
  const back = (unitPriceMicro) => {
    const { id } = s.must('supplier_return_create', { grId, returnDate: String(s.deps.clock.now()).slice(0, 10), lines: [{ grLineId, qty: 1 }] }).supplierReturn;
    if (unitPriceMicro !== undefined) s.must('supplier_return_agree', { returnId: id, lines: [{ grLineId, unitPriceMicro }] });
    return s.must('supplier_return_send', { returnId: id }).supplierReturn.expectedNetMinor;
  };
  assert.deepEqual([back(1_000_000), back() + back()], [100, 667]);
});

test('a reason taken off the list since does not stop the yes', () => {
  const s = returnWorld('rs');
  const id = s.must('supplier_return_create', { grId: s.grId, returnDate: String(s.deps.clock.now()).slice(0, 10), reasonCode: 'quality', lines: [{ grLineId: s.grLineId, qty: 2 }] }).supplierReturn.id;
  s.set('supplier_returns.reasons', 'defective');
  s.must('supplier_return_agree', { returnId: id });
  assert.equal(s.get(id).lines[0].reasonCode, 'quality');
});

test('what does not read is refused and writes nothing; only a draft is agreed; a replay changes nothing', () => {
  const s = returnWorld('rf');
  const id = s.draft();
  const agree = (o, key) => s.run('supplier_return_agree', { returnId: id, idempotencyKey: key, ...o });
  const before = s.rows();
  const L = { grLineId: s.grLineId };
  assert.equal(agree({ lines: [{ ...L, qty: 6 }] }, 'a').error, 'agreed_qty_above_asked');
  assert.equal(agree({ lines: [{ ...L, qty: 0 }] }, 'b').error, 'nothing_agreed');
  assert.equal(agree({ lines: [{ ...L, qty: 1.5 }] }, 'c').error, 'invalid_input');
  assert.equal(agree({ lines: [{ ...L, unitPriceMicro: -1 }] }, 'd').error, 'invalid_input');
  assert.equal(agree({ lines: [{ grLineId: 'gibt-es-nicht' }] }, 'e').error, 'invalid_reference');
  assert.equal(agree({ lines: [L, L] }, 'f').error, 'invalid_input');
  assert.equal(agree({ supplierRef: 'x'.repeat(501) }, 'g').error, 'text_too_long');
  assert.equal(s.rows(), before);
  const first = agree({ supplierRef: 'RMA-2', lines: [{ ...L, qty: 4 }] }, 'ok');
  const after = s.rows();
  assert.deepEqual(agree({ supplierRef: 'RMA-2', lines: [{ ...L, qty: 4 }] }, 'ok').supplierReturn, first.supplierReturn);
  assert.equal(s.rows(), after);
  assert.equal(agree({}, 'twice').error, 'invalid_transition');
  s.must('supplier_return_send', { returnId: id });
  for (const verb of ['supplier_return_ask', 'supplier_return_agree', 'supplier_return_decline']) assert.equal(s.run(verb, { returnId: id, idempotencyKey: `s-${verb}` }).error, 'invalid_transition');
});

test('another company sees no return to agree', () => {
  const s = returnWorld('tn');
  const id = s.draft();
  const other = mintWorkspace({ ...s.deps, actor: 'studio' }, 'Beispiel Holz AG', 'tn-other').workspaceId;
  const call = (verb, input) => handleRest(verb, { workspaceId: other, idempotencyKey: `x-${verb}`, ...input }, { ...s.deps, actor: 'studio' }).body;
  call('settings_set', { key: 'supplier_returns.agreement', value: 'required', reason: 'Testfall' });
  for (const verb of ['supplier_return_ask', 'supplier_return_agree', 'supplier_return_decline']) assert.equal(call(verb, { returnId: id }).error, 'not_found');
  assert.equal(s.get(id).supplierReturn.agreement, null);
});

test('an agent that records the yes proposes it: a no a person recorded stands until a person approves', () => {
  const s = returnWorld('ag');
  const agent = (verb, input) => s.run(verb, { idempotencyKey: s.k(), ...input }, 'agent');
  const last = () => s.all('SELECT * FROM agent_action').at(-1).id;
  const id = s.draft();
  s.must('supplier_return_decline', { returnId: id, reason: 'Zu alt' });

  agent('supplier_return_agree', { returnId: id, supplierRef: 'RMA-9' });
  assert.equal(s.get(id).supplierReturn.agreement.state, 'declined', 'the proposal alone changes nothing');
  assert.deepEqual(s.trail(id), ['created', 'declined']);
  assert.equal(s.run('approve_drafted_action', { actionId: last() }).ok, true);
  assert.deepEqual([s.get(id).supplierReturn.agreement.state, s.get(id).supplierReturn.agreement.supplierRef], ['agreed', 'RMA-9']);

  const other = s.draft(2);
  agent('supplier_return_agree', { returnId: other });
  s.must('supplier_return_decline', { returnId: other, reason: 'Nein' });
  assert.equal(s.run('approve_drafted_action', { actionId: last() }).error, 'vorschlag_stale', 'a no recorded since makes the proposal old');
  assert.equal(s.get(other).supplierReturn.agreement.state, 'declined');
  assert.equal(s.stock(), 10);
});

test('a no stands for an agent under every setting, also with the stock dial on auto; a person changes it', () => {
  for (const mode of ['optional', 'required', 'required_reason']) {
    const s = returnWorld(`st${mode.length}`, mode);
    s.must('set_agent_dial', { capability: 'stock', level: 'auto' });
    const agent = (verb, input) => s.run(verb, { idempotencyKey: s.k(), ...input }, 'agent');
    const id = s.draft();
    s.must('supplier_return_decline', { returnId: id, reason: 'Zu alt' });
    const before = s.rows();
    const tries = [
      ['supplier_return_ask', { returnId: id }],
      ['supplier_return_agree', { returnId: id }],
      ['supplier_return_update', { returnId: id, lines: [{ grLineId: s.grLineId, qty: 4 }] }],
      ['supplier_return_send', { returnId: id }],
      ['supplier_return_send', { returnId: id, withoutAgreement: true, overrideReason: 'x' }],
    ];
    for (const [verb, input] of tries) {
      const said = agent(verb, input);
      assert.equal(said.error, 'return_declined', `${mode} ${verb}`);
      assert.equal(s.rows(), before, `${mode} ${verb} writes nothing`);
    }
    assert.equal(s.stock(), 10);
    s.must('supplier_return_ask', { returnId: id });
    assert.equal(agent('supplier_return_agree', { returnId: id }).supplierReturn.agreement.state, 'agreed', 'after a person asked again, auto is auto');
  }
});
