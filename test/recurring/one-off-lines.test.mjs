// @ts-nocheck
/**
 * A12 US-A12.10: where a one-off line of a Serie is. A line is given in the transaction that makes the draft and names that
 * document; it is free while it names none, or one that is gone; it leaves the list when its document is no longer a draft.
 * The random orders are in `one-off-model.test.mjs`. Synthetic book.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, world, serie, tick, settled, runs, scheduleRow, setSetting, on } from './w2-support.mjs';
import { mintWorkspace } from '../api/support.mjs';

const L = (description, unitPriceMinor = 5000, more = {}) => ({ description, unitPriceMinor, taxCode: 'UST81', ...more });
let n = 0;
const key = () => `oo${++n}`;
const send = (w, name, input) => call(w.deps, name, { workspaceId: w.workspaceId, ...input });
const must = (w, name, input) => {
  const res = send(w, name, input);
  assert.equal(res.ok, true, `${name}: ${JSON.stringify(res)}`);
  return res;
};
const save = (w, s, input) => send(w, 'update_recurring_schedule', { scheduleId: s.id, patch: {}, ...input });
const saved = (w, s, input) => {
  const res = save(w, s, input);
  assert.equal(res.ok, true, JSON.stringify(res));
  return res;
};
const view = (w, s) => must(w, 'list_recurring_schedules', {}).schedules.find((x) => x.id === s.id);
const words = (lines) => lines.map((l) => l.description);
/** Where every one-off line is, by its words. */
const places = (w, s) => {
  const v = view(w, s);
  return {
    free: words(v.nextOnly),
    draft: v.nextOnlyInDraft.flatMap((d) => words(d.lines)),
    billed: v.nextOnlyBilled.flatMap((d) => words(d.lines)),
    open: v.nextOnlyOpen.map((o) => `${o.line.description}:${o.reason}`),
  };
};
const at = (over) => ({ free: [], draft: [], billed: [], open: [], ...over });
const oneOffsOn = (w, documentId) =>
  w.deps.store.db.prepare("SELECT description FROM document_line WHERE workspace_id = ? AND document_id = ? AND description NOT LIKE 'Gartenpflege%' ORDER BY position").pluck().all(w.workspaceId, documentId);
const perPeriod = (w, s) => settled(w, s.id).map((r) => (r.document_id === null ? r.outcome : oneOffsOn(w, r.document_id)));
const cancel = (w, documentId) => must(w, 'transition_document', { documentId, to: 'cancelled', idempotencyKey: key() });
const issue = (w, documentId, day) => must({ ...w, deps: on(w, day) }, 'issue_invoice', { invoiceId: documentId, idempotencyKey: key() });
const close = (w, period) => must(w, 'close_month', { period, idempotencyKey: key() });
const reopen = (w, period) => must(w, 'reopen_month', { period, idempotencyKey: key() });
const refused = (w, s, input, code, more = {}) => {
  const before = scheduleRow(w, s.id);
  const res = save(w, s, input);
  assert.equal(res.error, code, JSON.stringify(res));
  for (const [k, v] of Object.entries(more)) assert.deepEqual(res[k], v, k);
  assert.deepEqual(scheduleRow(w, s.id), before, 'nothing was written');
};
const rate = (w, asOf = '2026-07-01') => must(w, 'record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9412', asOf, idempotencyKey: key() });

/** A Serie that issues by itself, July locked, its draft waiting with `lines` as one-off lines. */
function waiting(seed, lines, more = {}) {
  const w = world(seed);
  const s = serie(w, { anchorDate: '2026-07-01', autoIssue: true, ...more });
  if (lines.length > 0) saved(w, s, { nextOnly: lines });
  close(w, '2026-07');
  const [first] = tick(w, '2026-07-16').results;
  assert.equal(first.outcome, 'skipped_locked', JSON.stringify(first));
  return { w, s, documentId: first.documentId };
}

// --- The fault, and the default mode --------------------------------------------------------------

for (const [what, before, entered, july, august] of [
  ['one more line', [L('EIN')], [L('ZWEI')], ['EIN'], ['ZWEI']],
  ['the first line', [], [L('EIN')], [], ['EIN']],
  ['the same line once more', [L('EIN')], [L('EIN')], ['EIN'], ['EIN']],
  ['two lines that read alike', [], [L('EIN'), L('EIN')], [], ['EIN', 'EIN']],
  ['no line at all', [L('EIN'), L('ZWEI')], [], ['EIN', 'ZWEI'], []],
]) test(`entered while the draft waits, ${what}: each line is on one invoice`, () => {
  const { w, s } = waiting('wait', before);
  saved(w, s, { nextOnly: entered });
  assert.equal(tick(w, '2026-07-20').results[0].outcome, 'skipped_locked');
  reopen(w, '2026-07');
  tick(w, '2026-08-16');
  assert.deepEqual(perPeriod(w, s), [july, august]);
  assert.deepEqual(places(w, s), at({}));
  assert.deepEqual(settled(w, s.id).map((r) => JSON.parse(r.note ?? '{}').nextOnlyIds?.length ?? 0), [july.length, august.length], 'the run row names what the invoice carries');
});

