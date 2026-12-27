// D01 §13 (A07b): an act that writes blocked goods free is a draft when an agent makes it; blocking them and every other edit
// stays free. Invented data.
import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { book } from '../sales/so-w0-support.mjs';

const agentOf = (w) => (verb, input) => JSON.parse(callTool({ ...w.ctx, origin: undefined, actor: 'agent' }, verb, { workspaceId: w.workspaceId, idempotencyKey: w.key('ag'), ...input }).content[0].text);
const approve = (w, draft) => getAction('approve_drafted_action').run({ ...w.ctx, origin: undefined }, { workspaceId: w.workspaceId, actionId: draft.actionId });
const free = (w, itemId) => w.must('item_stock', { itemId }).figures.find((f) => f.key === 'free').qty;

function tracked(mode) {
  const w = book({ at: '2026-12-21T09:00:00.000Z' });
  const itemId = w.must('create_item', { name: 'Kabel', defaultUnitPriceMinor: 150, defaultTaxCode: 'UST81', trackStock: true, idempotencyKey: w.key('i') }).item.id;
  w.must('item_set_tracking_mode', { itemId, mode, idempotencyKey: w.key('m') });
  const locationId = w.must('stock_location_upsert', { name: 'Winterthur', idempotencyKey: w.key('l') }).location.id;
  const put = (more, qty) => w.must('stock_move', { itemId, locationId, qty, reason: 'receipt', unitCostMinor: 80, movedAt: '2026-12-01', idempotencyKey: w.key('in'), ...more });
  return { w, itemId, put, agent: agentOf(w) };
}

test('a held or expired lot: the agent may block it, a person releases it', () => {
  for (const status of ['held', 'expired']) {
    const { w, itemId, put, agent } = tracked('lot');
    const lotId = w.must('lot_create', { itemId, number: 'K-1', idempotencyKey: w.key('lot') }).lot.id;
    put({ lotId }, 10);
    assert.equal(agent('lot_set_status', { lotId, status }).ok, true, 'blocking stays free');
    assert.equal(free(w, itemId), 0);
    const other = status === 'held' ? 'expired' : 'held';
    assert.equal(agent('lot_set_status', { lotId, status: other }).drafted, undefined, 'from one block to the other frees nothing');
    const draft = agent('lot_set_status', { lotId, status: 'open' });
    assert.deepEqual([draft.drafted, draft.dialCapability], [true, 'stock'], JSON.stringify(draft));
    assert.deepEqual(w.must('list_drafted_actions', {}).actions[0].payloadLabels, { lotId: 'K-1 · Kabel' }, 'the card names the lot and its item, never the id');
    assert.equal(free(w, itemId), 0);
    assert.equal(approve(w, draft).ok, true);
    assert.equal(free(w, itemId), 10);
    assert.equal(agent('lot_set_status', { lotId, status: 'open' }).drafted, undefined, 'nothing to free');
  }
});

test('a hold set before the goods arrive is not lifted by closing or archiving the empty lot first', () => {
  for (const status of ['held', 'expired']) for (const way of ['closed', 'archived', 'lot_archive']) {
    const { w, itemId, put, agent } = tracked('lot');
    const lotId = w.must('lot_create', { itemId, number: 'K-1', idempotencyKey: w.key('lot') }).lot.id;
    w.must('lot_set_status', { lotId, status, idempotencyKey: w.key('h') });
    assert.equal(way === 'lot_archive' ? agent(way, { lotId }).ok : agent('lot_set_status', { lotId, status: way }).ok, true);
    assert.equal(agent('lot_set_status', { lotId, status: 'open' }).drafted, true, `${status} ${way}`);
    put({ lotId }, 10);
    assert.equal(free(w, itemId), 0);
  }
  const { w, itemId, agent } = tracked('serial');
  const serialId = w.must('serial_create', { itemId, number: 'SN-1', idempotencyKey: w.key('sn') }).serial.id;
  w.must('serial_set_status', { serialId, status: 'scrapped', idempotencyKey: w.key('s') });
  assert.equal(agent('serial_archive', { serialId }).ok, true);
  assert.equal(agent('serial_set_status', { serialId, status: 'available' }).drafted, true);
});

test('a later last day, or none, is a person\'s; an earlier one, a first one and every other field are not', () => {
  const { w, itemId, put, agent } = tracked('lot');
  const lotId = w.must('lot_create', { itemId, number: 'K-1', idempotencyKey: w.key('lot') }).lot.id;
  put({ lotId }, 10);
  const patch = (p) => agent('lot_update', { lotId, patch: p });
  assert.equal(patch({ expiryDate: null }).drafted, undefined, 'no day to take away');
  assert.equal(patch({ expiryDate: '2027-03-31' }).drafted, undefined, 'a first day');
  assert.equal(patch({ expiryDate: '2026-11-30' }).drafted, undefined, 'an earlier day');
  assert.equal(patch({ notes: 'Rolle 4' }).drafted, undefined);
  assert.equal(patch({ expiryDate: '2026-11-30', notes: 'gleicher Tag' }).drafted, undefined);
  assert.equal(free(w, itemId), 0);
  assert.equal(patch({ expiryDate: null }).ok === true && free(w, itemId) > 0, false, 'taking the day away');
  const later = patch({ expiryDate: '2027-06-30' });
  assert.deepEqual([later.drafted, later.dialCapability], [true, 'stock'], JSON.stringify(later));
  assert.equal(free(w, itemId), 0);
  assert.equal(approve(w, later).ok, true);
  assert.equal(free(w, itemId), 10);
});

