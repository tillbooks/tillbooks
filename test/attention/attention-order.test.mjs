// The order of Pendenzen (24.12.2026, docs/planning/lane-rulings/attention-order.md). The hub read the first rows of
// every queue, sorted them again by the day they arrived and cut: an agent that read every page saw 2 of 30 rows, and
// an overdue row late in its queue was in no filter and in no summary.
//
// What holds now, in the summary, the flat list and the grouped list: every queue is read whole, ordered once (urgency,
// rank, registration, the queue's own order) and cut last; one record in two queues is one row, the same one everywhere.
//
// SYNTHETIC BY CONSTRUCTION: every row, name and figure here is invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { attentionList, attentionSummary, ATTENTION_PROVIDERS } from '../../dist/core/attention/index.js';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace, manualPost } from '../api/support.mjs';

const RANK = { overdue: 3, due: 2, open: 1 };
const AREAS = ['bank', 'accounting', 'sales', 'system'];
const units = (i) => i.count ?? 1;
const sum = (rows) => rows.reduce((n, i) => n + units(i), 0);
const fakeCtx = { workspaceId: 'w', actor: 'a', clock: { now: () => '2026-07-16T08:00:00.000Z' }, capabilities: { assert: () => ({ ok: true }) } };

/** An invented queue. A row is [id, urgency, since, extra]. */
function queue(queueId, rows, { rank = 10, area = 'bank', kind = 'do', count } = {}) {
  const items = rows.map(([id, urgency, since = '2026-07-01', extra = {}]) => ({
    queueId, entityKind: 'k', entityId: id, titleKey: 't', titleParams: {}, since, urgency, deepLink: { route: '/bank', params: {} }, decisionOptions: [], ...extra,
  }));
  return { queueId, rank, area, kind, labelKey: 'l', readCapability: 'read_books', deepLinkRoute: '/bank', count: () => count ?? sum(items), list: (_c, o) => items.slice(0, o.limit) };
}

/** Every page of one answer, end to end. */
function pages(ctx, input, limit, providers = ATTENTION_PROVIDERS) {
  const rows = [];
  if (input.grouping === undefined) {
    for (let cursor; ; ) {
      const r = attentionList(ctx, { ...input, limit, ...(cursor ? { cursor } : {}) }, providers);
      rows.push(...r.items);
      cursor = r.nextCursor;
      if (cursor === undefined) return rows;
      assert.ok(rows.length < 5000, 'the pages end');
    }
  }
  for (const s of attentionList(ctx, { ...input, limit }, providers).sections) {
    rows.push(...s.items);
    for (let cursor = s.nextCursor; cursor !== undefined; ) {
      const [next] = attentionList(ctx, { ...input, limit, section: s.key, cursor }, providers).sections;
      rows.push(...next.items);
      cursor = next.nextCursor;
    }
  }
  return rows;
}
const ids = (rows) => rows.map((i) => i.entityId);
const day = (n) => new Date(Date.UTC(2026, 0, 1 + n)).toISOString().slice(0, 10);

