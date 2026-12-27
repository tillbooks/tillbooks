// @ts-nocheck
/**
 * G1 re-cut v4.3, build commit 2: THE DECISION TABLE AS DATA (design `docs/planning/critics/g1-recut-design-v4-2012.md`,
 * section 4 and guard 5). One literal holds every row; `test/masterdata/g1-decision-table.test.mjs` runs it against
 * `decideLine`, `decideCopied` and `decideLines`. Written BEFORE `lineDecision.ts` and never regenerated from it: a row
 * that disagrees with the module is a finding against the module, not a reason to edit the row (r8 checkpoint).
 *
 * Every row names the table row it holds (`row`) and, where the table does, the finding or probe it keeps. The item is
 * invented: stock unit «Stk» at CHF 1.00, a «box» of 12 (live), an old «box» of 10, a «dl» of 1/10 for exactness.
 * SYNTHETIC BY CONSTRUCTION.
 *
 * Shapes:
 *  - `stored`: null, or `{ id, stamp, priceMinor, currency, quantityMilli }` (a stored label is STOCK with `label`).
 *  - `line`: the payload line. `engineLabel` stands for the `LABEL` symbol an engine copy sets (no JSON carries it).
 *  - `item`: `{ stockUnit, sales, otherUnits, named }` (`named`: the live stamp of the unit the payload names,
 *    `'unknown'`, or null). v4.4 (r8 F3): no `storedLive`; a stale kept triple is `resolved`, the resolver prices it.
 *  - `expect`: `'legacy'`, `{ refused: code }`, or `{ stamp, price, quantityMilli, keepId }` with `price` one of
 *    `{ kept: n }`, `{ sent: n }`, `'resolved'`.
 */

export const STOCK = Object.freeze({ kind: 'stock' });
export const BOX = Object.freeze({ kind: 'unit', unit: 'box', num: 12, den: 1 });
export const BOX_OLD = Object.freeze({ kind: 'unit', unit: 'box', num: 10, den: 1 });
export const DL = Object.freeze({ kind: 'unit', unit: 'dl', num: 1, den: 10 });
export const label = (l) => Object.freeze({ kind: 'stock', label: l });

const I = 'item_1';
const facts = (over = {}) => ({ stockUnit: 'Stk', sales: STOCK, otherUnits: true, named: null, ...over });
/** r8 ruling (2): the units-off factor refusal answers the FROZEN shape every verb gives today (document.ts, recurring.ts). */
export const FACTOR_REASON = "a unit factor is kept only as the line already stores it or as the item's live factor: leave it out and the engine stamps it";
const S = (stamp, priceMinor, quantityMilli = 2000, currency = 'CHF') => ({ id: 'line_s', stamp, priceMinor, currency, quantityMilli });