test('a draft for review keeps its lines bound: the next period takes only the free ones, a cancel gives its own back', () => {
  const w = world('review');
  const s = serie(w, {});
  saved(w, s, { nextOnly: [L('EIN')] });
  const july = tick(w, '2026-07-16').results[0].documentId;
  assert.deepEqual(places(w, s), at({ draft: ['EIN'] }));
  saved(w, s, { nextOnly: [L('ZWEI')] });
  const august = tick(w, '2026-08-16').results[0].documentId;
  assert.deepEqual(view(w, s).nextOnlyInDraft.map((d) => [d.documentId, words(d.lines)]), [[july, ['EIN']], [august, ['ZWEI']]]);
  cancel(w, july);
  assert.deepEqual(places(w, s), at({ free: ['EIN'], draft: ['ZWEI'] }));
  tick(w, '2026-09-16');
  assert.deepEqual(oneOffsOn(w, settled(w, s.id)[2].document_id), ['EIN']);
});

test('a person issues the draft: the read says billed before any run, the line leaves with the next write, no run row is added', () => {
  const w = world('hand');
  const s = serie(w, {});
  const [line] = saved(w, s, { nextOnly: [L('EIN')] }).schedule.nextOnly;
  const { documentId } = tick(w, '2026-07-16').results[0];
  issue(w, documentId, '2026-07-17');
  assert.deepEqual(places(w, s), at({ billed: ['EIN'] }));
  refused(w, s, { nextOnly: [line] }, 'one_off_billed', { documentId, field: 'nextOnly[1].id' });
  saved(w, s, { patch: { notes: 'Danke' } });
  assert.equal(scheduleRow(w, s.id).next_only, null);
  assert.equal(runs(w, s.id).length, 1, 'the settled period keeps its one row');
  assert.equal(w.deps.store.db.prepare("SELECT COUNT(*) FROM audit_log WHERE entity_kind = 'recurring_one_off'").pluck().get(), 0, 'the run row records it already');
  refused(w, s, { nextOnly: [line] }, 'one_off_billed', { documentId });
});

test('a create of an earlier key gives nothing: a line entered between a crash and the next run waits', () => {
  const w = world('crash');
  const s = serie(w, {});
  saved(w, s, { nextOnly: [L('EIN')] });
  w.deps.store.db.exec("CREATE TEMP TRIGGER cut BEFORE INSERT ON recurring_run_log BEGIN SELECT RAISE(ABORT, 'power cut'); END");
  assert.equal(tick(w, '2026-07-16').results[0].outcome, 'failed');
  w.deps.store.db.exec('DROP TRIGGER cut');
  assert.deepEqual([runs(w, s.id).length, places(w, s)], [0, at({ draft: ['EIN'] })], 'draft and mark stand together');
  saved(w, s, { nextOnly: [L('EIN'), L('ZWEI')] });
  assert.equal(tick(w, '2026-07-16').results[0].outcome, 'drafted');
  assert.deepEqual([perPeriod(w, s), places(w, s)], [[['EIN']], at({ free: ['EIN', 'ZWEI'], draft: ['EIN'] })]);
});

test('a cut while the draft is made leaves no draft, no key and no mark', () => {
  const w = world('cut');
  const s = serie(w, {});
  saved(w, s, { nextOnly: [L('EIN')] });
  w.deps.store.db.exec("CREATE TEMP TRIGGER cut BEFORE UPDATE OF one_off_draft ON recurring_schedule WHEN NEW.one_off_draft LIKE '%documentId%' BEGIN SELECT RAISE(ABORT, 'power cut'); END");
  assert.equal(tick(w, '2026-07-16').results[0].outcome, 'failed');
  w.deps.store.db.exec('DROP TRIGGER cut');
  assert.deepEqual([w.deps.store.db.prepare('SELECT COUNT(*) FROM document').pluck().get(), places(w, s)], [0, at({ free: ['EIN'] })]);
  tick(w, '2026-07-16');
  assert.deepEqual(perPeriod(w, s), [['EIN']]);
});

for (const [column, sql] of [
  ['a one-off line', "next_only = json_insert(next_only, '$[#]', json('{\"id\":\"rtline_900\",\"description\":\"ZWEI\",\"unitPriceMinor\":7000,\"taxCode\":\"UST81\"}'))"],
  ['the price of the Serie', "lines_json = replace(lines_json, '42000', '43000')"],
  ['the currency', "currency = 'EUR'"],
  ['the terms', 'due_days = 45'],
  ['how the terms are counted', "due_days_rule = 'month_end_days'"],
  ['the text', "notes = 'anders'"],
  ['the rhythm', "interval = 'weekly'"],
  ['the end', "end_date = '2026-12-31'"],
  ['a pause', "status = 'paused'"],
  ['the automatic issue', 'auto_issue = 1 - auto_issue'],
  ['a skip', "skip_requests = '[{\"period\":\"2026-07-01\",\"reason\":\"Ferien\",\"by\":\"owner\",\"at\":\"2026-07-01T09:00:00.000Z\"}]'"],
]) test(`another process changes ${column} between the read of a run and its draft: serie_changed, nothing is made`, () => {
  const w = world('race');
  const s = serie(w, {});
  saved(w, s, { nextOnly: [L('EIN')] });
  // The other process writes after the run's last read and before the insert of the draft is judged.
  w.deps.store.db.exec(`CREATE TEMP TRIGGER person AFTER INSERT ON document BEGIN UPDATE recurring_schedule SET ${sql}; END`);
  const [r] = tick(w, '2026-07-16').results;
  w.deps.store.db.exec('DROP TRIGGER person');
  assert.deepEqual([r.outcome, r.error], ['failed', 'serie_changed']);
  const { db } = w.deps.store;
  assert.deepEqual([db.prepare('SELECT COUNT(*) FROM document').pluck().get(), db.prepare("SELECT COUNT(*) FROM idempotency WHERE key LIKE 'recurring:%'").pluck().get()], [0, 0]);
  assert.deepEqual([runs(w, s.id).map((x) => x.error), places(w, s)], [['serie_changed'], at({ free: ['EIN'] })]);
  assert.equal(tick(w, '2026-07-16').results[0].outcome, 'drafted', 'the next run starts fresh');
});

