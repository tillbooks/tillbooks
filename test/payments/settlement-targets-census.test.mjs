// @ts-nocheck
/**
 * K0 re-critic R2-H1 (lane ruling R22): the census behind the ONE settlement-target table
 * (`src/core/payments/settlementTargets.ts`). It fails when
 *  - a kind of target the settling code names (an `ALLOCATION_TARGET_KINDS` member, a `target_kind` or `targetKind`
 *    literal in the payment planner) has no row in the table;
 *  - a table row has no reader or admits nothing;
 *  - a module writes a settlement row (an allocation, a set-off, a refund) without judging its targets again under
 *    the lock through `targetsStillHold`;
 *  - a new `INSERT INTO <x>_allocation|_application|_refund|_settlement|_setoff|_offset|_item` appears that this census
 *    has not classified (a settlement of an open item that must join the table, or something else, with the reason).
 *    `_offset` and `_item` joined after the round-3 critic (R3-L1): an advance set off against a claim and a payment
 *    run's planned transfer were written under names the first five suffixes never saw.
 *
 * Reads the source as text and the built table from `dist`. Nothing synthetic is needed: no book is opened.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { SETTLEMENT_TARGETS, SETTLEMENT_TARGET_KINDS } from '../../dist/core/payments/settlementTargets.js';
import { ALLOCATION_TARGET_KINDS } from '../../dist/core/payments/index.js';

const ROOT = new URL('../../', import.meta.url).pathname;
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

function sources(dir) {
  const out = [];
  for (const name of readdirSync(join(ROOT, dir))) {
    const rel = join(dir, name);
    if (statSync(join(ROOT, rel)).isDirectory()) out.push(...sources(rel));
    else if (rel.endsWith('.ts')) out.push(rel);
  }
  return out;
}

/** The settlement tables: which file writes each and which target kinds a row of it settles. */
const SETTLEMENT_TABLES = {
  payment_allocation: { file: 'src/core/payments/payment.ts', kinds: [...ALLOCATION_TARGET_KINDS] },
  // By hand, and by a payment run that counts its suppliers' open credits (US-A18.24).
  vendor_credit_application: { file: ['src/core/purchase/vendorCredit.ts', 'src/core/purchase/runSetOffs.ts'], kinds: ['vendor_credit', 'vendor_bill'] },
  vendor_credit_refund: { file: 'src/core/purchase/vendorCredit.ts', kinds: ['vendor_credit'] },
  supplier_prepayment_application: { file: 'src/core/purchase/prepaymentSetOff.ts', kinds: ['supplier_prepayment', 'vendor_bill'] },
  supplier_prepayment_refund: { file: 'src/core/purchase/supplierPrepayment.ts', kinds: ['supplier_prepayment'] },
};

/**
 * The name pattern of a settlement table. Every `INSERT INTO` a table it catches must be classified below (R3-L1: a
 * table that sets money off against an open item, or plans its payment, under another name is classified too).
 */
const CENSUS_PATTERN = /INSERT (?:OR [A-Z]+ )?INTO ([a-z_]+(?:_allocation|_application|_refund|_settlement|_setoff|_offset|_item))\b/g;

/** Tables the name pattern catches that are no target of the table, each with the reason. */
const NOT_A_SETTLEMENT = {
  vat_settlement: 'the MWST-Abrechnung of a period (A38), no payment against a target',
  retainer_time_settlement: 'which time a retainer invoice consumed (B04), no money moves',
  capture_settlement: 'which record a Beleg capture became (D184), no money moves',
  expense_advance_offset:
    'an advance set off against an expense claim (D240): the open advances are read and the offset written inside the reimburse transaction itself (hr/claims.ts, offsetAdvances), which refuses advance_moved when the offset differs from the plan, so nothing is judged before the lock; an advance and a claim are no A/R or A/P target kind',
  expense_debt_settlement:
    'how a debt of a person to the company comes back (Spesen below zero): the open debt is read again and the row written inside the same write transaction (hr/personDebts.ts, settleDebt and keepBackDebts), so nothing is judged before the lock',
  payment_batch_item:
    'a payment run\'s planned transfer (pain.001); it settles nothing itself (marking the run paid goes through record_payment, which judges the table); its plan judged before the lock is R3-M1, owned by slice K0L',
  dunning_item: 'one reminded invoice of a dunning run (A15); its booked fee is the dunning_fee target kind, settled through payment_allocation',
  checklist_run_item: 'a task of a checklist run (G22), no money moves',
  inbox_item: 'a notification in the inbox (G06), no money moves',
  price_list_item: 'a price on a price list, no money moves',
  container_item: 'an item that is a container with a deposit (J02 US-J02.10), no money moves',
  shop_item: 'an item listed in the shop (P00), no money moves',
};

/**
 * Writers of a settlement table that settle NOTHING: a release (US-A14.28) takes one stored row back as its exact mirror, held by
 * the DB trigger `payment_allocation_release_is_a_mirror`. Its target is settled or partly paid by definition, which no row of the
 * table admits, so it re-judges the payment, the assignment and the period itself inside its write transaction.
 */
const RELEASES = { 'src/core/payments/release.ts': 'payment_allocation' };

