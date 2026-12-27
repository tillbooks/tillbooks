/**
 * D211, `area_figures`: the area overview pages' key figures, proven against their SOURCES. SYNTHETIC BY
 * CONSTRUCTION: every world below is seeded through the real verbs by the conformance contract's own
 * write scenarios (invented contacts, amounts and IBANs), never from a real book.
 *
 * What is measured, not narrated:
 *  - anti-drift: every figure of every area equals what its source answers when called through the
 *    registry for the same day: a count equals the LIST's length under the same filter (never the new
 *    COUNT helper checked against itself), money equals the dashboard tile or the summary verb, a queue
 *    equals `attention_summary`'s count for that queue.
 *  - RBAC: a seat without `read_sales` gets no figure whose source needs it, and no `failed` entry for it.
 *  - P9: a source that throws lands in `failed` as `source_failed`, a module refusal with its own code,
 *    and neither ever becomes a zero.
 *  - §H-TENANT: another workspace's rows never count.
 *  - the overdue split: A16's and A17's `baseOverdueMinor` is the sum of the items past their due date,
 *    and the tiles carry it as `detail.overdueMinor`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { fixture, SCENARIOS } from '../api/conformance-contract.mjs';
import { mintWorkspace } from '../api/support.mjs';
import { getAction } from '../../dist/api/registry.js';
import { AREA_FIGURE_AREAS, AREA_FIGURE_DEFS, areaFigures } from '../../dist/core/dashboards/index.js';
import { setup } from '../payments/support.mjs';
import { listPeriodLocks } from '../../dist/core/ledger/index.js';

/** What the API layer hands the engine (`dashboard-actions.ts`). */
const READERS = { periodLocks: listPeriodLocks };

const AS_OF = '2026-07-16'; // the fixture clock's day
const MONTH = AS_OF.slice(0, 7);
const MONTH_START = `${MONTH}-01`;
const YEAR_START = `${AS_OF.slice(0, 4)}-01-01`;

function must(res, label) {
  assert.equal(res.ok, true, `${label}: ${JSON.stringify(res)}`);
  return res;
}

/** Run one conformance write scenario as a seed: its own preconditions plus the write itself. */
function seed(fx, name) {
  return must(fx.call(name, SCENARIOS[name](fx)), `seed ${name}`);
}

const tile = (call, id, from = AS_OF, to = AS_OF) => must(call('dashboard_tile', { tile: id, from, to }), id).tile;
const queue = (call, id) => (must(call('attention_summary', {}), 'attention_summary').queues.find((q) => q.queueId === id)?.count ?? 0);
const len = (res, key, label) => must(res, label)[key].length;
const money = (minor, currency = 'CHF') => ({ kind: 'money', minor, currency });
const count = (n) => ({ kind: 'count', n });
const warn = (cond) => (cond ? { tone: 'warn' } : {});

/** A tile figure, or the tile's own degradation code. */
function fromTile(t, shape) {
  return t.ok === true ? shape(t) : { failed: t.error };
}

/**
 * THE ORACLE: what each page's own source answers, called through the registry. Counts are LIST LENGTHS
 * (the list the page shows, under the same filter), so the COUNT helpers are measured, not trusted.
 */