/** `decideLine(stored, line, item, unitsOn, context, currencyChanges)` rows. */
export const DECIDE_LINE_ROWS = [
  // --- A: no exact id -----------------------------------------------------------------------------------------
  { row: 'A1', why: 'r7 F6, R7-P6: a create with a price and no unit is the stock unit', on: true, context: 'create', stored: null, line: { itemId: I, quantityMilli: 5000, unitPriceMinor: 100 }, item: facts({ sales: BOX }), expect: { stamp: STOCK, price: { sent: 100 }, quantityMilli: 5000, keepId: null } },
  { row: 'A1', why: 'D278', on: false, context: 'create', stored: null, line: { itemId: I, quantityMilli: 5000, unitPriceMinor: 100 }, item: facts({ sales: BOX }), expect: 'legacy' },
  { row: 'A1u', why: 'v3.2 point 2, R5-P1: an update line without id, unit and factor on an item with other units', on: true, context: 'update', stored: null, line: { itemId: I, quantityMilli: 5000, unitPriceMinor: 100 }, item: facts(), expect: { refused: 'unit_factor_required' } },
  { row: 'A1u', why: 'an item with no other unit', on: true, context: 'update', stored: null, line: { itemId: I, quantityMilli: 5000, unitPriceMinor: 100 }, item: facts({ otherUnits: false }), expect: { stamp: STOCK, price: { sent: 100 }, quantityMilli: 5000, keepId: null } },
  { row: 'A1u', why: 'D278', on: false, context: 'update', stored: null, line: { itemId: I, quantityMilli: 5000, unitPriceMinor: 100 }, item: facts(), expect: 'legacy' },
  { row: 'A2', why: 'US-D00.37: a fill with no unit takes unit_sales', on: true, context: 'create', stored: null, line: { itemId: I, quantityMilli: 2000, fill: true }, item: facts({ sales: BOX }), expect: { stamp: BOX, price: 'resolved', quantityMilli: 2000, keepId: null } },
  { row: 'A2', why: 'a fill, unit_sales unset', on: true, context: 'update', stored: null, line: { itemId: I, quantityMilli: 2000, fill: true }, item: facts(), expect: { stamp: STOCK, price: 'resolved', quantityMilli: 2000, keepId: null } },
  { row: 'A2', why: 'D278', on: false, context: 'create', stored: null, line: { itemId: I, quantityMilli: 2000, fill: true }, item: facts({ sales: BOX }), expect: 'legacy' },
  { row: 'A3', why: 'r6 F2: the stock unit at 1/1', on: true, context: 'create', stored: null, line: { itemId: I, unit: 'Stk', unitNum: 1, unitDen: 1, quantityMilli: 2000, unitPriceMinor: 100 }, item: facts({ sales: BOX, named: STOCK }), expect: { stamp: STOCK, price: { sent: 100 }, quantityMilli: 2000, keepId: null } },
  { row: 'A3', why: 'the stock unit by name, a fill', on: true, context: 'update', stored: null, line: { itemId: I, unit: 'Stk', quantityMilli: 2000, fill: true }, item: facts({ sales: BOX, named: STOCK }), expect: { stamp: STOCK, price: 'resolved', quantityMilli: 2000, keepId: null } },
  { row: 'A3', why: 'units off: 1/1 is STOCK (R5-P10)', on: false, context: 'create', stored: null, line: { itemId: I, unit: 'Stk', unitNum: 1, unitDen: 1, quantityMilli: 2000, unitPriceMinor: 100 }, item: facts({ named: STOCK }), expect: { stamp: STOCK, price: { sent: 100 }, quantityMilli: 2000, keepId: null } },
  { row: 'A3', why: 'units off: the stock name without a factor is legacy', on: false, context: 'create', stored: null, line: { itemId: I, unit: 'Stk', quantityMilli: 2000, unitPriceMinor: 100 }, item: facts({ named: STOCK }), expect: 'legacy' },
  { row: 'A4', why: 'r6 F2', on: true, context: 'create', stored: null, line: { itemId: I, unit: 'Stk', unitNum: 12, unitDen: 1, quantityMilli: 2000, unitPriceMinor: 100 }, item: facts({ named: STOCK }), expect: { refused: 'unit_factor_changed' } },
  { row: 'A4', why: 'v4.1: units off refuses a factor', on: false, context: 'create', stored: null, line: { itemId: I, unit: 'Stk', unitNum: 12, unitDen: 1, quantityMilli: 2000, unitPriceMinor: 100 }, item: facts({ named: STOCK }), expect: { refused: 'unit_factor_invalid', field: 'unitNum', reason: FACTOR_REASON } },
  { row: 'A5', why: 'v3 point 2, R7-P5 after the editor fix', on: true, context: 'update', stored: null, line: { itemId: I, unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 1000, unitPriceMinor: 1200 }, item: facts({ named: BOX }), expect: { stamp: BOX, price: { sent: 1200 }, quantityMilli: 1000, keepId: null } },
  { row: 'A5', why: 'a fill at the live factor', on: true, context: 'create', stored: null, line: { itemId: I, unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 1000, fill: true }, item: facts({ named: BOX }), expect: { stamp: BOX, price: 'resolved', quantityMilli: 1000, keepId: null } },
  { row: 'A5', why: 'v4.1: units off, no factor is live', on: false, context: 'create', stored: null, line: { itemId: I, unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 1000, unitPriceMinor: 1200 }, item: facts({ named: BOX }), expect: { refused: 'unit_factor_invalid', field: 'unitNum', reason: FACTOR_REASON } },
  { row: 'A6', why: 'R4-P4: an old or forged factor on a create', on: true, context: 'create', stored: null, line: { itemId: I, unit: 'box', unitNum: 10, unitDen: 1, quantityMilli: 1000, unitPriceMinor: 1000 }, item: facts({ named: BOX }), expect: { refused: 'unit_factor_invalid' } },
  { row: 'A6u', why: 'r7 F2, R7-P4: no other line counts', on: true, context: 'update', stored: null, line: { itemId: I, unit: 'box', unitNum: 10, unitDen: 1, quantityMilli: 1000, unitPriceMinor: 1000 }, item: facts({ named: BOX }), expect: { refused: 'unit_factor_changed' } },
  { row: 'A6', why: 'units off', on: false, context: 'create', stored: null, line: { itemId: I, unit: 'box', unitNum: 10, unitDen: 1, quantityMilli: 1000, unitPriceMinor: 1000 }, item: facts({ named: BOX }), expect: { refused: 'unit_factor_invalid', field: 'unitNum', reason: FACTOR_REASON } },
  { row: 'A6u', why: 'units off', on: false, context: 'update', stored: null, line: { itemId: I, unit: 'box', unitNum: 10, unitDen: 1, quantityMilli: 1000, unitPriceMinor: 1000 }, item: facts({ named: BOX }), expect: { refused: 'unit_factor_invalid', field: 'unitNum', reason: FACTOR_REASON } },
  { row: 'A7', why: 'v2 point 6: a create names a known unit and a price', on: true, context: 'create', stored: null, line: { itemId: I, unit: 'box', quantityMilli: 1000, unitPriceMinor: 1200 }, item: facts({ named: BOX }), expect: { stamp: BOX, price: { sent: 1200 }, quantityMilli: 1000, keepId: null } },
  { row: 'A7u', why: 'v3 rule 2, R7-P5 raw MCP shape', on: true, context: 'update', stored: null, line: { itemId: I, unit: 'box', quantityMilli: 1000, unitPriceMinor: 1200 }, item: facts({ named: BOX }), expect: { refused: 'unit_factor_required' } },
  { row: 'A7', why: 'D278', on: false, context: 'create', stored: null, line: { itemId: I, unit: 'box', quantityMilli: 1000, unitPriceMinor: 1200 }, item: facts({ named: BOX }), expect: 'legacy' },
  { row: 'A8', why: 'rule 4 r3: a known unit, no price, a fill', on: true, context: 'update', stored: null, line: { itemId: I, unit: 'box', quantityMilli: 1000, fill: true }, item: facts({ named: BOX }), expect: { stamp: BOX, price: 'resolved', quantityMilli: 1000, keepId: null } },
  { row: 'A8', why: 'a create', on: true, context: 'create', stored: null, line: { itemId: I, unit: 'box', quantityMilli: 1000 }, item: facts({ named: BOX }), expect: { stamp: BOX, price: 'resolved', quantityMilli: 1000, keepId: null } },
  { row: 'A9', why: 'rule 2: half a triple', on: true, context: 'create', stored: null, line: { itemId: I, unit: 'box', unitNum: 12, quantityMilli: 1000, unitPriceMinor: 1200 }, item: facts({ named: BOX }), expect: { refused: 'unit_factor_required' } },
  { row: 'A9', why: 'a factor without its unit', on: true, context: 'update', stored: null, line: { itemId: I, unitNum: 12, unitDen: 1, quantityMilli: 1000, unitPriceMinor: 1200 }, item: facts(), expect: { refused: 'unit_factor_required' } },
  { row: 'A9', why: 'v4.1: units off', on: false, context: 'create', stored: null, line: { itemId: I, unit: 'box', unitNum: 12, quantityMilli: 1000, unitPriceMinor: 1200 }, item: facts({ named: BOX }), expect: { refused: 'unit_factor_invalid', field: 'unitNum', reason: FACTOR_REASON } },
  { row: 'A10', why: 'orchestrator ruling 20.12: an unknown name is a label on the stock unit, never refused', on: true, context: 'create', stored: null, line: { itemId: I, unit: 'Monat', quantityMilli: 1000, unitPriceMinor: 12000 }, item: facts({ named: 'unknown', sales: BOX }), expect: { stamp: label('Monat'), price: { sent: 12000 }, quantityMilli: 1000, keepId: null } },
  { row: 'A10', why: 'a fill with an unknown name resolves as STOCK, not unit_sales', on: true, context: 'update', stored: null, line: { itemId: I, unit: 'Monat', quantityMilli: 1000, fill: true }, item: facts({ named: 'unknown', sales: BOX }), expect: { stamp: label('Monat'), price: 'resolved', quantityMilli: 1000, keepId: null } },
  { row: 'A10', why: 'D278: a label as today', on: false, context: 'create', stored: null, line: { itemId: I, unit: 'Monat', quantityMilli: 1000, unitPriceMinor: 12000 }, item: facts({ named: 'unknown' }), expect: 'legacy' },
  { row: 'A10f', why: 'a factor is a claim about a unit; an unknown unit has none', on: true, context: 'create', stored: null, line: { itemId: I, unit: 'Monat', unitNum: 1, unitDen: 1, quantityMilli: 1000, unitPriceMinor: 12000 }, item: facts({ named: 'unknown' }), expect: { refused: 'unit_factor_invalid' } },
  { row: 'A10f', why: 'units off', on: false, context: 'create', stored: null, line: { itemId: I, unit: 'Monat', unitNum: 1, unitDen: 1, quantityMilli: 1000, unitPriceMinor: 12000 }, item: facts({ named: 'unknown' }), expect: { refused: 'unit_factor_invalid', field: 'unitNum', reason: FACTOR_REASON } },

  // --- B: an exact id names a stored line ---------------------------------------------------------------------
  { row: 'B1', why: 'v3.1 point 1, R6-P1: a box line kept', on: true, context: 'update', stored: S(BOX, 1200), line: { itemId: I, quantityMilli: 3000 }, item: facts(), expect: { stamp: BOX, price: { kept: 1200 }, quantityMilli: 3000, keepId: 'line_s' } },
  { row: 'B1', why: 'the stored quantity when none is sent', on: true, context: 'update', stored: S(STOCK, 80), line: { itemId: I }, item: facts({ sales: BOX }), expect: { stamp: STOCK, price: { kept: 80 }, quantityMilli: 2000, keepId: 'line_s' } },
  { row: 'B1', why: 'v4.1 m5: a currency change in the same call never keeps a price', on: true, context: 'update', currencyChanges: true, stored: S(BOX, 1200), line: { itemId: I }, item: facts(), expect: { stamp: BOX, price: 'resolved', quantityMilli: 2000, keepId: 'line_s' } },
  { row: 'B1', why: 'units off, S whole: kept (R5-P10)', on: false, context: 'update', stored: S(BOX, 1200), line: { itemId: I }, item: facts(), expect: { stamp: BOX, price: { kept: 1200 }, quantityMilli: 2000, keepId: 'line_s' } },
  { row: 'B1', why: 'units off, S in the stock unit: legacy', on: false, context: 'update', stored: S(STOCK, 80), line: { itemId: I }, item: facts(), expect: 'legacy' },
  { row: 'B2', why: 'rule 1: a sent price, manual on S·T', on: true, context: 'update', stored: S(BOX, 1200), line: { itemId: I, unitPriceMinor: 1100 }, item: facts(), expect: { stamp: BOX, price: { sent: 1100 }, quantityMilli: 2000, keepId: 'line_s' } },
  { row: 'B2', why: 'units off, as B1', on: false, context: 'update', stored: S(BOX, 1200), line: { itemId: I, unitPriceMinor: 1100 }, item: facts(), expect: { stamp: BOX, price: { sent: 1100 }, quantityMilli: 2000, keepId: 'line_s' } },
  { row: 'B3', why: 'r7 F3, R7-P1a: a fill never moves the stamp; 12 pieces stay 12 pieces', on: true, context: 'update', stored: S(STOCK, 100, 12000), line: { itemId: I, quantityMilli: 12000, fill: true }, item: facts({ sales: BOX }), expect: { stamp: STOCK, price: 'resolved', quantityMilli: 12000, keepId: 'line_s' } },
  { row: 'B3', why: 'a box line refilled at an unchanged factor', on: true, context: 'update', stored: S(BOX, 1200), line: { itemId: I, fill: true }, item: facts(), expect: { stamp: BOX, price: 'resolved', quantityMilli: 2000, keepId: 'line_s' } },
  { row: 'B3', why: 'v4.4 (r8 F3): a refill of a stale triple is resolved on it; the resolver refuses only a price stated in that unit', on: true, context: 'update', stored: S(BOX_OLD, 1000), line: { itemId: I, fill: true }, item: facts(), expect: { stamp: BOX_OLD, price: 'resolved', quantityMilli: 2000, keepId: 'line_s' } },
  { row: 'B6', why: 'v4.4 (r8 F3): the stale triple sent back with a fill (the Studio shape): the same answer as B3', on: true, context: 'update', stored: S(BOX_OLD, 1000), line: { itemId: I, unit: 'box', unitNum: 10, unitDen: 1, fill: true }, item: facts({ named: BOX }), expect: { stamp: BOX_OLD, price: 'resolved', quantityMilli: 2000, keepId: 'line_s' } },
  { row: 'B1', why: 'v4.4 (r8 F3): a stale triple under a currency change: resolved on it, the same rule', on: true, context: 'update', currencyChanges: true, stored: S(BOX_OLD, 1000), line: { itemId: I }, item: facts(), expect: { stamp: BOX_OLD, price: 'resolved', quantityMilli: 2000, keepId: 'line_s' } },
  { row: 'B3', why: 'a stale triple with a sent price: sent', on: true, context: 'update', stored: S(BOX_OLD, 1000), line: { itemId: I, fill: true, unitPriceMinor: 990 }, item: facts(), expect: { stamp: BOX_OLD, price: { sent: 990 }, quantityMilli: 2000, keepId: 'line_s' } },
  { row: 'B3', why: 'units off, S whole: S·T resolved', on: false, context: 'update', stored: S(BOX, 1200), line: { itemId: I, fill: true }, item: facts(), expect: { stamp: BOX, price: 'resolved', quantityMilli: 2000, keepId: 'line_s' } },
  { row: 'B4', why: 'r7 F1, R7-P2a: the Studio payload keeps the negotiated price', on: true, context: 'update', stored: S(STOCK, 80, 5000), line: { itemId: I, unit: 'Stk', unitNum: 1, unitDen: 1, quantityMilli: 6000 }, item: facts({ named: STOCK }), expect: { stamp: STOCK, price: { kept: 80 }, quantityMilli: 6000, keepId: 'line_s' } },
  { row: 'B4', why: 'a box line moved to the stock unit: never kept', on: true, context: 'update', stored: S(BOX, 1200), line: { itemId: I, unit: 'Stk', unitNum: 1, unitDen: 1, quantityMilli: 24000 }, item: facts({ named: STOCK }), expect: { stamp: STOCK, price: 'resolved', quantityMilli: 24000, keepId: 'line_s' } },
  { row: 'B4', why: 'units off, 1/1 is STOCK', on: false, context: 'update', stored: S(STOCK, 80, 5000), line: { itemId: I, unit: 'Stk', unitNum: 1, unitDen: 1, quantityMilli: 6000 }, item: facts({ named: STOCK }), expect: { stamp: STOCK, price: { kept: 80 }, quantityMilli: 6000, keepId: 'line_s' } },
  { row: 'B4', why: 'units off, the stock name without a factor', on: false, context: 'update', stored: S(STOCK, 80, 5000), line: { itemId: I, unit: 'Stk', quantityMilli: 6000 }, item: facts({ named: STOCK }), expect: 'legacy' },
  { row: 'B5', why: 'r6 F2', on: true, context: 'update', stored: S(STOCK, 80), line: { itemId: I, unit: 'Stk', unitNum: 12, unitDen: 1 }, item: facts({ named: STOCK }), expect: { refused: 'unit_factor_changed' } },
  { row: 'B5', why: 'units off', on: false, context: 'update', stored: S(STOCK, 80), line: { itemId: I, unit: 'Stk', unitNum: 12, unitDen: 1 }, item: facts({ named: STOCK }), expect: { refused: 'unit_factor_invalid', field: 'unitNum', reason: FACTOR_REASON } },
  { row: 'B6', why: 'v3 point 2: the stored stamp sent back', on: true, context: 'update', stored: S(BOX, 1200), line: { itemId: I, unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 3000 }, item: facts({ named: BOX }), expect: { stamp: BOX, price: { kept: 1200 }, quantityMilli: 3000, keepId: 'line_s' } },
  { row: 'B6', why: 'R4-P1: an old factor sent back as stored stays kept', on: true, context: 'update', stored: S(BOX_OLD, 1000), line: { itemId: I, unit: 'box', unitNum: 10, unitDen: 1 }, item: facts({ named: BOX }), expect: { stamp: BOX_OLD, price: { kept: 1000 }, quantityMilli: 2000, keepId: 'line_s' } },
  { row: 'B6', why: 'units off, S whole', on: false, context: 'update', stored: S(BOX, 1200), line: { itemId: I, unit: 'box', unitNum: 12, unitDen: 1, unitPriceMinor: 1150 }, item: facts({ named: BOX }), expect: { stamp: BOX, price: { sent: 1150 }, quantityMilli: 2000, keepId: 'line_s' } },
  { row: 'B6', why: 'units off, S not whole: refused', on: false, context: 'update', stored: S(STOCK, 80), line: { itemId: I, unit: 'box', unitNum: 12, unitDen: 1 }, item: facts({ named: BOX }), expect: { refused: 'unit_factor_invalid', field: 'unitNum', reason: FACTOR_REASON } },
  { row: 'B7', why: 'rule 3 live: the client moves to the live factor, never kept', on: true, context: 'update', stored: S(BOX_OLD, 1000), line: { itemId: I, unit: 'box', unitNum: 12, unitDen: 1 }, item: facts({ named: BOX }), expect: { stamp: BOX, price: 'resolved', quantityMilli: 2000, keepId: 'line_s' } },
  { row: 'B7', why: 'with a sent price', on: true, context: 'update', stored: S(STOCK, 80), line: { itemId: I, unit: 'box', unitNum: 12, unitDen: 1, unitPriceMinor: 1200 }, item: facts({ named: BOX }), expect: { stamp: BOX, price: { sent: 1200 }, quantityMilli: 2000, keepId: 'line_s' } },
  { row: 'B7', why: 'units off', on: false, context: 'update', stored: S(BOX_OLD, 1000), line: { itemId: I, unit: 'box', unitNum: 12, unitDen: 1 }, item: facts({ named: BOX }), expect: { refused: 'unit_factor_invalid', field: 'unitNum', reason: FACTOR_REASON } },
  { row: 'B8', why: 'rule 3 forged, R4-P2', on: true, context: 'update', stored: S(BOX_OLD, 1000), line: { itemId: I, unit: 'box', unitNum: 6, unitDen: 1 }, item: facts({ named: BOX }), expect: { refused: 'unit_factor_changed' } },
  { row: 'B8', why: 'units off', on: false, context: 'update', stored: S(BOX_OLD, 1000), line: { itemId: I, unit: 'box', unitNum: 6, unitDen: 1 }, item: facts({ named: BOX }), expect: { refused: 'unit_factor_invalid', field: 'unitNum', reason: FACTOR_REASON } },
  { row: 'B9', why: 'R4-P8: a known name without its factor', on: true, context: 'update', stored: S(BOX, 1200), line: { itemId: I, unit: 'box' }, item: facts({ named: BOX }), expect: { refused: 'unit_factor_required' } },
  { row: 'B9', why: 'q2: a known name that differs from the stored label', on: true, context: 'update', stored: S(label('Monat'), 12000, 1000), line: { itemId: I, unit: 'box' }, item: facts({ named: BOX }), expect: { refused: 'unit_factor_required' } },
  { row: 'B9', why: 'units off, the same name as S whole: kept', on: false, context: 'update', stored: S(BOX, 1200), line: { itemId: I, unit: 'box' }, item: facts({ named: BOX }), expect: { stamp: BOX, price: { kept: 1200 }, quantityMilli: 2000, keepId: 'line_s' } },
  { row: 'B9', why: 'units off, S not whole: legacy', on: false, context: 'update', stored: S(STOCK, 80), line: { itemId: I, unit: 'box' }, item: facts({ named: BOX }), expect: 'legacy' },

  // --- L1, B9l, B9a: a stored label (round 2 N1, round 3 R1, round 4 q2) ---------------------------------------
  { row: 'L1/B1', why: 'N1: «box» stored as a label stays STOCK after box = 12 is defined', on: true, context: 'update', stored: S(label('box'), 100), line: { itemId: I }, item: facts(), expect: { stamp: label('box'), price: { kept: 100 }, quantityMilli: 2000, keepId: 'line_s' } },
  { row: 'L1/B2', why: 'a sent price on a label line', on: true, context: 'update', stored: S(label('Pauschale'), 8000, 1000), line: { itemId: I, unitPriceMinor: 7500 }, item: facts(), expect: { stamp: label('Pauschale'), price: { sent: 7500 }, quantityMilli: 1000, keepId: 'line_s' } },
  { row: 'L1/B3', why: 'a refill of a label line resolves as STOCK, never unit_sales', on: true, context: 'update', stored: S(label('Monat'), 12000, 1000), line: { itemId: I, fill: true }, item: facts({ sales: BOX }), expect: { stamp: label('Monat'), price: 'resolved', quantityMilli: 1000, keepId: 'line_s' } },
  { row: 'L1/B4', why: 'R1: «Pauschale» at 80.00 saved from the order editor (stock 1/1) keeps label and price', on: true, context: 'update', stored: S(label('Pauschale'), 8000, 1000), line: { itemId: I, unit: 'Stk', unitNum: 1, unitDen: 1, quantityMilli: 1000 }, item: facts({ named: STOCK }), expect: { stamp: label('Pauschale'), price: { kept: 8000 }, quantityMilli: 1000, keepId: 'line_s' } },
  { row: 'B9l', why: 'q2: the editor sends the read label back after box = 12 is defined: kept, never a dead end', on: true, context: 'update', stored: S(label('box'), 100), line: { itemId: I, unit: 'box', quantityMilli: 2000 }, item: facts({ named: BOX }), expect: { stamp: label('box'), price: { kept: 100 }, quantityMilli: 2000, keepId: 'line_s' } },
  { row: 'B9l', why: 'an unknown label sent back unchanged', on: true, context: 'update', stored: S(label('Monat'), 12000, 1000), line: { itemId: I, unit: 'Monat', unitPriceMinor: 12500 }, item: facts({ named: 'unknown' }), expect: { stamp: label('Monat'), price: { sent: 12500 }, quantityMilli: 1000, keepId: 'line_s' } },
  { row: 'B9a', why: 'q2: «Monat» to «Jahr» in the Serie editor: a new label, the price kept (the rule ignores labels)', on: true, context: 'update', stored: S(label('Monat'), 12000, 1000), line: { itemId: I, unit: 'Jahr' }, item: facts({ named: 'unknown' }), expect: { stamp: label('Jahr'), price: { kept: 12000 }, quantityMilli: 1000, keepId: 'line_s' } },
  { row: 'B9a', why: 'an unknown name on a stock line', on: true, context: 'update', stored: S(STOCK, 80), line: { itemId: I, unit: 'Kiste' }, item: facts({ named: 'unknown' }), expect: { stamp: label('Kiste'), price: { kept: 80 }, quantityMilli: 2000, keepId: 'line_s' } },
  { row: 'L1/E5', why: 'only the re-stamp (B7 with the live factor) moves a label line, and never keeps its price', on: true, context: 'update', stored: S(label('box'), 100), line: { itemId: I, unit: 'box', unitNum: 12, unitDen: 1 }, item: facts({ named: BOX }), expect: { stamp: BOX, price: 'resolved', quantityMilli: 2000, keepId: 'line_s' } },
  { row: 'L1/E3', why: 'N1, R2: an engine copy of a label source (LABEL symbol) is STOCK with that label, resolved', on: true, context: 'create', stored: null, line: { itemId: I, unit: 'Stk', unitNum: 1, unitDen: 1, quantityMilli: 2000, fill: true, engineLabel: 'box' }, item: facts({ named: STOCK, sales: BOX }), expect: { stamp: label('box'), price: 'resolved', quantityMilli: 2000, keepId: null } },
  { row: 'L1', why: 'D278: units off a label line is legacy', on: false, context: 'update', stored: S(label('box'), 100), line: { itemId: I, unit: 'box' }, item: facts({ named: BOX }), expect: 'legacy' },

  // --- E3: the stock source sends the stock unit at 1/1 (paper critic finding 1) -------------------------------
  { row: 'E3/A3', why: 'finding 1: «5 pieces at 1.00» of a box-sold item stays 5 pieces', on: true, context: 'create', stored: null, line: { itemId: I, unit: 'Stk', unitNum: 1, unitDen: 1, quantityMilli: 5000, fill: true }, item: facts({ named: STOCK, sales: BOX }), expect: { stamp: STOCK, price: 'resolved', quantityMilli: 5000, keepId: null } },
  { row: 'E3/A8', why: 'a stamped source re-read at the live factor', on: true, context: 'create', stored: null, line: { itemId: I, unit: 'box', quantityMilli: 1000, fill: true }, item: facts({ named: BOX }), expect: { stamp: BOX, price: 'resolved', quantityMilli: 1000, keepId: null } },

  // --- Exactness: every decided stamp other than STOCK -------------------------------------------------------
  { row: 'X1', why: 'a quantity that does not convert exactly', on: true, context: 'create', stored: null, line: { itemId: I, unit: 'dl', unitNum: 1, unitDen: 10, quantityMilli: 5, unitPriceMinor: 10 }, item: facts({ named: DL }), expect: { refused: 'unit_conversion_inexact' } },
  { row: 'X1', why: 'a kept stamp is checked too, because a kept line\'s quantity can change', on: true, context: 'update', stored: S(DL, 10, 10), line: { itemId: I, quantityMilli: 15 }, item: facts(), expect: { refused: 'unit_conversion_inexact' } },
];