test('every kind the settling code names has a row in the table, and the table names no kind twice', () => {
  assert.deepEqual(Object.keys(SETTLEMENT_TARGETS).sort(), [...SETTLEMENT_TARGET_KINDS].sort());
  for (const kind of ALLOCATION_TARGET_KINDS) assert.ok(SETTLEMENT_TARGETS[kind], `allocation target kind ${kind} has no row`);

  // The source, not only the build: the literal array the planner validates against.
  const payment = read('src/core/payments/payment.ts');
  const declared = /ALLOCATION_TARGET_KINDS\s*=\s*\[([^\]]*)\]/.exec(payment);
  assert.ok(declared, 'ALLOCATION_TARGET_KINDS is no longer a literal array in payment.ts: point the census at its new home');
  for (const [, kind] of declared[1].matchAll(/'([a-z_]+)'/g)) assert.ok(SETTLEMENT_TARGETS[kind], `declared kind ${kind} has no row`);

  // Every target-kind literal anywhere in the payment planner and its siblings.
  for (const file of sources('src/core/payments')) {
    const text = read(file);
    for (const [, kind] of text.matchAll(/(?:target_kind\s*=\s*|targetKind\s*(?:===|!==|:)\s*)'([a-z_]+)'/g)) {
      assert.ok(SETTLEMENT_TARGETS[kind], `${file} names target kind '${kind}', which has no row in settlementTargets.ts`);
    }
  }
  for (const table of Object.values(SETTLEMENT_TABLES)) {
    for (const kind of table.kinds) assert.ok(SETTLEMENT_TARGETS[kind], `${kind} has no row`);
  }
});

test('every row reads a live status and admits at least one status; every settling verb is a real verb', async () => {
  const { getAction } = await import('../../dist/api/registry.js');
  for (const [kind, row] of Object.entries(SETTLEMENT_TARGETS)) {
    assert.equal(typeof row.read, 'function', `${kind}: no reader`);
    assert.ok(row.admits.size > 0, `${kind}: admits nothing`);
    assert.match(row.idField, /Id$/, `${kind}: idField`);
    assert.ok(row.settledBy.length > 0, `${kind}: no settling verb`);
    for (const verb of row.settledBy) assert.ok(getAction(verb), `${kind}: ${verb} is not a registered verb`);
  }
});

test('every module that writes a settlement row judges its targets under the lock through targetsStillHold', () => {
  const writers = new Map();
  for (const file of sources('src')) {
    const text = read(file);
    for (const [, table] of text.matchAll(CENSUS_PATTERN)) {
      if (NOT_A_SETTLEMENT[table] !== undefined) continue;
      if (RELEASES[file] === table) continue;
      assert.ok(
        SETTLEMENT_TABLES[table] !== undefined,
        `${file} writes ${table}: classify it here (a settlement of an open item joins SETTLEMENT_TABLES and settlementTargets.ts, anything else NOT_A_SETTLEMENT with the reason)`,
      );
      assert.ok([SETTLEMENT_TABLES[table].file].flat().includes(file), `${table} is written in ${file}, not where the census expects`);
      writers.set(file, (writers.get(file) ?? 0) + 1);
    }
  }
  // A47: the three uses of an Anzahlung judge it through one shared function, whose own body asks the table.
  const shared = new Set(['openUnderLock']);
  const judged = read('src/core/purchase/prepaymentPosting.ts').split('export function openUnderLock(')[1] ?? '';
  assert.match(judged.slice(0, judged.indexOf('\n}\n')), /\btargetsStillHold\(/, 'openUnderLock no longer judges the Anzahlung');
  assert.deepEqual([...new Set(Object.values(SETTLEMENT_TABLES).flatMap((t) => t.file))].sort(), [...writers.keys()].sort());
  for (const file of writers.keys()) {
    const calls = [...read(file).matchAll(/\b(\w+)\(/g)].filter(([, name]) => name === 'targetsStillHold' || shared.has(name)).length;
    assert.ok(calls >= writers.get(file), `${file} writes ${writers.get(file)} settlement table(s) but calls targetsStillHold ${calls} time(s)`);
  }
  // The release: one INSERT, always linked to the row it takes back, judged again as the first act of its transaction.
  for (const [file, table] of Object.entries(RELEASES)) {
    const text = read(file);
    const inserts = [...text.matchAll(CENSUS_PATTERN)];
    assert.deepEqual(inserts.map((m) => m[1]), [table], `${file} writes its one row`);
    assert.match(text.slice(inserts[0].index, text.indexOf('VALUES', inserts[0].index)), /releases_allocation_id/);
    assert.match(text, /rememberIdempotent\([^{]*\{\s*(?:\/\/[^\n]*\n\s*)*const now = judge\(ctx, input\.allocationId\);\s*if \('ok' in now\) throw/);
  }
  // Both payment doors run the one plan check, and the plan check runs the table for every row.
  const payment = read('src/core/payments/payment.ts');
  const body = (name) => {
    const start = payment.search(new RegExp(`\\nfunction ${name}\\(|\\nexport function ${name}\\(`));
    assert.ok(start >= 0, `${name} not found`);
    const next = payment.slice(start + 1).search(/\n(?:export )?function /);
    return payment.slice(start, next < 0 ? undefined : start + 1 + next);
  };
  assert.match(body('assertPlanStillHolds'), /for \(const row of rows\)[\s\S]*targetsStillHold\(ctx, \[\{ kind: row\.targetKind/);
  assert.match(body('recordPayment'), /assertPlanStillHolds\(ctx, plan\.rows\)/);
  assert.match(body('allocatePayment'), /assertPlanStillHolds\(ctx, plan\.rows, /);
});