const ORACLE = {
  'bank-inbox': (c) => fromTile(tile(c, 'bank_inbox'), (t) => ({ value: count(t.open), sub: { code: 'proposals', n: t.sure + t.vorschlag } })),
  umsatz: (c) => ({ value: money(must(c('turnover_summary', { from: MONTH_START, to: AS_OF }), 'turnover').totals.turnoverNetMinor), sub: { code: 'this_month', period: MONTH } }),
  payments: (c) => ({ value: count(queue(c, 'qr_match')), sub: { code: 'unmatched' } }),
  'bank-accounts': (c) =>
    fromTile(tile(c, 'bank_balance'), (t) => {
      const gaps = queue(c, 'bank_statement_gap') + queue(c, 'bank_fetch_failed');
      return { value: money(t.valueRappen, t.currency), ...(gaps > 0 ? { sub: { code: 'gap', n: gaps, tone: 'warn' } } : {}) };
    }),
  deals: (c) => pipeline(c),
  forecast: (c) => pipeline(c),
  quotes: (c) => ({ value: count(len(c('quotes_list', { status: 'sent' }), 'documents', 'quotes_list')), sub: { code: 'open' } }),
  'sales-orders': (c) => ({
    value: count(len(c('sales_order_list', { status: 'confirmed' }), 'salesOrders', 'so') + len(c('sales_order_list', { status: 'partially_delivered' }), 'salesOrders', 'so')),
    sub: { code: 'to_deliver' },
  }),
  documents: (c) => ({ value: count(len(c('list_documents', { status: 'draft' }), 'documents', 'list_documents')), sub: { code: 'drafts' } }),
  'open-items': (c) => fromTile(tile(c, 'ar_aging'), (t) => ({ value: money(t.valueRappen, t.currency), sub: overdue(t) })),
  dunning: (c) => ({ value: count(queue(c, 'dunning_run')), sub: { code: 'ready' } }),
  requisitions: (c) => ({ value: count(len(c('requisition_list', { status: 'pending_approval' }), 'requisitions', 'rq')), sub: { code: 'awaiting_approval' } }),
  purchasing: (c) => ({ value: count(len(c('po_list', { status: 'sent' }), 'pos', 'po_list')), sub: { code: 'open' } }),
  'goods-receipts': (c) => ({ value: count(len(c('goods_receipt_list', { status: 'draft' }), 'goodsReceipts', 'gr')), sub: { code: 'drafts' } }),
  'landed-costs': (c) => ({ value: count(len(c('landed_cost_list', { status: 'draft' }), 'items', 'lc')), sub: { code: 'drafts' } }),
  bills: (c) => fromTile(tile(c, 'ap_aging'), (t) => ({ value: money(t.valueRappen, t.currency), sub: overdue(t) })),
  'three-way-match': (c) => {
    const n = len(c('procurement_match_status', { to_date: AS_OF, as_of: AS_OF }), 'exceptions', 'match');
    return { value: count(n), sub: { code: 'exceptions', ...warn(n > 0) } };
  },
  'capture-inbox': (c) => ({ value: count(len(c('list_captures', { status: 'needs_review' }), 'captures', 'captures')), sub: { code: 'to_review' } }),
  'creditor-payments': (c) => ({ value: count(must(c('list_payable', {}), 'payable').items.filter((i) => i.alreadyBatchedInto === null).length), sub: { code: 'payable' } }),
  journal: (c) => {
    const n = queue(c, 'review_flag');
    return { value: count(n), sub: { code: 'flagged', ...warn(n > 0) } };
  },
  mwst: (c) =>
    fromTile(tile(c, 'mwst_due'), (t) => ({
      value: money(t.valueRappen, t.currency),
      sub: t.detail.filed ? { code: 'filed', period: t.detail.period } : { code: 'unfiled', period: t.detail.period, tone: 'warn' },
    })),
  periods: (c) => {
    const locks = must(c('list_period_locks', {}), 'locks').locks.map((l) => l.period).sort();
    return locks.length === 0 ? { value: count(0), sub: { code: 'none_locked' } } : { value: { kind: 'period', period: locks.at(-1) }, sub: { code: 'locked_through' } };
  },
  checklists: (c) => ({ value: count(queue(c, 'checklist_items_due')), sub: { code: 'due' } }),
  reports: (c) => fromTile(tile(c, 'result', YEAR_START, AS_OF), (t) => ({ value: money(t.valueRappen, t.currency), sub: { code: 'since_jan' } })),
  'procurement-analytics': (c) => ({ value: money(must(c('procurement_spend_summary', { from_date: YEAR_START, to_date: AS_OF }), 'spend').grand_total.billed_rappen), sub: { code: 'since_jan' } }),
  assets: (c) => nbv(c),
  review: (c) => {
    const s = must(c('review_status', { period: AS_OF.slice(0, 4) }), 'review');
    return { value: count(s.open), sub: { code: 'flagged', n: s.flagged, ...warn(s.flagged > 0) } };
  },
  inventory: (c) => fromTile(tile(c, 'stock_value'), (t) => ({ value: money(t.valueRappen, t.currency) })),
  'inventory-valuation': (c) => {
    const s = must(c('inventory_valuation_status', { as_of: AS_OF }), 'valuation');
    const sub = s.status === 'aligned' ? { code: 'reconciled' } : s.status === 'drift_present' ? { code: 'drift', tone: 'warn' } : { code: 'never_posted' };
    return { value: money(s.drift_rappen), sub };
  },
  'cycle-counts': (c) => ({
    value: count(len(c('inventory_stocktake_list', { status: 'open' }), 'sessions', 'st') + len(c('inventory_stocktake_list', { status: 'review' }), 'sessions', 'st')),
    sub: { code: 'open' },
  }),
  'inventory-alerts': (c) => {
    const s = must(c('inventory_alerts', {}), 'alerts');
    return { value: count(s.alerts.length), sub: { code: 'critical', n: s.counts_by_severity.critical, ...warn(s.counts_by_severity.critical > 0) } };
  },
  'asset-reconciliation': (c) => {
    const r = c('asset_reconciliation_check', { period: MONTH });
    if (r.ok) return { value: money(0), sub: { code: 'reconciled' } };
    assert.equal(r.error, 'reconciliation_drift');
    return { value: money(r.accounts.reduce((s, a) => s + Math.abs(a.deltaRappen), 0)), sub: { code: 'difference', n: r.accounts.length, tone: 'warn' } };
  },
  projects: (c) => fromTile(tile(c, 'project_margin'), (t) => ({ value: money(t.valueRappen, t.currency) })),
  time: (c) =>
    fromTile(tile(c, 'utilisation', MONTH_START, AS_OF), (t) =>
      typeof t.valueBp === 'number' ? { value: { kind: 'percent', bp: t.valueBp }, sub: { code: 'billable', period: MONTH } } : { value: count(0), sub: { code: 'nothing_logged', period: MONTH } },
    ),
  personal: (c) => ({
    value: count(len(c('expense_claim_list', { status: 'submitted' }), 'claims', 'claims') + len(c('expense_claim_list', { status: 'approved' }), 'claims', 'claims')),
    sub: { code: 'open' },
  }),
};