test('every page size shows every row once and in one order, whatever the arrival and wherever the urgent rows stand', () => {
  const mixed = (i) => (i % 11 === 7 ? 'overdue' : i % 5 === 3 ? 'due' : 'open');
  const world = [
    queue('a', Array.from({ length: 45 }, (_, i) => [`a${i}`, mixed(i), day(45 - i)]), { rank: 20 }),
    queue('b', Array.from({ length: 30 }, (_, i) => [`b${i}`, mixed(i + 2), day((i * 7) % 30)]), { rank: 5, area: 'sales' }),
    queue('c', Array.from({ length: 25 }, (_, i) => [`c${i}`, i === 24 ? 'overdue' : 'open', day(i)]), { rank: 20 }),
  ];
  for (const [input, n] of [[{}, 100], [{ queueId: 'a' }, 45], [{ area: 'bank' }, 70], [{ grouping: 'by_kind' }, 100], [{ grouping: 'by_area' }, 100], [{ grouping: 'by_kind', queueId: 'a' }, 45]]) {
    const whole = ids(pages(fakeCtx, input, 1000, world));
    assert.equal(new Set(whole).size, n, JSON.stringify(input));
    for (const limit of [1, 2, 20, 25]) assert.deepEqual(ids(pages(fakeCtx, input, limit, world)), whole, `${JSON.stringify(input)}, pages of ${limit}`);
  }
  // Inside a queue, at one urgency, its own order: a0 a1 a2, though a0 arrived last.
  for (const input of [{ queueId: 'a' }, { queueId: 'a', grouping: 'by_kind' }]) {
    for (const u of ['overdue', 'due', 'open']) {
      const own = Array.from({ length: 45 }, (_, i) => i).filter((i) => mixed(i) === u).map((i) => `a${i}`);
      assert.deepEqual(ids(pages(fakeCtx, input, 20, world).filter((i) => i.urgency === u)), own);
    }
  }
  // Two queues of one rank do not mix: the one registered first stands first.
  const open = pages(fakeCtx, { area: 'bank' }, 20, world).filter((i) => i.urgency === 'open').map((i) => i.queueId);
  assert.deepEqual(open, [...open].sort());
});

test('a filter by urgency and the summary find the row that stands last in its queue', () => {
  const world = [queue('a', Array.from({ length: 40 }, (_, i) => [`a${i}`, i === 39 ? 'overdue' : 'open'])), queue('b', [['b0', 'due']], { rank: 1 })];
  assert.deepEqual(ids(pages(fakeCtx, { urgency: 'overdue' }, 20, world)), ['a39']);
  // Filtered before the cut: the first page of one row is the row asked for, not an empty page.
  const first = attentionList(fakeCtx, { urgency: 'due', limit: 1 }, world);
  assert.deepEqual([ids(first.items), first.nextCursor ?? null], [['b0'], null]);
  const s = attentionSummary(fakeCtx, { topLimit: 2 }, world);
  assert.deepEqual([s.queues.map((q) => [q.queueId, q.topUrgency]), ids(s.top)], [[['a', 'overdue'], ['b', 'due']], ['a39', 'b0']]);
});

test('one record in two queues is one row, the same in all three answers, with the urgency and the due day of the more urgent one', () => {
  for (const [other, dueAt] of [[{ dueAt: '2026-07-01' }, '2026-07-01'], [{}, undefined]]) {
    const world = [
      queue('low', [['l1', 'open'], ['x', 'overdue', '2026-07-01', other]], { rank: 20 }),
      queue('high', [['x', 'due', '2026-07-02', { dueAt: '2026-07-30' }], ['h1', 'open']], { rank: 5 }),
    ];
    const s = attentionSummary(fakeCtx, {}, world);
    const seen = [s.top, pages(fakeCtx, {}, 1, world), pages(fakeCtx, { urgency: 'overdue' }, 20, world), pages(fakeCtx, { grouping: 'by_kind' }, 1, world), pages(fakeCtx, { grouping: 'by_kind', urgency: 'overdue' }, 20, world)];
    for (const rows of seen) {
      const x = rows.filter((i) => i.entityId === 'x');
      assert.deepEqual(x.map((i) => [i.queueId, i.urgency, i.dueAt, i.count, i.collapsedWithQueueId]), [['high', 'overdue', dueAt, 2, 'low']]);
    }
    assert.deepEqual(s.queues.map((q) => [q.queueId, q.count, q.topUrgency]), [['low', 2, 'overdue'], ['high', 2, 'due']], 'each queue speaks for its own rows');
  }
  // The other way round the row keeps its own; at one rank the queue registered first keeps the record.
  const own = [queue('one', [['x', 'overdue', '2026-07-01', { dueAt: '2026-07-09' }]]), queue('two', [['x', 'open', '2026-07-01', { dueAt: '2026-08-01' }]])];
  assert.deepEqual(pages(fakeCtx, {}, 20, own).map((i) => [i.queueId, i.urgency, i.dueAt]), [['one', 'overdue', '2026-07-09']]);
});