/** `decideCopy(source, restated, unitsOn)` rows, the pure core of `decideCopied` (E1, E2, E6, E7, the partial credit). */
export const DECIDE_COPIED_ROWS = [
  { row: 'E1', why: 'r1 F1: a box line copied as a box line at its price', on: true, source: S(BOX, 1200), restated: undefined, expect: { stamp: BOX, price: { kept: 1200 }, quantityMilli: 2000, keepId: 'line_s' } },
  { row: 'E1', why: 'a label line copied as a label line (L1)', on: true, source: S(label('Monat'), 12000, 1000), restated: undefined, expect: { stamp: label('Monat'), price: { kept: 12000 }, quantityMilli: 1000, keepId: 'line_s' } },
  { row: 'E1/N3', why: 'round 2 N3: a partial credit restates the quantity', on: true, source: S(BOX, 1200), restated: { quantityMilli: 1000 }, expect: { stamp: BOX, price: { kept: 1200 }, quantityMilli: 1000, keepId: 'line_s' } },
  { row: 'E6/N2', why: 'round 2 N2: a restated charge price (split or remainder) is sent on the source stamp', on: true, source: S(STOCK, 1000, 3000), restated: { quantityMilli: 1000, priceMinor: 1001 }, expect: { stamp: STOCK, price: { sent: 1001 }, quantityMilli: 1000, keepId: 'line_s' } },
  { row: 'E7', why: 'the index rescale: a restated price on the template stamp', on: true, source: S(BOX, 1200), restated: { priceMinor: 1236 }, expect: { stamp: BOX, price: { sent: 1236 }, quantityMilli: 2000, keepId: 'line_s' } },
  { row: 'E1', why: 'units off, source whole: kept', on: false, source: S(BOX, 1200), restated: undefined, expect: { stamp: BOX, price: { kept: 1200 }, quantityMilli: 2000, keepId: 'line_s' } },
  { row: 'E1', why: 'units off, source not whole: legacy', on: false, source: S(STOCK, 80), restated: undefined, expect: 'legacy' },
  { row: 'E1/X1', why: 'a restated quantity is checked for exactness on the source stamp', on: true, source: S(DL, 10, 10), restated: { quantityMilli: 5 }, expect: { refused: 'unit_conversion_inexact' } },
];