/** A run over the Serien A and B in August; `act` is what another process does once A is done and B still waits its turn. */
function whileTheRunIsAtA(w, a, act) {
  const { store } = w.deps;
  const tx = store.tx.bind(store);
  const done = () => store.db.prepare("SELECT COUNT(*) FROM recurring_run_log WHERE schedule_id = ? AND period_key = '2026-08-01'").pluck().get(a.id) > 0;
  let acted = false;
  store.tx = (fn) => {
    const out = tx(fn);
    if (!acted && !store.db.inTransaction && done()) {
      acted = true;
      act();
    }
    return out;
  };
  tick(w, '2026-08-16');
  delete store.tx;
  assert.ok(acted, 'the other process had its turn');
}
const invoicesWith = (w, text) => w.deps.store.db.prepare('SELECT COUNT(*) FROM document_line WHERE workspace_id = ? AND description = ?').pluck().get(w.workspaceId, text);
/** B lists EIN. `billed`: July's draft carried it and was issued by hand. `new`: this build has not looked at B yet. */
function twoSerien(state) {
  const w = world('turn');
  const [a, b] = [serie(w, {}), serie(w, {})];
  saved(w, b, { nextOnly: [L('EIN')] });
  if (state === 'billed') issue(w, tick(w, '2026-07-16').results.find((r) => r.scheduleId === b.id).documentId, '2026-07-17');
  else {
    w.deps.store.db.prepare('UPDATE recurring_schedule SET one_off_draft = NULL').run();
    tick(w, '2026-07-16', { scheduleIds: [a.id] });
  }
  return { w, a, b };
}

for (const state of ['billed', 'new']) test(`a line another process saves while a run works on the Serien before it (${state}): it is on one invoice`, () => {
  const { w, a, b } = twoSerien(state);
  whileTheRunIsAtA(w, a, () => saved(w, b, { nextOnly: [...view(w, b).nextOnly, L('ZWEI', 7000)] }));
  tick(w, '2026-09-16');
  tick(w, '2026-10-16');
  assert.deepEqual(['EIN', 'ZWEI'].map((text) => invoicesWith(w, text)), [1, 1]);
});

test('a second run bills the line while the first works on the Serien before it: it is on one invoice', () => {
  const { w, a, b } = twoSerien('new');
  whileTheRunIsAtA(w, a, () => tick(w, '2026-08-16', { scheduleIds: [b.id] }));
  tick(w, '2026-09-16');
  assert.equal(invoicesWith(w, 'EIN'), 1);
});

test('a planned change while another process moves the Serie to a customer in euros: the one-off line keeps the euro price', () => {
  const w = world('moved');
  setSetting(w, 'items.units', 'on');
  rate(w);
  const itemId = must(w, 'create_item', { name: 'Sirup', type: 'service', defaultUnitPriceMinor: 5000, idempotencyKey: key() }).item.id;
  const contactId = must(w, 'create_contact', { partyRole: 'customer', name: 'Euro Muster AG', idempotencyKey: key() }).contact.id;
  const list = must(w, 'price_lists_upsert', { name: 'Euro', contactId, idempotencyKey: key() });
  must(w, 'price_lists_set_price', { priceListId: list.priceList?.id ?? list.priceListId ?? list.id, itemId, priceMinor: 4000, currency: 'EUR', validFrom: '2026-01-01', idempotencyKey: key() });
  const s = serie(w, { lines: [{ ...L('Gartenpflege'), itemId }] });
  saved(w, s, { nextOnly: [{ ...L('EIN'), itemId }] });
  // The other process commits after this call has read the Serie and before its own transaction begins.
  const { store } = w.deps;
  const tx = store.tx.bind(store);
  let moved = false;
  store.tx = (fn) => {
    if (!moved && !store.db.inTransaction) {
      moved = true;
      saved(w, s, { patch: { currency: 'EUR', contactId } });
    }
    return tx(fn);
  };
  saved(w, s, { patch: { dueDays: 45 }, effectiveFrom: '2026-09-01' });
  delete store.tx;
  assert.equal(moved, true);
  tick(w, '2026-07-16');
  assert.deepEqual(store.db.prepare("SELECT d.currency, l.unit_price_minor AS price FROM document_line l JOIN document d ON d.id = l.document_id WHERE l.workspace_id = ? AND l.description = 'EIN'").all(w.workspaceId), [{ currency: 'EUR', price: 4000 }]);
});

test('an issue refused for another reason than the lock keeps the lines with its draft, and the row says so', () => {
  const w = world('rate');
  rate(w, '2026-07-31');
  const s = serie(w, { autoIssue: true, currency: 'EUR' });
  saved(w, s, { nextOnly: [L('EIN')] });
  const [first] = tick(w, '2026-07-16').results;
  assert.deepEqual([first.outcome, typeof first.documentId], ['failed', 'string']);
  saved(w, s, { nextOnly: [L('ZWEI')] });
  tick(w, '2026-07-17');
  assert.deepEqual(places(w, s), at({ free: ['ZWEI'], draft: ['EIN'] }));
  assert.equal(JSON.parse(runs(w, s.id)[0].note).nextOnlyIds.length, 1);
});