function pipeline(c) {
  const p = must(c('forecast_weighted_pipeline', {}), 'pipeline');
  return { value: money(p.totalWeightedMinor, p.baseCurrency), sub: { code: 'open', n: p.totalDealCount } };
}

function nbv(c) {
  return { value: money(must(c('asset_nbv_summary', { groupBy: 'status' }), 'nbv').grandTotal.sumNbvRappen) };
}

function overdue(t) {
  return { code: 'overdue', minor: t.detail.overdueMinor, currency: t.currency, ...warn(t.detail.overdueMinor > 0) };
}

/** Every figure (or failure) of `area` equals the oracle's answer, and every page of the area is answered. */
function assertAreaMatchesSources(fx, area) {
  const res = must(fx.call('area_figures', { area, asOf: AS_OF }), `area_figures ${area}`);
  assert.equal(res.area, area);
  assert.equal(res.asOf, AS_OF);
  const answered = [...res.figures.map((f) => f.navId), ...res.failed.map((f) => f.navId)].sort();
  assert.deepEqual(answered, AREA_FIGURE_DEFS[area].map((d) => d.navId).sort(), `${area}: an owner seat gets every page, as a figure or a failure`);
  for (const def of AREA_FIGURE_DEFS[area]) {
    const want = ORACLE[def.navId](fx.call);
    assert.ok(want !== undefined, `the oracle names ${def.navId}`);
    if ('failed' in want) {
      assert.deepEqual(res.failed.find((f) => f.navId === def.navId), { navId: def.navId, code: want.failed }, `${def.navId} fails with its source's own code`);
      assert.equal(res.figures.find((f) => f.navId === def.navId), undefined, `${def.navId} never becomes a figure when its source refuses`);
    } else {
      assert.deepEqual(res.figures.find((f) => f.navId === def.navId), { navId: def.navId, ...want }, `${def.navId} equals its source`);
    }
  }
  return res;
}

