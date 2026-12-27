/**
 * D02 section 7h: the places of an agreement (docs/planning/design/agreement-places-paper.md). The engine never fills a place
 * in: a call-off line goes where it says, else where the order goes, and every read says when that is not what was agreed.
 * SYNTHETIC BY CONSTRUCTION (invented towns).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { makeContext } from '../../dist/core/context.js';
import { enqueueDraftedAction, listDraftedActions } from '../../dist/core/agent/draftedActions.js';
import { mintWorkspace } from '../api/support.mjs';
import { world } from './purchase-world.mjs';

/** @typedef {Record<string, any>} Row */
const PLACES = 'purchasing.line_places';
const UNNAMED = 'purchasing.agreement_line_unnamed';

/**
 * An agreement of `spec` lines [quantity, price, place], sent.
 * @param {string} key
 * @param {[number, number, string | null][]} [spec]
 * @param {Record<string, unknown>} [settings]
 */
function setup(key, spec = [[100, 190, 'nord'], [50, 170, 'sued']], settings = {}) {
  const s = world(`ap-${key}`, { factor: 1, price: 200, settings: { [PLACES]: true, 'purchasing.allow_delete_draft': true, ...settings } });
  const nord = s.must('stock_location_upsert', { name: 'Lager Nord' }).location.id;
  const sued = s.must('stock_location_upsert', { name: 'Lager Süd' }).location.id;
  /** @type {Row} */
  const at = { nord, sued, hq: s.location };
  const word = (/** @type {unknown} */ id) => (id === null || id === undefined ? null : (Object.keys(at).find((k) => at[k] === id) ?? 'unknown'));
  const placed = (/** @type {string | null | undefined} */ w) => (w === undefined ? {} : { locationId: w === null ? null : at[w] });
  const blanketId = s.must('po_upsert', {
    supplierContactId: s.vendor, kind: 'blanket', validFrom: '2020-01-01', validTo: '2099-12-31',
    lines: spec.map(([qty, unitPriceRappen, w]) => ({ itemId: s.item, qty, unitPriceRappen, taxCode: 'VST-M', ...(w === null ? {} : placed(w)) })),
  }).poId;
  s.must('po_send', { poId: blanketId });
  const linesOf = (/** @type {string} */ poId) => /** @type {Row[]} */ (s.read('po_get', { poId }).lines);
  const ids = linesOf(blanketId).map((l) => l.id);
  /** [stored place, agreed place, said] of each line. */
  const said = (/** @type {string} */ poId) => linesOf(poId).map((l) => [word(l.locationId), word(l.agreedLocationId), l.agreedPlaceDiffers]);
  const line = (/** @type {Row} */ l) => ({ itemId: s.item, taxCode: 'VST-M', ...l });
  const tryCallOff = (/** @type {Row[]} */ lines, /** @type {Row} */ head = {}) => s.run('po_upsert', { supplierContactId: s.vendor, blanketId, lines: lines.map(line), idempotencyKey: s.k(), ...head });
  const callOff = (/** @type {Row[]} */ lines, /** @type {Row} */ head = {}) => {
    const r = tryCallOff(lines, head);
    assert.equal(r.ok, true, JSON.stringify(r));
    return r;
  };
  const edit = (/** @type {string} */ poId, /** @type {Row} */ input) => s.must('po_upsert', { poId, ...input });
  const codes = (/** @type {Row} */ r) => (r.warnings ?? []).map((/** @type {Row} */ w) => w.code);
  const stockAt = () => Object.fromEntries(Object.entries(at).map(([w, id]) => [w, s.one('SELECT COALESCE(SUM(qty), 0) AS q FROM stock_movement WHERE workspace_id = ? AND location_id = ?', s.workspaceId, id).q]));
  /** Sends the order, receives it whole through a receipt at `hq`, and answers what each place got by it. */
  const arrives = (/** @type {string} */ poId) => {
    const before = stockAt();
    if (s.read('po_get', { poId }).po.status === 'draft') s.must('po_send', { poId });
    const grId = s.must('goods_receipt_create', { poId, receivedAt: '2026-07-16', defaultLocationId: s.read('po_get', { poId }).po.locationId ?? s.location }).goodsReceipt.id;
    s.must('goods_receipt_upsert_lines', { grId, ops: linesOf(poId).map((l) => ({ op: 'add', poLineId: l.id, qty: l.qty })) });
    s.must('goods_receipt_post', { grId });
    const after = stockAt();
    return Object.fromEntries(Object.keys(at).map((w) => [w, after[w] - before[w]]).filter(([, q]) => q !== 0));
  };
  const amend = (/** @type {string} */ poId, /** @type {Row[]} */ changes) => {
    const amendmentId = s.must('po_amendment_start', { poId, reason: 'umziehen' }).amendment.id;
    s.must('po_amendment_update_lines', { amendmentId, changes });
    return s.run('po_amendment_apply', { amendmentId, idempotencyKey: s.k() });
  };
  /** An agent's waiting act, as its card says it. */
  const card = (/** @type {string} */ actionTool, /** @type {Row} */ payload) => {
    const ctx = (/** @type {string} */ actor) => makeContext(s.deps.store, { workspaceId: s.workspaceId, actor, clock: s.deps.clock, ids: s.deps.ids, origin: /** @type {any} */ ({ kind: 'host' }) });
    const r = /** @type {any} */ (enqueueDraftedAction(ctx('agent'), { actionTool, payload: { workspaceId: s.workspaceId, idempotencyKey: s.k(), ...payload } }));
    return /** @type {any} */ (listDraftedActions(ctx('studio'), {})).actions.find((/** @type {Row} */ a) => a.actionId === r.actionId).otherPlaces;
  };
  const archive = (/** @type {string} */ w) => s.db.prepare('UPDATE stock_location SET archived = 1 WHERE workspace_id = ? AND id = ?').run(s.workspaceId, at[w]);
  return { ...s, at, word, placed, blanketId, ids, linesOf, said, line, tryCallOff, callOff, edit, codes, arrives, amend, card, archive };
}