/**
 * `decideLines` rows: the exact-id rows that need the record (C1 to C3) and the caller-label strip (round 3 R2). Run
 * on a real synthetic book, units on, item «Mineral» (Stk, box = 12). `stored` names stored lines by index.
 */
export const DECIDE_LINES_ROWS = [
  { row: 'C1', why: 'R5-P6: an id that names no line of this record', on: true, context: 'update', stored: [S(STOCK, 80)], payload: [{ id: 'line_nope', quantityMilli: 1000, unitPriceMinor: 80 }], expect: { refused: 'line_id_unknown' } },
  { row: 'C1', why: 'units off: the id is ignored (A rows)', on: false, context: 'update', stored: [S(STOCK, 80)], payload: [{ id: 'line_nope', quantityMilli: 1000, unitPriceMinor: 80 }], expect: { decisions: ['legacy'] } },
  { row: 'C3', why: 'r6 F3: one stored id named twice', on: true, context: 'update', stored: [S(STOCK, 80)], payload: [{ id: 'line_s', quantityMilli: 1000 }, { id: 'line_s', quantityMilli: 2000 }], expect: { refused: 'invalid_input' } },
  { row: 'R2', why: 'round 3 R2, M21: a caller\'s string label is stripped; the stock unit at 1/1 writes STOCK', on: true, context: 'create', stored: [], payload: [{ unit: 'Stk', unitNum: 1, unitDen: 1, label: 'box', quantityMilli: 2000, unitPriceMinor: 100 }], expect: { decisions: [{ stamp: STOCK, price: { sent: 100 }, quantityMilli: 2000, keepId: null }], noStringLabel: true } },
  { row: 'C2', why: 'r6: an id of a line of another item is the A row of that payload', on: true, context: 'create', stored: [{ ...S(STOCK, 80), itemId: 'other' }], payload: [{ id: 'line_s', unit: 'box', quantityMilli: 1000, unitPriceMinor: 1200 }], expect: { decisions: [{ stamp: BOX, price: { sent: 1200 }, quantityMilli: 1000, keepId: null }] } },
  { row: 'C2', why: 'r8 F4: an id of an item-less stored line never matches a line of an item (strict, no ?? fallback)', on: true, context: 'create', stored: [{ ...S(STOCK, 80), itemId: null }], payload: [{ id: 'line_s', unit: 'box', quantityMilli: 1000, unitPriceMinor: 1200 }], expect: { decisions: [{ stamp: BOX, price: { sent: 1200 }, quantityMilli: 1000, keepId: null }] } },
  { row: 'A4', why: 'r8 ruling (2): the units-off factor refusal in full, as documents answer it (field unitNum)', on: false, context: 'create', stored: [], payload: [{ unit: 'Kiste', unitNum: 12, unitDen: 1, quantityMilli: 2000, unitPriceMinor: 1213 }], expect: { refused: 'unit_factor_invalid', frozen: { error: 'unit_factor_invalid', field: 'unitNum', ok: false, position: 1, reason: FACTOR_REASON, unit: 'Kiste', unitDen: 1, unitNum: 12 } } },
  { row: 'A4', why: 'r8 ruling (2): the same refusal on a Serie, its field line-indexed (lines[2].unitNum)', on: false, context: 'create', linesField: 'lines', stored: [], payload: [{ quantityMilli: 1000, unitPriceMinor: 103 }, { unit: 'Kiste', unitNum: 12, unitDen: 1, quantityMilli: 2000, unitPriceMinor: 1213 }], expect: { refused: 'unit_factor_invalid', frozen: { error: 'unit_factor_invalid', field: 'lines[2].unitNum', ok: false, position: 2, reason: FACTOR_REASON, unit: 'Kiste', unitDen: 1, unitNum: 12 } } },
];