// --- What a save may do -------------------------------------------------------------------------

test('a save from a form read before the run: a line that went with the draft refuses, sent or taken off', () => {
  const { w, s, documentId } = waiting('stale', [L('EIN')]);
  const id = view(w, s).nextOnlyInDraft[0].lines[0].id;
  refused(w, s, { nextOnly: [{ ...L('EIN'), id }] }, 'one_off_in_draft', { documentId, field: 'nextOnly[1].id' });
  refused(w, s, { nextOnly: [], nextOnlyRead: [id] }, 'one_off_in_draft', { documentId, field: 'nextOnlyRead[1]' });
  reopen(w, '2026-07');
  tick(w, '2026-07-20');
  refused(w, s, { nextOnly: [], nextOnlyRead: [id] }, 'one_off_billed', { documentId });
  refused(w, s, { nextOnly: [{ ...L('EIN'), id }], nextOnlyRead: [id] }, 'one_off_billed', { documentId });
});

for (const units of [false, true]) test(`an id nobody knows refuses, units ${units ? 'on' : 'off'}`, () => {
  const w = world('unknown');
  if (units) setSetting(w, 'items.units', 'on');
  const s = serie(w, {});
  refused(w, s, { nextOnly: [{ ...L('EIN'), id: 'rtline_777' }] }, 'line_id_unknown');
  assert.match(saved(w, s, { nextOnly: [L('EIN')] }).schedule.nextOnly[0].id, /^rtline_/, 'a line has an id whatever the setting says');
});

test('a free line the caller did not read stays, and the answer names what left and what stayed', () => {
  const w = world('read');
  const s = serie(w, {});
  const [ein] = saved(w, s, { nextOnly: [L('EIN')] }).schedule.nextOnly;
  const colleague = saved(w, s, { nextOnly: [ein, L('ZWEI')], nextOnlyRead: [ein.id] });
  assert.equal(colleague.nextOnlyKept, undefined);
  const res = saved(w, s, { nextOnly: [{ ...L('DREI'), id: null }], nextOnlyRead: [ein.id] });
  assert.deepEqual([words(res.nextOnlyRemoved), words(res.nextOnlyKept), words(res.schedule.nextOnly)], [['EIN'], ['ZWEI'], ['ZWEI', 'DREI']]);
  const all = saved(w, s, { nextOnly: [] });
  assert.deepEqual([words(all.nextOnlyRemoved), all.schedule.nextOnly], [['ZWEI', 'DREI'], []]);
});

test('a line that came back from a cancelled draft: a save that did not read it keeps it, one that did takes it off or changes it', () => {
  const { w, s, documentId } = waiting('back', [L('EIN'), L('ZWEI')]);
  cancel(w, documentId);
  const [ein, zwei] = view(w, s).nextOnly;
  const blind = saved(w, s, { nextOnly: [L('DREI')] });
  assert.deepEqual(words(blind.nextOnlyKept), ['EIN', 'ZWEI']);
  assert.deepEqual(words(blind.schedule.nextOnly), ['EIN', 'ZWEI', 'DREI']);
  const res = saved(w, s, { nextOnly: [{ ...ein, unitPriceMinor: 5500 }], nextOnlyRead: [ein.id, zwei.id] });
  assert.deepEqual(res.schedule.nextOnly.map((l) => [l.description, l.unitPriceMinor]), [['DREI', 5000], ['EIN', 5500]]);
  assert.ok(!scheduleRow(w, s.id).next_only.includes(documentId), 'a saved line names the old draft no more');
  // Its next draft carries the new price, and a second cancel gives that price back.
  reopen(w, '2026-07');
  close(w, '2026-08');
  const second = tick(w, '2026-08-16').results.at(-1).documentId;
  cancel(w, second);
  assert.deepEqual(view(w, s).nextOnly.map((l) => [l.description, l.unitPriceMinor]), [['DREI', 5000], ['EIN', 5500]]);
});

test('the engine alone says what a line went with: a caller cannot write a draft or a question on one', () => {
  const w = world('forge');
  const s = serie(w, {});
  const res = saved(w, s, { nextOnly: [L('EIN', 5000, { draft: { documentId: 'doc_1', currency: 'CHF' }, open: { reason: 'older_draft', documentId: 'doc_1', currency: 'CHF' } })] });
  assert.deepEqual(Object.keys(res.schedule.nextOnly[0]).sort(), ['description', 'id', 'taxCode', 'unitPriceMinor']);
  assert.ok(!/draft|open/.test(scheduleRow(w, s.id).next_only));
  for (const [input, field] of [[{ nextOnlyRead: [] }, 'nextOnlyRead'], [{ nextOnly: [], nextOnlyRead: [1] }, 'nextOnlyRead'], [{ oneOffOpen: {} }, 'oneOffOpen'], [{ oneOffOpen: [{ id: 'x' }] }, 'oneOffOpen[1].billed']]) {
    refused(w, s, input, 'invalid_input', { field });
  }
});

