#!/usr/bin/env node
/**
 * READ-ONLY CHECK (22.12.2026, MWSTG Art. 19 para. 2, the 70 % rule): which issued documents carry a set whose VAT rate
 * is judged differently now that a component's price counts per STOCK unit? Before the repair a price stated per box
 * counted as the price of one piece (`items.units` on).
 *
 * It reads the book, prints a list and changes nothing, neither in the book nor in its folder. What to do with a line
 * it names (a credit note and a new invoice, or nothing) is a person's decision.
 *
 * RUN IT BEFORE CORRECTING AN ITEM. The old record names the price of each part, not the unit that price was for, so the
 * check reads the unit from the item of today. An item changed since then answers nothing: such a line is «not clear».
 *
 * Two ways a line is judged, named in the output:
 *  - `recorded`: the invoice stored its basis at issue (version 1). Its own prices, quantities and treatments are weighed
 *    again, with the unit each price is stated in TODAY. It is not clear (`why`) when the item's price is another one
 *    today (`price_changed`), when the factor of its price unit was changed (`factor_changed`), or when that unit has no
 *    factor (`no_factor`). An unchanged price that is per piece today is taken as
 *    per piece then (the check cannot see a price unit that was dropped while the number stayed). A basis of
 *    version 2 was written by the repaired test: skipped.
 *  - `today`: a quote, an order, a credit note or an invoice without a recorded basis. The set as it is TODAY is
 *    weighed the old and the new way; what it was like at issue is not known.
 *
 * Usage: node scripts/check-set-vat-basis.mjs <book file> [--json]      (needs `npm run build` first)
 * Exit code: 0 nothing found, 1 at least one line to look at, 2 the check could not run.
 */