const figureOf = (res, navId) => res.figures.find((f) => f.navId === navId);

test('D211: the area set is the nav areas, and overview-cluster answers no figures', () => {
  const fx = fixture();
  assert.deepEqual([...AREA_FIGURE_AREAS].sort(), ['accounting', 'anlagen-group', 'bank', 'lager-group', 'master-data', 'overview-cluster', 'projects', 'purchasing', 'sales']);
  for (const area of ['overview-cluster']) {
    const res = must(fx.call('area_figures', { area }), area);
    assert.deepEqual([res.figures, res.failed], [[], []]);
    assert.equal(res.asOf, AS_OF, 'asOf defaults to the injected clock day, the dashboards day');
  }
  const unknown = fx.call('area_figures', { area: 'lager' });
  assert.deepEqual([unknown.ok, unknown.error], [false, 'unknown_area']);
  const badDay = fx.call('area_figures', { area: 'bank', asOf: '2026-02-30' });
  assert.deepEqual([badDay.ok, badDay.error], [false, 'invalid_input']);
});

test('D211 bank: the inbox, turnover, Abgleich and bank balance equal their sources', () => {
  const fx = fixture();
  seed(fx, 'import_camt');
  // A hand-typed incoming credit on the same Bankkonto: the Abgleich's open row.
  const bankAccountId = must(fx.call('list_bank_accounts', {}), 'accounts').bankAccounts[0].id;
  must(fx.call('record_incoming_credit', { bankAccountId, amountMinor: 5000, valueDate: '2026-07-01', payerName: 'Zahler AG', idempotencyKey: 'af-credit' }), 'credit');
  const res = assertAreaMatchesSources(fx, 'bank');
  assert.ok(figureOf(res, 'bank-inbox').value.n > 0, 'the imported line is an open inbox line (non-vacuous)');
  assert.equal(figureOf(res, 'payments').value.n, 1, 'the hand-typed credit waits in the Abgleich');
});

test('D211 sales: quotes, orders, drafts, open items with their overdue part and the Mahnlauf equal their sources', () => {
  const fx = fixture();
  seed(fx, 'quotes_send');
  seed(fx, 'sales_order_confirm');
  seed(fx, 'create_document');
  seed(fx, 'propose_dunning_run');
  seed(fx, 'deals_create');
  const res = assertAreaMatchesSources(fx, 'sales');
  assert.equal(figureOf(res, 'quotes').value.n, 1, 'the sent quote');
  assert.ok(figureOf(res, 'documents').value.n > 0, 'a draft document');
  assert.equal(figureOf(res, 'dunning').value.n, 1, 'the proposed run');
  const open = figureOf(res, 'open-items');
  assert.ok(open.sub.minor > 0 && open.sub.tone === 'warn', 'the overdue invoice is overdue and warned');
});

test('D211 purchasing: requisitions, POs, receipts, landed costs, bills, match, captures and payables equal their sources', () => {
  const fx = fixture();
  seed(fx, 'requisition_submit');
  seed(fx, 'po_send');
  seed(fx, 'goods_receipt_create');
  seed(fx, 'landed_cost_voucher_create');
  seed(fx, 'post_vendor_bill');
  seed(fx, 'match_bill');
  seed(fx, 'capture_document');
  const res = assertAreaMatchesSources(fx, 'purchasing');
  for (const navId of ['requisitions', 'purchasing', 'goods-receipts', 'landed-costs', 'creditor-payments']) {
    assert.ok(figureOf(res, navId).value.n > 0, `${navId} counts its seeded row (non-vacuous)`);
  }
  assert.ok(figureOf(res, 'bills').value.minor > 0, 'the posted bills are open');
});