/** Said place of the line, place of the order: what is stored, what is said of it, where the goods arrive. The agreed place is `nord`. */
const CASES = /** @type {const} */ ([
  { name: 'the agreed place', line: 'nord', head: null, differs: false, goes: 'nord' },
  { name: 'the agreed place, the order goes elsewhere', line: 'nord', head: 'sued', differs: false, goes: 'nord' },
  { name: 'another place', line: 'sued', head: null, differs: true, goes: 'sued' },
  { name: 'another place, the order goes to the agreed one', line: 'sued', head: 'nord', differs: true, goes: 'sued' },
  { name: 'none', line: null, head: null, differs: null, goes: 'hq' },
  { name: 'none, the order goes to the agreed one', line: null, head: 'nord', differs: false, goes: 'nord' },
  { name: 'none, the order goes elsewhere', line: null, head: 'sued', differs: true, goes: 'sued' },
]);

test('the agreement shows its places, moves no goods, and a call-off line reads the agreed one', () => {
  const s = setup('read', undefined, { 'purchasing.reorder_by_location': true });
  const got = s.read('po_get', { poId: s.blanketId });
  assert.deepEqual(got.lines.map((/** @type {Row} */ l) => l.locationName), ['Lager Nord', 'Lager Süd']);
  assert.deepEqual(got.blanket.lines.map((/** @type {Row} */ l) => [s.word(l.locationId), l.locationName]), [['nord', 'Lager Nord'], ['sued', 'Lager Süd']]);
  assert.ok(Buffer.from(s.read('po_render', { poId: s.blanketId }).contentBase64, 'base64').toString('latin1').includes('Lager Nord'));
  for (const w of ['nord', 'sued']) s.must('reorder_policy_set', { itemId: s.item, locationId: s.at[w], reorderPointQty: 10 });
  assert.deepEqual(s.list().map((/** @type {Row} */ l) => l.incomingQty), [0, 0]);
  const ask = { supplierContactId: s.vendor, itemId: s.item, qty: 6, blanketId: s.blanketId, currency: 'CHF' };
  assert.equal(s.word(s.read('po_line_suggest', { ...ask, blanketLineId: s.ids[1] }).locationId), 'sued');
  const open = s.read('po_line_suggest', ask);
  assert.equal('locationId' in open, false, 'the line was not named, so its place is not proposed');
  assert.deepEqual(s.codes(open), ['agreement_line_assumed']);
  const none = setup('read2', [[100, 190, null]]);
  assert.equal(none.read('po_line_suggest', { supplierContactId: none.vendor, itemId: none.item, blanketId: none.blanketId, blanketLineId: none.ids[0], currency: 'CHF' }).locationId, null);
  assert.equal(none.read('po_get', { poId: none.blanketId }).blanket.lines[0].locationId, null);
});

test('every way a call-off line is written, times every place it can say: stored, said, arrived', () => {
  const s = setup('table');
  /** Each writer gets a draft call-off and answers the order that then stands. */
  const writers = /** @type {Record<string, (poId: string, c: typeof CASES[number]) => string>} */ ({
    'as it was made': (poId) => poId,
    'read whole and sent back whole': (poId) => s.edit(poId, { lines: s.linesOf(poId) }).poId,
    'a changed quantity, the place said again': (poId, c) => s.edit(poId, { lines: [s.line({ qty: 7, blanketLineId: s.ids[0], ...s.placed(c.line) })] }).poId,
    'a changed note only': (poId) => s.edit(poId, { note: 'eilig' }).poId,
    'its own amendment, another quantity': (poId) => {
      s.must('po_send', { poId });
      assert.equal(s.amend(poId, [{ op: 'change', poLineId: s.linesOf(poId)[0].id, qty: 8 }]).ok, true);
      return poId;
    },
    'the agreement moved nothing by another price': (poId) => {
      assert.equal(s.amend(s.blanketId, [{ op: 'change', poLineId: s.ids[1], unitPriceRappen: 170 + (writes += 1) }]).ok, true);
      return poId;
    },
  });
  let writes = 0;
  for (const [writer, write] of Object.entries(writers)) {
    for (const c of CASES) {
      const poId = write(s.callOff([{ qty: 5, blanketLineId: s.ids[0], ...s.placed(c.line) }], c.head === null ? {} : s.placed(c.head)).poId, c);
      const name = `${writer}: ${c.name}`;
      assert.deepEqual(s.said(poId), [[c.line, 'nord', c.differs]], name);
      if (s.read('po_get', { poId }).po.status === 'draft') {
        const advice = s.read('po_advice', { poId }).lines[0];
        assert.deepEqual([s.word(advice.agreedLocationId), advice.agreedPlaceDiffers], ['nord', c.differs], name);
        const expected = c.differs === false ? undefined : [{ position: 1, item: 'Kabelbinder', agreed: 'Lager Nord', goesTo: c.differs === null ? null : 'Lager Süd' }];
        assert.deepEqual(s.card('po_send', { poId }), expected, name);
      }
      assert.deepEqual(Object.keys(s.arrives(poId)), [c.goes], name);
      s.must('po_cancel', { poId: s.callOff([{ qty: 1, blanketLineId: s.ids[0] }]).poId });
    }
  }
});