test('a lot changed since the draft is not released on the old word', () => {
  const { w, itemId, put, agent } = tracked('lot');
  const lotId = w.must('lot_create', { itemId, number: 'K-1', idempotencyKey: w.key('lot') }).lot.id;
  put({ lotId }, 10);
  w.must('lot_set_status', { lotId, status: 'held', idempotencyKey: w.key('h') });
  const draft = agent('lot_set_status', { lotId, status: 'open' });
  w.must('lot_update', { lotId, patch: { notes: 'Wasserschaden, nicht freigeben' }, idempotencyKey: w.key('n') });
  assert.equal(approve(w, draft).error, 'vorschlag_stale');
  assert.equal(free(w, itemId), 0);
});

test('a scrapped serial is taken back by a person', () => {
  const { w, itemId, put, agent } = tracked('serial');
  const serialId = w.must('serial_create', { itemId, number: 'SN-1', idempotencyKey: w.key('sn') }).serial.id;
  put({ serialId }, 1);
  assert.equal(agent('serial_set_status', { serialId, status: 'reserved' }).drafted, undefined);
  assert.equal(agent('serial_set_status', { serialId, status: 'scrapped' }).drafted, undefined, 'scrapping stays free');
  assert.equal(free(w, itemId), 0);
  for (const status of ['available', 'returned']) {
    const draft = agent('serial_set_status', { serialId, status });
    assert.deepEqual(w.must('list_drafted_actions', {}).actions[0].payloadLabels, { serialId: 'SN-1 · Kabel' });
    assert.deepEqual([draft.drafted, draft.dialCapability], [true, 'stock'], status);
  }
  assert.equal(free(w, itemId), 0);
});

test('a direct delivery is opened again by a person, an order for our own shelf by the agent', () => {
  const { w, itemId, agent } = tracked('none');
  for (const key of ['purchasing.dropship', 'purchasing.allow_reopen']) w.must('settings_set', { key, value: true, idempotencyKey: w.key('s') });
  w.must('update_item', { itemId, patch: { costPriceMinor: 80 } }); // an order without a price is not sent
  const supplierContactId = w.must('create_contact', { name: 'Muster Kabel AG', partyRole: 'vendor', idempotencyKey: w.key('v') }).contact.id;
  const close = (poId) => {
    w.must('po_send', { poId, idempotencyKey: w.key('send') });
    w.must('po_close_short', { poId, idempotencyKey: w.key('close') });
    return poId;
  };
  const own = close(w.must('po_upsert', { supplierContactId, lines: [{ itemId, qty: 5, unitPriceRappen: 80 }], idempotencyKey: w.key('po') }).poId);
  const so = w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId, quantityMilli: 5000 }], idempotencyKey: w.key('so') }).salesOrder.id;
  w.must('sales_order_confirm', { salesOrderId: so, idempotencyKey: w.key('c') });
  const direct = close(w.must('po_draft_from_sales_order', { salesOrderId: so, supplierContactId, dropship: true, idempotencyKey: w.key('d') }).poId);
  const reopen = (poId) => agent('po_reopen', { poId, reason: 'Rest kommt doch' });
  const opened = reopen(own);
  assert.deepEqual([opened.ok, opened.drafted], [true, undefined], 'our own order, as before');
  const draft = reopen(direct);
  assert.deepEqual([draft.drafted, draft.dialCapability], [true, 'send'], JSON.stringify(draft));
  assert.equal(w.must('po_get', { poId: direct }).po?.status ?? w.must('po_get', { poId: direct }).status, 'closed');
});

test('a piece that is still here is not archived, whoever asks, and an archived one of an older book is blocked, not free', () => {
  const { w, itemId, put, agent } = tracked('serial');
  const serialId = w.must('serial_create', { itemId, number: 'SN-1', idempotencyKey: w.key('sn') }).serial.id;
  put({ serialId }, 1);
  w.must('serial_set_status', { serialId, status: 'scrapped', idempotencyKey: w.key('s') });
  for (const run of [agent, (verb, input) => w.run(verb, { ...input, idempotencyKey: w.key('p') })]) {
    assert.equal(run('serial_archive', { serialId }).error, 'serial_has_balance');
    assert.equal(run('serial_set_status', { serialId, status: 'archived' }).error, 'serial_has_balance', 'at once, not as a draft nobody can approve');
  }
  assert.equal(free(w, itemId), 0);
  // What a TILL before this could leave behind.
  w.ctx.store.db.prepare("UPDATE serial SET status = 'archived' WHERE id = ?").run(serialId);
  const blocked = w.must('item_stock', { itemId }).figures.find((f) => f.key === 'blocked');
  assert.deepEqual([blocked.qty, free(w, itemId)], [1, 0]);
  assert.equal(agent('serial_set_status', { serialId, status: 'available' }).drafted, true);
  // Booked out as scrap, it is archived.
  w.ctx.store.db.prepare("UPDATE serial SET status = 'scrapped' WHERE id = ?").run(serialId);
  put({ serialId, reason: 'issue', movedAt: '2026-12-02', unitCostMinor: undefined }, -1);
  assert.equal(agent('serial_archive', { serialId }).ok, true);
});