test('D211 accounting: flags, MWST, locks, checklists, result, spend, NBV, pipeline and review equal their sources', () => {
  const fx = fixture();
  seed(fx, 'flag_entry');
  seed(fx, 'lock_period');
  seed(fx, 'checklist_start');
  seed(fx, 'match_bill');
  seed(fx, 'asset_acquire');
  const res = assertAreaMatchesSources(fx, 'accounting');
  assert.equal(figureOf(res, 'journal').value.n, 1, 'the flagged entry');
  assert.deepEqual(figureOf(res, 'periods').value, { kind: 'period', period: '2026-04' });
  assert.ok(figureOf(res, 'assets').value.minor > 0, 'the acquired asset carries a book value');
});

test('D211 lager-group: stock value, valuation, stocktakes and alerts equal their sources', () => {
  const fx = fixture();
  seed(fx, 'inventory_stocktake_create');
  const res = assertAreaMatchesSources(fx, 'lager-group');
  assert.equal(figureOf(res, 'cycle-counts').value.n, 1, 'the open stocktake');
});

test('assets-3: master-data carries the book value of its Anlagen page, the same figure anlagen-group answers', () => {
  const fx = fixture();
  const one = must(fx.call('area_figures', { area: 'master-data' }), 'master-data');
  const group = must(fx.call('area_figures', { area: 'anlagen-group' }), 'anlagen-group');
  assert.deepEqual(one.figures.map((f) => f.navId), ['assets']);
  assert.deepEqual(one.figures[0], figureOf(group, 'assets'));
});

test('D211 anlagen-group: NBV and the reconciliation equal their sources', () => {
  const fx = fixture();
  seed(fx, 'asset_acquire');
  const res = assertAreaMatchesSources(fx, 'anlagen-group');
  assert.ok(figureOf(res, 'assets').value.minor > 0);
});

test('D211 projects: margin, utilisation and the open claims equal their sources; no project is needs_projects, never 0', () => {
  const empty = fixture();
  const none = assertAreaMatchesSources(empty, 'projects');
  assert.deepEqual(none.failed, [{ navId: 'projects', code: 'needs_projects' }]);

  const fx = fixture();
  seed(fx, 'time_log');
  seed(fx, 'expense_claim_submit');
  const res = assertAreaMatchesSources(fx, 'projects');
  assert.equal(figureOf(res, 'personal').value.n, 1, 'the submitted claim');
  assert.equal(figureOf(res, 'time').value.kind, 'percent', 'logged minutes give a share');
});

test('D211 RBAC: a seat without read_sales gets no figure whose source needs it, and no failed entry for it', () => {
  const t = setup();
  const narrow = { ...t.ctx, capabilities: { ...t.ctx.capabilities, assert: (cap) => (cap === 'read_sales' ? { ok: false, error: 'permission_denied' } : t.ctx.capabilities.assert(cap)) } };

  const sales = must(areaFigures(narrow, { area: 'sales', asOf: AS_OF }, READERS), 'sales');
  // `deals` is the C03 pipeline, gated read_books by its own verb: it stays; every read_sales source goes.
  assert.deepEqual(sales.figures.map((f) => f.navId), ['deals']);
  assert.deepEqual(sales.failed, []);

  const bank = must(areaFigures(narrow, { area: 'bank', asOf: AS_OF }, READERS), 'bank');
  // bank_inbox, bank_balance and the qr_match queue all need read_sales; turnover is the ledger's.
  assert.deepEqual(bank.figures.map((f) => f.navId), ['umsatz']);
  assert.deepEqual(bank.failed, []);

  const full = must(areaFigures(t.ctx, { area: 'sales', asOf: AS_OF }, READERS), 'sales full');
  assert.ok(full.figures.length + full.failed.length > 1, 'the same book with read_sales shows the sales figures');
});

