// The input boundary below the top level: an unknown field INSIDE a line or a nested object is named by its
// path and nothing is written (`mcp.unknown_nested_fields`, refuse by default), at MCP, REST, the batch verbs and
// `call_tool`. All data is invented.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { handleRest } from '../../dist/api/rest.js';
import { callTool } from '../../dist/api/mcp.js';
import { getAction } from '../../dist/api/registry.js';
import { engineFieldRefusal } from '../../dist/core/purchase/captureFieldGuard.js';
import { READ_BACK, nestedDidYouMean, unknownNestedFields, unknownNestedFieldsMode } from '../../dist/api/input-boundary.js';
import { SCENARIOS, fixture, purchasingSeed } from './conformance-contract.mjs';
import { freshDeps, mintWorkspace, manualPost } from './support.mjs';

const rest = (deps, name, input) => handleRest(name, input, deps).body;
const mcp = (deps, name, input) => JSON.parse(callTool(deps, name, input).content[0].text);
const asStudio = (deps) => ({ ...deps, actor: 'studio' });
const asAgent = (deps) => ({ ...deps, actor: 'agent' });

/** Every table but the agent trace, row for row: "nothing was written" as a fact. */
const TRACE = new Set(['agent_session', 'agent_turn', 'agent_call']);
function digest(db) {
  const h = createHash('sha256');
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
    if (TRACE.has(name)) continue;
    h.update(name);
    for (const row of db.prepare(`SELECT * FROM "${name}"`).all()) h.update(JSON.stringify(row));
  }
  return h.digest('hex');
}

function world(seed) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId, accId } = mintWorkspace(deps, 'Muster GmbH', `${seed}-ws`);
  return { deps, ws: workspaceId, accId };
}

function setSetting(w, key, value) {
  const r = getAction('settings_set').run(asStudio(w.deps), { workspaceId: w.ws, key, value, reason: 'Test', idempotencyKey: `set-${key}-${value}` });
  assert.equal(r.ok, true, JSON.stringify(r));
}

/** A post whose second line says `taxCod`. */
function slipped(w, key) {
  const post = manualPost(w.accId, key);
  post.lines[1] = { ...post.lines[1], taxCod: 'none' };
  return { workspaceId: w.ws, ...post };
}

test('an unknown field inside a line is refused by default, named by its path, and NOTHING is written (MCP, REST, both seats)', () => {
  const w = world('nf');
  const before = digest(w.deps.store.db);
  for (const [door, deps] of [[rest, asStudio(w.deps)], [mcp, asStudio(w.deps)], [rest, asAgent(w.deps)], [mcp, asAgent(w.deps)]]) {
    const res = door(deps, 'post_entry', slipped(w, 'nf-1'));
    assert.equal(res.ok, false);
    assert.equal(res.error, 'unknown_field', JSON.stringify(res));
    assert.equal(res.action, 'post_entry');
    assert.equal(res.field, 'lines[1].taxCod');
    assert.equal(res.didYouMean, 'taxCode');
    assert.equal(res.setting, 'mcp.unknown_nested_fields');
    assert.match(res.reason, /lines\[1\]\.taxCod.*taxCode.*Nothing was done\./);
  }
  assert.equal(digest(w.deps.store.db), before, 'no entry, no Vorschlag, no idempotency record');
  // The same key is still free: the corrected call books.
  assert.equal(rest(asStudio(w.deps), 'post_entry', { workspaceId: w.ws, ...manualPost(w.accId, 'nf-1') }).ok, true);
  w.deps.store.close();
});

test('every unknown nested field of a call is named at once', () => {
  const w = world('nfa');
  const post = manualPost(w.accId, 'nfa-1');
  post.lines[0].vatCode = 'VST81';
  post.lines[1].zzzzzz = 1;
  const res = rest(asStudio(w.deps), 'post_entry', { workspaceId: w.ws, ...post });
  assert.deepEqual(res.warnings.map((x) => [x.code, x.field, x.didYouMean]), [
    ['unknown_field', 'lines[0].vatCode', 'taxCode'],
    ['unknown_field', 'lines[1].zzzzzz', null],
  ]);
  w.deps.store.close();
});

