// @ts-check
/**
 * THE CENSUS OF LEGAL-STATUS WRITERS (K6, G24 US-G24.18 boundary).
 *
 * Every write of a legal status of every document family goes through the one status door,
 * `src/core/customization/process/statusDoor.ts`. This suite reads `src/` (the SOURCE, not a run) and finds every
 * UPDATE of a family table that sets `status`, and every UPDATE whose table or SET list is built at run time. Outside
 * the door, each one must be named in the reviewed allowlist (`status-door-allowlist.json`) with its reason, and a
 * run-time SET list carries a proof that it cannot name `status`. A new writer fails here, by file, with its
 * statement quoted; a stale allowlist entry fails too, so the list cannot rot into a blanket pass.
 *
 * Out of the census, by rule: an INSERT is a birth (no prior status to judge or race), and a DELETE removes the row
 * (A10's draft delete goes through the door's `deleteDraftRow`, held by `test/sales/document-status-writers-census`).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { FAMILY_DEFS, STATUS_FAMILIES } from '../../dist/core/customization/process/statusFamilies.js';
import { PRICE_ROW_TABLES } from '../../dist/core/sales/priceRowStore.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DOOR = 'src/core/customization/process/statusDoor.ts';
/** @type {{ entries: { file: string; statement: string; reason: string; mustNotMatch?: string }[] }} */
const ALLOW = JSON.parse(readFileSync(new URL('./status-door-allowlist.json', import.meta.url), 'utf8'));

const TABLES = STATUS_FAMILIES.map((f) => FAMILY_DEFS[f].table);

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

/** The source with comment lines blanked (line count kept), so a statement quoted in a doc comment is not a writer. */
function code(/** @type {string} */ src) {
  return src.replace(/^\s*(\*|\/\/|\/\*).*$/gm, '');
}

/**
 * Every UPDATE of a family table that sets `status` (`approval_status` and the like are their own columns), and every
 * UPDATE whose table or SET list is interpolated.
 * @returns {{ file: string; line: number; statement: string; why: 'status' | 'dynamic' }[]}
 */