test('D211 RBAC: a non-member of a provisioned workspace gets no figure and no failure in any area', () => {
  const fx = fixture();
  seed(fx, 'quotes_send');
  seed(fx, 'post_vendor_bill');
  fx.deps.actor = 'studio';
  must(fx.call('invite_member', { email: 'af-fremd@muster.ch', role: 'bookkeeper', idempotencyKey: 'af-inv' }), 'invite');
  fx.deps.actor = 'treuhand:fremd';
  for (const area of AREA_FIGURE_AREAS) {
    const res = must(fx.call('area_figures', { area, asOf: AS_OF }), area);
    assert.deepEqual([res.figures, res.failed], [[], []], `${area}: a stranger is told nothing`);
  }
});

test('D211 P9: a source that throws lands in failed as source_failed, never as zero, and the rest still answer', () => {
  const fx = fixture();
  seed(fx, 'landed_cost_voucher_create');
  fx.deps.store.db.exec('PRAGMA foreign_keys = OFF; DROP TABLE landed_cost_target; DROP TABLE landed_cost_voucher;');
  const res = must(fx.call('area_figures', { area: 'purchasing', asOf: AS_OF }), 'purchasing');
  assert.deepEqual(res.failed.find((f) => f.navId === 'landed-costs'), { navId: 'landed-costs', code: 'source_failed' });
  assert.equal(figureOf(res, 'landed-costs'), undefined, 'a throwing source is never a figure');
  assert.ok(figureOf(res, 'requisitions') !== undefined && figureOf(res, 'bills') !== undefined, 'one failing source never fails the call');
});

test('D211 P9: a source that refuses lands in failed with ITS code, and a throwing reader as source_failed', () => {
  const t = setup();
  const refused = must(areaFigures(t.ctx, { area: 'accounting', asOf: AS_OF }, { periodLocks: () => ({ ok: false, error: 'period_store_refused' }) }), 'refused');
  assert.deepEqual(refused.failed.find((f) => f.navId === 'periods'), { navId: 'periods', code: 'period_store_refused' });
  assert.equal(figureOf(refused, 'periods'), undefined);
  const thrown = must(areaFigures(t.ctx, { area: 'accounting', asOf: AS_OF }, { periodLocks: () => { throw new Error('disk gone'); } }), 'thrown');
  assert.deepEqual(thrown.failed.find((f) => f.navId === 'periods'), { navId: 'periods', code: 'source_failed' });
  assert.ok(figureOf(thrown, 'reports') !== undefined, 'the other accounting figures still answer');
});

test('D211 §H-TENANT: another workspace on the same store never counts', () => {
  const fx = fixture();
  const callA = fx.call;
  // Workspace B on the SAME store: everything seeded there.
  const { workspaceId: wsB, accId: accB } = mintWorkspace(fx.deps, 'Fremd GmbH', 'af-ws-b');
  const fxB = { ...fx, workspaceId: wsB, accId: accB, call: (name, input) => getAction(name).run(fx.deps, { workspaceId: wsB, ...input }) };
  seed(fxB, 'quotes_send');
  seed(fxB, 'requisition_submit');
  seed(fxB, 'post_vendor_bill');
  seed(fxB, 'flag_entry');
  seed(fxB, 'capture_document');

  const salesB = must(fxB.call('area_figures', { area: 'sales', asOf: AS_OF }), 'B sales');
  assert.equal(figureOf(salesB, 'quotes').value.n, 1, 'B sees its own quote');

  for (const area of ['sales', 'purchasing', 'accounting']) {
    const a = must(callA('area_figures', { area, asOf: AS_OF }), `A ${area}`);
    for (const f of a.figures) {
      const v = f.value;
      const magnitude = v.kind === 'money' ? v.minor : v.kind === 'count' ? v.n : 0;
      assert.equal(magnitude, 0, `${f.navId} in workspace A counts nothing of B's: ${JSON.stringify(f)}`);
    }
  }
});