/**
 * v4.5 (r8 critic F2, orchestrator ruling): THE refill (`decideRefill`) of a stored line at the item's current price,
 * per caller: E3a the document duplicate (no unit for a legacy source), E3b the order duplicate and E3c the Serie run
 * (the stock unit's name for a legacy source, as before G1). `source` is the stored line; `expect.unit` is the unit key
 * a legacy (undecided) answer carries, `undefined` for none.
 */
export const DECIDE_REFILL_ROWS = [
  ...[['E3a', false], ['E3b', true], ['E3c', true]].flatMap(([row, stockName]) => [
    { row, why: 'v4.6 (ruling 1 on r8 F2): units off a whole-stamped source is KEPT as stored (no unit price units off), never the stock unit\'s price, never a refusal', on: false, stockName, source: S(BOX, 1200, 2000), expect: 'kept' },
    { row, why: 'units off a STOCK source is today\'s legacy fill (D278)', on: false, stockName, source: S(STOCK, 100, 2000), expect: 'legacy', unit: stockName ? 'Stk' : undefined },
    { row, why: 'units off a label source is today\'s legacy fill (D278)', on: false, stockName, source: S(label('Monat'), 4507, 1000), expect: 'legacy', unit: stockName ? 'Stk' : undefined },
    { row, why: 'units on a stamped source is refilled at the live factor (A8)', on: true, stockName, source: S(BOX_OLD, 1000, 2000), expect: { stamp: BOX, price: 'resolved', quantityMilli: 2000, keepId: null } },
    { row, why: 'units on a STOCK source names the stock unit at 1/1 (A3)', on: true, stockName, source: S(STOCK, 100, 5000), expect: { stamp: STOCK, price: 'resolved', quantityMilli: 5000, keepId: null } },
    { row, why: 'units on a label source keeps its label (L1)', on: true, stockName, source: S(label('Monat'), 4507, 1000), expect: { stamp: label('Monat'), price: 'resolved', quantityMilli: 1000, keepId: null } },
  ]),
];