test('the row for what a queue could not list stands after the rows of its urgency', () => {
  const world = [queue('a', [['r1', 'overdue'], ['r2', 'open'], ['r3', 'open']], { count: 9 })];
  const rows = pages(fakeCtx, { grouping: 'by_kind' }, 2, world);
  assert.deepEqual(ids(rows), ['r1', 'a:remainder', 'r2', 'r3']);
  assert.equal(sum(rows), 9);
});

test('against a plain oracle, in random worlds: read all, one row per record, order, filter, cut', () => {
  let seed = 20261224;
  const rnd = (n) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * n);
  };
  const oracle = (world, urgency) => {
    const placed = world.flatMap((q, reg) => q.list(null, { limit: 1e6 }).map((row, own) => ({ row, reg, own, rank: q.rank })));
    const byRecord = new Map();
    for (const p of placed) byRecord.set(p.row.entityId, [...(byRecord.get(p.row.entityId) ?? []), p]);
    return [...byRecord.values()]
      .map((twins) => {
        const [keeper] = [...twins].sort((a, b) => a.rank - b.rank || a.reg - b.reg || a.own - b.own);
        const top = Math.max(...twins.map((t) => RANK[t.row.urgency]));
        return { ...keeper, id: keeper.row.entityId, u: top, n: sum(twins.map((t) => t.row)) };
      })
      .filter((r) => urgency === undefined || r.u === RANK[urgency])
      .sort((a, b) => b.u - a.u || a.rank - b.rank || a.reg - b.reg || a.own - b.own)
      .map((r) => `${r.row.queueId}/${r.id}/${r.u}/${r.n}`);
  };
  for (let w = 0; w < 600; w += 1) {
    const world = Array.from({ length: 1 + rnd(4) }, (_, q) => {
      const taken = new Set();
      const rows = Array.from({ length: rnd(12) }, () => `e${rnd(25)}`).filter((id) => !taken.has(id) && taken.add(id));
      return queue(`q${q}`, rows.map((id) => [id, ['overdue', 'due', 'open'][rnd(3)], day(rnd(90)), rnd(4) === 0 ? { count: 1 + rnd(4) } : {}]), { rank: 1 + rnd(3), area: AREAS[rnd(4)] });
    });
    for (const urgency of [undefined, 'overdue', 'open']) {
      const got = pages(fakeCtx, urgency === undefined ? {} : { urgency }, [1, 3, 7, 50][rnd(4)], world).map((i) => `${i.queueId}/${i.entityId}/${RANK[i.urgency]}/${units(i)}`);
      assert.deepEqual(got, oracle(world, urgency), `world ${w}, ${urgency}`);
    }
    assert.deepEqual(ids(attentionSummary(fakeCtx, { topLimit: 4 }, world).top), oracle(world).slice(0, 4).map((r) => r.split('/')[1]));
  }
});

// --- The registered queues, on one seeded book ------------------------------------------------------------------------