test('the card of a waiting po_upsert says what the save would: new, edited, head only', () => {
  const s = setup('card');
  const nowhere = [{ position: 1, item: 'Kabelbinder', agreed: 'Lager Nord', goesTo: null }];
  for (const c of CASES) {
    const lines = [s.line({ qty: 5, blanketLineId: s.ids[0], ...s.placed(c.line) })];
    const head = c.head === null ? {} : s.placed(c.head);
    const expected = c.differs === false ? undefined : c.differs === null ? nowhere : [{ ...nowhere[0], goesTo: 'Lager Süd' }];
    assert.deepEqual(s.card('po_upsert', { supplierContactId: s.vendor, blanketId: s.blanketId, lines, ...head }), expected, c.name);
    const poId = s.callOff([{ qty: 5, blanketLineId: s.ids[0], locationId: s.at.nord }]).poId;
    assert.deepEqual(s.card('po_upsert', { poId, lines, ...head }), expected, `edit: ${c.name}`);
  }
  const { poId } = s.callOff([{ qty: 5, blanketLineId: s.ids[0] }], { locationId: s.at.nord });
  assert.deepEqual(s.card('po_upsert', { poId, locationId: s.at.sued }), [{ ...nowhere[0], goesTo: 'Lager Süd' }]);
  assert.deepEqual(s.card('po_upsert', { poId, locationId: null }), nowhere);
  assert.equal(s.card('po_upsert', { poId, note: 'x' }), undefined);
  assert.equal(s.card('po_upsert', { poId, deliverToKind: 'customer', deliverToContactId: s.customer }), undefined);
  assert.deepEqual(s.card('po_upsert', { poId, lines: [s.line({ qty: 5 })], locationId: null }), nowhere, 'an unnamed line draws on the first one of its item');
  assert.equal(s.card('po_upsert', { poId: 'po_nowhere', supplierContactId: s.vendor, blanketId: s.blanketId, lines: [s.line({ qty: 5, blanketLineId: s.ids[0] })] }), undefined, 'refused by the save');
  assert.equal(s.card('po_send', { poId: s.draft({ qty: 3, locationId: s.at.sued }) }), undefined, 'an ordinary order has nothing agreed');
});

/** What an answer says of lost places: [position, place] by id, then [positions], [[stored position, quantity, place]]. */
const lostIn = (/** @type {Row} */ r) => (r.warnings ?? []).flatMap((/** @type {Row} */ w) =>
  w.code === 'line_place_cleared' ? [[w.position, w.previousName]]
  : w.code === 'line_places_left_out' ? [w.positions, w.had.map((/** @type {Row} */ h) => [h.position, h.qty, h.previousName])] : []);

test('an edit that names no place takes it away and says so; null takes it away without a word', () => {
  const s = setup('edit');
  const start = () => s.callOff([{ qty: 6, blanketLineId: s.ids[0], locationId: s.at.nord }]).poId;
  const poId = start();
  const lost = s.edit(poId, { lines: [s.line({ qty: 7, blanketLineId: s.ids[0] })] });
  assert.deepEqual(lost.warnings, [{ code: 'line_places_left_out', positions: [1], had: [{ position: 1, itemId: s.item, description: s.linesOf(poId)[0]?.description ?? null, qty: 6, previous: s.at.nord, previousName: 'Lager Nord' }] }]);
  assert.deepEqual(s.said(poId), [[null, 'nord', null]], 'nothing comes back by itself');
  assert.deepEqual(s.edit(poId, { lines: [s.line({ qty: 8, blanketLineId: s.ids[0] })] }).warnings, [], 'there is none to lose any more');
  const byId = start();
  assert.deepEqual(s.edit(byId, { lines: [s.line({ qty: 7, blanketLineId: s.ids[0], id: s.linesOf(byId)[0]?.id })] }).warnings, [{ code: 'line_place_cleared', position: 1, previous: s.at.nord, previousName: 'Lager Nord' }]);
  for (const locationId of [null, '', s.at.sued]) assert.deepEqual(s.edit(start(), { lines: [s.line({ qty: 7, blanketLineId: s.ids[0], locationId })] }).warnings, [], String(locationId));
  const agreed = s.draft({ qty: 6, locationId: s.at.sued }, { kind: 'blanket' });
  assert.deepEqual(lostIn(s.edit(agreed, { lines: [s.line({ qty: 7 })] })), [[1], [[1, 6, 'Lager Süd']]]);
});

const projectIn = (/** @type {Row} */ s, /** @type {string} */ name) => { const r = s.must('project_create', { name, contactId: s.customer }); const id = r.project?.id ?? r.projectId; assert.equal(typeof id, 'string'); return id; };

