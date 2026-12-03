// @ts-nocheck
// D243 R02, the Kassensturz: denominations, expected, blind, the difference entry, VAT, reason, second person,
// append-only, reversal symmetry, idempotency, §H-TENANT, REST twin. SYNTHETIC DATA ONLY: every name and figure is
// invented for this suite.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const call = (deps, workspaceId, name, input = {}) => getAction(name).run(deps, { workspaceId, ...input });
const human = (deps, actor = 'studio') => ({ ...deps, actor });
const n = (db, sql, ...a) => db.prepare(sql).get(...a).n;
const DAY = '2026-07-15';

function world(name = 'Beispiel Laden GmbH', key = 'ws') {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, name, key);
  const h = human(deps);
  const set = (k, value) => {
    const r = call(h, workspaceId, 'settings_set', { key: k, value, idempotencyKey: `set-${k}-${String(value)}` });
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  const fund = (minor, date = DAY, k = `fund-${minor}-${date}`) => {
    const r = call(h, workspaceId, 'post_entry', {
      date,
      source: 'manual',
      description: 'Bargeld vom Bankkonto',
      lines: [
        { account: accId('1000'), debit: minor },
        { account: accId('1020'), credit: minor },
      ],
      idempotencyKey: k,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r;
  };
  const balance = (number) =>
    n(
      deps.store.db,
      `SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ?`,
      workspaceId,
      accId(number),
    );
  return { deps, workspaceId, accId, h, set, fund, balance };
}

test('ka-count-denoms: TILL sums the Swiss notes and coins; a total that disagrees is refused', () => {
  const t = world();
  t.fund(12_345);
  const denominations = { 10000: 1, 2000: 1, 200: 1, 100: 1, 20: 2, 5: 1 };
  const r = call(t.h, t.workspaceId, 'record_cash_count', { day: DAY, denominations, idempotencyKey: 'c1' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.count.countedMinor, 12_345);
  assert.equal(r.count.differenceMinor, 0);
  assert.equal(r.count.differenceEntryId, null, 'no difference, no entry');
  assert.deepEqual(r.count.denominations, { 10000: 1, 2000: 1, 200: 1, 100: 1, 20: 2, 5: 1 });
  const bad = call(t.h, t.workspaceId, 'record_cash_count', { day: DAY, denominations: { 200: 1 }, countedMinor: 300, idempotencyKey: 'c2' });
  assert.equal(bad.error, 'count_total_mismatch');
  const coin = call(t.h, t.workspaceId, 'record_cash_count', { day: DAY, denominations: { 2: 3 }, idempotencyKey: 'c3' });
  assert.equal(coin.error, 'invalid_denomination', 'the 2-Rappen coin is not legal tender');
  const thousand = call(t.h, t.workspaceId, 'record_cash_count', { day: DAY, denominations: { 100000: 1 }, idempotencyKey: 'c4' });
  assert.equal(thousand.ok, true, 'the 1000-franc note counts');
  assert.equal(thousand.count.countedMinor, 100_000);
});

test('ka-count-expected and ka-count-blind: the Sollbestand is the posted balance, withheld while blind', () => {
  const t = world();
  t.fund(50_000);
  const open = call(t.h, t.workspaceId, 'cash_count_expected', { day: DAY });
  assert.equal(open.ok, true, JSON.stringify(open));
  assert.equal(open.expectedMinor, 50_000);
  assert.equal(open.blind, false);
  t.set('cash.blind_count', true);
  const blind = call(t.h, t.workspaceId, 'cash_count_expected', { day: DAY });
  assert.equal(blind.expectedMinor, null);
  assert.equal(blind.blind, true);
  const counted = call(t.h, t.workspaceId, 'record_cash_count', { day: DAY, countedMinor: 49_000, idempotencyKey: 'b1' });
  assert.equal(counted.count.expectedMinor, 50_000, 'the stored count carries the expected');
  assert.equal(call(t.h, t.workspaceId, 'cash_count_expected', { day: DAY }).expectedMinor, 49_000, 'after the count it shows, the difference booked');
});

test('ka-count-diff-post: a shortfall is Aufwand 6700 an Kasse, without VAT, one entry; a surplus Kasse an 6700', () => {
  const t = world();
  t.fund(50_000);
  const short = call(t.h, t.workspaceId, 'record_cash_count', { day: DAY, countedMinor: 49_250, idempotencyKey: 's1' });
  assert.equal(short.ok, true, JSON.stringify(short));
  assert.equal(short.count.differenceMinor, -750);
  const lines = t.deps.store.db
    .prepare('SELECT a.number, l.debit_minor AS d, l.credit_minor AS c, l.tax_code FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY a.number')
    .all(short.count.differenceEntryId);
  assert.deepEqual(lines.map((l) => ({ ...l })), [
    { number: '1000', d: 0, c: 750, tax_code: null },
    { number: '6700', d: 750, c: 0, tax_code: null },
  ]);
  const entry = t.deps.store.db.prepare('SELECT date, status FROM journal_entry WHERE id = ?').get(short.count.differenceEntryId);
  assert.equal(entry.date, DAY);
  assert.equal(entry.status, 'posted');
  assert.equal(t.balance('1000'), 49_250, 'the Kasse now holds what was counted');

  const surplus = call(t.h, t.workspaceId, 'record_cash_count', { day: DAY, countedMinor: 49_300, idempotencyKey: 's2' });
  assert.equal(surplus.count.differenceMinor, 50);
  const sl = t.deps.store.db
    .prepare('SELECT a.number, l.debit_minor AS d, l.credit_minor AS c FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY a.number')
    .all(surplus.count.differenceEntryId);
  assert.deepEqual(sl.map((l) => ({ ...l })), [
    { number: '1000', d: 50, c: 0 },
    { number: '6700', d: 0, c: 50 },
  ]);
});

test('ka-count-diff-post: split_in_out books a surplus on 3600, a shortfall stays on 6700', () => {
  const t = world();
  t.fund(10_000);
  t.set('cash.difference_mode', 'split_in_out');
  const r = call(t.h, t.workspaceId, 'record_cash_count', { day: DAY, countedMinor: 10_120, idempotencyKey: 'x1' });
  const numbers = t.deps.store.db
    .prepare('SELECT a.number FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY a.number')
    .all(r.count.differenceEntryId)
    .map((x) => x.number);
  assert.deepEqual(numbers, ['1000', '3600']);
  const s = call(t.h, t.workspaceId, 'record_cash_count', { day: DAY, countedMinor: 10_000, idempotencyKey: 'x2' });
  const sn = t.deps.store.db
    .prepare('SELECT a.number FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY a.number')
    .all(s.count.differenceEntryId)
    .map((x) => x.number);
  assert.deepEqual(sn, ['1000', '6700']);
});

test('ka-count-diff-vat: a surplus taxed as a sale needs a reason, books 3200 with UST81 and 2200; a shortfall never', () => {
  const t = world();
  const cfg = call(t.h, t.workspaceId, 'vat_configure', { method: 'effektiv', timing: 'soll', registered: true, asOf: '2026-01-01', idempotencyKey: 'vat' });
  assert.equal(cfg.ok, true, JSON.stringify(cfg));
  t.fund(20_000);
  const noReason = call(t.h, t.workspaceId, 'record_cash_count', { day: DAY, countedMinor: 21_081, surplusAsSale: {}, idempotencyKey: 'v0' });
  assert.equal(noReason.error, 'reason_required');
  const r = call(t.h, t.workspaceId, 'record_cash_count', { day: DAY, countedMinor: 21_081, surplusAsSale: { reason: 'Barverkauf nicht erfasst' }, idempotencyKey: 'v1' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.count.surplusAsSale, true);
  assert.equal(r.count.reason, 'Barverkauf nicht erfasst');
  const lines = t.deps.store.db
    .prepare('SELECT a.number, l.debit_minor AS d, l.credit_minor AS c, l.tax_code FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY a.number')
    .all(r.count.differenceEntryId)
    .map((l) => ({ ...l }));
  assert.deepEqual(lines, [
    { number: '1000', d: 1_081, c: 0, tax_code: null },
    { number: '2200', d: 0, c: 81, tax_code: null },
    { number: '3200', d: 0, c: 1_000, tax_code: 'UST81' },
  ]);
  const audited = n(t.deps.store.db, "SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND action = 'cash.surplus_as_sale'", r.count.id);
  assert.equal(audited, 1, 'the override is audited');
  const short = call(t.h, t.workspaceId, 'record_cash_count', { day: DAY, countedMinor: 20_000, surplusAsSale: { reason: 'falsch' }, idempotencyKey: 'v2' });
  assert.equal(short.error, 'shortfall_never_vat');
  // surplus_as_turnover: every surplus is taxed and needs a reason.
  t.set('cash.difference_vat', 'surplus_as_turnover');
  const bare = call(t.h, t.workspaceId, 'record_cash_count', { day: DAY, countedMinor: 21_200, idempotencyKey: 'v3' });
  assert.equal(bare.error, 'reason_required');
});

test('ka-count-diff-reason: above the threshold a difference needs a reason', () => {
  const t = world();
  t.fund(10_000);
  t.set('cash.difference_reason_above_minor', 500);
  assert.equal(call(t.h, t.workspaceId, 'record_cash_count', { day: DAY, countedMinor: 9_600, idempotencyKey: 'r1' }).ok, true, 'within the threshold');
  const above = call(t.h, t.workspaceId, 'record_cash_count', { day: DAY, countedMinor: 8_000, idempotencyKey: 'r2' });
  assert.equal(above.error, 'reason_required');
  assert.equal(n(t.deps.store.db, 'SELECT COUNT(*) AS n FROM cash_count WHERE workspace_id = ?', t.workspaceId), 1, 'a refusal writes nothing');
  const ok = call(t.h, t.workspaceId, 'record_cash_count', { day: DAY, countedMinor: 8_000, reason: 'Wechselgeld falsch herausgegeben', idempotencyKey: 'r2' });
  assert.equal(ok.ok, true, 'the same key works once fixed: a refusal is never memoised');
});

test('ka-count-person: a second person confirms, never the counter', () => {
  const t = world();
  t.fund(5_000);
  t.set('cash.count_second_person', true);
  const r = call(t.h, t.workspaceId, 'record_cash_count', { day: DAY, countedMinor: 5_000, idempotencyKey: 'p1' });
  assert.equal(r.needsConfirmation, true);
  assert.equal(r.count.confirmed, false);
  const self = call(t.h, t.workspaceId, 'confirm_cash_count', { countId: r.count.id, idempotencyKey: 'k1' });
  assert.equal(self.error, 'same_person');
  const other = call(human(t.deps, 'owner'), t.workspaceId, 'confirm_cash_count', { countId: r.count.id, idempotencyKey: 'k2' });
  assert.equal(other.ok, true, JSON.stringify(other));
  assert.equal(other.count.confirmed, true);
  assert.equal(other.count.confirmedBy, 'owner');
});

test('ka-count-locked: the count row refuses UPDATE and DELETE; a correction is a new count; reversal mirrors', () => {
  const t = world();
  t.fund(30_000);
  const first = call(t.h, t.workspaceId, 'record_cash_count', { day: DAY, countedMinor: 29_000, idempotencyKey: 'l1' });
  assert.throws(() => t.deps.store.db.prepare('UPDATE cash_count SET counted_minor = 1 WHERE id = ?').run(first.count.id), /append-only/);
  assert.throws(() => t.deps.store.db.prepare('DELETE FROM cash_count WHERE id = ?').run(first.count.id), /append-only/);
  // The difference was wrong (a miscount): reverse the COUNT (D248 round 3: its entry is owned, reverse_entry refuses
  // it), then count again.
  assert.equal(call(t.h, t.workspaceId, 'reverse_entry', { entryId: first.count.differenceEntryId, date: DAY, idempotencyKey: 'rev0' }).error, 'owned_by');
  const reversed = call(t.h, t.workspaceId, 'reverse_cash_count', { countId: first.count.id, reason: 'verzählt', idempotencyKey: 'rev1' });
  assert.equal(reversed.ok, true, JSON.stringify(reversed));
  const rev = { reversalId: reversed.reversal.entryIds[0] };
  const orig = t.deps.store.db.prepare('SELECT account_id, debit_minor, credit_minor FROM journal_line WHERE entry_id = ? ORDER BY account_id').all(first.count.differenceEntryId);
  const mirror = t.deps.store.db.prepare('SELECT account_id, debit_minor, credit_minor FROM journal_line WHERE entry_id = ? ORDER BY account_id').all(rev.entryId ?? rev.reversalId);
  assert.deepEqual(mirror.map((l) => [l.account_id, l.debit_minor, l.credit_minor]), orig.map((l) => [l.account_id, l.credit_minor, l.debit_minor]), 'the reversal is the exact mirror');
  assert.equal(t.balance('1000'), 30_000);
  const again = call(t.h, t.workspaceId, 'record_cash_count', { day: DAY, countedMinor: 30_000, correctsCountId: first.count.id, idempotencyKey: 'l2' });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.count.correctsCountId, first.count.id);
  assert.equal(again.count.differenceMinor, 0);
  assert.equal(n(t.deps.store.db, 'SELECT COUNT(*) AS n FROM cash_count WHERE workspace_id = ?', t.workspaceId), 2, 'both counts stay');
});

test('idempotent per key: a replay returns the first count and writes no second row or entry', () => {
  const t = world();
  t.fund(10_000);
  const input = { day: DAY, countedMinor: 9_900, idempotencyKey: 'same' };
  const a = call(t.h, t.workspaceId, 'record_cash_count', input);
  const entries = n(t.deps.store.db, 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?', t.workspaceId);
  const b = call(t.h, t.workspaceId, 'record_cash_count', input);
  assert.deepEqual(b.count, a.count);
  assert.equal(n(t.deps.store.db, 'SELECT COUNT(*) AS n FROM cash_count WHERE workspace_id = ?', t.workspaceId), 1);
  assert.equal(n(t.deps.store.db, 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?', t.workspaceId), entries);
});

test('§H-TENANT: another workspace never sees or confirms this count', () => {
  const t = world();
  t.fund(10_000);
  const mine = call(t.h, t.workspaceId, 'record_cash_count', { day: DAY, countedMinor: 10_000, idempotencyKey: 't1' });
  const { workspaceId: other } = mintWorkspace(t.deps, 'Andere Firma AG', 'ws-2');
  assert.equal(call(t.h, other, 'list_cash_counts').counts.length, 0);
  assert.equal(call(human(t.deps, 'owner'), other, 'confirm_cash_count', { countId: mine.count.id, idempotencyKey: 't2' }).error, 'not_found');
  assert.equal(call(t.h, other, 'cash_count_expected', { day: DAY }).expectedMinor, 0);
});

test('ka-close-day-ends: at 03:00 a count at 01:30 Swiss time belongs to the previous day', () => {
  const t = world();
  // The suite clock is 2026-07-16T00:00Z, 02:00 in Zurich (summer time).
  assert.equal(call(t.h, t.workspaceId, 'cash_count_expected').businessDay, '2026-07-16');
  t.set('cash.day_ends_at', '03:00');
  assert.equal(call(t.h, t.workspaceId, 'cash_count_expected').businessDay, '2026-07-15');
});

test('ka-mcp-count-human: the agent drafts a Vorschlag; run itself it is refused human_only unless granted', () => {
  const t = world();
  t.fund(10_000);
  const viaRest = handleRest('record_cash_count', { workspaceId: t.workspaceId, day: DAY, countedMinor: 9_000, idempotencyKey: 'a1' }, { ...t.deps, actor: 'agent' }).body;
  assert.equal(n(t.deps.store.db, 'SELECT COUNT(*) AS n FROM cash_count WHERE workspace_id = ?', t.workspaceId), 0, 'the agent counted nothing');
  assert.equal(viaRest.drafted, true, JSON.stringify(viaRest));
  assert.equal(viaRest.dialCapability, 'post');
  // The person approves the draft count: it runs as that person.
  const approved = call(t.h, t.workspaceId, 'approve_drafted_action', { actionId: viaRest.actionId, idempotencyKey: 'ap1' });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  assert.equal(n(t.deps.store.db, 'SELECT COUNT(*) AS n FROM cash_count WHERE workspace_id = ? AND created_by = ?', t.workspaceId, 'studio'), 1);
  const direct = getAction('record_cash_count').run({ ...t.deps, actor: 'agent' }, { workspaceId: t.workspaceId, day: DAY, countedMinor: 9_000, idempotencyKey: 'a2' });
  assert.equal(direct.error, 'human_only');
});

test('REST twin: a person records a count through handleRest', () => {
  const t = world();
  t.fund(4_000);
  const res = handleRest('record_cash_count', { workspaceId: t.workspaceId, day: DAY, countedMinor: 4_000, idempotencyKey: 'rest1' }, t.h);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.count.countedMinor, 4_000);
});
