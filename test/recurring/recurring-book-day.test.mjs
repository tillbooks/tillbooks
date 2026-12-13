// @ts-nocheck
/**
 * A12 money path: every reader of "today" in the recurring capability is the book's day in its own `time.zone`
 * (D172; Europe/Zurich by default, `UTC` keeps the old cut). The owner's answer of 09.12.2026, "Yes, book's day",
 * extends the D254 dunning rule to Serienrechnungen: the tick bills what is due on the book's day and dates it there,
 * and pause, resume, the missed count, the term view, the end check, the copy's anchor, the preview and the attention
 * items read that same day, so no two readers disagree in the local-midnight window.
 *
 * The window: 23:30 UTC on 31.12.2026 is 00:30 on 01.01.2027 in Zurich (CET, UTC+1). Each case runs there under the
 * default zone, where the day is 01.01.2027, and under `time.zone = UTC`, where it is still 31.12.2026.
 *
 * SYNTHETIC BY CONSTRUCTION: an invented book, invented names, invented amounts; a published-format test QR-IBAN.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction, wiredContext } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';
import { recurringAttentionProvider } from '../../dist/core/recurring/attentionProvider.js';
import { runDueRecurring } from '../../dist/core/recurring/index.js';

const call = (deps, name, input) => getAction(name).run(deps, input);

/** 00:30 on 01.01.2027 in Zurich, still 31.12.2026 in UTC. */
const WINDOW = '2026-12-31T23:30:00.000Z';
const SETUP = '2026-12-01T09:00:00.000Z';
const NEXT_MORNING = '2027-01-01T09:00:00.000Z';