test('the notice of a lost place says what is known: by id the line, else what the order had', () => {
  const s = setup('lost');
  const [N, S] = ['Lager Nord', 'Lager Süd'];
  const text = (/** @type {string} */ description, /** @type {number} */ qty, /** @type {Row} */ o = {}) => ({ description, qty, unitPriceRappen: 500, itemId: undefined, ...o });
  const bare = s.must('create_item', { name: 'Neuheit', unit: 'piece', defaultUnitPriceMinor: 900, trackStock: true }).item.id;
  const box = { purchaseUnit: 'Karton', purchaseFactor: 12 };
  const [A, B] = [projectIn(s, 'A'), projectIn(s, 'B')];
  /** Stored lines, the lines sent (`of`: with the id of that stored line), and what is said. @type {[string, boolean, Row[], Row[], unknown[]][]} */
  const cases = [
    ['a call-off, only the second is sent', true, [{ qty: 10, a: 0, w: 'nord' }, { qty: 5, a: 1, w: 'sued' }], [{ qty: 5, a: 1 }], [[1], [[1, 10, N], [2, 5, S]]]],
    ['the agreement line not named', true, [{ qty: 10, a: 0, w: 'nord' }, { qty: 5, a: 1 }], [{ qty: 5, unitPriceRappen: 170 }], []],
    ['another agreement line named than it stood on', true, [{ qty: 10, a: 0, w: 'nord' }, { qty: 5, a: 1 }], [{ qty: 5, a: 0, unitPriceRappen: 170 }], [[1], [[1, 10, N]]]],
    ['the line without a place stands, the other is out', false, [{ qty: 10, w: 'nord' }, { qty: 5 }], [{ qty: 5 }], []],
    ['both stand, one lost its place', false, [{ qty: 10, w: 'nord' }, { qty: 5 }], [{ qty: 5 }, { qty: 10 }], [[1, 2], [[1, 10, N]]]],
    ['a place moved to the other line', false, [{ qty: 10, w: 'nord' }, { qty: 5 }], [{ qty: 10 }, { qty: 5, w: 'nord' }], [[1], [[1, 10, N]]]],
    ['one of two equal lines kept its place', false, [{ qty: 5, w: 'nord' }, { qty: 5, w: 'sued' }], [{ qty: 5, w: 'nord' }, { qty: 5 }], [[2], [[2, 5, S]]]],
    ['of two equal lines only one had a place', false, [{ qty: 5, w: 'nord' }, { qty: 5 }], [{ qty: 5 }], [[1], [[1, 5, N]]]],
    ['a new line equal to the one that stands', false, [{ qty: 10, w: 'nord' }, { qty: 5 }], [{ qty: 5 }, { qty: 5 }], [[1, 2], [[1, 10, N]]]],
    ['a new line beside the one that stands with its place', false, [{ qty: 10, w: 'nord' }], [{ qty: 3 }, { qty: 10, w: 'nord' }], []],
    ['by id, whatever changed', false, [{ qty: 10, w: 'nord' }, { qty: 5 }], [{ qty: 5, of: 0 }], [[1, N]]],
    ['by id nothing lost', false, [{ qty: 10, w: 'nord' }, { qty: 5 }], [{ qty: 10, of: 1 }], []],
    ['one by id, one without', false, [{ qty: 10, w: 'nord' }, { qty: 5, w: 'sued' }], [{ qty: 5, of: 1 }, { qty: 3 }], [[1, S], [2], [[1, 10, N]]]],
    ['a line settled by its id answers for no other', false, [{ qty: 5, w: 'nord' }, { qty: 1, w: 'nord' }], [{ qty: 10 }, { qty: 5, w: 'nord', of: 1 }], [[1], [[1, 5, N]]]],
    ['the purchase unit tells them apart', false, [{ qty: 10, unitPriceRappen: 5000, ...box, w: 'nord' }, { qty: 5, unitPriceRappen: 5000, purchaseFactor: 1 }], [{ qty: 5, unitPriceRappen: 5000, ...box }], [[1], [[1, 10, N]]]],
    ['the VAT code tells them apart', false, [{ qty: 10, w: 'nord' }, { qty: 5, taxCode: 'VST-I' }], [{ qty: 5 }], [[1], [[1, 10, N]]]],
    ['no price yet is not 0.00', false, [{ itemId: bare, qty: 10, w: 'nord' }, { itemId: bare, qty: 5, unitPriceRappen: 0 }], [{ itemId: bare, qty: 5 }], [[1], [[1, 10, N]]]],
    ['and 0.00 is not no price', false, [{ itemId: bare, qty: 10, unitPriceRappen: 0, w: 'nord' }, { itemId: bare, qty: 5 }], [{ itemId: bare, qty: 5, unitPriceRappen: 0 }], [[1], [[1, 10, N]]]],
    ['a VAT code not named says nothing', false, [{ qty: 10, w: 'nord' }, { qty: 5 }], [{ qty: 5, taxCode: undefined }], []],
    ['the article number tells them apart', false, [{ qty: 10, w: 'nord' }, { qty: 5, supplierSku: 'L-2' }], [{ qty: 5, supplierSku: 'L-1' }], [[1], [[1, 10, N]]]],
    ['each changed, one until it reads like the other', false, [{ qty: 10, w: 'nord' }, { qty: 5 }], [{ qty: 5 }, { qty: 7 }], [[1, 2], [[1, 10, N]]]],
    ['an id used twice', false, [{ qty: 10, w: 'nord' }, { qty: 5, w: 'sued' }], [{ qty: 10, of: 0 }, { qty: 5, of: 0 }], [[1, N], [2], [[2, 5, S]]]],
    ['free text, its quantity changed, the other out', false, [text('Montage', 1, { w: 'nord' }), text('Transport', 2)], [text('Montage', 2)], [[1], [[1, 1, N]]]],
    ['free text, the one with the place is out', false, [text('Montage', 1, { w: 'nord' }), text('Transport', 2)], [text('Transport', 2)], []],
    ['a line of the item and free text are two things', false, [{ qty: 10, w: 'nord' }], [text('Montage', 1), { qty: 10, w: 'nord' }], []],
    ['the line with the place out, free text new', false, [{ qty: 10, w: 'nord' }], [text('Montage', 1)], []],
    ['the day tells them apart', false, [{ qty: 5, w: 'nord', expectedOn: '2037-01-12' }, { qty: 5, expectedOn: '2037-01-19' }], [{ qty: 5, expectedOn: '2037-01-19' }], []],
    ['the day changed', false, [{ qty: 5, w: 'nord', expectedOn: '2037-01-12' }, { qty: 5, expectedOn: '2037-01-19' }], [{ qty: 5, expectedOn: '2037-01-26' }], [[1], [[1, 5, N]]]],
    ['the project tells them apart', false, [{ qty: 5, w: 'nord', projectId: A }, { qty: 5, projectId: B }], [{ qty: 5, projectId: B }], []],
    ['the price changed', false, [{ qty: 5, w: 'nord' }, { qty: 5, unitPriceRappen: 220 }], [{ qty: 5, unitPriceRappen: 230 }], [[1], [[1, 5, N]]]],
  ];
  s.set('purchasing.line_dates', true);
  for (const [name, isCallOff, stored, sent, expected] of cases) {
    const lineOf = (/** @type {Row} */ { a, w, of: _of, ...l }) => s.line({ ...l, ...(a === undefined ? {} : { blanketLineId: s.ids[a] }), ...(w === undefined ? {} : s.placed(w)) });
    const poId = s.must('po_upsert', { supplierContactId: s.vendor, ...(isCallOff ? { blanketId: s.blanketId } : {}), lines: stored.map(lineOf) }).poId;
    const rows = s.linesOf(poId);
    const r = s.edit(poId, { lines: sent.map((l) => ({ ...lineOf(l), ...(l.of === undefined ? {} : { id: rows[l.of]?.id }) })) });
    assert.deepEqual(lostIn(r), expected, name);
    s.must('po_delete', { poId });
  }
});