test('a planned change keeps the one-off lines sent with it', () => {
  const w = world('plan');
  const s = serie(w, {});
  const [ein] = saved(w, s, { nextOnly: [L('EIN')] }).schedule.nextOnly;
  const res = saved(w, s, { patch: { lines: [L('Gartenpflege', 45000)] }, effectiveFrom: '2026-09-01', nextOnly: [L('ZWEI')], nextOnlyRead: [ein.id] });
  assert.deepEqual([words(res.nextOnlyRemoved), words(res.schedule.nextOnly), res.pendingChange.effectiveFrom], [['EIN'], ['ZWEI'], '2026-09-01']);
  tick(w, '2026-07-16');
  assert.deepEqual(perPeriod(w, s), [['ZWEI']]);
  refused(w, serie(w, {}), { patch: { dueDays: 5 }, effectiveFrom: '2026-09-01', nextOnly: [{ ...L('X'), id: 'rtline_777' }] }, 'line_id_unknown');
});

// --- The rhythm moves, a skip, an end ------------------------------------------------------------

test('the rhythm moves while a draft waits: its lines leave once a person issues it, into the audit chain, with no second row', () => {
  const { w, s, documentId } = waiting('rhythm', [L('EIN')]);
  const id = view(w, s).nextOnlyInDraft[0].lines[0].id;
  must({ ...w, deps: on(w, '2026-07-16') }, 'update_recurring_schedule', { scheduleId: s.id, patch: { interval: 'weekly', anchorDate: '2026-08-03' } });
  reopen(w, '2026-07');
  issue(w, documentId, '2026-07-20');
  const before = runs(w, s.id).length;
  saved(w, s, { nextOnly: [L('ZWEI')] });
  assert.deepEqual([places(w, s), runs(w, s.id).length], [at({ free: ['ZWEI'] }), before]);
  assert.deepEqual(w.deps.store.db.prepare("SELECT entity_id, action FROM audit_log WHERE entity_kind = 'recurring_one_off'").all(), [{ entity_id: `${s.id}:${id}:${documentId}`, action: 'recurring_one_off_billed' }]);
  refused(w, s, { nextOnly: [{ ...L('EIN'), id }] }, 'one_off_billed', { documentId });
});

test('a write leaves the lines of the cursor\'s own issued period to its settle, which records and reports it', () => {
  const { w, s, documentId } = waiting('own', [L('EIN')]);
  reopen(w, '2026-07');
  issue(w, documentId, '2026-07-20');
  saved(w, s, { patch: { notes: 'Danke' } });
  assert.deepEqual(places(w, s), at({ billed: ['EIN'] }));
  const [r] = tick(w, '2026-07-21').results;
  assert.deepEqual([r.outcome, r.documentId, JSON.parse(settled(w, s.id)[0].note).nextOnlyIds.length], ['issued', documentId, 1]);
  assert.deepEqual(places(w, s), at({}));
});

test('a skip of a period a person issued by hand: the line is billed, and no second invoice carries it', () => {
  const { w, s, documentId } = waiting('skip', [L('EIN')]);
  reopen(w, '2026-07');
  issue(w, documentId, '2026-07-20');
  must(w, 'skip_recurring_period', { scheduleId: s.id, period: '2026-07-01', reason: 'schon verrechnet', idempotencyKey: key() });
  tick(w, '2026-08-16');
  assert.deepEqual([perPeriod(w, s), places(w, s)], [['skipped', []], at({ billed: ['EIN'] })]);
  tick(w, '2026-09-16');
  assert.deepEqual([perPeriod(w, s), places(w, s)], [['skipped', [], []], at({})]);
});

test('an ended Serie: a cancelled draft gives its line back, and the read says it is on no invoice', () => {
  const w = world('end');
  const s = serie(w, { maxOccurrences: 1 });
  saved(w, s, { nextOnly: [L('EIN')] });
  const { documentId } = tick(w, '2026-07-16').results[0];
  assert.deepEqual([view(w, s).status, places(w, s)], ['ended', at({ draft: ['EIN'] })]);
  cancel(w, documentId);
  assert.deepEqual(places(w, s), at({ free: ['EIN'] }));
});

test('an ended Serie whose draft is issued reads as billed', () => {
  const w = world('endi');
  const s = serie(w, { maxOccurrences: 1 });
  saved(w, s, { nextOnly: [L('EIN')] });
  issue(w, tick(w, '2026-07-16').results[0].documentId, '2026-07-17');
  assert.deepEqual(places(w, s), at({ billed: ['EIN'] }));
});

// --- The walk ------------------------------------------------------------------------------------

const upcoming = (w, s) => must(w, 'get_recurring_schedule', { scheduleId: s.id }).upcoming;

test('the walk and the dry run ask the key of a period: a draft that waits, one a person cancelled, one a person issued', () => {
  const { w, s, documentId } = waiting('walk', [L('EIN')]);
  saved(w, s, { nextOnly: [L('ZWEI', 7000)] });
  // The draft's own total: a person changed it, and the price of the Serie is another one by now.
  const lines = must(w, 'get_document', { documentId }).lines;
  must(w, 'update_document', { documentId, patch: { lines: lines.map((l) => ({ id: l.id, description: l.description, quantityMilli: l.quantityMilli, unitPriceMinor: l.description === 'EIN' ? 5100 : l.unitPriceMinor, taxCode: l.taxCode })) }, idempotencyKey: key() });
  const pick = (r) => [r.periodKey.slice(5, 7), r.outcome, r.waiting ?? false, r.amountMinor ?? null];
  const dry = (day) => tick(w, day, { dryRun: true }).results.map(pick);
  assert.deepEqual(dry('2026-08-16'), [['07', 'due', true, 47100], ['08', 'due', false, 49000]]);
  assert.deepEqual(upcoming(w, s).slice(0, 3).map(pick), [['07', 'due', true, 47100], ['08', 'due', false, 49000], ['09', 'due', false, 42000]]);
  const next = must(w, 'preview_recurring_invoice', { scheduleId: s.id });
  assert.deepEqual([next.periodKey, next.netMinor], ['2026-08-01', 49000]);

  cancel(w, documentId);
  assert.deepEqual(dry('2026-08-16'), [['07', 'discarded', false, null], ['08', 'due', false, 54000]]);
  assert.deepEqual(upcoming(w, s).slice(0, 2).map(pick), [['07', 'discarded', false, null], ['08', 'due', false, 54000]]);
  reopen(w, '2026-07');
  const real = tick(w, '2026-08-16').results;
  assert.deepEqual(real.map((r) => [r.periodKey.slice(5, 7), r.outcome]), [['07', 'discarded'], ['08', 'issued']]);
  assert.equal(w.deps.store.db.prepare('SELECT subtotal_minor FROM document WHERE id = ?').pluck().get(real[1].documentId), 54000);
});