test('the setting: warn runs and says so, ignore runs silently, and the top-level settings keep their own meaning', () => {
  const w = world('nfs');
  // Top level: still a warning by default.
  const top = rest(asStudio(w.deps), 'post_entry', { workspaceId: w.ws, ...manualPost(w.accId, 'nfs-0'), lnes: [] });
  assert.equal(top.ok, true);
  assert.deepEqual(top.warnings, [{ code: 'unknown_field', field: 'lnes', didYouMean: 'lines' }]);
  // Top level set to ignore does not open the nested check.
  setSetting(w, 'mcp.unknown_fields_studio', 'ignore');
  assert.equal(rest(asStudio(w.deps), 'post_entry', slipped(w, 'nfs-1')).error, 'unknown_field');
  setSetting(w, 'mcp.unknown_nested_fields', 'warn');
  const warned = rest(asStudio(w.deps), 'post_entry', slipped(w, 'nfs-2'));
  assert.equal(warned.ok, true, JSON.stringify(warned));
  assert.deepEqual(warned.warnings.map((x) => [x.code, x.field, x.didYouMean]), [['unknown_field', 'lines[1].taxCod', 'taxCode']]);
  setSetting(w, 'mcp.unknown_nested_fields', 'ignore');
  const quiet = rest(asStudio(w.deps), 'post_entry', slipped(w, 'nfs-3'));
  assert.equal(quiet.ok, true);
  assert.equal(quiet.warnings, undefined);
  w.deps.store.close();
});

test('batch: the item that slips is refused by its index, the others run; call_tool answers like the call itself', () => {
  const w = world('nfb');
  const item = (key) => ({ ...manualPost(w.accId, key) });
  const bad = item('nfb-2');
  bad.lines[0] = { ...bad.lines[0], taxCod: 'none' };
  const res = rest(asStudio(w.deps), 'post_entries', { workspaceId: w.ws, items: [item('nfb-1'), bad] });
  const n = w.deps.store.db.prepare("SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND status = 'posted'").get(w.ws).n;
  assert.equal(n, 1, JSON.stringify(res));
  assert.match(JSON.stringify(res), /"unknown_field".*lines\[0\]\.taxCod/);
  const called = mcp(asStudio(w.deps), 'call_tool', { name: 'post_entry', args: slipped(w, 'nfb-3') });
  assert.match(JSON.stringify(called), /"unknown_field".*lines\[1\]\.taxCod/);
  const composed = rest(asStudio(w.deps), 'compose_entry', { workspaceId: w.ws, items: [{ mode: 'expand', date: '2026-03-01', lines: [{ account: '6500', debit: 1, taxCod: 'none' }, { account: '1000', credit: 1 }] }] });
  assert.equal(composed.items[0].refusal.error, 'unknown_field', JSON.stringify(composed));
  assert.equal(composed.items[0].refusal.field, 'lines[0].taxCod');
  w.deps.store.close();
});

test('a caller the verb denies meets the denial and learns nothing of the setting; an unknown book is workspace_not_found', () => {
  const w = world('nfd');
  assert.equal(getAction('invite_member').run(asStudio(w.deps), { workspaceId: w.ws, email: 'nfd@muster.ch', role: 'viewer', idempotencyKey: 'nfd-invite' }).ok, true);
  const answers = ['refuse', 'ignore'].map((value) => {
    setSetting(w, 'mcp.unknown_nested_fields', value);
    return rest({ ...w.deps, actor: 'member:stranger' }, 'post_entry', slipped(w, 'nfd-1'));
  });
  assert.equal(answers[0].error, 'permission_denied', JSON.stringify(answers[0]));
  assert.deepEqual(answers[0], answers[1]);
  assert.equal(JSON.stringify(answers[0]).includes('mcp.unknown_nested_fields'), false);
  assert.equal(rest(asStudio(w.deps), 'post_entry', { ...slipped(w, 'nfd-2'), workspaceId: 'no-such-book' }).error, 'workspace_not_found');
  w.deps.store.close();
});

test('an internal invoke is never screened: an approval replay carries input TILL stored itself', () => {
  const w = world('nfi');
  assert.equal(getAction('post_entry').run(asStudio(w.deps), slipped(w, 'nfi-1')).ok, true);
  w.deps.store.close();
});

test('the nearest name knows the everyday synonyms and looks one object deeper', () => {
  const address = { type: 'object', properties: { street: {}, houseNo: {}, zip: {}, city: {}, country: {} } };
  assert.equal(nestedDidYouMean('strasse', address.properties), 'street');
  assert.equal(nestedDidYouMean('plz', address.properties), 'zip');
  assert.equal(nestedDidYouMean('ort', address.properties), 'city');
  assert.equal(nestedDidYouMean('land', { lang: {}, country: {} }), 'country');
  assert.equal(nestedDidYouMean('plz', { name: {}, address }), 'address.zip');
  assert.equal(nestedDidYouMean('unitPriceRappen', { unitPriceMinor: {}, description: {} }), 'unitPriceMinor');
  assert.equal(nestedDidYouMean('zzzzzz', { name: {} }), null);
  // An object without declared properties, and one that says it takes any key, stay open.
  const schema = { type: 'object', properties: { free: { type: 'object' }, map: { type: 'object', properties: { a: {} }, additionalProperties: true }, rows: { type: 'array', items: address } } };
  assert.deepEqual(unknownNestedFields(schema, { free: { x: 1 }, map: { b: 1 }, rows: [{ plz: '8000' }, null, 'x'] }).map((f) => [f.field, f.didYouMean]), [['rows[0].plz', 'zip']]);
});