test('the notice of a lost place against random edits: never false, and silent only where the call cannot tell', () => {
  const s = setup('random');
  s.set('purchasing.line_dates', true);
  const projects = [undefined, projectIn(s, 'A'), projectIn(s, 'B')];
  let seed = 20370112;
  const pick = (/** @type {any[]} */ of) => { seed = (seed * 1103515245 + 12345) % 2147483648; return of[Math.floor((seed / 2147483648) * of.length)]; };
  const fresh = (/** @type {boolean} */ free) => ({ free, qty: pick([1, 2, 5]), price: pick([200, 220]), words: pick(['Montage', 'Transport']), project: pick(projects), day: pick([undefined, '2037-01-12', '2037-01-19']), place: pick(['nord', 'sued', null]) });
  const lineOf = (/** @type {Row} */ l, /** @type {Row} */ place, /** @type {unknown} */ id) => ({
    ...(l.free ? {} : { itemId: s.item }), description: l.words, qty: l.qty, unitPriceRappen: l.price, taxCode: 'VST-M',
    ...(l.project === undefined ? {} : { projectId: l.project }), ...(l.day === undefined ? {} : { expectedOn: l.day }), ...place, ...(id === undefined ? {} : { id }),
  });
  const reads = (/** @type {Row} */ l) => JSON.stringify([l.free, l.qty, l.price, l.words, l.project, l.day]);
  const seen = { losses: 0, said: 0, twins: 0, quiet: 0 };
  for (let round = 0; round < 400; round++) {
    const stored = Array.from({ length: pick([1, 2, 3, 3]) }, () => fresh(pick([true, false, false])));
    const poId = s.must('po_upsert', { supplierContactId: s.vendor, lines: stored.map((l) => lineOf(l, l.place === null ? {} : { locationId: s.at[l.place] }, undefined)) }).poId;
    const rows = s.linesOf(poId);
    const ids = pick(['none', 'none', 'some', 'all']);
    /** What the caller did to each line, which only the test knows. @type {Row[]} */
    const sent = stored.flatMap((l, from) => {
      if (pick([true, false, false, false])) return [];
      const now = { ...l, ...pick([{}, {}, { qty: pick([1, 2, 5, 7]) }, { words: 'Reinigung' }, { price: 230 }, { day: '2037-01-26' }]) };
      const says = pick(['left out', 'left out', 'kept', 'null', 'moved']);
      return [{ ...now, from, says, id: ids === 'all' || (ids === 'some' && pick([true, false])) ? rows[from]?.id : undefined }];
    });
    if (pick([true, false, false])) sent.push({ ...fresh(pick([true, false])), from: null, says: 'left out' });
    if (sent.length === 0) continue;
    if (pick([true, false])) sent.reverse();
    const word = (/** @type {Row} */ l) => (l.says === 'left out' ? {} : l.says === 'null' ? { locationId: null } : l.says === 'moved' ? { locationId: s.at.hq } : l.place === null ? {} : { locationId: s.at[l.place] });
    const r = s.edit(poId, { lines: sent.map((l) => lineOf(l, word(l), l.id)) });
    const about = JSON.stringify({ round, stored, sent, warnings: r.warnings });
    const cleared = (r.warnings ?? []).filter((/** @type {Row} */ w) => w.code === 'line_place_cleared');
    const [left = { positions: [], had: [] }, ...more] = (r.warnings ?? []).filter((/** @type {Row} */ w) => w.code === 'line_places_left_out');
    assert.equal(more.length, 0, about);
    const placeId = (/** @type {number} */ i) => (stored[i]?.place ? s.at[stored[i]?.place] : null);
    // Never false: each sentence holds, whichever line was which.
    for (const w of cleared) {
      const l = sent[w.position - 1];
      assert.ok(l?.id !== undefined && !('locationId' in word(l)) && w.previous === placeId(l.from), about);
    }
    for (const n of left.positions) assert.ok(sent[n - 1]?.id === undefined && !('locationId' in word(/** @type {Row} */ (sent[n - 1]))), about);
    for (const h of left.had) assert.ok(h.previous === placeId(h.position - 1) && h.qty === stored[h.position - 1]?.qty && h.description === stored[h.position - 1]?.words, about);
    assert.equal(left.positions.length > 0, left.had.length > 0, about);
    const kinds = new Set(left.had.map((/** @type {Row} */ h) => h.itemId));
    if (kinds.size > 0) assert.deepEqual(left.positions, sent.flatMap((l, i) => (l.id === undefined && !('locationId' in word(l)) && kinds.has(l.free ? null : s.item) ? [i + 1] : [])), about);
    // Never silent on a loss, but for a line that now reads like another stored one without a place.
    sent.forEach((l, i) => {
      if (l.from === null || placeId(l.from) === null || 'locationId' in word(l)) return;
      seen.losses += 1;
      if (cleared.some((/** @type {Row} */ w) => w.position === i + 1) || (left.positions.includes(i + 1) && left.had.some((/** @type {Row} */ h) => h.position === l.from + 1))) { seen.said += 1; return; }
      assert.equal(l.id, undefined, about);
      const like = stored.some((e, at) => at !== l.from && reads(e) === reads(l));
      // Or another sent line reads like the stored one with its place and stands for it.
      const taken = sent.some((o, k) => k !== i && o.id === undefined && reads(o) === reads(/** @type {Row} */ (stored[l.from])) && word(o).locationId === placeId(l.from));
      assert.ok(like || taken, about);
      seen.twins += 1;
    });
    if (cleared.length === 0 && left.had.length === 0) seen.quiet += 1;
    s.must('po_delete', { poId });
  }
  assert.ok(seen.losses > 150 && seen.quiet > 60 && seen.twins * 15 < seen.losses, JSON.stringify(seen));
});