test('a period a person issued by hand is foreseen as billed, with no amount', () => {
  const { w, s, documentId } = waiting('walki', [L('EIN')]);
  reopen(w, '2026-07');
  issue(w, documentId, '2026-07-20');
  const dry = tick(w, '2026-08-16', { dryRun: true });
  assert.deepEqual([dry.results.map((r) => [r.outcome, r.amountMinor ?? null, r.documentId ?? null]), dry.totalMinor], [[['issued', null, documentId], ['due', 42000, null]], 42000]);
  assert.deepEqual(upcoming(w, s).slice(0, 2).map((r) => r.outcome), ['issued', 'due']);
  assert.deepEqual(tick(w, '2026-08-16').results.map((r) => r.outcome), ['issued', 'issued']);
});

test('the VAT change list names the free lines with the period that bills them, never the ones on a draft', async () => {
  const { seriesReaching } = await import('../../dist/core/recurring/recurring.js');
  const { makeContext } = await import('../../dist/core/context.js');
  const { w, s, documentId } = waiting('vat', [L('EIN')]);
  saved(w, s, { nextOnly: [L('ZWEI')] });
  const { store, ...deps } = w.deps;
  const reach = (day) => seriesReaching(makeContext(store, { ...deps, workspaceId: w.workspaceId }), day)[0];
  assert.deepEqual([reach('2026-07-15').period, words(reach('2026-07-15').lines)], ['2026-08-01', ['Gartenpflege', 'ZWEI']]);
  assert.deepEqual(words(reach('2026-09-15').lines), ['Gartenpflege'], 'August bills ZWEI first');
  assert.deepEqual(Object.keys(reach('2026-07-15').lines[1]).sort(), ['description', 'taxCode', 'unitPriceMinor']);
  cancel(w, documentId);
  assert.deepEqual(words(reach('2026-07-15').lines), ['Gartenpflege', 'EIN', 'ZWEI']);
});

// --- Currency ------------------------------------------------------------------------------------

function currencyWorld(seed, units) {
  const w = world(seed);
  rate(w);
  if (units) setSetting(w, 'items.units', 'on');
  const item = must(w, 'create_item', { name: 'Einrichtung', type: 'service', defaultUnitPriceMinor: 5000, idempotencyKey: key() });
  const itemId = item.item?.id ?? item.itemId;
  const s = serie(w, { autoIssue: true, lines: [{ description: 'Gartenpflege', unitPriceMinor: 0, taxCode: 'UST81' }] });
  return { w, s, itemId };
}
const euroPrice = (w, itemId) => {
  const pl = must(w, 'price_lists_upsert', { name: 'Euro', contactId: w.contactId, idempotencyKey: key() });
  must(w, 'price_lists_set_price', { priceListId: pl.priceList?.id ?? pl.priceListId ?? pl.id, itemId, priceMinor: 4000, currency: 'EUR', validFrom: '2026-01-01', idempotencyKey: key() });
};
const lock = (w) => {
  close(w, '2026-07');
  return tick(w, '2026-07-16').results[0].documentId;
};

for (const units of [true, false]) test(`the currency changes while the draft waits, then the draft is cancelled, units ${units ? 'on' : 'off'}`, () => {
  const { w, s, itemId } = currencyWorld('cur', units);
  euroPrice(w, itemId);
  saved(w, s, { nextOnly: [{ itemId, description: 'Einrichtung', unitPriceMinor: 6000, taxCode: 'UST81' }] });
  const documentId = lock(w);
  const change = saved(w, s, { patch: { currency: 'EUR' } });
  assert.equal(change.itemPriceRedecided, undefined, 'a line on a draft keeps its figure');
  cancel(w, documentId);
  const v = view(w, s);
  assert.deepEqual(v.nextOnly.map((l) => l.unitPriceMinor), [units ? 4000 : 6000]);
  assert.deepEqual(v.nextOnlyPrices, units ? [{ id: v.nextOnly[0].id, from: 6000, fromCurrency: 'CHF', to: 4000, toCurrency: 'EUR' }] : undefined);
  // The Serie goes back: the agreed figure is the figure again.
  const back = saved(w, s, { patch: { currency: 'CHF' } });
  assert.deepEqual(back.schedule.nextOnly.map((l) => l.unitPriceMinor), [6000]);
  assert.equal(back.schedule.nextOnlyPrices, undefined);
  reopen(w, '2026-07');
  tick(w, '2026-08-16');
  assert.deepEqual(w.deps.store.db.prepare('SELECT unit_price_minor FROM document_line WHERE item_id IS NOT NULL').pluck().all(), [6000]);
});