import { pathToFileURL } from 'node:url';
import { copyFileSync, existsSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { checkSetLine, judgeShares, weighComponents } from '../dist/core/sales/index.js';
import { unitFactor } from '../dist/core/sales/itemUnits.js';
import { getSetting } from '../dist/core/settings/index.js';

const ONE = { num: 1, den: 1 };
const verdictOf = (judged) => judged.predominant ?? judged.refusal;

/** Whether a workspace ever had a second unit: the setting on, a change of it on record, a unit or a price unit left behind. */
function unitsEverIn(db, has) {
  const probes = [
    "SELECT 1 FROM item_unit WHERE workspace_id = ?",
    "SELECT 1 FROM item WHERE workspace_id = ? AND unit_price IS NOT NULL AND unit_price <> ''",
    ...(has('workspace_setting', 'key') ? ["SELECT 1 FROM workspace_setting WHERE workspace_id = ? AND key = 'items.units'"] : []),
    ...(has('workspace_setting_change', 'key') ? ["SELECT 1 FROM workspace_setting_change WHERE workspace_id = ? AND key = 'items.units'"] : []),
  ].map((sql) => db.prepare(`${sql} LIMIT 1`));
  const known = new Map();
  return (ws) => {
    if (!known.has(ws)) known.set(ws, probes.some((p) => p.get(ws) !== undefined));
    return known.get(ws);
  };
}

/** Whether the factor of an item's price unit was ever changed (a used factor changes only with a reason, which stays). */
function factorMovedIn(db, has) {
  const own = db.prepare('SELECT changed_reason AS reason FROM item_unit WHERE workspace_id = ? AND item_id = ? AND unit = ?');
  const company = has('unit_conversion', 'changed_reason')
    ? db.prepare('SELECT changed_reason AS reason FROM unit_conversion WHERE workspace_id = ? AND ((from_unit = ? AND to_unit = ?) OR (from_unit = ? AND to_unit = ?))')
    : undefined;
  // «Gilt ab»: these bases are older than dated factors, so a change in force on the line's day came after the issue.
  const dated = has('item_unit_change', 'valid_from')
    ? db.prepare('SELECT 1 FROM item_unit_change c JOIN item_unit u ON u.id = c.item_unit_id AND u.workspace_id = c.workspace_id WHERE u.workspace_id = ? AND u.item_id = ? AND u.unit = ? AND c.valid_from <= ? LIMIT 1')
    : undefined;
  return (ws, itemId, item, day) => {
    const unit = item.unit_price;
    if (!unit || unit === item.unit) return false;
    if (dated?.get(ws, itemId, unit, day) !== undefined) return true;
    const row = own.get(ws, itemId, unit) ?? company?.get(ws, unit, item.unit, item.unit, unit);
    return typeof row?.reason === 'string' && row.reason.length > 0;
  };
}

/** The first part of an old basis whose item no longer says what the basis counted, or undefined when all still do. */
function changedSince(basis, itemOf, factorMoved) {
  for (const c of basis.components) {
    const item = itemOf(c.itemId);
    const unit = item?.unit_price || item?.unit || null;
    if (item === undefined || item.priceMinor !== c.unitPriceMinor) return { why: 'price_changed', article: c.name, priceThenMinor: c.unitPriceMinor, priceTodayMinor: item?.priceMinor ?? null, unit };
    if (factorMoved(c.itemId, item)) return { why: 'factor_changed', article: c.name, unit };
  }
  return undefined;
}

/** The lines whose verdict differs, over every workspace of the open book. Reads only. */
export function setVatDifferences(db) {
  const has = (table, column) => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
  // A book written before sets or before units has nothing this fault could touch.
  if (!has('item_component', 'set_item_id') || !has('item_unit', 'unit') || !has('item', 'unit_price')) return { checked: 0, found: [], unclear: [] };
  const basisColumn = has('document_line', 'set_basis') ? 'l.set_basis' : 'NULL';
  const rows = db
    .prepare(
      `SELECT d.workspace_id AS ws, d.id AS documentId, d.type, d.number, d.status, d.issue_date AS issueDate, d.currency,
              l.position, l.item_id AS itemId, i.name AS setName, l.tax_code AS taxCode, l.line_total_minor AS lineTotalMinor,
              COALESCE(l.supply_date, d.supply_date, d.issue_date) AS supplyDate, ${basisColumn} AS basis
         FROM document_line l
         JOIN document d ON d.id = l.document_id AND d.workspace_id = l.workspace_id
         JOIN item i ON i.id = l.item_id AND i.workspace_id = l.workspace_id
        WHERE d.status <> 'draft'
          AND (${basisColumn} IS NOT NULL OR EXISTS (SELECT 1 FROM item_component c WHERE c.workspace_id = l.workspace_id AND c.set_item_id = l.item_id))
        ORDER BY d.workspace_id, d.issue_date, d.number, l.position`,
    )
    .all();
  const itemOf = db.prepare('SELECT name, unit, unit_price, default_unit_price_minor AS priceMinor FROM item WHERE workspace_id = ? AND id = ?');
  const unitsEver = unitsEverIn(db, has);
  const moved = factorMovedIn(db, has);
  const found = [];
  const unclear = [];
  for (const row of rows) {
    const { basis: stored, ...line } = row;
    const ctx = { workspaceId: row.ws, store: { db } };
    const day = row.supplyDate ?? new Date().toISOString().slice(0, 10);
    const unitsOnToday = getSetting(ctx, 'items.units') === 'on';
    let basis;
    let factors;
    if (stored !== null) {
      basis = JSON.parse(stored);
      // Judged by the repaired test already, or not judged at all (not registered, an export of products).
      if (basis.version >= 2 || basis.skipped !== null || basis.components.some((c) => c.priceUnit !== undefined)) continue;
      // One treatment leads at any weight, and without a second unit every price is per piece: the old test was right.
      if (new Set(basis.components.map((c) => c.treatment)).size < 2 || !unitsEver(row.ws)) continue;
      const changed = changedSince(basis, (id) => itemOf.get(row.ws, id), (id, item) => moved(row.ws, id, item, day));
      if (changed !== undefined) {
        unclear.push({ ...line, source: 'recorded', ...changed });
        continue;
      }
      factors = basis.components.map((c) => {
        const item = itemOf.get(row.ws, c.itemId);
        const priceUnit = item?.unit_price || null;
        return priceUnit === null || priceUnit === item.unit ? ONE : unitFactor(ctx, c.itemId, priceUnit, { at: day });
      });
    } else {
      if (!unitsOnToday || row.supplyDate === null) continue;
      const judged = checkSetLine(ctx, { setItemId: row.itemId, taxCode: row.taxCode, supplyDate: row.supplyDate });
      if (judged.error === 'set_component_price_unit') {
        unclear.push({ ...line, source: 'today', why: 'no_factor', article: judged.name, unit: judged.unit });
        continue;
      }
      basis = judged.basis;
      if (basis === undefined || basis.skipped !== null) continue;
      factors = basis.components.map((c) => (c.priceUnit === undefined ? ONE : { num: c.priceUnitNum, den: c.priceUnitDen }));
    }
    const source = stored !== null ? 'recorded' : 'today';
    const missing = factors.findIndex((f) => f === undefined);
    if (missing !== -1) {
      unclear.push({ ...line, source, why: 'no_factor', article: basis.components[missing].name, unit: itemOf.get(row.ws, basis.components[missing].itemId).unit_price });
      continue;
    }
    if (factors.every((f) => f.num === f.den)) continue;
    const parts = (units) => basis.components.map((c, i) => ({ unitPriceMinor: c.unitPriceMinor, quantityMilli: c.quantityMilli, factor: units[i] }));
    const treatments = basis.components.map((c) => c.treatment);
    const before = judgeShares(weighComponents(parts(factors.map(() => ONE))), treatments, basis.thresholdPercent);
    const now = judgeShares(weighComponents(parts(factors)), treatments, basis.thresholdPercent);
    if (verdictOf(before) === verdictOf(now)) continue;
    found.push({ ...line, source, unitsOnToday, lineTreatment: basis.lineTreatment, before: verdictOf(before), now: verdictOf(now), shares: now.shares });
  }
  return { checked: rows.length, found, unclear };
}

const words = (v) =>
  v.startsWith('output:') ? `${(Number(v.slice(7)) / 100).toFixed(1)} %` : { set_mixed_vat: 'no rate reaches the limit: bill the parts separately', set_exempt_component: 'an exempt part does not belong in it', zero: '0 % (export)', exempt: 'exempt' }[v] ?? v;

/**
 * Reads a book without leaving anything beside it. SQLite puts a -wal and a -shm next to a WAL book it opens, also
 * read-only. A book another program has open carries both already and is read in place. Any other one is read from a
 * copy (with the -wal left behind, if there is one) in a folder of this user alone, deleted at the end.
 */
export function readBook(file, read) {
  const book = realpathSync(file);
  const side = (end) => `${book}-${end}`;
  const inUse = () => existsSync(side('wal')) && existsSync(side('shm'));
  const open = (path) => {
    const db = new Database(path, { readonly: true, fileMustExist: true });
    try {
      db.pragma('query_only = ON');
      return read(db);
    } finally {
      db.close();
    }
  };
  if (inUse()) return open(book);
  const dir = mkdtempSync(join(tmpdir(), 'till-set-vat-'));
  try {
    const state = () => [book, side('wal')].map((p) => (existsSync(p) ? `${statSync(p).size}/${statSync(p).mtimeMs}` : '-')).join(' ');
    const before = state();
    const copy = join(dir, 'book.db');
    copyFileSync(book, copy);
    if (existsSync(side('wal'))) copyFileSync(side('wal'), `${copy}-wal`);
    if (inUse() || state() !== before) throw new Error('the book was opened while it was being read. Run the check again');
    return open(copy);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const money = (minor) => (minor / 100).toFixed(2);

function whyUnclear(u) {
  if (u.why === 'no_factor') return `the price of "${u.article}" is per ${u.unit}, which has no factor today`;
  if (u.why === 'factor_changed') return `the factor of "${u.unit}" of "${u.article}" was changed, and the record does not say which one held`;
  const today = u.priceTodayMinor === null ? 'the item is gone today' : `the item says ${money(u.priceTodayMinor)}${u.unit === null ? '' : ` per ${u.unit}`} today`;
  return `"${u.article}" counted at ${money(u.priceThenMinor)}, ${today}, and the record does not say for which unit the ${money(u.priceThenMinor)} was`;
}

function main(argv) {
  const json = argv.includes('--json');
  const file = argv.find((a) => !a.startsWith('--'));
  if (file === undefined) {
    console.error('Usage: node scripts/check-set-vat-basis.mjs <book file> [--json]');
    return 2;
  }
  let result;
  try {
    result = readBook(file, setVatDifferences);
  } catch (e) {
    console.error(`The check could not run: ${e.message}`);
    return 2;
  }
  if (json) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`Issued lines that carry a set: ${result.checked}. Judged differently now: ${result.found.length}. Not clear: ${result.unclear.length}.`);
    for (const f of result.found) {
      console.log(
        `${f.type} ${f.number ?? f.documentId} of ${f.issueDate ?? '?'} (${f.status}), line ${f.position} "${f.setName}", code ${f.taxCode}, ${money(f.lineTotalMinor)} ${f.currency}: was ${words(f.before)}, now ${words(f.now)}` +
          `${f.source === 'today' ? ' [set as it is today]' : ''}${f.unitsOnToday ? '' : ' [units are off today]'}`,
      );
    }
    for (const u of result.unclear) console.log(`Not clear, look at it yourself: ${u.type} ${u.number ?? u.documentId} of ${u.issueDate ?? '?'} (${u.status}), line ${u.position} "${u.setName}", code ${u.taxCode}, ${money(u.lineTotalMinor)} ${u.currency}: ${whyUnclear(u)}`);
    if (result.checked > 0) console.log('Run this check before you correct an item. Quotes, orders and credit notes keep no record: they are judged by the set as it is today.');
  }
  return result.found.length + result.unclear.length > 0 ? 1 : 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