test('a lot whose goods leave only next week is not archived today; one of an older book is blocked', () => {
  const { w, itemId, put, agent } = tracked('lot');
  const lotId = w.must('lot_create', { itemId, number: 'K-1', idempotencyKey: w.key('lot') }).lot.id;
  put({ lotId }, 10);
  put({ lotId, reason: 'issue', movedAt: '2026-12-28', unitCostMinor: undefined }, -10);
  w.must('lot_set_status', { lotId, status: 'held', idempotencyKey: w.key('h') });
  assert.equal(agent('lot_archive', { lotId }).error, 'lot_has_balance');
  for (const status of ['closed', 'archived']) assert.equal(agent('lot_set_status', { lotId, status }).error, 'lot_has_balance', status);
  // Nothing here today, goods booked in and out later: still in use.
  const next = w.must('lot_create', { itemId, number: 'K-2', idempotencyKey: w.key('lot') }).lot.id;
  put({ lotId: next, movedAt: '2026-12-26' }, 5);
  put({ lotId: next, reason: 'issue', movedAt: '2026-12-29', unitCostMinor: undefined }, -5);
  assert.equal(agent('lot_archive', { lotId: next }).error, 'lot_has_balance');
  for (const status of ['closed', 'archived']) {
    w.ctx.store.db.prepare('UPDATE lot SET status = ? WHERE id = ?').run(status, lotId);
    assert.ok(free(w, itemId) <= 0, status);
    assert.equal(agent('lot_set_status', { lotId, status: 'open' }).drafted, true, status);
  }
});

test('the same over REST, and each draft holds what the person saw', () => {
  const { w, itemId, put } = tracked('lot');
  const lotId = w.must('lot_create', { itemId, number: 'K-1', expiryDate: '2026-11-30', idempotencyKey: w.key('lot') }).lot.id;
  put({ lotId }, 10);
  const rest = (verb, input) => handleRest(verb, { workspaceId: w.workspaceId, idempotencyKey: w.key('r'), ...input }, { ...w.ctx, actor: 'agent', origin: undefined }).body;
  const later = rest('lot_update', { lotId, patch: { expiryDate: '2027-06-30' } });
  assert.equal(later.drafted, true, JSON.stringify(later));
  w.must('lot_update', { lotId, patch: { notes: 'riecht' }, idempotencyKey: w.key('n') });
  assert.equal(approve(w, later).error, 'vorschlag_stale');
  const s = tracked('serial');
  const serialId = s.w.must('serial_create', { itemId: s.itemId, number: 'SN-1', idempotencyKey: s.w.key('sn') }).serial.id;
  s.put({ serialId }, 1);
  s.w.must('serial_set_status', { serialId, status: 'scrapped', idempotencyKey: s.w.key('x') });
  const back = s.agent('serial_set_status', { serialId, status: 'available' });
  s.w.must('serial_update', { serialId, patch: { notes: 'Riss im Gehäuse' }, idempotencyKey: s.w.key('n') });
  assert.equal(approve(s.w, back).error, 'vorschlag_stale');
});

test('an automation rule is no way round: `customize` on auto lets no agent switch on a rule that frees goods', () => {
  const { w, itemId, put, agent } = tracked('lot');
  const lotId = w.must('lot_create', { itemId, number: 'K-1', idempotencyKey: w.key('lot') }).lot.id;
  put({ lotId }, 10);
  w.must('set_agent_dial', { capability: 'customize', level: 'auto', idempotencyKey: w.key('d') });
  const rule = (tool, inputTemplate) => {
    const made = agent('create_automation_rule', { name: `Regel ${w.key('n')}`, trigger: { event: 'contact.created' }, action: { tool, inputTemplate }, enabled: false });
    assert.equal(made.ok, true, JSON.stringify(made));
    return agent('enable_automation_rule', { ruleId: made.ruleId ?? made.rule.ruleId });
  };
  // The lot is open: whether the rule will free something is not known yet.
  for (const [tool, input, dial] of [
    ['lot_set_status', { lotId, status: 'open' }, 'stock'],
    ['lot_update', { lotId, patch: { expiryDate: '2027-06-30' } }, 'stock'],
    ['serial_set_status', { serialId: 'serial_1', status: 'available' }, 'stock'],
    ['po_reopen', { poId: 'po_1', reason: 'Rest' }, 'send'],
  ]) {
    const r = rule(tool, input);
    assert.deepEqual([r.drafted, r.dialCapability], [true, dial], `${tool} ${JSON.stringify(r)}`);
  }
  assert.equal(rule('lot_set_status', { lotId, status: 'held' }).drafted, undefined, 'a rule that blocks stays free');
});
