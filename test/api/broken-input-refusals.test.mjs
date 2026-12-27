// Four commands the timing sweep (`npm run sweep:slow`, 26.12.2026) caught answering a broken input with
// `unexpected_error` instead of a refusal that names the field. Each is a clean refusal now, and nothing is written.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleRest } from '../../dist/api/rest.js';
import { SEARCH_WORDS_MAX, searchWords } from '../../dist/core/search/fold.js';
import { SCENARIOS, fixture } from './conformance-contract.mjs';

const first = (verb, fx) => [SCENARIOS[verb](fx)].flat()[0];
const person = (fx) => ({ ...fx.deps, actor: 'studio' });
const rows = (fx, table) => fx.deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

test('capture_commit: a bill date or supply date that is no calendar day is refused by its field', () => {
  for (const [field, text] of [['billDate', ','], ['billDate', ','.repeat(10000)], ['billDate', '2026-02-30'], ['billDate', ''], ['supplyDate', ','], ['supplyDate', '31.12.2026']]) {
    const fx = fixture();
    const input = first('capture_commit', fx);
    const before = rows(fx, 'vendor_bill');
    const out = handleRest('capture_commit', { ...input, target: { ...input.target, [field]: text }, idempotencyKey: 'broken-1' }, person(fx)).body;
    assert.deepEqual([out.ok, out.error, out.field], [false, 'invalid_input', field], `${field} = ${JSON.stringify(text.slice(0, 12))}: ${JSON.stringify(out).slice(0, 200)}`);
    assert.equal(rows(fx, 'vendor_bill'), before);
    fx.deps.store.close();
  }
  const fx = fixture();
  assert.equal(handleRest('capture_commit', first('capture_commit', fx), person(fx)).body.ok, true, 'and a real day still commits');
  fx.deps.store.close();
});

test('create_bill_series: a supplier this book does not know is not_found', () => {
  for (const vendorId of ['nope', 'a'.repeat(10000), 'contact_999']) {
    const fx = fixture();
    const before = rows(fx, 'bill_series');
    const out = handleRest('create_bill_series', { ...first('create_bill_series', fx), vendorId, idempotencyKey: 'broken-2' }, person(fx)).body;
    assert.deepEqual([out.ok, out.error, out.field], [false, 'not_found', 'vendorId'], JSON.stringify(out).slice(0, 200));
    assert.equal(rows(fx, 'bill_series'), before);
    fx.deps.store.close();
  }
  const fx = fixture();
  assert.equal(handleRest('create_bill_series', first('create_bill_series', fx), person(fx)).body.ok, true);
  fx.deps.store.close();
});

test('quotes_create: a deal this workspace does not have is not_found, a deal of ANOTHER workspace too (§H-TENANT)', () => {
  const fx = fixture();
  const input = first('quotes_create', fx);
  const before = rows(fx, 'document');
  const unknown = handleRest('quotes_create', { ...input, dealId: 'nope', idempotencyKey: 'broken-3' }, person(fx)).body;
  assert.deepEqual([unknown.ok, unknown.error, unknown.field], [false, 'not_found', 'dealId'], JSON.stringify(unknown).slice(0, 200));

  // A deal that exists in the same file, in another workspace. The column's own reference was satisfied by it.
  const db = fx.deps.store.db;
  const deal = first('deals_create', fx);
  const made = handleRest('deals_create', deal, person(fx)).body;
  assert.equal(made.ok, true, JSON.stringify(made).slice(0, 300));
  const dealId = made.deal?.id ?? made.id ?? made.dealId;
  assert.equal(typeof dealId, 'string');
  const own = handleRest('quotes_create', { ...input, dealId, idempotencyKey: 'broken-4' }, person(fx)).body;
  assert.equal(own.ok, true, `a deal of this workspace is taken: ${JSON.stringify(own).slice(0, 300)}`);
  // Move the deal to another workspace id, as if it were a neighbour's (foreign keys off for this one edit).
  db.pragma('foreign_keys = OFF');
  db.prepare("UPDATE deal SET workspace_id = 'ws_neighbour' WHERE id = ?").run(dealId);
  db.pragma('foreign_keys = ON');
  const count = rows(fx, 'document');
  const foreign = handleRest('quotes_create', { ...input, dealId, idempotencyKey: 'broken-5' }, person(fx)).body;
  assert.deepEqual([foreign.ok, foreign.error, foreign.field], [false, 'not_found', 'dealId'], JSON.stringify(foreign).slice(0, 200));
  assert.equal(rows(fx, 'document'), count, 'nothing written');
  assert.ok(count > before);
  fx.deps.store.close();
});