function must(res, what) {
  assert.equal(res?.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

/**
 * One book (or a second one in a shared store) on a clock the test moves: VAT registered, a creditor profile, one
 * customer. `zone` undefined keeps the default (Europe/Zurich).
 */
function book(seed, { zone, shared, start = SETUP } = {}) {
  let now = start;
  const clock = shared?.clock ?? { now: () => now, set: (iso) => (now = iso) };
  const store = shared?.store ?? new SqliteStore({ clock });
  const deps = shared?.deps ?? { store, clock, ids: sequenceIdGen(), actor: 'agent' };
  if (shared !== undefined) clock.set(SETUP);
  const workspaceId = must(call(deps, 'create_workspace', { name: `Werkstatt ${seed}`, idempotencyKey: `${seed}-ws` }), 'create_workspace').workspaceId;
  pinLegacyIssue(store.db, workspaceId);
  must(call(deps, 'vat_seed_defaults', { workspaceId }), 'vat_seed_defaults');
  must(call(deps, 'set_vat_method', { workspaceId, vatMethod: 'effektiv', vatAccounting: 'soll' }), 'set_vat_method');
  must(call(deps, 'vat_configure', { workspaceId, method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: `${seed}-vat` }), 'vat_configure');
  must(
    call(deps, 'set_creditor_profile', {
      workspaceId,
      creditorName: `Werkstatt ${seed} GmbH`,
      address: { street: 'Erfundenweg', buildingNo: '7', zip: '8400', town: 'Winterthur', country: 'CH' },
      qrIban: 'CH4431999123000889012',
    }),
    'set_creditor_profile',
  );
  const contactId = must(
    call(deps, 'create_contact', {
      workspaceId,
      partyRole: 'customer',
      name: 'Fiktiv Gartenbau AG',
      address: { street: 'Wiesenstrasse', houseNo: '3', zip: '3000', city: 'Bern', country: 'CH' },
      idempotencyKey: `${seed}-contact`,
    }),
    'create_contact',
  ).contact.id;
  const w = { seed, deps, store, clock, workspaceId, contactId, serial: 0 };
  if (zone !== undefined) setZone(w, zone);
  return w;
}

function setZone(w, zone) {
  w.store.db
    .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
    .run(w.workspaceId, 'time.zone', JSON.stringify(zone), SETUP, 'owner');
}

function setSetting(w, key, value) {
  w.store.db
    .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
    .run(w.workspaceId, key, JSON.stringify(value), SETUP, 'owner');
}

/** Run a verb on this book at an instant. */
function at(w, iso, name, input = {}) {
  w.clock.set(iso);
  return call(w.deps, name, { workspaceId: w.workspaceId, ...input });
}

function serie(w, extra = {}) {
  w.serial += 1;
  return must(
    at(w, SETUP, 'create_recurring_schedule', {
      contactId: w.contactId,
      lines: [{ description: 'Gartenpflege', unitPriceMinor: 42000, taxCode: 'UST81' }],
      interval: 'monthly',
      anchorDate: '2026-12-01',
      dueDays: 30,
      autoIssue: true,
      idempotencyKey: `${w.seed}-s${w.serial}`,
      ...extra,
    }),
    'create_recurring_schedule',
  ).schedule;
}

const tick = (w, iso, extra = {}) => must(at(w, iso, 'run_due_recurring', extra), `run_due_recurring at ${iso}`);

/** The invoices of one Serie, by the run log that names them (one row per invoice). */
function invoicesOf(w, scheduleId) {
  return w.store.db
    .prepare(
      `SELECT d.id, d.status, d.issue_date, d.due_date, l.period_key FROM document d
         JOIN recurring_run_log l ON l.document_id = d.id AND l.workspace_id = d.workspace_id
        WHERE d.workspace_id = ? AND l.schedule_id = ? AND l.outcome IN ('drafted', 'issued')
        ORDER BY l.period_key`,
    )
    .all(w.workspaceId, scheduleId);
}

const invoiceRows = (w) => w.store.db.prepare("SELECT COUNT(*) AS n FROM document WHERE workspace_id = ? AND type = 'invoice'").get(w.workspaceId).n;

function settledRows(w, scheduleId, period) {
  return w.store.db
    .prepare(
      "SELECT COUNT(*) AS n FROM recurring_run_log WHERE workspace_id = ? AND schedule_id = ? AND period_key = ? AND outcome IN ('drafted', 'issued', 'discarded', 'skipped')",
    )
    .get(w.workspaceId, scheduleId, period).n;
}

const scheduleRow = (w, id) => w.store.db.prepare('SELECT * FROM recurring_schedule WHERE workspace_id = ? AND id = ?').get(w.workspaceId, id);

// --- The tick: what is due and the day it is dated -------------------------------------------------------------

test('Zurich: at 00:30 local on 01.01 the tick bills January and dates it 01.01, due 31.01', () => {
  const w = book('bd1');
  const s = serie(w);
  tick(w, SETUP); // December
  const res = tick(w, WINDOW);
  assert.equal(res.asOf, '2027-01-01', 'the tick cuts now in the book zone');
  assert.deepEqual(
    res.results.map((r) => [r.periodKey, r.outcome]),
    [['2027-01-01', 'issued']],
  );
  const jan = invoicesOf(w, s.id).find((i) => i.period_key === '2027-01-01');
  assert.equal(jan.issue_date, '2027-01-01');
  assert.equal(jan.due_date, '2027-01-31', 'the stamped due date is the book day + 30, the same day A10 issues on');
  const stamp = w.store.db.prepare("SELECT due_stamped FROM recurring_run_log WHERE schedule_id = ? AND period_key = '2027-01-01'").get(s.id);
  assert.equal(stamp.due_stamped, '2027-01-31');
  const supply = w.store.db.prepare('SELECT supply_date FROM document_line WHERE workspace_id = ? AND document_id = ?').get(w.workspaceId, jan.id);
  assert.equal(supply.supply_date, '2027-01-01', 'the Leistungsdatum is the period, never the run day');
});

test('UTC: the old cut holds, January waits for UTC midnight and is then dated 01.01', () => {
  const w = book('bd2', { zone: 'UTC' });
  const s = serie(w);
  tick(w, SETUP);
  const res = tick(w, WINDOW);
  assert.equal(res.asOf, '2026-12-31');
  assert.deepEqual(res.results, [], 'nothing is due on 31.12 in UTC');
  assert.equal(invoiceRows(w), 1);
  tick(w, '2027-01-01T00:30:00.000Z');
  const jan = invoicesOf(w, s.id).find((i) => i.period_key === '2027-01-01');
  assert.deepEqual([jan.issue_date, jan.due_date], ['2027-01-01', '2027-01-31']);
});

test('a period due on 31.12 drafted in the window is due 10 days from the book day (Zurich 11.01, UTC 10.01)', () => {
  for (const [zone, due] of [[undefined, '2027-01-11'], ['UTC', '2027-01-10']]) {
    const w = book(`bd3-${zone ?? 'zh'}`, { zone });
    const s = serie(w, { anchorDate: '2026-12-31', interval: 'yearly', dueDays: 10, autoIssue: false });
    const res = tick(w, WINDOW);
    assert.deepEqual(res.results.map((r) => [r.periodKey, r.outcome]), [['2026-12-31', 'drafted']], zone ?? 'Europe/Zurich');
    assert.equal(invoicesOf(w, s.id)[0].due_date, due, zone ?? 'Europe/Zurich');
  }
});

test('a caller asOf: an instant is cut in the zone, a bare day stays as given; until is bounded from the book day', () => {
  const zh = book('bd4');
  serie(zh);
  assert.equal(must(at(zh, WINDOW, 'run_due_recurring', { asOf: WINDOW, dryRun: true }), 'asOf instant').asOf, '2027-01-01');
  assert.equal(must(at(zh, WINDOW, 'run_due_recurring', { asOf: '2027-01-01', dryRun: true }), 'asOf day').asOf, '2027-01-01');
  assert.equal(at(zh, WINDOW, 'run_due_recurring', { asOf: '2027-01-02', dryRun: true }).error, 'as_of_in_future');
  must(at(zh, WINDOW, 'run_due_recurring', { until: '2027-02-01', dryRun: true }), 'until one month from 01.01');

  const utc = book('bd4u', { zone: 'UTC' });
  serie(utc);
  assert.equal(at(utc, WINDOW, 'run_due_recurring', { asOf: WINDOW, dryRun: true }).asOf, '2026-12-31');
  assert.equal(at(utc, WINDOW, 'run_due_recurring', { asOf: '2027-01-01', dryRun: true }).error, 'as_of_in_future');
  const until = at(utc, WINDOW, 'run_due_recurring', { until: '2027-02-01', dryRun: true });
  assert.deepEqual([until.error, until.reason], ['invalid_input', 'beyond_one_period']);
});

// --- Pause, resume and the missed count agree with the tick on the same instant --------------------------------

test('Zurich: resumeOn 01.01 is not in the future at 00:30 local; UTC accepts it', () => {
  const zh = book('bd5');
  const a = serie(zh);
  const refused = at(zh, WINDOW, 'pause_recurring_schedule', { scheduleId: a.id, resumeOn: '2027-01-01' });
  assert.deepEqual([refused.error, refused.field, refused.reason], ['invalid_input', 'resumeOn', 'not_in_future']);
  const utc = book('bd5u', { zone: 'UTC' });
  const b = serie(utc);
  assert.equal(must(at(utc, WINDOW, 'pause_recurring_schedule', { scheduleId: b.id, resumeOn: '2027-01-01' }), 'pause').schedule.resumeOn, '2027-01-01');
});

test('resume with skip in the window: the missed count and the tick agree on the day (Zurich skips January, UTC bills it later)', () => {
  for (const zone of [undefined, 'UTC']) {
    const w = book(`bd6-${zone ?? 'zh'}`, { zone });
    const s = serie(w);
    tick(w, SETUP); // December
    must(at(w, '2026-12-20T09:00:00.000Z', 'pause_recurring_schedule', { scheduleId: s.id }), 'pause');
    const res = must(at(w, WINDOW, 'resume_recurring_schedule', { scheduleId: s.id, missed: 'skip', reason: 'Betriebsferien' }), 'resume');
    if (zone === undefined) {
      assert.deepEqual(res.missed.periods, ['2027-01-01'], 'January fell due on the book day');
      tick(w, WINDOW);
      assert.equal(settledRows(w, s.id, '2027-01-01'), 1);
      assert.equal(w.store.db.prepare("SELECT outcome FROM recurring_run_log WHERE schedule_id = ? AND period_key = '2027-01-01'").get(s.id).outcome, 'skipped');
      tick(w, NEXT_MORNING);
      assert.equal(invoiceRows(w), 1, 'the skipped January is never billed, not even after UTC midnight');
    } else {
      assert.deepEqual(res.missed.periods, [], 'nothing fell due on 31.12');
      tick(w, WINDOW);
      assert.equal(invoiceRows(w), 1);
      tick(w, NEXT_MORNING);
      assert.equal(invoiceRows(w), 2, 'January was not missed, so it bills');
    }
  }
});

test('resume with bill in the window (Zurich): the tick bills exactly the periods the resume counted', () => {
  const w = book('bd7');
  const s = serie(w);
  tick(w, SETUP);
  must(at(w, '2026-12-20T09:00:00.000Z', 'pause_recurring_schedule', { scheduleId: s.id }), 'pause');
  const res = must(at(w, WINDOW, 'resume_recurring_schedule', { scheduleId: s.id }), 'resume');
  assert.equal(res.missed.count, 1);
  const ran = tick(w, WINDOW);
  assert.equal(ran.results.filter((r) => r.outcome === 'issued').length, res.missed.count);
});

test('a Serie paused until 01.01 resumes on the book day: Zurich at 00:30 local, UTC only after UTC midnight', () => {
  for (const zone of [undefined, 'UTC']) {
    const w = book(`bd8-${zone ?? 'zh'}`, { zone });
    const s = serie(w);
    tick(w, SETUP);
    must(at(w, '2026-12-20T09:00:00.000Z', 'pause_recurring_schedule', { scheduleId: s.id, resumeOn: '2027-01-01' }), 'pause');
    tick(w, WINDOW);
    assert.equal(scheduleRow(w, s.id).status, zone === undefined ? 'active' : 'paused', zone ?? 'Europe/Zurich');
    assert.equal(invoiceRows(w), zone === undefined ? 2 : 1, zone ?? 'Europe/Zurich');
  }
});

// --- Idempotent on ROWS across midnight -------------------------------------------------------------------------

test('a replay at the same instant, after UTC midnight and under a flipped zone bills January once (rows counted)', () => {
  const w = book('bd9');
  const s = serie(w);
  tick(w, SETUP);
  tick(w, WINDOW);
  tick(w, WINDOW);
  tick(w, '2027-01-01T00:30:00.000Z');
  tick(w, NEXT_MORNING);
  setZone(w, 'UTC');
  tick(w, NEXT_MORNING);
  tick(w, '2027-01-01T23:30:00.000Z');
  assert.equal(invoiceRows(w), 2, 'December and January, nothing twice');
  assert.equal(settledRows(w, s.id, '2027-01-01'), 1);
  assert.equal(invoicesOf(w, s.id).filter((i) => i.period_key === '2027-01-01').length, 1);
  const entries = w.store.db.prepare("SELECT COUNT(*) AS n FROM document WHERE workspace_id = ? AND type = 'invoice' AND posted_entry_id IS NOT NULL").get(w.workspaceId).n;
  assert.equal(entries, 2, 'one posted entry per billed period');
  assert.equal(scheduleRow(w, s.id).occurrences_done, 2);
});

// --- §H-TENANT ---------------------------------------------------------------------------------------------------

test('§H-TENANT: a Zurich book and a UTC book in one store are each cut by their own zone', () => {
  const zh = book('bd10');
  const utc = book('bd10u', { zone: 'UTC', shared: zh });
  const a = serie(zh);
  const b = serie(utc);
  tick(zh, SETUP);
  tick(utc, SETUP);
  const ranZh = tick(zh, WINDOW);
  assert.equal(ranZh.asOf, '2027-01-01');
  assert.ok(ranZh.results.every((r) => r.scheduleId === a.id), 'the Zurich tick never reaches the other book');
  const ranUtc = tick(utc, WINDOW);
  assert.equal(ranUtc.asOf, '2026-12-31', 'the other book keeps its own zone');
  assert.deepEqual(ranUtc.results, []);
  assert.equal(invoiceRows(zh), 2);
  assert.equal(invoiceRows(utc), 1);
  assert.equal(scheduleRow(utc, b.id).next_run_date, '2027-01-01');
  // Flip them: each book follows only its own setting.
  setZone(zh, 'UTC');
  setZone(utc, 'Europe/Zurich');
  tick(utc, WINDOW);
  assert.equal(invoiceRows(utc), 2);
  assert.equal(invoiceRows(zh), 2);
});

// --- The other readers: term, end, copy anchor, preview, cadence restart, index, attention --------------------

test('the term view and the end check read the book day (Zurich 01.01, UTC 31.12)', () => {
  for (const zone of [undefined, 'UTC']) {
    const w = book(`bd11-${zone ?? 'zh'}`, { zone });
    const rolling = serie(w, { minimumTermEnd: '2026-12-31', renewalMonths: 12 });
    const view = must(at(w, WINDOW, 'get_recurring_schedule', { scheduleId: rolling.id }), 'get').contract;
    assert.equal(view.termEnd, zone === undefined ? '2027-12-31' : '2026-12-31', zone ?? 'Europe/Zurich');
    const fixed = serie(w, { minimumTermEnd: '2027-01-01' });
    const ended = at(w, WINDOW, 'end_recurring_schedule', { scheduleId: fixed.id });
    assert.equal(ended.ok ? 'ended' : ended.error, zone === undefined ? 'ended' : 'needs_confirmation', zone ?? 'Europe/Zurich');
  }
});

test('the copy anchor, the preview due date and a cadence restart read the book day', () => {
  for (const zone of [undefined, 'UTC']) {
    const label = zone ?? 'Europe/Zurich';
    const w = book(`bd12-${zone ?? 'zh'}`, { zone });
    const s = serie(w, { anchorDate: '2026-12-31', interval: 'yearly', dueDays: 10, autoIssue: false });
    const copy = must(at(w, WINDOW, 'duplicate_recurring_schedule', { scheduleId: s.id, idempotencyKey: `${w.seed}-dup` }), 'duplicate');
    assert.equal(copy.schedule.anchorDate, zone === undefined ? '2027-02-01' : '2027-01-01', label);
    const preview = must(at(w, WINDOW, 'preview_recurring_invoice', { scheduleId: s.id }), 'preview');
    assert.equal(preview.dueDate, zone === undefined ? '2027-01-11' : '2027-01-10', label);
    const m = serie(w, { anchorDate: '2026-12-01' });
    const moved = must(at(w, WINDOW, 'update_recurring_schedule', { scheduleId: m.id, patch: { anchorDate: '2026-12-31' } }), 'update');
    assert.equal(moved.schedule.nextRunDate, zone === undefined ? '2027-01-31' : '2026-12-31', label);
  }
});

test('an index clause dated 01.01 is armed by the tick on the book day', () => {
  for (const zone of [undefined, 'UTC']) {
    const w = book(`bd13-${zone ?? 'zh'}`, { zone });
    const s = serie(w);
    must(at(w, SETUP, 'update_recurring_schedule', { scheduleId: s.id, patch: { indexation: 'percent', indexDate: '2027-01-01', indexPercentBp: 250 } }), 'indexation');
    tick(w, WINDOW);
    assert.equal(scheduleRow(w, s.id).index_proposal !== null, zone === undefined, zone ?? 'Europe/Zurich');
  }
});

test('the ending-soon Pendenz reads the book day: an end on 31.12 is past at 00:30 local in Zurich', () => {
  for (const zone of [undefined, 'UTC']) {
    const w = book(`bd14-${zone ?? 'zh'}`, { zone });
    serie(w, { name: 'Winterdienst', endDate: '2026-12-31' });
    w.clock.set(WINDOW);
    const items = recurringAttentionProvider.list(wiredContext(w.deps, w.workspaceId), { limit: 20 }).filter((i) => i.reasonCode === 'ending_soon');
    assert.equal(items.length, zone === undefined ? 0 : 1, zone ?? 'Europe/Zurich');
  }
});

test('the unpaid check and the tick read one day: setting recurring.unpaid_policy changes nothing in the window', () => {
  // The D254 r2 reader (overdueOwnInvoices) now shares bookDay with the tick; a Serie with nothing overdue bills.
  const w = book('bd15');
  setSetting(w, 'recurring.unpaid_policy', 'pause');
  const s = serie(w);
  tick(w, SETUP);
  tick(w, WINDOW);
  assert.equal(scheduleRow(w, s.id).status, 'active');
  assert.equal(invoiceRows(w), 2);
});

test('the notice Pendenz reads the book day: a last notice day of 31.12 is past at 00:30 local in Zurich', () => {
  for (const zone of [undefined, 'UTC']) {
    const w = book(`bd16-${zone ?? 'zh'}`, { zone });
    // Term to 31.01.2027, 31 days notice: the last day to give notice is 31.12.2026.
    serie(w, { name: 'Hauswartung', minimumTermEnd: '2027-01-31', noticeDays: 31 });
    w.clock.set(WINDOW);
    const all = recurringAttentionProvider.list(wiredContext(w.deps, w.workspaceId), { limit: 20 });
    const notice = all.filter((i) => i.reasonCode !== 'ending_soon');
    assert.equal(notice.length, zone === undefined ? 0 : 1, `${zone ?? 'Europe/Zurich'}: ${JSON.stringify(all)}`);
  }
});

test('a confirmed index applies from the next occurrence on or after the book day (Zurich 31.12.2027, UTC 31.12.2026)', () => {
  for (const zone of [undefined, 'UTC']) {
    const w = book(`bd17-${zone ?? 'zh'}`, { zone });
    const s = serie(w, { anchorDate: '2026-12-31', interval: 'yearly', autoIssue: false });
    must(at(w, SETUP, 'update_recurring_schedule', { scheduleId: s.id, patch: { indexation: 'percent', indexDate: '2026-12-15', indexPercentBp: 250 } }), 'indexation');
    tick(w, '2026-12-20T09:00:00.000Z'); // arms the proposal; the 31.12 period is not due yet
    assert.notEqual(scheduleRow(w, s.id).index_proposal, null);
    const ok = must(at(w, WINDOW, 'update_recurring_schedule', { scheduleId: s.id, patch: {}, confirmIndex: {} }), 'confirmIndex');
    assert.equal(ok.schedule.pendingChange.effectiveFrom, zone === undefined ? '2027-12-31' : '2026-12-31', zone ?? 'Europe/Zurich');
  }
});

test('the crash-window due-date fallback re-derives the stamp from the creation instant cut in the zone (Zurich)', () => {
  // A legacy run row without `due_stamped` (the crash window, or a row older than the column): the re-assert at issue
  // must recognise the machine stamp it wrote at 00:30 local, book day 01.01 + 30 = 31.01, and re-assert it from the
  // issue day. A slice of the instant would re-derive 30.01, read the draft's 31.01 as negotiated and keep it.
  const w = book('bd18');
  const s = serie(w);
  tick(w, SETUP);
  must(at(w, SETUP, 'close_month', { period: '2027-01', idempotencyKey: `${w.seed}-close` }), 'close_month');
  const first = tick(w, WINDOW);
  assert.equal(first.results[0].outcome, 'skipped_locked', JSON.stringify(first));
  const documentId = first.results[0].documentId;
  assert.equal(w.store.db.prepare('SELECT due_date FROM document WHERE id = ?').get(documentId).due_date, '2027-01-31');
  w.store.db.prepare("UPDATE recurring_run_log SET due_stamped = NULL WHERE schedule_id = ? AND period_key = '2027-01-01'").run(s.id);
  must(at(w, '2027-01-05T09:00:00.000Z', 'reopen_month', { period: '2027-01', idempotencyKey: `${w.seed}-open` }), 'reopen_month');
  const later = tick(w, '2027-01-05T09:00:00.000Z');
  assert.equal(later.results[0].outcome, 'issued', JSON.stringify(later));
  const row = w.store.db.prepare('SELECT issue_date, due_date FROM document WHERE id = ?').get(documentId);
  assert.deepEqual(row, { issue_date: '2027-01-05', due_date: '2027-02-04' }, 'the machine stamp is re-asserted from the issue day');
});

// --- Critic r1: the dated lookups the draft path calls into read the same day -----------------------------------

/** An item whose contact price list raises the price on 01.01.2027 (50.00 -> 60.00), synthetic. */
function priceChange(w) {
  setSetting(w, 'recurring.item_price', 'item_current');
  const item = must(at(w, SETUP, 'create_item', { name: 'Hosting', defaultUnitPriceMinor: 5000, defaultTaxCode: 'UST81', idempotencyKey: `${w.seed}-i` }), 'create_item').item;
  const list = must(at(w, SETUP, 'price_lists_upsert', { name: 'Gartenbau', contactId: w.contactId, idempotencyKey: `${w.seed}-pl` }), 'price_lists_upsert');
  const priceListId = list.priceList?.id ?? list.priceListId ?? list.id;
  must(at(w, SETUP, 'price_lists_set_price', { priceListId, itemId: item.id, priceMinor: 5000, currency: 'CHF', validFrom: '2026-01-01', idempotencyKey: `${w.seed}-p1` }), 'p1');
  must(at(w, SETUP, 'price_lists_set_price', { priceListId, itemId: item.id, priceMinor: 6000, currency: 'CHF', validFrom: '2027-01-01', idempotencyKey: `${w.seed}-p2` }), 'p2');
  return item;
}

test('item_current: the preview in the window lists the book-day price (Zurich 60.00, UTC 50.00)', () => {
  for (const [zone, price] of [[undefined, 6000], ['UTC', 5000]]) {
    const w = book(`bd19-${zone ?? 'zh'}`, { zone });
    const item = priceChange(w);
    // Anchored 31.12, yearly: the coming run is due 31.12, so the preview prices it at the run day, the book day.
    const s = serie(w, { anchorDate: '2026-12-31', interval: 'yearly', autoIssue: false, lines: [{ itemId: item.id, description: 'Hosting', unitPriceMinor: 5000, taxCode: 'UST81' }] });
    const preview = must(at(w, WINDOW, 'preview_recurring_invoice', { scheduleId: s.id }), 'preview');
    assert.equal(preview.lines[0].unitPriceMinor, price, zone ?? 'Europe/Zurich');
    const upcoming = must(at(w, WINDOW, 'get_recurring_schedule', { scheduleId: s.id }), 'get').upcoming[0];
    assert.equal(upcoming.amountMinor ?? upcoming.netMinor, price, `${zone ?? 'Europe/Zurich'} upcoming: ${JSON.stringify(upcoming)}`);
  }
});

test('a manual invoice filled from the item at 00:30 local is priced on its own issue day (the filler fallback)', () => {
  for (const [zone, price] of [[undefined, 6000], ['UTC', 5000]]) {
    const w = book(`bd20-${zone ?? 'zh'}`, { zone });
    const item = priceChange(w);
    const doc = must(at(w, WINDOW, 'create_document', { type: 'invoice', contactId: w.contactId, lines: [{ itemId: item.id, fillFromItem: true }], idempotencyKey: `${w.seed}-doc` }), 'create_document');
    assert.equal(doc.document.lines?.[0]?.unitPriceMinor ?? doc.lines?.[0]?.unitPriceMinor, price, zone ?? 'Europe/Zurich');
    const issued = must(at(w, WINDOW, 'issue_invoice', { invoiceId: doc.document.id, idempotencyKey: `${w.seed}-iss` }), 'issue_invoice');
    void issued;
    const row = w.store.db.prepare('SELECT issue_date FROM document WHERE id = ?').get(doc.document.id);
    assert.equal(row.issue_date, zone === undefined ? '2027-01-01' : '2026-12-31', 'the price day is the issue day');
  }
});

test('VAT era in the window (real eras, 7.7% to 8.1% on 01.01.2024): January bills at its own period rate, dated 01.01', () => {
  // The rate is keyed by the Leistungsdatum (the period), never by a today; this pins that the period which becomes due
  // on the book day carries the era of its own day. No synthetic rate: the 2024 change is the published one.
  const start = '2023-12-01T09:00:00.000Z';
  for (const zone of [undefined, 'UTC']) {
    const w = book(`bd21-${zone ?? 'zh'}`, { zone, start });
    const s = must(
      at(w, start, 'create_recurring_schedule', {
        contactId: w.contactId,
        lines: [{ description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }],
        interval: 'monthly',
        anchorDate: '2023-12-01',
        dueDays: 30,
        autoIssue: true,
        idempotencyKey: `${w.seed}-s`,
      }),
      'create_recurring_schedule',
    ).schedule;
    tick(w, start);
    tick(w, '2023-12-31T23:30:00.000Z');
    const vatOf = (period) =>
      w.store.db
        .prepare(
          `SELECT d.issue_date, SUM(jl.tax_amount_minor) AS tax FROM recurring_run_log l
             JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.document_id
             JOIN journal_line jl ON jl.entry_id = d.posted_entry_id AND jl.tax_amount_minor IS NOT NULL
            WHERE l.workspace_id = ? AND l.schedule_id = ? AND l.period_key = ? GROUP BY d.id`,
        )
        .get(w.workspaceId, s.id, period);
    assert.deepEqual(vatOf('2023-12-01'), { issue_date: '2023-12-01', tax: 7700 }, 'December 2023 at 7.7%');
    if (zone === undefined) {
      assert.deepEqual(vatOf('2024-01-01'), { issue_date: '2024-01-01', tax: 8100 }, 'January 2024 at 8.1%, dated 01.01');
    } else {
      assert.equal(vatOf('2024-01-01'), undefined, 'UTC: January is not due on 31.12');
    }
  }
});

test('asOf: an instant without an offset is refused (it would be read in the host zone); Z, +01:00 and a bare day pass', () => {
  const w = book('bd22');
  serie(w);
  const refused = at(w, WINDOW, 'run_due_recurring', { asOf: '2027-01-01T00:30', dryRun: true });
  assert.deepEqual([refused.error, refused.field, refused.reason], ['invalid_input', 'asOf', 'instant_without_offset']);
  assert.equal(at(w, WINDOW, 'run_due_recurring', { asOf: '2027-01-01T00:30:00', dryRun: true }).reason, 'instant_without_offset');
  assert.equal(must(at(w, WINDOW, 'run_due_recurring', { asOf: '2027-01-01T00:30:00+01:00', dryRun: true }), 'offset').asOf, '2027-01-01');
  assert.equal(must(at(w, WINDOW, 'run_due_recurring', { asOf: '2026-12-31T23:30:00Z', dryRun: true }), 'Z').asOf, '2027-01-01');
  assert.equal(must(at(w, WINDOW, 'run_due_recurring', { asOf: '2026-12-31', dryRun: true }), 'day').asOf, '2026-12-31');
});

/** A clock whose first read is 31.12 23:59:59 Zurich and every later read 01.01 00:00:01: midnight mid-tick. */
function crossingTick(w) {
  w.clock.set('2026-12-31T23:00:01.000Z');
  let reads = 0;
  const crossing = { now: () => (reads++ === 0 ? '2026-12-31T22:59:59.000Z' : '2026-12-31T23:00:01.000Z') };
  const ctx = wiredContext({ ...w.deps, clock: crossing }, w.workspaceId);
  const invoke = (tool, input, actor) => getAction(tool).run({ ...w.deps, actor }, input);
  return must(runDueRecurring(ctx, invoke, {}), 'tick');
}

test('one day per tick: price, due stamp and the unpaid check all read the tick\'s first clock read, even across midnight mid-run', () => {
  // The tick hands its single today to the line filler (critic r1, "never a second clock read"). A clock that reads
  // 31.12 23:59:59 Zurich on the tick's first read and 01.01 00:00:01 on every later one must still price the
  // period due 31.12 at the 31.12 list price (50.00): a second read inside the filler would take the 01.01 row.
  // This draft waits (autoIssue false), so every day is the tick's. Under auto-issue the tick hands its today to the
  // A10 issue since sales-book-day (`ISSUE_DAY`); test/sales/sales-book-day.test.mjs holds that crossing case.
  const w = book('bd23');
  const item = priceChange(w);
  setSetting(w, 'recurring.unpaid_policy', 'pause');
  setSetting(w, 'recurring.unpaid_days', 1);
  const s = serie(w, { anchorDate: '2026-12-31', interval: 'yearly', autoIssue: false, lines: [{ itemId: item.id, description: 'Hosting', unitPriceMinor: 5000, taxCode: 'UST81' }] });
  // An earlier invoice of this Serie, unpaid and due 30.12: one day overdue on 31.12 (not paused, the threshold is
  // more than one day), two on 01.01 (paused). Linked through the run log, as the tick links its own invoices.
  const own = must(at(w, SETUP, 'create_document', { type: 'invoice', contactId: w.contactId, dueDate: '2026-12-30', lines: [{ description: 'Vorjahr', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: 'bd23-own' }), 'create_document');
  must(at(w, SETUP, 'issue_invoice', { invoiceId: own.document.id, idempotencyKey: 'bd23-own-iss' }), 'issue_invoice');
  w.store.db
    .prepare(
      `INSERT INTO recurring_run_log (id, workspace_id, schedule_id, period_key, document_id, outcome, error, due_stamped, ran_at, draft_fingerprint, note)
       VALUES ('rrun-bd23-own', ?, ?, '2025-12-31', ?, 'issued', NULL, NULL, ?, NULL, NULL)`,
    )
    .run(w.workspaceId, s.id, own.document.id, SETUP);
  const res = crossingTick(w);
  assert.equal(res.asOf, '2026-12-31', 'the tick read 31.12 local once');
  assert.equal(scheduleRow(w, s.id).status, 'active', 'the unpaid check read 31.12 (1 day overdue), not 01.01 (2 days)');
  const doc = invoicesOf(w, s.id).find((i) => i.period_key === '2026-12-31');
  assert.ok(doc, 'the period due 31.12 was drafted');
  assert.equal(doc.due_date, '2027-01-30', 'the due stamp is 31.12 + 30, not 01.01 + 30');
  const price = w.store.db.prepare('SELECT unit_price_minor AS p FROM document_line WHERE workspace_id = ? AND document_id = ?').get(w.workspaceId, doc.id).p;
  assert.equal(price, 5000, 'priced on the tick day, not on a second read after midnight');
});

// --- Critic r2: every document kind prices on its OWN date (the filler has no day of its own) --------------------

test('price day == document day at 23:30Z in a Zurich book, per document kind (50.00 until 31.12, 60.00 from 01.01)', () => {
  const w = book('bd24');
  const item = priceChange(w);
  // Invoice (A10): a draft is dated at issue on the zone day (01.01), so it prices at 60.00, and issued now it is 01.01.
  const inv = must(at(w, WINDOW, 'create_document', { type: 'invoice', contactId: w.contactId, lines: [{ itemId: item.id, fillFromItem: true }], idempotencyKey: 'bd24-inv' }), 'create_document');
  must(at(w, WINDOW, 'issue_invoice', { invoiceId: inv.document.id, idempotencyKey: 'bd24-inv-iss' }), 'issue_invoice');
  const invRow = w.store.db.prepare('SELECT d.issue_date, l.unit_price_minor AS p FROM document d JOIN document_line l ON l.document_id = d.id WHERE d.id = ?').get(inv.document.id);
  assert.deepEqual([invRow.issue_date, invRow.p], ['2027-01-01', 6000], 'invoice');

  // Sales order (D03): on the book's day since engine-book-day (12.12.2026), 01.01, so it prices at 60.00 in both modes;
  // number year 2027 (under the r5 cut it was D03's UTC day 31.12, 50.00, 2026).
  for (const [mode, line] of [['fill', { itemId: item.id, quantityMilli: 1000, fillFromItem: true }], ['legacy', { itemId: item.id, quantityMilli: 1000 }]]) {
    const so = must(at(w, WINDOW, 'sales_order_create', { contactId: w.contactId, lines: [line], idempotencyKey: `bd24-so-${mode}` }), 'sales_order_create');
    const order = w.store.db.prepare('SELECT order_date, number FROM sales_order WHERE workspace_id = ? AND id = ?').get(w.workspaceId, so.salesOrder.id);
    const p = w.store.db.prepare('SELECT unit_price_rappen AS p FROM so_line WHERE workspace_id = ? AND sales_order_id = ?').get(w.workspaceId, so.salesOrder.id).p;
    assert.deepEqual([order.order_date.slice(0, 10), p], ['2027-01-01', 6000], `sales order (${mode}), number ${order.number}`);
    assert.match(order.number, /2027/, `sales order (${mode}) numbered in its own year`);
  }

  // Quote (C02, issued by A10 on `documentDayOf`): the day it would be issued on now, 01.01, so 60.00 in both modes.
  for (const [mode, line] of [['fill', { itemId: item.id, quantityMilli: 1000, fillFromItem: true }], ['legacy', { itemId: item.id, quantityMilli: 1000 }]]) {
    const q = must(at(w, WINDOW, 'quotes_create', { contactId: w.contactId, lines: [line], idempotencyKey: `bd24-q-${mode}` }), 'quotes_create');
    const qid = q.quote?.id ?? q.document?.id ?? q.quoteId;
    const p = w.store.db.prepare('SELECT unit_price_minor AS p FROM document_line WHERE workspace_id = ? AND document_id = ?').get(w.workspaceId, qid).p;
    assert.equal(p, 6000, `quote (${mode})`);
  }

  // Recurring (A12): the tick's own today, 01.01 (probe P1 asserts the same through the issued invoice).
  const s = serie(w, { anchorDate: '2027-01-01', interval: 'yearly', autoIssue: true, lines: [{ itemId: item.id, description: 'Hosting', unitPriceMinor: 5000, taxCode: 'UST81' }] });
  tick(w, WINDOW);
  const run = invoicesOf(w, s.id).find((i) => i.period_key === '2027-01-01');
  const rp = w.store.db.prepare('SELECT unit_price_minor AS p FROM document_line WHERE workspace_id = ? AND document_id = ?').get(w.workspaceId, run.id).p;
  assert.deepEqual([run.issue_date, rp], ['2027-01-01', 6000], 'recurring');
});

test('the filler refuses a fill with no document day instead of choosing one (legacy and fill mode)', async () => {
  const { fillLineFromItem } = await import('../../dist/core/sales/lineFill.js');
  const w = book('bd25');
  const item = priceChange(w);
  w.clock.set(WINDOW);
  const ctx = wiredContext(w.deps, w.workspaceId);
  const scope = { legacyContactId: w.contactId, contactId: w.contactId, currency: 'CHF' };
  const legacy = fillLineFromItem(ctx, { itemId: item.id, quantityMilli: 1000 }, 1, { verb: 'quote', ...scope });
  assert.deepEqual([legacy.ok, legacy.error, legacy.field], [false, 'invalid_date', 'documentDate'], JSON.stringify(legacy));
  const fill = fillLineFromItem(ctx, { itemId: item.id, quantityMilli: 1000, fillFromItem: true }, 1, { verb: 'document', ...scope });
  assert.deepEqual([fill.ok, fill.error], [false, 'invalid_date'], JSON.stringify(fill));
  const dated = fillLineFromItem(ctx, { itemId: item.id, quantityMilli: 1000, fillFromItem: true }, 1, { verb: 'document', ...scope, documentDate: '2026-12-31' });
  assert.equal(dated.line.unitPriceMinor, 5000, 'the caller\'s day decides');
});