test('a line priced again as it is given: the run row names both figures, and the list holds the one that was sent', () => {
  const { w, s, itemId } = currencyWorld('curgive', true);
  euroPrice(w, itemId);
  saved(w, s, { nextOnly: [{ itemId, description: 'Einrichtung', unitPriceMinor: 6000, taxCode: 'UST81' }] });
  const july = lock(w);
  saved(w, s, { patch: { currency: 'EUR', autoIssue: false } });
  cancel(w, july);
  reopen(w, '2026-07');
  const second = tick(w, '2026-08-16').results.at(-1);
  assert.equal(second.outcome, 'drafted');
  const row = settled(w, s.id).at(-1);
  assert.equal(w.deps.store.db.prepare('SELECT unit_price_minor FROM document_line WHERE document_id = ? AND item_id IS NOT NULL').pluck().get(second.documentId), 4000);
  assert.equal(view(w, s).nextOnlyInDraft[0].lines[0].unitPriceMinor, 4000);
  const { nextOnlyIds, nextOnlyPrices } = JSON.parse(row.note);
  assert.deepEqual([nextOnlyIds.length, nextOnlyPrices], [1, [{ id: nextOnlyIds[0], from: 6000, fromCurrency: 'CHF', to: 4000, toCurrency: 'EUR' }]]);
});

test('a line nothing prices in the new currency is open, not billed, until the Serie goes back or a person names a price', () => {
  const { w, s } = currencyWorld('unpriced', true);
  saved(w, s, { nextOnly: [L('EIN')] });
  const documentId = lock(w);
  saved(w, s, { patch: { currency: 'EUR' } });
  cancel(w, documentId);
  assert.deepEqual(places(w, s), at({ open: ['EIN:price'] }));
  const id = view(w, s).nextOnlyOpen[0].id;
  refused(w, s, { nextOnly: [{ ...L('EIN'), id }] }, 'one_off_open', { id, openReason: 'price' });
  refused(w, s, { nextOnly: [], nextOnlyRead: [id] }, 'one_off_open', { id });
  refused(w, s, { oneOffOpen: [{ id, billed: false }] }, 'invalid_input', { reason: 'price_missing', field: 'oneOffOpen[1].unitPriceMinor' });
  const back = saved(w, s, { patch: { currency: 'CHF' } });
  assert.deepEqual(back.schedule.nextOnly.map((l) => l.unitPriceMinor), [5000]);
  saved(w, s, { patch: { currency: 'EUR' }, nextOnly: [], nextOnlyRead: [id] });
  assert.deepEqual(places(w, s), at({}));
});

test('the answer to a line without a price: a person names it, and it is billed at that price', () => {
  const { w, s } = currencyWorld('answer', true);
  saved(w, s, { nextOnly: [L('EIN')] });
  const documentId = lock(w);
  saved(w, s, { patch: { currency: 'EUR' } });
  cancel(w, documentId);
  const id = view(w, s).nextOnlyOpen[0].id;
  const res = saved(w, s, { oneOffOpen: [{ id, billed: false, unitPriceMinor: 4700 }] });
  assert.deepEqual([res.schedule.nextOnly.map((l) => [l.id, l.unitPriceMinor]), res.schedule.nextOnlyOpen], [[[id, 4700]], []]);
  refused(w, s, { oneOffOpen: [{ id, billed: true }] }, 'invalid_state', { reason: 'one_off_not_open' });
});

test('a currency change re-decides the free lines it leaves, and names each by its place', () => {
  const { w, s, itemId } = currencyWorld('free', true);
  euroPrice(w, itemId);
  const line = { itemId, description: 'Einrichtung', unitPriceMinor: 6000, taxCode: 'UST81' };
  saved(w, s, { nextOnly: [L('Hinweis', 0), line] });
  const res = saved(w, s, { patch: { currency: 'EUR' } });
  assert.deepEqual(res.itemPriceRedecided, [{ field: 'nextOnly', index: 2, from: 6000, to: 4000 }]);
  saved(w, s, { nextOnly: [L('Hinweis', 0), L('Text', 100)] });
  refused(w, s, { patch: { currency: 'CHF' } }, 'currency_mismatch', { field: 'nextOnly[2].unitPriceMinor', position: 2 });
});

// --- A book from before this build ---------------------------------------------------------------

/** The book as the build before wrote it: no `draft`, no ids, nothing on the run rows, the column empty. */
function older(w, s, lines) {
  const { db } = w.deps.store;
  db.prepare('UPDATE recurring_schedule SET next_only = ?, one_off_draft = NULL WHERE id = ?').run(lines.length > 0 ? JSON.stringify(lines) : null, s.id);
  db.exec('DROP TRIGGER IF EXISTS recurring_run_log_no_update');
  db.prepare("UPDATE recurring_run_log SET note = NULL WHERE schedule_id = ?").run(s.id);
}
/** The waiting draft was made at 09:00 on 16.07.; the lines were entered the day before. */
function olderWaiting(seed, lines = [L('EIN')]) {
  const w = world(seed);
  const s = serie(w, { autoIssue: true });
  must({ ...w, deps: on(w, '2026-07-15') }, 'update_recurring_schedule', { scheduleId: s.id, patch: {}, nextOnly: lines });
  close(w, '2026-07');
  const { documentId } = tick(w, '2026-07-16').results[0];
  older(w, s, lines);
  return { w, s, documentId };
}