/** Rows whose day of arrival runs against their own day. Records of modules with a long way in are stored directly. */
function seededBook() {
  const deps = { ...freshDeps('2026-07-16T08:00:00.000Z'), actor: 'studio' };
  const { workspaceId, accId } = mintWorkspace(deps, 'Beispiel Reihenfolge AG', 'order-ws');
  const { db } = deps.store;
  let n = 0;
  const call = (verb, input, d = deps) => {
    n += 1;
    const r = getAction(verb).run(d, { workspaceId, idempotencyKey: `o-${n}`, ...input });
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  const at = (moment) => (deps.clock = { now: () => moment });
  const set = (key, value) => call('settings_set', { key, value });

  // review_flag: three marked entries, two of them marked in the same moment.
  const entries = ['r1', 'r2', 'r3'].map((k) => call('post_entry', manualPost(accId, k))).map((p) => p.entryId ?? p.entry.id);
  for (const [entryId, moment] of [[entries[2], '2026-07-02T08:00:00.000Z'], [entries[0], '2026-07-05T08:00:00.000Z'], [entries[1], '2026-07-05T08:00:00.000Z']]) {
    at(moment);
    call('flag_entry', { entryId, reason: 'Konto prüfen' }, { ...deps, actor: 'reto' });
  }
  at('2026-07-16T08:00:00.000Z');

  // qr_match: hand-typed credits, two of one day.
  const bankAccountId = call('create_bank_account', { name: 'Beispielbank Konto', iban: 'CH9300762011623852957', currency: 'CHF', ledgerAccountId: accId('1020') }).bankAccountId;
  const credit = (minor, valueDate) => call('record_incoming_credit', { bankAccountId, amountMinor: minor, valueDate });
  for (const [minor, d] of [[100, '2026-07-10'], [200, '2026-07-12'], [300, '2026-07-10'], [400, '2026-07-08']]) credit(minor, d);

  // cash_book_stale: the named Kasse has been quiet for longer than the first one.
  const cash = (date, registerId) => call('book_cash_entry', { direction: 'in', amountMinor: 20_000, date, reasonId: 'bankbezug', party: 'Beispielbank AG', ...(registerId ? { registerId } : {}) });
  cash('2026-07-01');
  set('cash.stale_days', 5);

  set('cash.registers', 'several');
  const markt = call('create_cash_register', { name: 'Markt' }).registerId;
  const bar = call('create_cash_register', { name: 'Bar' }).registerId;
  cash('2026-06-20', markt);
  cash('2026-07-01', bar);

  // checklist_items_due: the older quarter was started last.
  call('vat_seed_defaults', {});
  call('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  for (const [period, moment] of [['2026-Q1', '2026-07-06T08:00:00.000Z'], ['2025-Q4', '2026-07-08T08:00:00.000Z']]) {
    at(moment);
    call('checklist_start', { templateId: 'vat_period', period });
  }

  // tasks_due: the first due one was written down last.
  for (const [title, due, moment] of [['spät', '2026-07-22', '2026-07-01'], ['mittel', '2026-07-19', '2026-07-03'], ['früh', '2026-07-17', '2026-07-05']]) {
    at(`${moment}T08:00:00.000Z`);
    call('tasks_create', { title, assigneeUserId: 'studio', dueAt: `${due}T10:00:00.000Z` });
  }
  at('2026-07-16T08:00:00.000Z');

  // The rest, stored as their modules store them (foreign keys and checks off: only the columns the queue reads matter).
  db.exec('PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON');
  const store = (table, row) => {
    const full = { workspace_id: workspaceId, ...row };
    for (const c of db.prepare(`PRAGMA table_info(${table})`).all()) {
      if (full[c.name] === undefined && c.notnull && c.dflt_value === null) full[c.name] = /INT|REAL|NUM/i.test(c.type) ? 0 : `x-${table}-${(n += 1)}`;
    }
    const cols = Object.keys(full);
    db.prepare(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => full[c]));
  };
  for (const [id, run_date] of [['d-03', '2026-07-03'], ['d-09', '2026-07-09'], ['d-01', '2026-07-01']]) store('dunning_run', { id, run_date, status: 'proposed', created_at: '2026-07-10' });
  for (const [id, needed_by, created_at] of [['req-late', '2026-08-20', '2026-07-01'], ['req-soon', '2026-07-20', '2026-07-10']]) {
    store('requisition', { id, number: id, status: 'submitted', needed_by, urgency: 'normal', currency: 'CHF', requester_id: 'other' });
    store('requisition_approval_task', { id: `t-${id}`, requisition_id: id, status: 'open', step_no: 1, created_at });
  }
  set('assets.warranty_reminder_days', 60);
  for (const [id, warranty_until, updated_at] of [['w-late', '2026-08-20', '2026-07-01'], ['w-soon', '2026-07-20', '2026-07-10']]) store('asset', { id, number: id, name: id, status: 'active', warranty_until, updated_at });
  set('assets.auto_run', true);
  for (const [id, period, calculated_at] of [['run-06', '2026-06', '2026-07-01'], ['run-05', '2026-05', '2026-07-10']]) store('asset_depreciation_run', { id, period, status: 'draft', calculated_at, created_at: calculated_at });
  set('purchasing.evv_check', 'warn');
  for (const [id, effective_date, created_at] of [['v-06', '2026-06-01', '2026-07-01'], ['v-05', '2026-05-01', '2026-07-10']]) {
    store('landed_cost_voucher', { id, number: id, status: 'draft', effective_date, created_at });
    store('landed_cost_line', { id: `l-${id}`, voucher_id: id, vat_method: 'x' });
  }
  store('retainer', { id: 'mandat', name: 'Mandat', status: 'active', period: 'monthly', starts_on: '2026-01-01', created_at: '2026-01-01' });
  for (const [period_key, updated_at] of [['2026-06', '2026-07-01'], ['2026-05', '2026-07-10']]) store('retainer_run', { id: `rr-${period_key}`, retainer_id: 'mandat', period_key, outcome: 'failed', updated_at });
  const serie = (id, row) => store('recurring_schedule', { id, name: id, status: 'active', lines_json: '[]', next_run_date: '2026-09-01', ...row });
  serie('end-late', { end_date: '2026-08-01', created_at: '2026-01-01', updated_at: '2026-07-01' });
  serie('end-soon', { end_date: '2026-07-20', created_at: '2026-02-01', updated_at: '2026-07-10' });
  serie('notice-late', { minimum_term_end: '2026-09-10', notice_days: 30, created_at: '2026-01-02', updated_at: '2026-07-02' });
  serie('notice-soon', { minimum_term_end: '2026-08-25', notice_days: 30, created_at: '2026-02-02', updated_at: '2026-07-11' });
  for (const [id, asked_at] of [['limit-late', '2026-07-10'], ['limit-soon', '2026-07-01']]) {
    store('contact', { id: `c-${id}`, name: id });
    store('contact_limit_change', { id, contact_id: `c-${id}`, limit_minor: 100000, status: 'pending', asked_by: 'jemand', asked_at });
  }
  for (const [id, ceiling_minor] of [['ceil-near', 10_000], ['ceil-over', 9_000]]) {
    store('project', { id, code: id, name: id, status: 'active', currency: 'CHF', billing_method: 'hourly', ceiling_minor });
    store('time_entry', { id: `te-${id}`, project_id: id, status: 'approved', billable: 1, minutes: 60, rate_minor: 9_500, rate_currency: 'CHF', started_at: '2026-07-01T08:00:00.000Z' });
  }
  store('recurring_run_log', { id: 'rl', schedule_id: 'end-late', period_key: '2026-06', outcome: 'failed', error: 'x', ran_at: '2026-07-12' });

  const ctx = makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids, ...ledgerPorts({ store: deps.store, workspaceId, ids: deps.ids }) });
  return { ctx, entries };
}