test('copies and requests: the line keeps the place it says itself, an agreement hands on none', () => {
  const s = setup('copy');
  const src = s.callOff([{ qty: 6, blanketLineId: s.ids[0], locationId: s.at.sued }, { qty: 4, blanketLineId: s.ids[1] }]).poId;
  const drafted = s.draft({ qty: 6, unitPriceRappen: 190, locationId: s.at.nord }, { kind: 'blanket' });
  const copyOf = (/** @type {string} */ poId) => s.must('po_duplicate', { poId });
  const request = (/** @type {string} */ poId) => { const r = s.must('po_alternative_create', { poId, supplierContactId: s.vendor2 }); return { ...r, poId: r.alternativePoId }; };
  const places = (/** @type {Row} */ r) => s.said(r.poId).map(([w]) => w);
  for (const made of [copyOf(src), request(src)]) {
    assert.deepEqual([places(made), s.codes(made)], [['sued', null], []]);
    assert.deepEqual(s.linesOf(made.poId).map((l) => [l.blanketLineId ?? null, 'agreedLocationId' in l]), [[null, false], [null, false]]);
  }
  for (const made of [copyOf(s.blanketId), request(drafted)]) assert.deepEqual([places(made).every((w) => w === null), s.codes(made)], [true, []]);
  s.set(PLACES, false);
  const second = s.callOff([{ qty: 6, blanketLineId: s.ids[0], locationId: s.at.nord }]).poId;
  for (const [n, made] of [copyOf(second), request(second)].entries()) {
    assert.deepEqual([places(made), made.warnings.filter((/** @type {Row} */ w) => w.code === 'line_place_cleared')], [[null], [{ code: 'line_place_cleared', position: 1, previous: s.at.nord, previousName: 'Lager Nord' }]], String(n));
  }
  assert.deepEqual(s.codes(copyOf(s.blanketId)), [], 'an agreement has nothing to lose in a copy');
  const key = s.k();
  const once = s.run('po_duplicate', { poId: second, idempotencyKey: key });
  s.set(PLACES, true);
  assert.deepEqual(s.run('po_duplicate', { poId: second, idempotencyKey: key }).warnings, once.warnings, 'the same call answers the same');
});

test('cheapest per line rewrites a call-off: each line keeps its agreement line, its place and what is said of it', () => {
  for (const c of CASES) {
    const s = setup(`cheap-${CASES.indexOf(c)}`, [[100, 170, 'sued'], [100, 190, 'nord']]);
    const glue = s.must('create_item', { name: 'Holzleim', unit: 'piece', defaultUnitPriceMinor: 900, trackStock: true }).item.id;
    const price = (/** @type {string} */ supplier, /** @type {string} */ itemId, /** @type {number} */ priceRappen) => s.must('supplier_price_upsert', { supplierContactId: supplier, itemId, priceRappen, currency: 'CHF', validFrom: '2020-01-01' });
    price(s.vendor, glue, 500);
    price(s.vendor2, glue, 300);
    price(s.vendor2, s.item, 900);
    const { poId } = s.callOff([{ qty: 6, blanketLineId: s.ids[1], ...s.placed(c.line) }, { itemId: glue, qty: 3 }], c.head === null ? {} : s.placed(c.head));
    s.must('po_alternative_create', { poId, supplierContactId: s.vendor2 });
    s.must('po_alternative_choose', { poId, mode: 'cheapest_per_line' });
    assert.deepEqual(s.linesOf(poId).map((l) => l.blanketLineId), [s.ids[1]], c.name);
    assert.deepEqual(s.said(poId), [[c.line, 'nord', c.differs]], c.name);
    assert.deepEqual(s.arrives(poId), { [c.goes]: 6 }, c.name);
  }
});

test('straight to a customer: no place on a line, and nothing is compared', () => {
  const s = setup('cust');
  const head = { deliverToKind: 'customer', deliverToContactId: s.customer };
  assert.deepEqual([s.tryCallOff([{ qty: 6, blanketLineId: s.ids[0], locationId: s.at.nord }], head).reason], ['delivered_to_customer']);
  const { poId } = s.callOff([{ qty: 6, blanketLineId: s.ids[0] }], head);
  assert.deepEqual(s.said(poId), [[null, null, undefined]]);
  const screen = { supplierContactId: s.vendor, blanketId: s.blanketId, currency: 'CHF', lines: [{ itemId: s.item, qty: 6, blanketLineId: s.ids[0] }] };
  const advised = (/** @type {Row} */ o) => s.read('po_advice', { ...screen, ...o }).lines[0].agreedPlaceDiffers;
  assert.deepEqual([advised({}), advised({ deliverToKind: 'customer' }), advised({ draftPoId: poId }), advised({ draftPoId: poId, deliverToKind: 'own' }), advised({ locationId: s.at.nord })], [null, undefined, undefined, null, false]);
  s.edit(poId, { deliverToKind: 'own', deliverToContactId: null });
  assert.deepEqual(s.said(poId), [[null, 'nord', null]], 'back to the own address, the agreed place is said again');
});

test('the setting off, or the place archived: the agreed place can still be said, no new one, and the difference still shows', () => {
  const s = setup('off');
  s.set(PLACES, false);
  assert.deepEqual(s.said(s.callOff([{ qty: 6, blanketLineId: s.ids[0], locationId: s.at.nord }]).poId), [['nord', 'nord', false]]);
  assert.deepEqual(s.said(s.callOff([{ qty: 6, blanketLineId: s.ids[0] }]).poId), [[null, 'nord', null]]);
  assert.equal(s.tryCallOff([{ qty: 6, blanketLineId: s.ids[0], locationId: s.at.hq }]).error, 'setting_off');
  assert.equal(s.run('po_upsert', { supplierContactId: s.vendor, kind: 'blanket', lines: [s.line({ qty: 1, locationId: s.at.nord })], idempotencyKey: s.k() }).error, 'setting_off');
  const sent = s.callOff([{ qty: 6, blanketLineId: s.ids[0] }]).poId;
  s.must('po_send', { poId: sent });
  assert.equal(s.amend(sent, [{ op: 'change', poLineId: s.linesOf(sent)[0].id, locationId: s.at.nord }]).ok, true, 'an amendment knows the agreed places too');
  assert.deepEqual(s.said(sent), [['nord', 'nord', false]]);
  s.set(PLACES, true);
  s.archive('nord');
  const { poId } = s.callOff([{ qty: 6, blanketLineId: s.ids[0], locationId: s.at.nord }]);
  s.must('po_send', { poId });
  assert.equal(s.run('receipt_record', { poId, locationId: s.at.hq, lines: [{ poLineId: s.linesOf(poId)[0].id, qty: 6 }], idempotencyKey: s.k() }).error, 'line_place_differs', 'the receipt asks');
  assert.equal(s.run('po_upsert', { supplierContactId: s.vendor, lines: [s.line({ qty: 1, locationId: s.at.nord })], idempotencyKey: s.k() }).error, 'invalid_reference');
});