function writers() {
  const found = [];
  const WRITE = new RegExp(String.raw`\bUPDATE(?:\s+OR\s+\w+)?\s+(${TABLES.join('|')}|\$\{[^}]*\})(?![_\w])`, 'g');
  for (const abs of walk(join(ROOT, 'src'))) {
    const file = relative(ROOT, abs).split('\\').join('/');
    const src = code(readFileSync(abs, 'utf8'));
    for (const m of src.matchAll(WRITE)) {
      const at = m.index ?? 0;
      const rest = src.slice(at, at + 600);
      const end = rest.search(/\bWHERE\b|[`'"]\s*\)/);
      const statement = rest.slice(0, end === -1 ? 200 : end).replace(/\s+/g, ' ').trim();
      const head = statement.replace(/^UPDATE(?:\s+OR\s+\w+)?\s+\S+\s*/, '');
      const dynamic = (m[1] ?? '').startsWith('${') || /\$\{/.test(head);
      const setsStatus = /(^|[^_\w])status\s*=/.test(head);
      if (!dynamic && !setsStatus) continue;
      found.push({ file, line: src.slice(0, at).split('\n').length, statement, why: /** @type {'status' | 'dynamic'} */ (setsStatus && !dynamic ? 'status' : 'dynamic') });
    }
  }
  return found;
}

test('every family names a real table, and the census reads them all', () => {
  assert.equal(TABLES.length, 14);
  for (const t of TABLES) assert.match(t, /^[a-z_]+$/);
});

test('the allowlist is reviewed: every entry has a reason and a real file', () => {
  assert.ok(ALLOW.entries.length > 0);
  for (const e of ALLOW.entries) {
    assert.ok(typeof e.reason === 'string' && e.reason.length >= 40, `${e.file}: a reason, not a label`);
    assert.ok(statSync(join(ROOT, e.file)).isFile(), `${e.file} exists`);
  }
});

test('no statement outside the door writes a legal status unless the allowlist names it, and no entry is stale', () => {
  const key = (/** @type {{ file: string; statement: string }} */ w) => `${w.file} :: ${w.statement}`;
  /** @type {Map<string, number>} */
  const allowed = new Map();
  for (const e of ALLOW.entries) allowed.set(key(e), (allowed.get(key(e)) ?? 0) + 1);
  /** @type {Map<string, { n: number; lines: number[] }>} */
  const seen = new Map();
  for (const w of writers()) {
    if (w.file === DOOR) continue;
    const s = seen.get(key(w)) ?? { n: 0, lines: [] };
    s.n += 1;
    s.lines.push(w.line);
    seen.set(key(w), s);
  }
  const unlisted = [...seen].filter(([k, s]) => (allowed.get(k) ?? 0) < s.n).map(([k, s]) => `${k} (line ${s.lines.join(', ')})`);
  assert.deepEqual(unlisted, [], `a legal status is written outside ${DOOR}: route it through tryMoveStatus / moveStatus, or review it into the allowlist with its reason`);
  const stale = [...allowed].filter(([k, n]) => (seen.get(k)?.n ?? 0) < n).map(([k]) => k);
  assert.deepEqual(stale, [], 'an allowlist entry names a statement the source no longer has: remove it');
});

test('a run-time SET list on the allowlist carries its proof that it never names status', () => {
  for (const e of ALLOW.entries) {
    if (e.mustNotMatch === undefined) continue;
    const src = code(readFileSync(join(ROOT, e.file), 'utf8'));
    assert.doesNotMatch(src, new RegExp(e.mustNotMatch), `${e.file}: ${e.reason}`);
  }
});

test('the price-row approval status is no legal status: the price-row tables are no document family', () => {
  // The allowlist admits priceRowStore's `UPDATE ${table} SET status = ...` because its table is a price row
  // (items.price.approval), never a document. Held on the engine's own list, not only on the source text.
  assert.deepEqual([...PRICE_ROW_TABLES].sort(), ['price_list_group_price', 'price_list_item']);
  for (const t of PRICE_ROW_TABLES) assert.equal(TABLES.includes(t), false, `${t} is not a family table`);
});

test('the data migration is guarded on the prior status', () => {
  const src = readFileSync(join(ROOT, 'src/core/store/migrations.ts'), 'utf8');
  assert.match(src, /UPDATE document SET status = 'converted' WHERE workspace_id = \? AND id = \? AND status = 'accepted'/);
});

test('the door writes one guarded, tenant-scoped statement and checks the edge before it', () => {
  const src = code(readFileSync(join(ROOT, DOOR), 'utf8'));
  const updates = [...src.matchAll(/prepare\(`UPDATE \$\{def\.table\} SET \$\{sets\.join\(', '\)\} WHERE workspace_id = \? AND id = \? AND status = \?`\)/g)];
  assert.equal(updates.length, 1, 'one guarded UPDATE in the door');
  const admits = src.indexOf('admitsMove(');
  assert.ok(admits > 0 && admits < src.indexOf('UPDATE ${def.table}'), 'the edge is checked before the write');
  assert.match(src, /if \(!def\.columns\.includes\(column\)\) throw/, 'a set column outside the family list is refused');
});

test('the writers that take the door: the census of call sites by file', () => {
  /** @type {string[]} */
  const files = [];
  for (const abs of walk(join(ROOT, 'src'))) {
    const file = relative(ROOT, abs).split('\\').join('/');
    if (file.startsWith('src/core/customization/process/') || file === 'src/api/registry.ts') continue;
    if (/\b(?:tryMoveStatus|moveStatus|deleteDraftRow)\(/.test(code(readFileSync(abs, 'utf8')))) files.push(file);
  }
  assert.deepEqual(files.sort(), [
    'src/core/billing/timeBilling.ts',
    'src/core/hr/claims.ts',
    'src/core/hr/reimbursementReversal.ts',
    'src/core/procurement/receipt.ts',
    'src/core/procurement/requisition.ts',
    'src/core/procurement/supplierReturn.ts',
    'src/core/projects/projects.ts',
    'src/core/purchase/poStatusWrite.ts',
    'src/core/purchase/supplierPrepayment.ts',
    'src/core/purchase/vendorBill.ts',
    'src/core/purchase/vendorCredit.ts',
    'src/core/recurring/recurring.ts',
    'src/core/sales/deliveryNotes.ts',
    'src/core/sales/documentStatusWrite.ts',
    'src/core/sales/orderInvoiceLink.ts',
    'src/core/sales/salesOrders.ts',
    'src/core/time/claim.ts',
    'src/core/time/time.ts',
  ]);
});