/** Registered queues the seeded book leaves empty, by name: a queue added later is seeded here or named here. */
const EMPTY_HERE = [
  'agent_action', 'agent_action_bank', 'automation_clock', 'automation_stopped', 'autopilot', 'backup_trouble', 'bank_account_watch', 'bank_activation', 'bank_fetch_failed', 'bank_keys_review', 'bank_lines_waiting', 'bank_statement_gap', 'bezug_threshold', 'bill_series',
  'captures_waiting', 'cash_deposit_waiting', 'copy_rule_refused', 'held_back_accepted', 'held_back_due', 'import_vat_expected', 'po_overdue', 'reorder_due', 'restored_agent_powers', 'sales_line_wrong_vat_direction', 'settlement_clearing_left', 'settlement_payout_open', 'setup_vat_hint',
  'supplier_prepayments_open',
];

test('every registered queue: its count is its rows, a short read is the start of the long one, and the hub keeps its order', () => {
  const { ctx } = seededBook();
  const empty = [];
  for (const p of ATTENTION_PROVIDERS) {
    const all = p.list(ctx, { limit: 1000 });
    // Asked far beyond its count: a count that is too low would hide rows, for the hub reads as many as it counts.
    assert.equal(sum(all), p.count(ctx), p.queueId);
    if (all.length === 0) empty.push(p.queueId);
    for (const k of [1, 2, 3]) assert.deepEqual(p.list(ctx, { limit: k }), all.slice(0, k), `${p.queueId}, the first ${k}`);
    for (const input of [{ queueId: p.queueId }, { queueId: p.queueId, grouping: 'by_kind' }, { queueId: p.queueId, grouping: 'by_area' }]) {
      const rows = pages(ctx, input, 2);
      assert.equal(rows.length, all.length, `${p.queueId} ${JSON.stringify(input)}`);
      for (const u of Object.keys(RANK)) assert.deepEqual(ids(rows.filter((i) => i.urgency === u)), ids(all.filter((i) => i.urgency === u)), `${p.queueId} ${u}`);
    }
  }
  assert.deepEqual(empty.sort(), EMPTY_HERE);
});