test('an amendment moves the agreed place: call-offs stay where they said, and the difference follows', () => {
  const s = setup('amend');
  const { poId } = s.callOff([{ qty: 5, blanketLineId: s.ids[0], locationId: s.at.nord }]);
  assert.equal(s.amend(s.blanketId, [{ op: 'change', poLineId: s.ids[0], locationId: s.at.sued }]).ok, true);
  assert.deepEqual(s.said(poId), [['nord', 'sued', true]]);
  assert.equal(s.amend(s.blanketId, [{ op: 'change', poLineId: s.ids[0], locationId: null }]).ok, true);
  assert.deepEqual(s.said(poId), [['nord', null, undefined]]);
  assert.equal(s.read('po_get', { poId: s.blanketId }).blanket.lines[0].locationId, null);
  // The agreement line is replaced: the draft finds the one line left of its item and says the difference to it.
  const one = setup('amend2', [[100, 190, 'nord']]);
  const draft = one.callOff([{ qty: 5, blanketLineId: one.ids[0], locationId: one.at.nord }]).poId;
  assert.equal(one.amend(one.blanketId, [{ op: 'remove', poLineId: one.ids[0] }, { op: 'add', itemId: one.item, qty: 80, unitPriceRappen: 180, taxCode: 'VST-M', locationId: one.at.sued }]).ok, true);
  assert.deepEqual(one.said(draft), [['nord', null, undefined]]);
  one.edit(draft, { lines: one.linesOf(draft) });
  assert.deepEqual(one.said(draft), [['nord', 'sued', true]]);
  // A line added to a sent call-off draws on nothing (known limit), so nothing is said of it.
  const sent = s.callOff([{ qty: 5, blanketLineId: s.ids[1], locationId: s.at.sued }]).poId;
  s.must('po_send', { poId: sent });
  assert.equal(s.amend(sent, [{ op: 'add', itemId: s.item, qty: 2, unitPriceRappen: 170, taxCode: 'VST-M', locationId: s.at.nord }]).ok, true);
  assert.deepEqual(s.said(sent), [['sued', 'sued', false], ['nord', null, undefined]]);
});

test('another currency and back: the place stays, the agreed price holds again', () => {
  const s = setup('fx');
  s.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.948', asOf: '2026-07-10', source: 'manual' });
  const { poId } = s.callOff([{ qty: 5, blanketLineId: s.ids[1], locationId: s.at.nord }, { qty: 5, blanketLineId: s.ids[0] }]);
  // One from before stands in another currency; no call-off is moved to one any more.
  s.db.prepare("UPDATE purchase_order SET currency = 'EUR', fx_rate = '0.948' WHERE workspace_id = ? AND id = ?").run(s.workspaceId, poId);
  s.set(UNNAMED, 'refuse');
  s.edit(poId, { currency: 'CHF' });
  assert.deepEqual(s.said(poId), [['nord', 'sued', true], [null, 'nord', null]]);
  assert.deepEqual(s.linesOf(poId).map((l) => [l.unitPriceRappen, l.blanketLineId]), [[170, s.ids[1]], [190, s.ids[0]]]);
});

test('a line that names no agreement line: warned, silent or refused, and always the same line and price', () => {
  const s = setup('unnamed');
  const warned = s.callOff([{ qty: 6, locationId: s.at.sued }]);
  assert.deepEqual(s.codes(warned), ['agreement_line_assumed']);
  const [w] = warned.warnings;
  assert.deepEqual([w.position, w.itemId, w.blanketLineId], [1, s.item, s.ids[0]]);
  assert.deepEqual(w.candidates.map((/** @type {Row} */ c) => [c.blanketLineId, c.unitPriceMicro, s.word(c.locationId), c.remainingQty]), [[s.ids[0], 1_900_000, 'nord', 100], [s.ids[1], 1_700_000, 'sued', 50]]);
  assert.deepEqual(s.said(warned.poId), [['sued', 'nord', true]], 'the place chooses nothing, and the difference is said');
  assert.deepEqual(s.codes(s.callOff([{ qty: 6, blanketLineId: s.ids[1] }])), [], 'a named line is no guess');
  s.set(UNNAMED, 'silent');
  const silent = s.callOff([{ qty: 6, locationId: s.at.sued }]);
  assert.deepEqual(s.codes(silent), []);
  assert.deepEqual(s.linesOf(silent.poId).map((l) => [l.blanketLineId, l.unitPriceRappen]), s.linesOf(warned.poId).map((l) => [l.blanketLineId, l.unitPriceRappen]));
  s.set(UNNAMED, 'refuse');
  const before = s.count('purchase_order');
  const no = s.tryCallOff([{ qty: 1, blanketLineId: s.ids[1] }, { qty: 6 }]);
  assert.deepEqual([no.error, no.position, no.itemId, no.candidates.length], ['agreement_line_needed', 2, s.item, 2]);
  assert.equal(s.count('purchase_order'), before);
  s.edit(warned.poId, { note: 'bleibt möglich' });
  s.edit(warned.poId, { lines: s.linesOf(warned.poId) });
  // Asked beforehand, the other lines are still judged.
  const advice = s.read('po_advice', { supplierContactId: s.vendor, blanketId: s.blanketId, currency: 'CHF', lines: [{ itemId: s.item, qty: 1, blanketLineId: s.ids[1] }, { itemId: s.item, qty: 6 }] });
  assert.deepEqual(advice.lines.map((/** @type {Row} */ l) => s.word(l.agreedLocationId)), ['sued', 'nord']);
  s.set(PLACES, false);
  assert.equal(s.tryCallOff([{ qty: 6 }]).error, 'agreement_line_needed', 'two prices are reason enough with places off');
});

