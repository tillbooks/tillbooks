/**
 * One name per thing across documents: a line's price is `unitPriceMinor` and its quantity `quantityMilli` on every
 * verb that has them, the older names still work, and two names that disagree refuse. The factor is the point: a
 * quantity read at the wrong scale is a thousandfold error, so every verb here is compared with its own older name.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ACTIONS, getAction } from '../../dist/api/registry.js';
import { runGoverned } from '../../dist/api/agent-gate.js';
import { handleRest } from '../../dist/api/rest.js';
import { translateCommonNames } from '../../dist/api/input-boundary.js';
import { SCENARIOS, fixture, purchasingSeed } from './conformance-contract.mjs';

const door = (fx, name, input, actor = 'studio') => runGoverned({ ...fx.deps, actor }, getAction(name), { workspaceId: fx.workspaceId, ...input });
const count = (fx, table) => fx.deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

/** Every nested schema node with a common name, as `verb path.name`, with its keyword and the older field's schema. */
function commonNames() {
  const out = [];
  const walk = (action, schema, path) => {
    if (schema === null || typeof schema !== 'object') return;
    for (const [name, spec] of Object.entries(schema.properties ?? {})) {
      const stored = spec['x-till-stored-as'];
      if (stored) out.push({ at: `${action.name} ${path}${name}`, stored, properties: schema.properties, required: schema.required ?? [] });
      walk(action, spec, `${path}${name}.`);
    }
    if (schema.items) walk(action, schema.items, path.replace(/\.$/, '[].'));
  };
  for (const action of ACTIONS) walk(action, action.inputSchema, '');
  return out;
}

test('every common name points at a declared older field, which points back, and neither is required', () => {
  const all = commonNames();
  assert.ok(all.length >= 16, `only ${all.length} common names: the keyword was lost`);
  for (const { at, stored, properties, required } of all) {
    const name = at.split('.').at(-1);
    assert.equal(properties[stored.field]?.['x-till-old-name-of'], name, `${at}: ${stored.field} does not name it back`);
    assert.equal(stored.agrees[stored.field], stored.per, `${at}: the stored field's own factor differs from per`);
    assert.ok(!required.includes(stored.field), `${at}: ${stored.field} is still required, so the common name alone would refuse`);
  }
});

test('a purchase order takes the price and quantity under the names every other document has', () => {
  const fx = fixture();
  const s = purchasingSeed(fx, 'cn');
  const line = (input) => {
    const po = door(fx, 'po_upsert', { supplierContactId: s.vendorId, lines: [{ itemId: s.itemId, ...input }], idempotencyKey: JSON.stringify(input) });
    assert.equal(po.ok, true, JSON.stringify(po));
    const l = door(fx, 'po_get', { poId: po.poId }).lines[0];
    return [l.qty, l.unitPriceRappen, l.lineTotalRappen];
  };
  const old = line({ qty: 3, unitPriceRappen: 49000 });
  assert.deepEqual(old, [3, 49000, 147000]);
  assert.deepEqual(line({ quantityMilli: 3000, unitPriceMinor: 49000 }), old);
  assert.deepEqual(line({ qty: 3, quantityMilli: 3000, unitPriceMinor: 49000, unitPriceRappen: 49000 }), old, 'both names, and they agree');
});

test('two names of one thing that disagree refuse, on MCP and REST, and nothing is written', () => {
  const fx = fixture();
  const s = purchasingSeed(fx, 'dis');
  const before = count(fx, 'purchase_order');
  for (const [i, bad] of [
    { qty: 1, unitPriceMinor: 49000, unitPriceRappen: 50000 },
    { qty: 1, unitPriceMinor: 49000, unitPriceMicro: 49000 },
    { qty: 3, quantityMilli: 3, unitPriceMinor: 49000 },
    { qtyMilli: 3000, quantityMilli: 3, unitPriceMinor: 49000 },
  ].entries()) {
    const input = { supplierContactId: s.vendorId, lines: [{ itemId: s.itemId, ...bad }], idempotencyKey: `dis-${i}` };
    const r = door(fx, 'po_upsert', input);
    assert.equal(r.error, 'invalid_input', JSON.stringify(bad));
    assert.match(r.reason, /disagree/);
    assert.equal(r.fields.length, 2);
    const rest = handleRest('po_upsert', { workspaceId: fx.workspaceId, ...input }, fx.deps);
    assert.equal(rest.body.error, 'invalid_input');
  }
  assert.equal(count(fx, 'purchase_order'), before);
});

