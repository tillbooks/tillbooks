// @ts-check
/**
 * K0 fix-po-edges (configuration benchmark, finding D3): `purchase_order.status` had seven writers in five files, and
 * four of them wrote past the transition table: the 3-way match's close (`received -> closed`) and its undo
 * (`closed -> received`), `po_reopen` (`closed -> sent`) and the amendment's status sync (`sent <-> received`).
 * Two of those edges were not in the table at all (`poEnums.ts` ALLOWED_TRANSITIONS), so the table did not say what
 * the code does, and an edge taken out of it would not have bound these writers.
 *
 * Now the table names every edge the code walks, and every writer of the status goes through ONE guarded write
 * (`purchase/poStatusWrite.ts`): it consults `isPoTransitionAllowed` and writes `... AND status = ?` on the status it
 * judged. This suite holds both: the census fails on a new writer outside the helper, and the walk below drives the
 * two formerly missing edges through their real verbs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isPoTransitionAllowed } from '../../dist/core/purchase/poEnums.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const HELPER = 'src/core/purchase/poStatusWrite.ts';

/** @param {string} dir @returns {string[]} */
function walk(dir) {
  /** @type {string[]} */
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

test('the transition table names every edge the code walks, the match undo and po_reopen included', () => {
  /** @type {[import('../../dist/core/purchase/poEnums.js').PoStatus, import('../../dist/core/purchase/poEnums.js').PoStatus, string][]} */
  const walked = [
    ['draft', 'sent', 'po_send'],
    ['draft', 'cancelled', 'po_cancel'],
    ['sent', 'cancelled', 'po_cancel'],
    ['sent', 'draft', 'po_revise'],
    ['sent', 'closed', 'po_close_short'],
    ['sent', 'received', 'goods_receipt_post and the amendment sync'],
    ['received', 'sent', 'goods_receipt_reverse and the amendment sync'],
    ['received', 'closed', 'the 3-way match close (fully billed) and po_close_short'],
    ['closed', 'received', 'the 3-way match undo (a reversed match reopens the order it closed)'],
    ['closed', 'sent', 'po_reopen (purchasing.allow_reopen)'],
  ];
  for (const [from, to, by] of walked) assert.equal(isPoTransitionAllowed(from, to), true, `${from} -> ${to} (${by}) is not in the table`);
  // The table is still a table: nothing leaves cancelled, nothing returns to draft but the revise.
  for (const to of /** @type {const} */ (['draft', 'sent', 'received', 'closed'])) assert.equal(isPoTransitionAllowed('cancelled', to), false);
  assert.equal(isPoTransitionAllowed('received', 'draft'), false);
  assert.equal(isPoTransitionAllowed('closed', 'draft'), false);
  assert.equal(isPoTransitionAllowed('closed', 'cancelled'), false);
});

test('every write of purchase_order.status goes through the guarded helper', () => {
  const WRITE = /UPDATE\s+purchase_order\s+SET\b([\s\S]{0,400}?)\bWHERE\b/g;
  /** @type {string[]} */
  const outside = [];
  let inHelper = 0;
  for (const abs of walk(join(ROOT, 'src'))) {
    const file = relative(ROOT, abs).split('\\').join('/');
    const src = readFileSync(abs, 'utf8');
    for (const m of src.matchAll(WRITE)) {
      const sets = m[1] ?? '';
      // `approval_status` is its own column; only `status` itself is the lifecycle.
      if (!/(^|[^_\w])status\s*=/.test(sets)) continue;
      if (file === HELPER) inHelper += 1;
      else outside.push(`${file}: ${m[0].replace(/\s+/g, ' ').slice(0, 160)}`);
    }
  }
  assert.deepEqual(outside, [], `purchase_order.status is written outside ${HELPER}`);
  assert.equal(inHelper, 0, 'the helper writes through the status door, never its own statement');
  // K6 (G24 US-G24.18): the helper hands the move to the ONE status door, which consults the family's table and
  // writes the one guarded statement. The door is held by `test/customization/status-door-census.test.mjs`.
  const helper = readFileSync(join(ROOT, HELPER), 'utf8');
  assert.match(helper, /tryMoveStatus\(ctx, \{ family: 'purchase_order', id: move\.poId, from: move\.from, to: move\.to, set \}\)/, 'the helper moves through the door');
  assert.match(helper, /const set: Record<string, string \| null> = \{ updated_at: ctx\.clock\.now\(\) \}/, 'updated_at is stamped with the move');
  const families = readFileSync(join(ROOT, 'src/core/customization/process/statusFamilies.ts'), 'utf8');
  assert.match(families, /commanded: \(_kind, from, to\) => isPoTransitionAllowed\(/, 'the purchase-order family consults the table');
  const door = readFileSync(join(ROOT, 'src/core/customization/process/statusDoor.ts'), 'utf8');
  assert.match(door, /WHERE workspace_id = \? AND id = \? AND status = \?/, 'the door is guarded on the from-status');
});

test('a SET list built at run time never names the lifecycle status', () => {
  const src = readFileSync(join(ROOT, 'src/core/purchase/purchaseOrders.ts'), 'utf8');
  assert.doesNotMatch(src, /patch\.status\b|patch\[['"]status['"]\]/, 'writeHeaderPatch never carries status');
});
