// @ts-nocheck
/**
 * Critic probes for `claude/engine-book-day` (non-author critic, 12.12.2026). Each failing test is a finding in
 * docs/planning/engine-book-day-critic-verdict.md, named by its id (EBD-n). A passing test is a check that came back
 * clean and stays as evidence.
 *
 * SYNTHETIC BY CONSTRUCTION: an invented book, invented names, amounts and rates; a published SIX sample QR-IBAN.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { renderPromptOverActions } from '../../dist/api/mcp.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';
import { scanSource } from './book-day-scan.mjs';
import { judge } from './book-day-guard.test.mjs';

const SETUP = '2026-12-01T09:00:00.000Z';
/** 23:30 UTC on 31.12.2026: 00:30 on 01.01.2027 in Zurich (CET). The book's day is 01.01, the UTC day 31.12. */
const AFTER_LOCAL_MIDNIGHT = '2026-12-31T23:30:00.000Z';
const LOCAL_MIDNIGHT_MS = Date.parse('2026-12-31T23:00:00.000Z');
const D1 = '2026-12-31';
const D2 = '2027-01-01';

const must = (res, what) => {
  assert.equal(res?.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
};

/** A book (Zurich by default) whose clock the probe sets or swaps for a crossing clock. */
function book(seed, zone) {
  let impl = { now: () => SETUP };
  const clock = { now: () => impl.now(), set: (iso) => (impl = { now: () => iso }), use: (c) => (impl = c) };
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'studio' };
  const workspaceId = must(getAction('create_workspace').run(deps, { name: `Probe ${seed}`, idempotencyKey: `${seed}-ws` }), 'create_workspace').workspaceId;
  pinLegacyIssue(store.db, workspaceId);
  if (zone !== undefined) {
    store.db
      .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
      .run(workspaceId, 'time.zone', JSON.stringify(zone), SETUP, 'owner');
  }
  must(getAction('vat_seed_defaults').run(deps, { workspaceId }), 'vat_seed_defaults');
  must(getAction('set_vat_method').run(deps, { workspaceId, vatMethod: 'effektiv', vatAccounting: 'soll' }), 'set_vat_method');
  must(getAction('vat_configure').run(deps, { workspaceId, method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: `${seed}-vat` }), 'vat_configure');
  const w = { deps, store, clock, workspaceId, serial: 0 };
  w.key = (p) => `${seed}-${p}-${++w.serial}`;
  w.run = (name, input = {}, d = deps) => getAction(name).run(d, { workspaceId, ...input });
  w.setup = (name, input = {}) => {
    clock.set(SETUP);
    return must(w.run(name, input), name);
  };
  w.account = (number) => store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number).id;
  return w;
}

/** The class guard's clock: `k` reads before local midnight in Zurich, then one millisecond per read. */
function crossingClock(k) {
  let n = 0;
  const start = LOCAL_MIDNIGHT_MS - k;
  return { now: () => new Date(start + n++).toISOString(), reads: () => n };
}

// --- EBD-1: the agent seam judges a portal grant on the UTC day, the verb on the book's day ---------------------------

test('EBD-1: at 00:30 local on the day after expiry, the agent seam must not draft a Vorschlag for a token the verb calls dead', () => {
  const w = book('ebd1');
  const contactId = w.setup('create_contact', { partyRole: 'customer', name: 'Fiktiv Kundin AG', idempotencyKey: w.key('c') }).contact.id;
  const quoteId = w.setup('quotes_create', { contactId, validUntil: '2027-01-31', lines: [{ description: 'Leistung', unitPriceMinor: 30000, taxCode: 'UST81' }], idempotencyKey: w.key('q') }).document.id;
  w.setup('quotes_send', { quoteId, idempotencyKey: w.key('qs') });
  const grant = w.setup('portal_grant_create', { contactId, scopes: [{ kind: 'quote', id: quoteId }], expiresAt: D1, idempotencyKey: w.key('g') });
  w.setup('portal_grant_send', { grantId: grant.grantId, confirmed: true, idempotencyKey: w.key('gs') });

  w.clock.set(AFTER_LOCAL_MIDNIGHT);
  // The verb's own fence (portal/grants.ts, the book's day 01.01.2027): the grant expired on 31.12.
  assert.deepEqual(getAction('portal_resolve').run(w.deps, { token: grant.tokenOnce }), { ok: false, error: 'grant_denied' });
  const rows = () => w.store.db.prepare('SELECT (SELECT COUNT(*) FROM agent_action) AS drafted, (SELECT COUNT(*) FROM agent_call) AS traced').get();
  const before = rows();
  const res = handleRest('portal_quote_accept', { token: grant.tokenOnce, quoteId, idempotencyKey: w.key('pa') }, { ...w.deps, actor: 'agent' }).body;
  // src/api/agent-gate.ts liveTokenWorkspace: "an absent, unknown, expired, revoked, draft or vendor token is refused
  // exactly as before (grant_denied, audited by the verb), with no trace row and no tenant learned".
  assert.deepEqual(rows(), before, `the seam wrote rows for a dead token: ${JSON.stringify(res).slice(0, 200)}`);
  assert.equal(res.drafted, undefined, 'a Vorschlag to accept a quote under an expired grant was drafted');
});