test('a common name is never coerced: text and decimals refuse', () => {
  const fx = fixture();
  const s = purchasingSeed(fx, 'co');
  for (const [i, bad] of [{ unitPriceMinor: '490.00' }, { unitPriceMinor: 490.5 }, { quantityMilli: 2.5, unitPriceMinor: 100 }].entries()) {
    const r = door(fx, 'po_upsert', { supplierContactId: s.vendorId, lines: [{ itemId: s.itemId, qty: 1, ...bad }], idempotencyKey: `co-${i}` });
    assert.equal(r.error, 'invalid_input', JSON.stringify(bad));
  }
  assert.equal(count(fx, 'purchase_order'), 0);
});

/** The older quantity of each verb and what ONE unit of it is in thousandths, measured against its engine below. */
const SCALES = [
  ['requisition_upsert', 'lines', 'qtyMilli', 1],
  ['receipt_record', 'lines', 'qty', 1000],
  ['goods_receipt_upsert_lines', 'ops', 'qty', 1000],
  ['supplier_return_create', 'lines', 'qty', 1000],
  ['pos_sale_post', 'lines', 'quantity', 1000],
  ['pos_refund_post', 'lines', 'quantity', 1000],
  ['po_amendment_update_lines', 'changes', 'qty', 1000],
];

/** What a run stored: every quantity column of every table it could have written, in order. */
function quantities(fx) {
  const { db } = fx.deps.store;
  const out = {};
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
    const columns = db.prepare(`PRAGMA table_info("${name}")`).all().map((c) => c.name).filter((c) => /^(received_)?(qty|quantity)(_milli)?$|_qty$/.test(c));
    if (columns.length === 0) continue;
    const rows = db.prepare(`SELECT ${columns.map((c) => `"${c}"`).join(', ')} FROM "${name}"`).all().map((r) => ({ ...r }));
    if (rows.length > 0) out[name] = rows;
  }
  return out;
}

for (const [verb, list, older, factor] of SCALES) {
  test(`${verb}: quantityMilli stores exactly what ${older} stores`, () => {
    const run = (rename) => {
      const fx = fixture();
      const input = SCENARIOS[verb](fx);
      if (rename) {
        input[list] = input[list].map(({ [older]: value, ...rest }) => (value === undefined ? rest : { ...rest, quantityMilli: value * factor }));
        assert.ok(input[list].some((l) => l.quantityMilli !== undefined), 'the scenario sends the older name');
      }
      const r = door(fx, verb, input, fx.deps.actor);
      assert.equal(r.ok, true, JSON.stringify(r));
      return quantities(fx);
    };
    const old = run(false);
    assert.ok(Object.keys(old).length > 0);
    assert.deepEqual(run(true), old);
  });
}

test('delivery_note_create: qty has always been thousandths, and quantityMilli says so', () => {
  const run = (key) => {
    const fx = fixture();
    const input = SCENARIOS.delivery_note_create(fx);
    const { lines } = fx.call('sales_order_get', { salesOrderId: input.salesOrderId });
    const r = door(fx, 'delivery_note_create', { ...input, lines: [{ soLineId: lines[0].id, [key]: 2000 }] });
    assert.equal(r.ok, true, JSON.stringify(r));
    return quantities(fx);
  };
  assert.deepEqual(run('quantityMilli'), run('qty'));
});

test('a vendor bill line and an expense line take quantityMilli', () => {
  for (const [verb, path] of [['create_vendor_bill', 'lines'], ['record_expense', 'lines'], ['update_vendor_bill_draft', 'lines']]) {
    const r = translateCommonNames(getAction(verb).inputSchema, { [path]: [{ text: 'Papier', quantityMilli: 2500, unitPriceMinor: 400 }] });
    assert.deepEqual(r.input[path], [{ text: 'Papier', quantity: 2.5, unitPriceMinor: 400 }]);
  }
  const r = translateCommonNames(getAction('expense_line_upsert').inputSchema, { line: { category: 'km', quantityMilli: 42500 } });
  assert.deepEqual(r.input.line, { category: 'km', quantity: 42.5 });
});