for (const byHand of [false, true]) test(`an older draft, nobody touched the Serie since${byHand ? ', issued by hand before the first run' : ''}: its lines went with it`, () => {
  const { w, s, documentId } = olderWaiting('old');
  assert.deepEqual(places(w, s), at({ draft: ['EIN'] }), 'read before anything was stored');
  reopen(w, '2026-07');
  if (byHand) issue(w, documentId, '2026-07-20');
  tick(w, '2026-08-16');
  assert.deepEqual([perPeriod(w, s), places(w, s)], [[['EIN'], []], at({})]);
  assert.deepEqual(JSON.parse(settled(w, s.id)[0].note).nextOnlyIds.length, 1);
});

test('an older draft and a save since: a person is asked, and either answer puts the line in one place', () => {
  for (const billed of [true, false]) {
    const { w, s, documentId } = olderWaiting('ask');
    must({ ...w, deps: on(w, '2026-07-17') }, 'pause_recurring_schedule', { scheduleId: s.id });
    // The old build's save: the list replaced, an audit row, the column not known.
    must({ ...w, deps: on(w, '2026-07-17') }, 'resume_recurring_schedule', { scheduleId: s.id });
    must({ ...w, deps: on(w, '2026-07-17') }, 'update_recurring_schedule', { scheduleId: s.id, patch: { notes: 'neu' } });
    older(w, s, [L('EIN'), L('ZWEI')]);
    assert.deepEqual(places(w, s), at({ open: ['EIN:older_draft', 'ZWEI:older_draft'] }));
    reopen(w, '2026-07');
    tick(w, '2026-08-16');
    assert.deepEqual([perPeriod(w, s), places(w, s)], [[['EIN'], []], at({ open: ['EIN:older_draft', 'ZWEI:older_draft'] })], 'never billed on a guess');
    const [ein, zwei] = view(w, s).nextOnlyOpen;
    assert.deepEqual(ein.documentIds, [documentId]);
    refused(w, s, { oneOffOpen: [{ id: zwei.id, billed: false, unitPriceMinor: 1 }] }, 'invalid_input', { reason: 'price_known', unitPriceMinor: 5000 });
    saved(w, s, { oneOffOpen: [{ id: ein.id, billed: true }, { id: zwei.id, billed }] });
    assert.deepEqual(places(w, s), at({ free: billed ? [] : ['ZWEI'] }));
    tick(w, '2026-09-16');
    assert.deepEqual(perPeriod(w, s)[2], billed ? [] : ['ZWEI']);
    assert.equal(w.deps.store.db.prepare("SELECT COUNT(*) FROM audit_log WHERE action = 'recurring_one_off_closed'").pluck().get(), billed ? 2 : 1);
  }
});

test('an older draft whose book has no history to read: the same question; cancelled, it has fallen away', () => {
  const { w, s, documentId } = olderWaiting('nohist');
  w.deps.store.db.exec("DROP TRIGGER IF EXISTS audit_log_no_delete; DELETE FROM audit_log WHERE entity_kind = 'recurring_schedule'");
  assert.deepEqual(places(w, s), at({ open: ['EIN:older_draft'] }));
  saved(w, s, { patch: { notes: 'neu' } });
  assert.deepEqual(places(w, s), at({ open: ['EIN:older_draft'] }), 'stored, and asked once');
  cancel(w, documentId);
  assert.deepEqual(places(w, s), at({ free: ['EIN'] }));
});

test('an older Serie without a document: its lines are free, and the look is done once', () => {
  const w = world('olderfree');
  const s = serie(w, {});
  older(w, s, [L('EIN')]);
  const [read] = view(w, s).nextOnly;
  assert.deepEqual(view(w, s).nextOnly, [read], 'the same id at every read');
  assert.deepEqual(words(saved(w, s, { nextOnly: [{ ...read, unitPriceMinor: 5200 }], nextOnlyRead: [read.id] }).schedule.nextOnly), ['EIN']);
  assert.equal(scheduleRow(w, s.id).one_off_draft, '{}');
  tick(w, '2026-07-16');
  assert.deepEqual(perPeriod(w, s), [['EIN']]);
});

test('the last draft stands on the Serie with the periods it covers', () => {
  const w = world('ahead');
  setSetting(w, 'recurring.prebill', 'on');
  const s = serie(w, { prebillPeriods: 3 });
  assert.equal(scheduleRow(w, s.id).one_off_draft, '{}', 'a new Serie has nothing to look at');
  const { documentId } = tick(w, '2026-07-16').results[0];
  assert.deepEqual(JSON.parse(scheduleRow(w, s.id).one_off_draft), { documentId, period: '2026-07-01', ahead: ['2026-08-01', '2026-09-01'] });
});

// --- Another workspace ---------------------------------------------------------------------------

test('no other workspace reads, saves or answers a line of this one', () => {
  const { w, s } = waiting('mine', [L('EIN')]);
  const other = { ...w, workspaceId: mintWorkspace(w.deps, 'Holzbau Morgental GmbH', key()).workspaceId };
  const id = view(w, s).nextOnlyInDraft[0].lines[0].id;
  assert.equal(save(other, s, { nextOnly: [], nextOnlyRead: [id] }).error, 'not_found');
  assert.equal(save(other, s, { oneOffOpen: [{ id, billed: true }] }).error, 'not_found');
  assert.deepEqual(places(w, s), at({ draft: ['EIN'] }));
});