// --- EBD-2: the checklist MCP prompt picks the period on the UTC day, checklist_start on the book's day ----------------

test('EBD-2: at 00:30 local on 01.01, the month-close prompt names the same last ended month that checklist_start picks', () => {
  const w = book('ebd2');
  w.clock.set(AFTER_LOCAL_MIDNIGHT);
  const started = must(w.run('checklist_start', { templateId: 'month_close', idempotencyKey: w.key('cs') }), 'checklist_start');
  assert.equal(started.periodLabel, '2026-12', 'the engine: December has ended on the book\'s day 01.01.2027');
  const prompt = renderPromptOverActions({ ...w.deps, actor: 'agent' }, 'checklist_month_close', { workspaceId: w.workspaceId });
  assert.doesNotMatch(prompt.text, /2026-11/, `the prompt picked another period than the engine: ${prompt.text.slice(0, 240)}`);
});

// --- EBD-3: landed_cost_voucher_create reads the clock three times (effective date, row instant, number year) ---------

function landedCostAct(k) {
  const w = book(`ebd3k${k}`);
  const vendorId = w.setup('create_contact', { partyRole: 'vendor', name: 'Fiktiv Baustoffe GmbH', idempotencyKey: w.key('v') }).contact.id;
  const item = w.setup('create_item', { name: 'Kies', defaultUnitPriceMinor: 900, idempotencyKey: w.key('i') }).item;
  w.store.db.prepare('UPDATE item SET track_stock = 1 WHERE workspace_id = ? AND id = ?').run(w.workspaceId, item.id);
  const loc = w.setup('stock_location_upsert', { name: 'Wareneingang', idempotencyKey: w.key('l') });
  const locationId = loc.location?.id ?? loc.locationId;
  const poId = w.setup('po_upsert', { supplierContactId: vendorId, lines: [{ itemId: item.id, qty: 5, unitPriceRappen: 1000, taxCode: 'VST-M' }], idempotencyKey: w.key('po') }).poId;
  w.setup('po_send', { poId, idempotencyKey: w.key('pos') });
  const lineId = w.run('po_get', { poId }).lines[0].id;
  w.setup('receipt_record', { poId, locationId, lines: [{ poLineId: lineId, qty: 5 }], idempotencyKey: w.key('rr') });
  const grLineId = w.store.db.prepare('SELECT id FROM goods_receipt_doc_line WHERE workspace_id = ? ORDER BY rowid LIMIT 1').get(w.workspaceId).id;
  const input = {
    costLines: [{ componentType: 'freight', amountMinor: 4000 }],
    targetGrLineIds: [grLineId],
    inventoryAccountId: w.account('1200'),
    clearingAccountId: w.account('2300'),
    idempotencyKey: w.key('act'),
  };
  const clock = crossingClock(k);
  w.clock.use(clock);
  const res = w.run('landed_cost_voucher_create', input);
  const reads = clock.reads();
  w.clock.set(SETUP);
  const v = w.store.db.prepare('SELECT number, effective_date FROM landed_cost_voucher WHERE workspace_id = ?').get(w.workspaceId);
  return { res, reads, v };
}

test('EBD-3: landed_cost_voucher_create across local midnight: the voucher number year is the year of its effective date', () => {
  const first = landedCostAct(1);
  must(first.res, 'landed_cost_voucher_create');
  const seen = [];
  for (let k = 0; k <= first.reads; k++) {
    const { res, v } = k === 1 ? first : landedCostAct(k);
    if (!res.ok || v === undefined) continue;
    const numberYear = /2027/.test(v.number) ? '2027' : /2026/.test(v.number) ? '2026' : null;
    seen.push(`k=${k} ${v.number} ${v.effective_date}`);
    assert.ok(v.effective_date === D1 || v.effective_date === D2, v.effective_date);
    assert.equal(numberYear, v.effective_date.slice(0, 4), `two days in one act after read ${k} of ${first.reads}: ${seen.join(' | ')}`);
  }
});

// --- EBD-4: under time.zone = UTC, tasks_reminders_due must answer as develop (today = asOf.slice(0, 10)) -------------