test('a field of the wrong type is told first, at every door, and nothing is written', () => {
  const w = world('nt');
  const before = digest(w.deps.store.db);
  const input = { ...slipped(w, 'nt-1'), date: { day: 1 } };
  for (const [door, deps] of [[rest, asStudio(w.deps)], [mcp, asStudio(w.deps)], [rest, asAgent(w.deps)], [mcp, asAgent(w.deps)]]) {
    const res = door(deps, 'post_entry', input);
    assert.deepEqual([res.ok, res.error, res.field], [false, 'invalid_input', 'date'], JSON.stringify(res));
  }
  assert.equal(digest(w.deps.store.db), before);
});

test('a saved map goes back as it was read: the entries a template filled keep their template target', () => {
  const w = world('mt');
  const deps = asStudio(w.deps);
  const call = (name, input) => {
    const r = rest(deps, name, { workspaceId: w.ws, ...input });
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  const plan = (key) => call('migration_create_plan', { sourceSystem: 'csv', cutoverDate: '2020-01-01', localePack: 'ch', idempotencyKey: key }).planId;
  const entries = [{ source: 'Kontokorrent Muster', target: '1020' }, { source: 'Kasse Muster', target: null }];
  const first = plan('mt-p1');
  call('migration_set_map', { planId: first, kind: 'account', entries: [entries[0]], idempotencyKey: 'mt-s1' });
  const { templateId } = call('migration_save_map_template', { planId: first, name: 'Vorlage Muster', sourceSystem: 'csv', kinds: ['account'], idempotencyKey: 'mt-t' });
  const second = plan('mt-p2');
  call('migration_set_map', { planId: second, kind: 'account', entries: entries.map((e) => ({ ...e, target: null })), idempotencyKey: 'mt-s2' });
  call('migration_apply_map_template', { planId: second, templateId, idempotencyKey: 'mt-a' });
  const read = () => {
    const got = call('migration_get_map', { planId: second, kind: 'account' });
    return got.entries ?? got.map.entries;
  };
  const filled = read();
  assert.ok(filled.some((e) => e.templateTarget === '1020'), JSON.stringify(filled));
  call('migration_set_map', { planId: second, kind: 'account', entries: filled.map((e) => (e.source === 'Kasse Muster' ? { ...e, target: '1000' } : e)), idempotencyKey: 'mt-s3' });
  assert.deepEqual(read().map((e) => [e.source, e.target]).sort(), [['Kasse Muster', '1000'], ['Kontokorrent Muster', '1020']]);
});

test('a line read, changed and sent back WHOLE stores the change or refuses: never ok with the old amount', () => {
  const fx = fixture();
  const s = purchasingSeed(fx, 'rb');
  let n = 0;
  const send = (name, input) => rest(asStudio(fx.deps), name, { workspaceId: fx.workspaceId, ...(/_get$/.test(name) ? {} : { idempotencyKey: `rb-${(n += 1)}` }), ...input });
  const order = (line) => {
    const made = send('po_upsert', { supplierContactId: s.vendorId, lines: [{ itemId: s.itemId, ...line }] });
    assert.equal(made.ok, true, JSON.stringify(made));
    return made.poId;
  };
  const lineOf = (poId) => send('po_get', { poId }).lines[0];
  const money = ({ qty, qtyMilli, unitPriceRappen, unitPriceMicro, priceUnit, lineTotalRappen }) => ({ qty, qtyMilli, unitPriceRappen, unitPriceMicro, priceUnit, lineTotalRappen });
  // An unchanged line comes back as it is: a plain price, one finer than a Rappen, a price for 100 pieces, a decimal quantity.
  const lines = [
    { quantityMilli: 2000, unitPriceMinor: 49000 },
    { qtyMilli: 3000, unitPriceMicro: 3_334_567 },
    { qty: 250, unitPriceMinor: 100, priceUnit: 100 },
    { itemId: undefined, description: 'Kabel nach Mass', quantityMilli: 2500, unitPriceMicro: 1_235_000 },
  ];
  for (const line of lines) {
    const poId = order(line);
    const read = lineOf(poId);
    const back = send('po_upsert', { poId, supplierContactId: s.vendorId, lines: [read] });
    assert.equal(back.ok, true, JSON.stringify([line, back]));
    assert.deepEqual(money(lineOf(poId)), money(read));
    // One field changed, in every name the line has: stored, or refused by name.
    for (const change of [{ unitPriceRappen: 45000 }, { unitPriceMinor: 45000 }, { unitPriceMicro: 450_000_000 }, { qty: 5 }, { qtyMilli: 5000 }, { quantityMilli: 5000 }]) {
      const before = lineOf(poId);
      const r = send('po_upsert', { poId, supplierContactId: s.vendorId, lines: [{ ...before, ...change }] });
      assert.equal(r.error, 'invalid_input', JSON.stringify([change, r]));
      assert.match(r.reason, /disagree .*Send only one of them/);
      assert.deepEqual(money(lineOf(poId)), money(before));
    }
    const { qty, qtyMilli, unitPriceRappen, unitPriceMicro, ...rest_ } = read;
    const changed = send('po_upsert', { poId, supplierContactId: s.vendorId, lines: [{ ...rest_, priceUnit: 1, quantityMilli: 5000, unitPriceMinor: 45000 }] });
    assert.equal(changed.ok, true, JSON.stringify(changed));
    assert.deepEqual([lineOf(poId).qtyMilli, lineOf(poId).lineTotalRappen], [5000, 225000]);
  }
  // An item with an expense account of its own: the line answers it, and takes it back.
  const expense = fx.deps.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND type = 'expense' ORDER BY number LIMIT 1").get(fx.workspaceId).id;
  const accountPo = order(lines[0]);
  fx.deps.store.db.prepare('UPDATE po_line SET expense_account_id = ? WHERE workspace_id = ? AND po_id = ?').run(expense, fx.workspaceId, accountPo);
  const withAccount = lineOf(accountPo);
  assert.equal(withAccount.expenseAccountId, expense);
  assert.equal(send('po_upsert', { poId: accountPo, supplierContactId: s.vendorId, lines: [withAccount] }).ok, true);
  const typo = send('po_upsert', { supplierContactId: s.vendorId, lines: [{ ...lineOf(order(lines[0])), unitPrice: 9 }] });
  assert.deepEqual([typo.error, typo.field], ['unknown_field', 'lines[0].unitPrice']);

  const input = SCENARIOS.requisition_upsert(fx);
  const { requisition } = send('requisition_upsert', input);
  const count = () => fx.deps.store.db.prepare('SELECT COUNT(*) AS n FROM requisition').get().n;
  const before = count();
  const saved = send('requisition_upsert', { ...input, id: requisition.id, lines: requisition.lines.map((l) => ({ ...l, qtyMilli: 4000 })) , idempotencyKey: 'rb-req' });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(count(), before, 'the same request, not a second one');
  assert.equal(saved.requisition.lines[0].qtyMilli, 4000);
});

test('a receipt amount: the schema and the engine say the same, and a misspelled currency is told', () => {
  const { value } = getAction('capture_commit').inputSchema.properties.corrections.items.properties;
  assert.ok(value.type.includes('object'));
  assert.match(value.description, /"minor": 5405, "currency": "CHF"/);
  const guard = (v) => engineFieldRefusal('amount', v)?.error ?? null;
  assert.equal(guard({ minor: 5405, currency: 'CHF' }), null);
  assert.equal(guard({ minor: 5405 }), null);
  assert.equal(guard(null), null);
  for (const wrong of [5405, '54.05', { minor: 5405, curency: 'EUR' }, { minor: 54.05, currency: 'CHF' }]) assert.equal(guard(wrong), 'invalid_amount', JSON.stringify(wrong));
});

test('without a readable setting the check refuses, a call that names no book included; a field a read answers is never suggested', () => {
  assert.equal(unknownNestedFieldsMode(undefined), 'refuse');
  assert.equal(unknownNestedFieldsMode({ store: { get db() { throw new Error('unreadable'); } }, workspaceId: 'x' }), 'refuse');
  const w = world('nb');
  const { workspaceId: _book, ...loose } = slipped(w, 'nb-1');
  assert.equal(rest(asStudio(w.deps), 'post_entry', loose).error, 'unknown_field');
  assert.equal(nestedDidYouMean('priceSourc', { priceSource: READ_BACK, name: {} }), null);
  assert.equal(nestedDidYouMean('priceSourc', { priceSource: {}, name: {} }), 'priceSource');
});