test('refuse never stops a line that stands: the way back to the currency of the agreement, and cheapest per line', () => {
  const s = setup('stands', [[100, 190, 'nord']]);
  const glue = s.must('create_item', { name: 'Holzleim', unit: 'piece', defaultUnitPriceMinor: 900, trackStock: true }).item.id;
  const price = (/** @type {string} */ supplier, /** @type {string} */ itemId, /** @type {number} */ priceRappen) => s.must('supplier_price_upsert', { supplierContactId: supplier, itemId, priceRappen, currency: 'CHF', validFrom: '2020-01-01' });
  price(s.vendor, glue, 500);
  price(s.vendor2, glue, 900);
  price(s.vendor2, s.item, 100);
  s.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.948', asOf: '2026-07-10', source: 'manual' });
  // The agreement had no glue when these were written; now it has it on two lines that differ.
  const drafts = [1, 2].map(() => s.callOff([{ qty: 6, blanketLineId: s.ids[0] }, { itemId: glue, qty: 3 }]).poId);
  assert.equal(s.amend(s.blanketId, [{ op: 'add', itemId: glue, qty: 50, unitPriceRappen: 400, taxCode: 'VST-M' }, { op: 'add', itemId: glue, qty: 50, unitPriceRappen: 450, taxCode: 'VST-M' }]).ok, true);
  s.set(UNNAMED, 'refuse');
  s.db.prepare("UPDATE purchase_order SET currency = 'EUR', fx_rate = '0.948' WHERE workspace_id = ? AND id = ?").run(s.workspaceId, drafts[0]);
  s.edit(/** @type {string} */ (drafts[0]), { currency: 'CHF' });
  assert.equal(s.linesOf(/** @type {string} */ (drafts[0]))[0]?.unitPriceRappen, 190, 'the agreed price holds again');
  s.must('po_alternative_create', { poId: drafts[1], supplierContactId: s.vendor2 });
  s.must('po_alternative_choose', { poId: drafts[1], mode: 'cheapest_per_line' });
  assert.deepEqual(s.linesOf(/** @type {string} */ (drafts[1])).map((l) => l.itemId), [glue]);
});

test('lines of an item that are agreed alike are no question; price, unit or place each make one', () => {
  const assumed = (/** @type {string} */ key, /** @type {[number, number, string | null][]} */ spec) => {
    const s = setup(key, spec);
    return s.codes(s.callOff([{ qty: 1 }]));
  };
  assert.deepEqual(assumed('alike', [[100, 190, 'nord'], [50, 190, 'nord']]), []);
  assert.deepEqual(assumed('one', [[100, 190, 'nord']]), []);
  assert.deepEqual(assumed('price', [[100, 190, 'nord'], [50, 180, 'nord']]), ['agreement_line_assumed']);
  assert.deepEqual(assumed('place', [[100, 190, 'nord'], [50, 190, null]]), ['agreement_line_assumed']);
  const s = setup('units', [[1, 100, null]]);
  const made = (/** @type {Row[]} */ lines) => {
    const id = s.must('po_upsert', { supplierContactId: s.vendor, kind: 'blanket', validFrom: '2020-01-01', validTo: '2099-12-31', lines: lines.map(s.line) }).poId;
    s.must('po_send', { poId: id });
    return s.codes(s.must('po_upsert', { supplierContactId: s.vendor, blanketId: id, lines: [s.line({ qty: 1 })] }));
  };
  assert.deepEqual(made([{ qty: 1000, unitPriceRappen: 20 }, { qty: 1000, unitPriceRappen: 2000, priceUnit: 100 }]), [], 'the same price, said per 100');
  assert.deepEqual(made([{ qty: 10, unitPriceRappen: 1200 }, { qty: 10, unitPriceRappen: 1200, purchaseUnit: 'Karton', purchaseFactor: 12 }]), ['agreement_line_assumed']);
});

test('§H-TENANT: a place or an agreement of another company is unknown on every way in', () => {
  const s = setup('tenant');
  const other = mintWorkspace({ ...s.deps, actor: 'studio' }, 'Andere Muster AG', 'pw-ap-tenant-2');
  s.db.prepare("INSERT INTO stock_location (id, workspace_id, name, created_at) VALUES ('loc_foreign', ?, 'Fremd', '2026-01-01')").run(other.workspaceId);
  const foreign = { locationId: 'loc_foreign' };
  assert.equal(s.tryCallOff([{ qty: 1, blanketLineId: s.ids[0], ...foreign }]).error, 'invalid_reference');
  assert.equal(s.run('po_upsert', { supplierContactId: s.vendor, kind: 'blanket', lines: [s.line({ qty: 1, ...foreign })], idempotencyKey: s.k() }).error, 'invalid_reference');
  const amendmentId = s.must('po_amendment_start', { poId: s.blanketId, reason: 'x' }).amendment.id;
  assert.equal(s.run('po_amendment_update_lines', { amendmentId, changes: [{ op: 'change', poLineId: s.ids[0], ...foreign }], idempotencyKey: s.k() }).error, 'invalid_reference');
  // A row that points at a foreign agreement line anyway says nothing of it.
  const { poId } = s.callOff([{ qty: 1, blanketLineId: s.ids[0] }]);
  s.db.prepare('UPDATE po_line SET workspace_id = ? WHERE id = ?').run(other.workspaceId, s.ids[0]);
  assert.deepEqual(s.said(poId), [[null, null, undefined]]);
});