test('EBD-4: UTC book, tasks_reminders_due with an asOf that carries an offset buckets like develop', () => {
  const w = book('ebd4', 'UTC');
  w.clock.set('2026-03-01T09:00:00.000Z');
  must(w.run('tasks_create', { title: 'Nachfassen', assigneeUserId: 'studio', dueAt: '2026-03-10', reminderAt: '2026-03-09', idempotencyKey: w.key('t') }), 'tasks_create');
  const asOf = '2026-03-10T00:30:00+01:00';
  w.clock.set('2026-03-10T12:00:00.000Z');
  const res = must(w.run('tasks_reminders_due', { asOf }), 'tasks_reminders_due');
  assert.equal(res.items.length, 1, JSON.stringify(res));
  // develop: `const today = asOf.slice(0, 10)`, so the task due 2026-03-10 is in the `today` bucket.
  assert.equal(res.items[0].bucket, 'today', `under UTC the bucket moved off develop's answer: ${res.items[0].bucket}`);
});

// --- EBD-5: the guard's scanner misses UTC day cuts of these forms -----------------------------------------------------

const MISSED = [
  ['wall clock', 'const day = new Date().toISOString().slice(0, 10);'],
  ['wall clock year', 'const y = new Date(Date.now()).getUTCFullYear();'],
  ['clock with a fallback, cut later', 'const t = input.at ?? ctx.clock.now();\nconst day = t.slice(0, 10);'],
  ['multi-line clock cut', 'const day = ctx.clock\n  .now()\n  .slice(0, 10);'],
  ['regex cut of the clock', "const day = ctx.clock.now().replace(/T.*$/, '');"],
  ['upper-case SQL', "const r = db.prepare('SELECT * FROM x WHERE SUBSTR(created_at, 1, 10) = ?').all(day);"],
  ['SQL date() with a modifier', "const r = db.prepare(\"SELECT * FROM x WHERE date(created_at, 'start of month') = ?\").all(m);"],
  ['an instant not named *_at', 'const day = row.timestamp.slice(0, 10);'],
];
for (const [label, line] of MISSED) {
  test(`EBD-5: the book-day guard catches a planted UTC cut: ${label}`, () => {
    const hits = scanSource('src/core/planted/planted.ts', `${line}\n`);
    assert.ok(judge(hits).uncovered.length >= 1, `not caught: ${line}`);
  });
}

// --- EBD-6: a Zurich book throws on a calendar day before year 1000 in a range bound (develop answered) ---------------

test('EBD-6: Zurich book, a list filter on a day before year 1000 answers (develop: empty), never unexpected_error', () => {
  const w = book('ebd6');
  for (const [verb, input] of [
    ['notifications_list', { userId: 'studio', bucket: '0500-01-01' }],
    ['po_export', { table: 'orders', to: '0500-01-01' }],
    ['procurement_spend_summary', { from: '0400-01-01', to: '0500-12-31' }],
  ]) {
    const res = w.run(verb, input);
    assert.notEqual(res.error, 'unexpected_error', `${verb} ${JSON.stringify(input)}: ${JSON.stringify(res).slice(0, 160)}`);
  }
});

// --- Clean checks (evidence) -------------------------------------------------------------------------------------------

test('clean: receipt_record across local midnight keeps the GR number year and the receipt day on one day', () => {
  // Driven by the author's class guard too; re-run here at the two decisive reads only.
  for (const k of [0, 1, 2]) {
    const w = book(`rr${k}`);
    const vendorId = w.setup('create_contact', { partyRole: 'vendor', name: 'Fiktiv Holz AG', idempotencyKey: w.key('v') }).contact.id;
    const item = w.setup('create_item', { name: 'Brett', defaultUnitPriceMinor: 900, idempotencyKey: w.key('i') }).item;
    w.store.db.prepare('UPDATE item SET track_stock = 1 WHERE workspace_id = ? AND id = ?').run(w.workspaceId, item.id);
    const loc = w.setup('stock_location_upsert', { name: 'Hof', idempotencyKey: w.key('l') });
    const locationId = loc.location?.id ?? loc.locationId;
    const poId = w.setup('po_upsert', { supplierContactId: vendorId, lines: [{ itemId: item.id, qty: 2, unitPriceRappen: 1000, taxCode: 'VST-M' }], idempotencyKey: w.key('po') }).poId;
    w.setup('po_send', { poId, idempotencyKey: w.key('pos') });
    const lineId = w.run('po_get', { poId }).lines[0].id;
    w.clock.use(crossingClock(k));
    must(w.run('receipt_record', { poId, locationId, lines: [{ poLineId: lineId, qty: 2 }], idempotencyKey: w.key('rr') }), 'receipt_record');
    w.clock.set(SETUP);
    const gr = w.store.db.prepare('SELECT number, received_at FROM goods_receipt_doc WHERE workspace_id = ?').get(w.workspaceId);
    assert.equal(gr.number.includes(gr.received_at.slice(0, 4)), true, JSON.stringify(gr));
  }
});