test('a verb that counts whole units refuses a fraction in thousandths', () => {
  const fx = fixture();
  const input = SCENARIOS.receipt_record(fx);
  const r = door(fx, 'receipt_record', { ...input, lines: [{ poLineId: input.lines[0].poLineId, quantityMilli: 2500 }] });
  assert.equal(r.error, 'invalid_input');
  assert.equal(r.field, 'lines[0].quantityMilli');
  assert.match(r.reason, /whole units/);
});

test('the creditor address takes the names a contact address has', () => {
  const fx = fixture();
  const r = door(fx, 'set_creditor_profile', { creditorName: 'Muster GmbH', address: { street: 'Musterweg', houseNo: '7', zip: '8001', city: 'Zürich', country: 'CH' } });
  assert.equal(r.ok, true, JSON.stringify(r));
  const stored = fx.deps.store.db.prepare('SELECT * FROM workspace WHERE id = ?').get(fx.workspaceId);
  assert.ok(Object.values(stored).some((v) => String(v).includes('Zürich')), 'the town is stored');
  assert.ok(Object.values(stored).some((v) => v === '7' || String(v).includes('"7"')), 'the house number is stored');
  const bad = door(fx, 'set_creditor_profile', { creditorName: 'Muster GmbH', address: { street: 'Musterweg', houseNo: '7', buildingNo: '9', zip: '8001', city: 'Zürich', country: 'CH' } });
  assert.equal(bad.error, 'invalid_input');
});

test('a batch and a rule see the same names: the translation also runs inside the verb', () => {
  const fx = fixture();
  const s = purchasingSeed(fx, 'in');
  const po = getAction('po_upsert').run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, supplierContactId: s.vendorId, lines: [{ itemId: s.itemId, quantityMilli: 2000, unitPriceMinor: 49000 }], idempotencyKey: 'in-1' });
  assert.equal(po.ok, true, JSON.stringify(po));
  assert.equal(fx.call('po_get', { poId: po.poId }).lines[0].unitPriceRappen, 49000);
  const through = door(fx, 'call_tool', { name: 'po_upsert', args: { workspaceId: fx.workspaceId, supplierContactId: s.vendorId, lines: [{ itemId: s.itemId, quantityMilli: 2000, unitPriceMinor: 49000 }], idempotencyKey: 'in-2' } });
  assert.equal(through.ok, true, JSON.stringify(through));
  assert.equal(fx.call('po_get', { poId: through.poId ?? through.result?.poId }).lines[0].unitPriceRappen, 49000);
});

test('one key, two names of the same scale: the retry under the common name is the same request', () => {
  const fx = fixture();
  const s = purchasingSeed(fx, 'rk');
  const send = (line) => door(fx, 'po_upsert', { supplierContactId: s.vendorId, lines: [{ itemId: s.itemId, qtyMilli: 1000, ...line }], idempotencyKey: 'rk-1' });
  const first = send({ unitPriceRappen: 49000 });
  assert.equal(first.ok, true, JSON.stringify(first));
  const again = send({ unitPriceMinor: 49000 });
  assert.equal(again.poId, first.poId);
  assert.equal(count(fx, 'purchase_order'), 1);
});

test('an agent is told the common name; mcp.old_field_names widens or silences it', () => {
  const fx = fixture();
  const s = purchasingSeed(fx, 'nt');
  let n = 0;
  const notes = (actor, line) => {
    n += 1;
    const r = door(fx, 'po_upsert', { supplierContactId: s.vendorId, lines: [{ itemId: s.itemId, ...line }], idempotencyKey: `nt-${n}` }, actor);
    return (r.warnings ?? []).filter((w) => w.code === 'old_field_name').map((w) => [w.field, w.use]);
  };
  const old = { qty: 1, unitPriceRappen: 49000 };
  const told = [['lines[].qty', 'quantityMilli'], ['lines[].unitPriceRappen', 'unitPriceMinor']];
  assert.deepEqual(notes('agent', old), told);
  assert.deepEqual(notes('agent', { quantityMilli: 1000, unitPriceMinor: 49000 }), []);
  assert.deepEqual(notes('studio', old), []);
  const set = (value) => assert.equal(door(fx, 'settings_set', { key: 'mcp.old_field_names', value, idempotencyKey: `set-${value}` }).ok, true);
  set('everyone');
  assert.deepEqual(notes('studio', old), told);
  set('silent');
  assert.deepEqual(notes('agent', old), []);
});