test('what a person sees: the first due first, and the four queues that were oldest first stay so, ties included', () => {
  const { ctx, entries } = seededBook();
  const shown = (queueId) => pages(ctx, { grouping: 'by_kind', queueId }, 2);
  const byId = (queueId) => ids(shown(queueId));

  const steps = shown('checklist_items_due').map((i) => i.dueAt);
  assert.ok(new Set(steps).size > 1, 'two quarters');
  assert.deepEqual(steps, [...steps].sort());
  assert.deepEqual(byId('asset_run_prepared').map((i) => i.split(':')[0]), ['run-05', 'run-06']);
  assert.deepEqual(shown('tasks_due').map((i) => i.titleParams.title), ['früh', 'mittel', 'spät']);
  assert.deepEqual(byId('requisition_approvals'), ['req-soon', 'req-late']);
  assert.deepEqual(byId('asset_warranty_due').map((i) => i.split(':')[0]), ['w-soon', 'w-late']);
  assert.deepEqual(byId('landed_cost_evv').map((i) => i.split(':')[0]), ['v-05', 'v-06']);
  assert.deepEqual(byId('project_ceiling'), ['ceil-over', 'ceil-near']);
  assert.deepEqual(byId('retainer_attention'), ['mandat:2026-05:run', 'mandat:2026-06:run']);
  assert.deepEqual(byId('recurring_attention'), ['end-late:2026-06:failed', 'end-soon:2026-07-20:ending', 'end-late:2026-08-01:ending', ...byId('recurring_attention').slice(3)]);
  assert.deepEqual(byId('recurring_attention').slice(3).map((i) => i.split(':')[0]), ['notice-soon', 'notice-late']);

  assert.deepEqual(byId('credit_limit_requests'), ['limit-soon', 'limit-late']);

  // Quiet the longest first; of one day the first Kasse, then by name.
  assert.deepEqual(shown('cash_book_stale').map((i) => i.titleParams.register), ['Markt', 'Kasse', 'Bar']);

  // Oldest first; marked in one moment: by the id of the entry.
  assert.deepEqual(byId('review_flag'), [entries[2], ...[entries[0], entries[1]].sort()]);
  // Oldest first; of one day the one typed last first, as the bank's own list reads.
  assert.deepEqual(shown('qr_match').map((i) => i.amountMinor), [400, 300, 100, 200]);
  // Oldest first; a book holds one run a day, so there is no tie.
  assert.deepEqual(byId('dunning_run'), ['d-01', 'd-03', 'd-09']);
});