test('D211 overdue split: baseOverdueMinor is the open items past their due date, and the tiles carry it', () => {
  const fx = fixture();
  seed(fx, 'propose_dunning_run'); // an invoice due 2026-06-01, 45 days overdue on the fixture day
  seed(fx, 'create_document');
  const aging = must(fx.call('aging_report', { asOf: AS_OF }), 'aging');
  const items = must(fx.call('list_open_items', { asOf: AS_OF }), 'open items').items;
  const pastDue = items.filter((i) => i.overdue).reduce((s, i) => s + i.baseOpenMinor, 0);
  assert.ok(pastDue > 0, 'the seeded invoice is past due (non-vacuous)');
  assert.equal(aging.baseOverdueMinor, pastDue);
  assert.ok(aging.baseOverdueMinor <= aging.baseTotalOpenMinor);
  // Every overdue item here is more than 30 days late, so total less the first bucket agrees in THIS world.
  const firstBucket = Object.values(aging.baseByBucket)[0];
  assert.equal(aging.baseOverdueMinor, aging.baseTotalOpenMinor - firstBucket);
  assert.equal(tile(fx.call, 'ar_aging').detail.overdueMinor, aging.baseOverdueMinor);

  // The creditor side: a bill due before the fixture day is overdue, A17's own flag.
  seed(fx, 'post_vendor_bill');
  const bills = must(fx.call('list_vendor_bills', {}), 'bills');
  const billsPastDue = bills.bills.filter((b) => b.status === 'posted' && b.openMinor > 0 && b.overdue).reduce((s, b) => s + (b.baseOpenMinor ?? 0), 0);
  assert.equal(bills.baseOverdueMinor, billsPastDue);
  assert.ok(bills.baseOverdueMinor <= bills.baseTotalOpenMinor);
  assert.equal(tile(fx.call, 'ap_aging').detail.overdueMinor, bills.baseOverdueMinor);
});

test('D211 overdue split: an item a few days late is overdue although it sits in the first bucket', () => {
  // The case that makes "total less the first bucket" wrong: due 2026-07-10, six days late on the 16th.
  const fx = fixture();
  fx.call('vat_seed_defaults', {});
  fx.call('set_creditor_profile', {
    creditorName: 'Frist GmbH',
    address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' },
    qrIban: 'CH4431999123000889012',
  });
  const c = must(fx.call('create_contact', { partyRole: 'customer', name: 'Spät AG', address: { street: 'Weg', houseNo: '1', zip: '3000', city: 'Bern', country: 'CH' }, idempotencyKey: 'af-late-c' }), 'contact');
  const doc = must(fx.call('create_document', { type: 'invoice', contactId: c.contact.id, currency: 'CHF', issueDate: '2026-06-10', dueDate: '2026-07-10', lines: [{ description: 'Beratung', unitPriceMinor: 50000 }], idempotencyKey: 'af-late-d' }), 'doc');
  must(fx.call('issue_invoice', { invoiceId: doc.document.id, idempotencyKey: 'af-late-i' }), 'issue');
  const aging = must(fx.call('aging_report', { asOf: AS_OF }), 'aging');
  assert.equal(aging.baseOverdueMinor, aging.baseTotalOpenMinor, 'the whole invoice is overdue');
  assert.equal(Object.values(aging.baseByBucket)[0], aging.baseTotalOpenMinor, 'and it sits in the first bucket');
  const res = must(fx.call('area_figures', { area: 'sales', asOf: AS_OF }), 'sales');
  assert.deepEqual(figureOf(res, 'open-items').sub, { code: 'overdue', minor: aging.baseTotalOpenMinor, currency: 'CHF', tone: 'warn' });
});