test('the finer names agree by their own factor, to the thousandth, and an empty common name clears like the older one', () => {
  const { inputSchema } = getAction('po_upsert');
  const one = (line) => translateCommonNames(inputSchema, { lines: [line] });
  // 4.90 is 490 Rappen and 4'900'000 millionths of a franc.
  assert.equal(one({ unitPriceMinor: 490, unitPriceMicro: 4_900_000 }).ok, true);
  assert.equal(one({ unitPriceMinor: 490, unitPriceMicro: 490_000 }).ok, false);
  assert.equal(one({ quantityMilli: 2500, qty: 2.5 }).ok, true);
  assert.equal(one({ quantityMilli: 2501, qty: 2.5 }).ok, false, 'one thousandth apart is a difference');
  assert.equal(one({ unitPriceMinor: 491, unitPriceRappen: 490 }).ok, false, 'one Rappen apart is a difference');
  assert.deepEqual(one({ unitPriceMinor: null }).input.lines[0], { unitPriceRappen: null });
});

test('an agent\'s proposal is stored under the verb\'s own names, so what is approved is what was asked', () => {
  const fx = fixture();
  const scenario = SCENARIOS.record_expense(fx);
  const { lines: _l, amountMinor: _a, taxCode: _t, netMinor: _n, printedTotals: _p, ...rest } = scenario;
  const line = { text: 'Papier', accountId: scenario.expenseAccountId, taxCode: 'none', quantityMilli: 2500, unitPriceMinor: 400 };
  // The second call carries a field nobody knows at the top, which warns: the translated input travels with the warning.
  for (const [i, extra] of [{}, { bemerkung: 'x' }].entries()) {
    const r = door(fx, 'record_expense', { ...rest, ...extra, lines: [line], idempotencyKey: `vs-${i}` }, 'agent');
    const rows = fx.deps.store.db.prepare('SELECT payload_json FROM agent_action ORDER BY rowid').all();
    assert.equal(rows.length, i + 1, JSON.stringify(r));
    const stored = JSON.parse(rows[i].payload_json);
    assert.equal((stored.input ?? stored).lines[0].quantity, 2.5);
    assert.equal(rows[i].payload_json.includes('quantityMilli'), false);
  }
});

test('two older names are held to each other: null is no amount, a price for 100 pieces agrees per piece, another type is the verb\'s own refusal', () => {
  const { inputSchema } = getAction('po_upsert');
  const one = (line) => translateCommonNames(inputSchema, { lines: [line] });
  assert.deepEqual(one({ unitPriceMinor: 490, unitPriceRappen: null }).input.lines[0], { unitPriceRappen: 490 });
  assert.equal(one({ unitPriceRappen: 490, unitPriceMicro: null, qty: 2, qtyMilli: null }).ok, true);
  // 490.00 for 100 pieces: a caller says 49000 for the 100, a read answers 490 for one; anything else disagrees.
  const hundred = { unitPriceMicro: 490_000_000, priceUnit: 100 };
  assert.equal(one({ ...hundred, unitPriceRappen: 49000 }).ok, true);
  assert.equal(one({ ...hundred, unitPriceRappen: 490 }).ok, true);
  assert.equal(one({ ...hundred, unitPriceRappen: 450 }).ok, false);
  assert.equal(one({ unitPriceMicro: 490_000_000, unitPriceRappen: 490 }).ok, false, 'without priceUnit the price is for one');
  assert.match(one({ ...hundred, unitPriceRappen: 450 }).error.reason, /for 100 pieces \(priceUnit\): unitPriceMicro as it was read, or unitPriceMinor; a read answers unitPriceRappen for ONE piece/);
  assert.match(one({ unitPriceMicro: 1, unitPriceRappen: 450 }).error.reason, /Send only one of them, best unitPriceMinor/);
  // Text beside a number: with a common name it is no agreement, between older names the verb refuses it itself.
  assert.equal(one({ quantityMilli: 2000, qty: '2' }).ok, false);
  assert.equal(one({ qtyMilli: 2000, qty: '2' }).ok, true);
});