test('contacts_log_activity: a deal this workspace does not have is not_found, a deal of ANOTHER workspace too (§H-TENANT)', () => {
  const fx = fixture();
  const input = first('contacts_log_activity', fx);
  const before = rows(fx, 'contact_activity');
  const unknown = handleRest('contacts_log_activity', { ...input, dealId: 'nope', idempotencyKey: 'broken-6' }, person(fx)).body;
  assert.deepEqual([unknown.ok, unknown.error, unknown.field], [false, 'not_found', 'dealId'], JSON.stringify(unknown).slice(0, 200));
  const made = handleRest('deals_create', first('deals_create', fx), person(fx)).body;
  assert.equal(made.ok, true, JSON.stringify(made).slice(0, 300));
  const dealId = made.deal?.id ?? made.id ?? made.dealId;
  const own = handleRest('contacts_log_activity', { ...input, dealId, idempotencyKey: 'broken-7' }, person(fx)).body;
  assert.equal(own.ok, true, `a deal of this workspace is taken: ${JSON.stringify(own).slice(0, 300)}`);
  const db = fx.deps.store.db;
  db.pragma('foreign_keys = OFF');
  db.prepare("UPDATE deal SET workspace_id = 'ws_neighbour' WHERE id = ?").run(dealId);
  db.pragma('foreign_keys = ON');
  const count = rows(fx, 'contact_activity');
  const foreign = handleRest('contacts_log_activity', { ...input, dealId, idempotencyKey: 'broken-8' }, person(fx)).body;
  assert.deepEqual([foreign.ok, foreign.error, foreign.field], [false, 'not_found', 'dealId'], JSON.stringify(foreign).slice(0, 200));
  assert.equal(rows(fx, 'contact_activity'), count, 'nothing written');
  assert.ok(count > before);
  fx.deps.store.close();
});

test('files_search: many words are a search, not an internal error; over the search limit they are refused by name', () => {
  const fx = fixture();
  const ask = (q) => handleRest('files_search', { workspaceId: fx.workspaceId, q }, person(fx)).body;
  for (const q of ['MWST '.repeat(4000), Array.from({ length: 2500 }, (_, i) => `w${i}`).join(' ')]) {
    const out = ask(q);
    assert.deepEqual([out.ok, out.reason, out.field, out.maxLength], [false, 'text_too_long', 'q', 200], JSON.stringify(out).slice(0, 200));
  }
  // At the limit, and with as many different words as a search holds.
  for (const q of ['MWST '.repeat(40), Array.from({ length: SEARCH_WORDS_MAX }, (_, i) => `w${i}`).join(' ')]) {
    assert.ok(q.length <= 200);
    const out = ask(q);
    assert.equal(out.ok, true, JSON.stringify(out).slice(0, 200));
    assert.deepEqual(out.files, []);
  }
  assert.deepEqual(searchWords('  MWST  mwst MWST '), ['MWST', 'mwst'], 'a word asked for twice is asked for once');
  assert.equal(searchWords(Array.from({ length: SEARCH_WORDS_MAX + 1 }, (_, i) => `w${i}`).join(' ')), null, 'more different words than a search holds find nothing');
  fx.deps.store.close();
});
