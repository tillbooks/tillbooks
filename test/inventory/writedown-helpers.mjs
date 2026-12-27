// Shared by the write-down tests: a synthetic workspace, stock moves, and one posted valuation run.
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { createItem } from '../../dist/core/sales/index.js';
import { makePeriodPort } from '../../dist/core/ledger/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { handleRest } from '../../dist/api/rest.js';
import {
  inventoryMove,
  inventoryEnsureDefaultLocation,
  inventoryValuationCreate,
  inventoryValuationPost,
  inventoryWriteDownTakeover,
  inventoryWriteDownTakeoverPreview,
} from '../../dist/core/inventory/index.js';

export function freshCtx(name = 'Muster Handels AG', shared) {
  const clock = shared?.deps.clock ?? fixedClock('2027-02-10T08:00:00.000Z');
  const ids = shared?.deps.ids ?? sequenceIdGen();
  const store = shared?.deps.store ?? new SqliteStore({ clock });
  const deps = { store, clock, ids };
  const workspaceId = createWorkspace(deps, { name }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids, periods: makePeriodPort({ store, workspaceId }) });
  return { ctx, deps, workspaceId };
}

export function must(result, label) {
  assert.equal(result.ok, true, `${label} should succeed: ${JSON.stringify(result)}`);
  return result;
}

export function refused(result, code) {
  assert.equal(result.ok, false, `expected ${code}, got ${JSON.stringify(result).slice(0, 300)}`);
  assert.equal(result.error, code);
  return result;
}

/** The Studio's own door: the REST twin, through handleRest. */
export const rest = (w, name, input) => handleRest(name, { workspaceId: w.workspaceId, ...input }, w.deps).body;

export const seedItem = (ctx, key = 'kabel') =>
  must(createItem(ctx, { name: key, defaultUnitPriceMinor: 2000, trackStock: true, idempotencyKey: `it-${key}` }), 'item').item.id;

export const locationOf = (ctx) => must(inventoryEnsureDefaultLocation(ctx), 'location').location.id;

let n = 0;
export const receive = (ctx, { itemId, locationId, qty, unit, date }) =>
  must(inventoryMove(ctx, { itemId, locationId, qty, movementType: 'receipt', unitCostMinor: unit, effectiveDate: date, idempotencyKey: `r-${(n += 1)}` }), 'receipt');
export const issue = (ctx, { itemId, locationId, qty, date }) =>
  must(inventoryMove(ctx, { itemId, locationId, qty: -qty, movementType: 'issue', effectiveDate: date, idempotencyKey: `i-${(n += 1)}` }), 'issue');

/** The GL balance straight from the rows, debit positive. */
export function gl(ctx, number, asOf) {
  return ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS net
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
        WHERE e.workspace_id = ? AND a.number = ? AND e.status = 'posted' AND e.date <= ?`,
    )
    .get(ctx.workspaceId, number, asOf).net;
}

/** Create and post one run. */
export function book(ctx, asOf, key, over = {}) {
  const draft = must(inventoryValuationCreate(ctx, { asOf, idempotencyKey: `c-${key}`, ...over }), `create ${key}`);
  return must(inventoryValuationPost(ctx, { runId: draft.run.id, idempotencyKey: `p-${key}` }), `post ${key}`);
}

export const setWorkspaceSetting = (ctx, key, value) => must(settingsSet(ctx, { key, value, reason: 'Test', idempotencyKey: `set-${key}-${value}` }), key);

let answers = 0;
/** What the last old run said about an item in the question: its value, or null for at cost. */
export const lastSaid = (item) => item.rows[0].unitValueRappen;
/**
 * Answer for every item an old book still asks about on a day (J06 §11.12), as a person who looked at the question:
 * `value` is Rappen per unit, null for at cost, or a function of the item; left out: what the last old run said. Returns the
 * answered values by item, none when nothing was asked.
 */
export function answerOldBook(ctx, asOf, value = lastSaid, verbs = { inventoryWriteDownTakeover, inventoryWriteDownTakeoverPreview }) {
  const q = must(verbs.inventoryWriteDownTakeoverPreview(ctx, { asOf }), 'the question');
  if (q.items.length === 0) return {};
  const said = Object.fromEntries(q.items.map((i) => [i.itemId, typeof value === 'function' ? value(i) : value]));
  must(verbs.inventoryWriteDownTakeover(ctx, {
    asOf, seen: q.seen, idempotencyKey: `answer-${(answers += 1)}`,
    lines: Object.entries(said).map(([itemId, v]) => (v === null ? { itemId, atCost: true } : { itemId, netRealisableValueMinor: v })),
  }), 'the answer');
  return said;
}
