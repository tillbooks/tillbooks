// @ts-nocheck
/**
 * D00 G1 re-cut v4.4 (design section 9): THE DECISION CHOKEPOINT. Every sales or Serie line's unit and price source is
 * chosen in one place (`src/core/sales/lineDecision.ts`), and the writers compare what they write with that frozen
 * decision. The walks keep it the one place; the runtime checks prove the writers enforce it.
 *
 *  1. Resurrection walk: the deleted deciders, validators and trust markers cannot come back by name.
 *  2. Decider walk: no live-factor reader or unit chooser outside the module (`unitFactor` by name, with a reason, in
 *     the files listed); no assignment or `delete` of a line's unit keys in the sales and Serie write modules (read views
 *     allowlisted by function name); no Serie template write or serialisation outside `writeTemplateLines` (the
 *     tick's `SET next_only = NULL` is the one allowlisted entry).
 *     v4.5 (r8 critic F2): no caller module builds a line's unit keys from anything but a decision, the caller's own
 *     payload or a read view (walk 2d, an exact allowlist by function and value).
 *  3. Verb census: every write verb whose schema carries lines with `unit` reaches `decideLines`, every call site of
 *     `decideLines`, of THE refill (`decideRefill`) and of an engine copy is listed, so a new path is listed or red;
 *     v4.5 (r8 critic F1): every `decideLines` call that is not a create passes `currencyChanges`.
 *  4. Runtime, guard 4: with units on the writers refuse an item line without its decision, or one whose unit keys,
 *     price, priced unit or quantity differ from the decision; with units off a whole stamp is written only as a kept
 *     decision (M18).
 *  5. The writers and the resolver read the stamp from `DECIDED`, never `line.unit` (r8 GO, must hold 2): a label line
 *     named like a known unit (`box`) prices as the stock unit and is written with its label and no factor (M19 at the
 *     writer); the reads answer the label as `unitLabel` with units on only (M20, the read half).
 *  6. The rows the mutants M14 to M17 must turn red: the order's kept price (guard 4), the credit by amount (A1), a
 *     charge with an item split over two VAT codes (the parts add up), an unknown label kept on a create and a run.
 *
 * Synthetic data only: invented names and odd amounts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { book } from '../sales/so-w0-support.mjs';
import { ACTIONS } from '../../dist/api/registry.js';
import { insertDocumentLine, insertSoLine, updateLinePrice, restampLine, unitPriceFor, PRICED_IN, UnitStampMissing } from '../../dist/core/sales/lineWriter.js';
import { decideCopied, decideLines, decisionOf, storedDocumentLine, STOCK } from '../../dist/core/sales/lineDecision.js';
import { fillLineFromItem } from '../../dist/core/sales/lineFill.js';
import { writeTemplateLines } from '../../dist/core/recurring/recurring.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const DECIDER = 'src/core/sales/lineDecision.ts';

function tsFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...tsFiles(full));
    else if (name.endsWith('.ts')) out.push(full);
  }
  return out;
}
const SRC = tsFiles(join(ROOT, 'src')).map((f) => ({ rel: relative(ROOT, f), text: readFileSync(f, 'utf8') }));
/** Comments out, string contents kept (the SQL walks read strings). */
const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
/** The top-level function a character offset falls in (its name), or null at module level. */
function enclosing(text, at) {
  let name = null;
  for (const m of text.matchAll(/(^|\n)(?:export )?(?:async )?function ([A-Za-z0-9_]+)/g)) {
    if (m.index > at) break;
    name = m[2];
  }
  return name;
}
/** The body of one top-level function (from `function name(` to the next top-level `}`). */
function body(file, name) {
  const src = readFileSync(join(ROOT, file), 'utf8');
  const start = src.search(new RegExp(`(^|\\n)(export )?function ${name}\\(`));
  assert.ok(start >= 0, `${name} in ${file}`);
  return src.slice(start, src.indexOf('\n}\n', start));
}

// --- 1. resurrection -------------------------------------------------------------------------------------------

const DELETED = [
  'asStockUnit',
  'stockUnitLines',
  'validateLineInput',
  'validateLinesAgainstStored',
  'refuseForeignStamps',
  'refuseForeignTemplateStamps',
  'stampNamedUnits',
  'stampTemplateUnit',
  'lineUnitOf',
  'lineUnitFor',
  'KEPT_STAMP',
  'STOCK_UNIT_KEPT',
  'LINE_CHECKED',
  'ENGINE_STAMPED',
];

test('walk 1: the deleted deciders, validators and trust markers cannot come back by name', () => {
  const found = [];
  for (const { rel, text } of SRC) {
    // Code only: a comment may name what was deleted and why.
    for (const name of DELETED) if (new RegExp(`\\b${name}\\b`).test(code(text))) found.push(`${rel}: ${name}`);
    // `keep(` was lineMerge's keeper; the sales and Serie engine names no function so (the EBICS keeper is unrelated).
    if (/^src\/core\/(sales|recurring)\//.test(rel) && /(?<![.\w])keep\(/.test(code(text))) found.push(`${rel}: keep(`);
  }
  assert.deepEqual(found, []);
  assert.equal(SRC.some((f) => f.rel === 'src/core/sales/lineMerge.ts'), false, 'lineMerge.ts is deleted');
});

// --- 2. the decider walk ------------------------------------------------------------------------------------

/** Where `unitFactor(` or its reader for many units, `unitReader(`, may be called, by name, with the reason. */
const UNIT_FACTOR_READERS = {
  'src/core/sales/itemUnits.ts': 'the unit table itself (in-use probes, the unit editor)',
  'src/core/sales/priceLists.ts': 'prices FOR a given triple (the resolver, rule 7 factorChanged, the price rows)',
  'src/core/sales/priceSteps.ts': 'at which quantities the price guard and segmentEffects ASK the resolver; decides and writes no line',
  'src/core/sales/priceExplain.ts': 'price_explain (D04.1): the factor between the units of two price steps, for the answer; decides and writes no line',
  'src/core/sales/priceRules.ts': 'price_rules_list (D04.6): whether a stored price row names a unit its item has; decides and writes no line',
  'src/core/sales/priceRuleTry.ts': 'price_explain with drafts (D04.4a): the factor between a draft\'s unit and the one asked, for the answer; decides and writes no line',
  'src/core/sales/lineWriter.ts': 'the backstop (assertLineStamp for an undecided line; restampLine takes the live factor only)',
  'src/core/agent/vorschlagPin.ts': 'item_unit_in_force (US-D00.70): a drafted price goes stale when the factor moves; compares, decides and writes no line',
  'src/core/stock/itemStock.ts': 'the unit a question is asked in («can I promise 3 boxes?», item_can_promise); a read, it writes no line',
  'src/core/sales/priceDay.ts': 'factorMove (US-D00.37 «gilt ab»): what a unit held on the day a line leaves and holds on the one it takes; the decider writes the line',
  'src/core/sales/itemUnitMoves.ts': 'item_unit_moves (US-D00.37): what the size of a unit is on two days, for an answer; a read, it writes no line',
  'src/core/sales/draftHint.ts': 'staleStamp (US-D00.37): whether a stored stamp is still the factor of the line\'s day; the hint is a read, a re-stamp is decided',
  [DECIDER]: 'itemFactsOf, the only write-time reader of live factors',
  'src/core/procurement/requisitionOrder.ts': 'uomFactorOf: the unit a purchase request names (2 Karton), stamped on the request line as uom_factor; no sales line',
};

test('walk 2a: no unit chooser outside the decider, and the live factor is read only where named', () => {
  const found = [];
  for (const { rel, text } of SRC) {
    const c = code(text);
    if (rel !== DECIDER) for (const m of c.matchAll(/(?<!function )\b(lineUnitFor|itemHasOtherUnits)\(/g)) found.push(`${rel}: ${m[1]}( in ${enclosing(c, m.index)}`);
    if (!(rel in UNIT_FACTOR_READERS)) for (const m of c.matchAll(/(?<!function )\b(unitFactor|unitReader)\(/g)) found.push(`${rel}: ${m[1]}( in ${enclosing(c, m.index)}`);
  }
  assert.deepEqual(found, []);
});

/** The sales and Serie write modules: no line's unit keys are assigned or deleted here outside the read views. */
const WRITE_MODULES = [
  'src/core/sales/document.ts',
  'src/core/sales/quotes.ts',
  'src/core/sales/salesOrders.ts',
  'src/core/sales/creditNote.ts',
  'src/core/sales/draftHint.ts',
  'src/core/sales/lineFill.ts',
  'src/core/sales/lineCopy.ts',
  'src/core/sales/lineWriter.ts',
  'src/core/sales/orderInvoiceLink.ts',
  'src/core/recurring/recurring.ts',
];
const UNIT_KEY_ALLOW = {
  'src/core/sales/lineCopy.ts:documentLineStamps': 'a read view: the stored columns as line keys',
  'src/core/sales/lineCopy.ts:soLineStamps': 'a read view: the stored order columns as line keys',
  'src/core/recurring/recurring.ts:normalizeTemplateLines': 'the whitelist copies the (decided, trimmed) unit into the stored shape',
};
const UNIT_KEY_WRITE = /\.(unit|unitNum|unitDen)\s*=(?!=)|\[\s*['"](unit|unitNum|unitDen)['"]\s*\]\s*=(?!=)|\bdelete\s+[\w.]+(\.(unit|unitNum|unitDen)\b|\[\s*['"](unit|unitNum|unitDen)['"]\s*\])|Object\.assign\([^)]*\b(unit|unitNum|unitDen)\s*:/g;

test('walk 2b: no sales or Serie write module assigns or deletes a line unit key outside its read views', () => {
  const found = [];
  for (const rel of WRITE_MODULES) {
    const c = code(readFileSync(join(ROOT, rel), 'utf8'));
    for (const m of c.matchAll(UNIT_KEY_WRITE)) {
      const fn = enclosing(c, m.index);
      if (`${rel}:${fn}` in UNIT_KEY_ALLOW) continue;
      found.push(`${rel}: ${m[0]} in ${fn}`);
    }
  }
  assert.deepEqual(found, []);
});

/** The JSON.stringify calls in recurring.ts outside `writeTemplateLines`, by the start of their argument: none is a template. */
const STRINGIFY_ALLOW = [
  [/^copied\.result\)/, 'an engine copy that cannot be refused, in the error it throws'],
  [/^indexation\.value\)/, 'the index clause'],
  [/^\{ \.\.\.clause,/, 'the index clause moved on by a year'],
  [/^\{ through:/, 'the resume skip marker'],
  [/^next\)/, 'the skip requests'],
  [/^note\)/, 'a run note'],
  [/^\{\s*$/, 'the run payload hash input'],
  [/^left\)/, 'the skip requests left; the one-off lines left on the walk\'s own copy of a row, never stored'],
  [/^listed\) : null;/, 'the one-off lines on the walk\'s own copy of a row, never stored'],
  [/^proposal\)/, 'the index proposal (the from/to price summary, no template line)'],
];

/**
 * D346 (A11 US-A11.33): the move of a replaced cost centre, word for word. It sets `costCenterId` where a line names the old
 * one, in the three places a Serie keeps lines, and nothing else; whoever changes it decides so here.
 */
const COST_CENTRE_MOVE = [
  "lines_json = (SELECT json_group_array(json(CASE WHEN json_extract(value, '$.costCenterId') = (SELECT old FROM p) THEN json_set(value, '$.costCenterId', (SELECT new FROM p)) ELSE value END)) FROM json_each(lines_json)),",
  "pending_change = CASE WHEN json_type(pending_change, '$.lines') = 'array' THEN json_set(pending_change, '$.lines', json((SELECT json_group_array(json(CASE WHEN json_extract(value, '$.costCenterId') = (SELECT old FROM p) THEN json_set(value, '$.costCenterId', (SELECT new FROM p)) ELSE value END)) FROM json_each(pending_change, '$.lines')))) ELSE pending_change END,",
  "next_only = CASE WHEN next_only IS NULL THEN NULL ELSE (SELECT json_group_array(json(CASE WHEN json_extract(value, '$.costCenterId') = (SELECT old FROM p) THEN json_set(value, '$.costCenterId', (SELECT new FROM p)) ELSE value END)) FROM json_each(next_only)) END",
].join(' ');
const movesCostCentreOnly = (set) => set.replace(/\s+/g, ' ').trim() === COST_CENTRE_MOVE;

test('walk 2c: the exception for a moved cost centre is that one statement', () => {
  assert.equal(movesCostCentreOnly(COST_CENTRE_MOVE), true);
  const other = (from, to) => COST_CENTRE_MOVE.replace(from, to);
  for (const set of [other("(SELECT new FROM p))", "(SELECT new FROM p), '$.unitPriceMinor', 1)"), other('ELSE value', "ELSE json_remove(value, '$.unit')"), `${COST_CENTRE_MOVE}, due_days = 0`, "lines_json = json_set(value, '$.costCenterId', 'x')"]) assert.equal(movesCostCentreOnly(set), false, set);
});

test('walk 2c: every Serie template write and serialisation is in writeTemplateLines; only the upgrade that gives lines an id writes past it', () => {
  const found = [];
  for (const { rel, text } of SRC) {
    for (const m of text.matchAll(/UPDATE\s+recurring_schedule\s+SET\s+([\s\S]*?)\bWHERE\b/g)) {
      if (!/\b(lines_json|pending_change|next_only)\b/.test(m[1])) continue;
      const fn = enclosing(text, m.index);
      if (rel === 'src/core/recurring/recurring.ts' && fn === 'writeTemplateLines') continue;
      if (rel === 'src/core/accounts/costCenters.ts' && movesCostCentreOnly(m[1])) continue; // D346: no price, no quantity, no unit
      // G04 item 18: a restore switches the issuing of an unproven Serie off and takes only `autoIssue` out of a waiting change; no line, price or quantity
      if (rel === 'src/core/data/restoredPowers.ts' && fn === 'landAgentPowers' && /^auto_issue = 0, pending_change = \?, updated_at = \?\s*$/.test(m[1])) continue;
      if (rel === 'src/core/store/migrations.ts' && fn === 'oneOffLineIds') continue; // US-A12.10: an id on the stored line, the line itself as it is
      found.push(`${rel}: UPDATE recurring_schedule SET ${m[1].trim().slice(0, 50)} in ${fn}`);
    }
  }
  const rec = readFileSync(join(ROOT, 'src/core/recurring/recurring.ts'), 'utf8');
  const c = code(rec);
  for (const m of c.matchAll(/JSON\.stringify\(/g)) {
    const fn = enclosing(c, m.index);
    if (fn === 'writeTemplateLines') continue;
    const arg = c.slice(m.index + m[0].length, m.index + m[0].length + 40).split('\n')[0];
    if (STRINGIFY_ALLOW.some(([re]) => re.test(arg))) continue;
    found.push(`recurring.ts: JSON.stringify(${arg} in ${fn}`);
  }
  // The create writes '[]' and then the lines through the one writer.
  assert.match(body('src/core/recurring/recurring.ts', 'createRecurringSchedule'), /writeTemplateLines\(ctx, id, \{ lines: templateLines \}\)/);
  assert.deepEqual(found, []);
});

/**
 * v4.5 (r8 critic F2): the unit keys (`unit`, `unitNum`, `unitDen`) a caller module writes into an object, by function
 * and value. Each is the caller's own payload passed on, a read view, a refusal's detail, a destructuring that drops
 * them, or a decided stamp; none chooses a unit for a stored line. THE refill's keys live in `lineDecision.ts`
 * (`decideRefill`), so a caller that builds `{ unit: src.unit }` or `{ unit: stock }` for a refill is red here.
 * `lineFill.ts` and `lineWriter.ts` are the filler and the writer of the decided stamp (walk 2b and guard 4 hold them).
 */
const UNIT_KEY_BUILT = {
  'recurring.ts:normalizeTemplateLines': ['unitNum: line.unitNum as number', 'unitDen: line.unitDen as number'], // the whitelist copies the decided triple into the stored shape
  'recurring.ts:stockLabelled': ['unit: (shorthand)'], // design v4.1 m1, D278: a units-off legacy fill line keeps the item's unit as its label, as develop stores it
  'recurring.ts:decidedTemplateLines': ["unit: typeof unit === '' && unit.length > 0 ? unit : null", 'unitNum: sentNum', 'unitDen: sentDen', 'unit: (shorthand)', 'unitNum: _num', 'unitDen: _den'], // the refusal's frozen detail; the caller's own unit, trimmed (must hold 4); units off, a fill in the stock unit at 1/1 loses its factor
  'recurring.ts:previewRecurringInvoice': ['unit: line.unit ?? null'], // a read view: the dry run's answer
  'recurring.ts:itemPricedLines': ['unit: _u', 'unitNum: _n', 'unitDen: _d', 'unit: _u'], // drops the template's keys for the fill's decided ones; an undecided (units-off legacy) fill keeps its label
  'document.ts:mapLine': ['unit: row.unit', 'unitNum: row.unit_num', 'unitDen: row.unit_den'], // a read view
  'document.ts:withoutStamps': ['unit: _u', 'unitNum: _n', 'unitDen: _d'], // drops the copied keys for the refill's decided ones
  'draftHint.ts:changesOf': [
    'unit: l.unit', 'unitNum: l.unit_num', 'unitDen: l.unit_den', // the stored triple, read
    'unit: stamp.unit', 'unitNum: restampTo.unitNum', 'unitDen: restampTo.unitDen', // E4/E5: the re-stamp offer at the live factor itemFactsOf answers, decided against the stored line
    'unitNum: live.num', 'unitDen: live.den', 'unit: stamp.unit', 'unitNum: live.num', 'unitDen: live.den',
  ],
  'draftHint.ts:applyUnderKey': ['unit: c.restamp?.unit', 'unitNum: c.restamp?.unitNum', 'unitDen: c.restamp?.unitDen'], // the decided re-stamp the person accepts
  'linePrice.ts:payloadOf': ['unit: row.unit', 'unitNum: row.unit_num', 'unitDen: row.unit_den'], // a read view: the stored line as a caller sends it back unchanged
  'linePrice.ts:repriceLines': ['unit: r.unit', 'unit: move.unit', 'unitNum: move.to.num', 'unitDen: move.to.den'], // «gilt ab»: the stored stamp, and the factor of the new day passed on to THE decider
  'lineUnits.ts:lineUnits': [
    'unit: (shorthand)', // the unit itemFactsOf is asked for, beside its day: an argument, no key
    'unit: (shorthand)', 'unitNum: factor.num', 'unitDen: factor.den', 'unit: (shorthand)', // the question to THE decider: the item's unit at the live factor itemFactsOf answers
    'unit: (shorthand)', 'unitNum: factor.num', 'unitDen: factor.den', // the answer, a read
    'unitNum: row.unit_num', 'unitDen: row.unit_den', // the stored stamp, a read
  ],
  // D04.3a: the stored stamps of an invoice line and its order line, read to hold one against the other, and the unit named in a refusal.
  'orderDiscount.ts:partRows': ['unitNum: r.unit_num', 'unitDen: r.unit_den', 'unitNum: r.so_unit_num', 'unitDen: r.so_unit_den'],
  'orderDiscount.ts:duePrice': ['unit: r.so_unit'],
  'orderDiscount.ts:refuseAboveOrder': ["unit: first.so_unit ?? (first.so_item_id === null ? null : stockUnitOf(ctx"],
  'salesOrders.ts:mapLine': ['unit: st.unit', 'unitNum: st.unitNum', 'unitDen: st.unitDen'], // a read view
  // A saved line set (A10 US-A10.33) keeps the decided stamp of a line and states it whole again when it is added; THE decider judges it both times.
  'lineSets.ts:rowView': ['unit: r.unit', 'unitNum: r.unit_num', 'unitDen: r.unit_den'], // a read view: the stored row of a set
  'lineSets.ts:unitColumns': ['unit: stamp.unit', 'unit: stamp.label ?? null'], // the columns of a set's row, from the stored stamp of its source line or from the decision
  'lineSets.ts:stated': ["unit: text('') || null"], // the caller's own unit, trimmed
  'lineSets.ts:statedLine': ['unit: v.unit', 'unitNum: r.unitNum', 'unitDen: r.unitDen', 'unit: v.unit'], // the caller's own keys passed on to THE decider; a refusal's detail
  'lineSets.ts:unitFields': ['unit: stamp.unit', 'unitNum: stamp.num', 'unitDen: stamp.den', 'unit: stock', 'unitNum: 1', 'unitDen: 1', 'unit: stamp.label'], // the saved stamp stated whole to THE decider: pieces stay pieces
  'lineSets.ts:judgeLine': ['unit: r.stock_unit', 'unit: saved.label', 'unit: r.unit'], // details of three refusals
  'linePrice.ts:withMove': ['unit: (shorthand)', 'unit: (shorthand)'], // the words of a refusal
  'salesOrders.ts:updateSalesOrderLocked': ['unit: l.unit', 'unitNum: l.unitNum', 'unitDen: l.unitDen', 'unit: move.unit', 'unitNum: move.to.num', 'unitDen: move.to.den'], // the caller's own keys, or the factor of the new day («gilt ab»), passed on to THE decider
  'salesAgreements.ts:null': ['unit: l.unit', 'unitNum: l.unit_num', 'unitDen: l.unit_den'], // lineView, a read view of the stored agreement line
  'salesAgreements.ts:linesOf': [
    'unit: (shorthand)', 'unitNum: was.unit_num', 'unitDen: was.unit_den', // the question to THE decider: the caller's unit, or the stored line's with the factor it was agreed with
    "unit: f.unit ?? (typeof unit === '' ? unit : null)", // the decided unit as stored; an undecided (units-off) line keeps its label
  ],
  'salesOrders.ts:orderLineMove': ['unit: (shorthand)'], // the stored stamp, asked of factorMove
  // price_explain (D04.1) only reads, it writes nothing: every key below is read from a stored row or from the resolver's answer.
  'priceExplain.ts:rowFacts': ['unit: row.unit'], // the price row as stored
  'priceExplain.ts:stepsOf': ['unit: facts?.unit ?? stockUnit'], // the price row's unit, for the words of its terms
  'priceExplain.ts:notUsedOf': ['unit: lineUnit'], // the resolver's own unit, to ask which rows did not count
  'priceExplain.ts:answer': ['unit: r.unitPrice.unit ?? null', 'unit: body.unit'], // the resolver's answer passed on, to the answer and to the drafts tried on it
  'priceExplain.ts:readLine': ['unit: text(doc.unit)', 'unitNum: num(doc.unit_num)', 'unitDen: num(doc.unit_den)', 'unit: text(so.stamp_unit)', 'unitNum: num(so.unit_num)', 'unitDen: num(so.unit_den)'], // a read view of the stored line
  'priceExplain.ts:explainResolved': ['unit: r.unitPrice.unit ?? null', 'unitNum: r.unitPrice.num', 'unitDen: r.unitPrice.den'], // the resolver's answer, as it is stored beside the line (D04.2)
  'priceExplain.ts:explainLine': ['unit: stamp.unit', 'unitNum: stamp.num', 'unitDen: stamp.den', 'unit: t.unit'], // the stored line's stamp, asked back at the resolver
};
const CALLER_EXEMPT = new Set([DECIDER, 'src/core/sales/lineFill.ts', 'src/core/sales/lineWriter.ts']);
/** Code without comments and without string contents (an SQL column list names `unit` too). */
const codeOnly = (text) => code(text).replace(/`(?:\\.|[^`\\])*`/g, "''").replace(/'(?:\\.|[^'\\\n])*'/g, "''").replace(/"(?:\\.|[^"\\\n])*"/g, "''");
/** The unit keys built in one module's code, as `fn | key: value` (`(shorthand)` for `{ unit }`); type annotations skipped. */
function unitKeysBuilt(text) {
  const c = codeOnly(text);
  const out = [];
  for (const m of c.matchAll(/(?<=[{,(]\s*)(unit|unitNum|unitDen)\s*(?::\s*([^,}\n;]{0,80})|(?=\s*[,}]))/g)) {
    const v = (m[2] ?? '(shorthand)').trim();
    if (/^(string|number|boolean|null)\b/.test(v) && !/\?/.test(v)) continue;
    out.push({ fn: enclosing(c, m.index), entry: `${m[1]}: ${v}` });
  }
  return out;
}

test('walk 2d (v4.5, r8 F2): no caller builds a line unit key from anything but a decision, its payload or a read', () => {
  const found = [];
  const seen = {};
  for (const { rel, text } of SRC) {
    if (CALLER_EXEMPT.has(rel) || !/lineDecision\.js['"]/.test(text)) continue;
    const short = rel.split('/').pop();
    for (const { fn, entry } of unitKeysBuilt(text)) {
      const at = `${short}:${fn}`;
      (seen[at] ??= []).push(entry);
    }
  }
  for (const [at, entries] of Object.entries(seen)) {
    const allowed = [...(UNIT_KEY_BUILT[at] ?? [])];
    for (const e of entries) {
      const i = allowed.indexOf(e);
      if (i < 0) found.push(`${at} builds ${e}`);
      else allowed.splice(i, 1);
    }
  }
  assert.deepEqual(found, [], 'a unit key built outside the decider: decide it in lineDecision.ts (decideRefill for a refill)');
});

// --- 3. the verb census ---------------------------------------------------------------------------------------

function linesSchemas(schema) {
  const out = [];
  const walk = (s, path) => {
    if (s === null || typeof s !== 'object') return;
    if (s.type === 'array' && s.items?.properties?.unit !== undefined) out.push(path);
    for (const [k, v] of Object.entries(s.properties ?? {})) walk(v, `${path}.${k}`);
  };
  walk(schema, '');
  return out;
}

/** verb -> [file, the function it runs, the chain of functions down to the one that calls decideLines]. */
const ROUTED = {
  create_document: ['src/core/sales/document.ts', 'createDocument', []],
  update_document: ['src/core/sales/document.ts', 'updateDocument', ['updateDocumentLocked']],
  quotes_create: ['src/core/sales/quotes.ts', 'createQuote', []],
  quotes_update: ['src/core/sales/quotes.ts', 'updateQuote', []],
  sales_order_create: ['src/core/sales/salesOrders.ts', 'createSalesOrder', []],
  sales_order_update: ['src/core/sales/salesOrders.ts', 'updateSalesOrder', ['updateSalesOrderLocked']],
  create_recurring_schedule: ['src/core/recurring/recurring.ts', 'createRecurringSchedule', ['decidedTemplateLines']],
  update_recurring_schedule: ['src/core/recurring/recurring.ts', 'updateRecurringSchedule', ['checkedLines', 'decidedTemplateLines']],
  line_set_save: ['src/core/sales/lineSets.ts', 'saveLineSet', ['takeRows', 'stated', 'statedLine']],
  sales_agreement_save: ['src/core/sales/salesAgreements.ts', 'saveSalesAgreement', ['linesOf']],
};
/** Every function that calls `decideLines(`, and every engine copy (`copiedLine(`, `decideCopied(`), with its path. */
const DECIDE_SITES = new Set([
  'document.ts:createDocument',
  'document.ts:updateDocumentLocked', // inside updateDocument's transaction (v4.5 m1)
  'quotes.ts:createQuote',
  'quotes.ts:updateQuote',
  'salesOrders.ts:createSalesOrder',
  'salesOrders.ts:updateSalesOrderLocked', // inside updateSalesOrder's transaction (v4.5 m1)
  'recurring.ts:decidedTemplateLines',
  'salesAgreements.ts:linesOf', // D03 US-D03.43: the lines of an agreement, decided as order lines of today
  'draftHint.ts:changesOf', // E4, E5
  'linePrice.ts:repriceLines', // A10 US-A10.29: the stamp a price is asked again for; the caller's decider then sees its decision
  'lineSets.ts:statedLine', // A10 US-A10.33: the unit a stated row of a set is kept in
  'lineSets.ts:judgeLine', // A10 US-A10.33: a saved line on its way into a draft, before the draft's own writer decides it again
  'lineUnits.ts:lineUnits', // A10 US-A10.30: a read, what a line in each unit of its item would be decided as
]);
/** v4.5 (r8 F2): every call of THE refill (`decideRefill`), the only builder of a refill's unit keys. */
const REFILL_SITES = new Set([
  'document.ts:planDuplicate', // E3a
  'salesOrders.ts:duplicateSalesOrder', // E3b
  'recurring.ts:itemPricedLines', // E3c
]);
const COPY_SITES = new Set([
  'document.ts:copyLineDecided', // E1: convert, revise, duplicate as copied, the credit
  'documentHistory.ts:restoredLine', // A10 US-A10.27: a stored state of the draft written back, stamps and prices as stored
  'salesOrders.ts:salesOrderInvoiceLocked', // E6
  'salesAgreements.ts:callOffSalesAgreement', // D03 US-D03.43: the agreed line becomes an order line and keeps its size
  'salesOrders.ts:duplicateSalesOrder', // E3b, v4.6: a refill kept as stored (units off, a whole stamp)
  'recurring.ts:createRecurringSchedule', // E1: the Serie from an invoice
  'recurring.ts:copiedTemplateLines', // E7
  'recurring.ts:engineStampedLine', // E2
]);

test('walk 3: every write verb with unit lines reaches decideLines, and every decide and copy call site is listed', () => {
  // `items_upsert` writes the items themselves: its `unit` is the item's own, there is no document line to decide.
  const verbs = ACTIONS.filter((a) => a.kind === 'write' && a.name !== 'items_upsert' && linesSchemas(a.inputSchema).length > 0).map((a) => a.name);
  for (const name of verbs) assert.ok(name in ROUTED, `${name} takes lines with a unit: route it through decideLines and list it`);
  for (const [verb, [file, fn, chain]] of Object.entries(ROUTED)) {
    assert.ok(ACTIONS.some((a) => a.name === verb), `${verb} is a verb`);
    let at = fn;
    for (const next of chain) {
      assert.match(body(file, at), new RegExp(`\\b${next}\\(`), `${verb}: ${at} calls ${next}`);
      at = next;
    }
    assert.match(body(file, at), /\bdecideLines\(/, `${verb}: ${at} calls decideLines`);
  }
  const decide = new Set();
  const copy = new Set();
  const refill = new Set();
  const noCurrency = [];
  for (const { rel, text } of SRC) {
    // The decider's names reach a module only through an import of lineDecision.ts (camtReconcile.ts has a
    // `decideLines` of its own, the bank's).
    if (rel === DECIDER || !/lineDecision\.js['"]/.test(text)) continue;
    const c = code(text);
    const short = rel.split('/').pop();
    for (const m of c.matchAll(/\bdecideLines\(/g)) {
      decide.add(`${short}:${enclosing(c, m.index)}`);
      // v4.5 (r8 F1): a call that is not a create names whether the currency changes (v4.1 m5), at the call itself.
      const args = callArgs(c, m.index + m[0].length);
      if (!/context: 'create'/.test(args) && !/\bcurrencyChanges\b/.test(args)) noCurrency.push(`${short}:${enclosing(c, m.index)}`);
    }
    for (const m of c.matchAll(/\bdecideRefill\(/g)) refill.add(`${short}:${enclosing(c, m.index)}`);
    for (const m of c.matchAll(/\b(copiedLine|decideCopied)\(/g)) copy.add(`${short}:${enclosing(c, m.index)}`);
  }
  assert.deepEqual([...decide].sort(), [...DECIDE_SITES].sort(), 'the decideLines call sites');
  assert.deepEqual([...copy].sort(), [...COPY_SITES].sort(), 'the engine copy call sites');
  assert.deepEqual([...refill].sort(), [...REFILL_SITES].sort(), 'the refill call sites');
  assert.deepEqual(noCurrency, [], 'every decideLines call on an update path passes currencyChanges');
});

/** The text of one call's arguments, from just after its `(` to the matching `)`. */
function callArgs(c, from) {
  let depth = 1;
  let i = from;
  while (i < c.length && depth > 0) {
    if (c[i] === '(') depth += 1;
    else if (c[i] === ')') depth -= 1;
    i += 1;
  }
  return c.slice(from, i - 1);
}

// --- 4. runtime, guard 4 ----------------------------------------------------------------------------------------

function world({ units = true } = {}) {
  const w = book({ name: 'Kellerei Probe AG' });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}`) });
  if (units) set('items.units', 'on');
  const itemId = w.must('create_item', { name: 'Mineral 1 l', defaultUnitPriceMinor: 101, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'i' }).item.id;
  if (units) w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
  const doc = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ description: 'Frei', quantityMilli: 1000, unitPriceMinor: 307, taxCode: 'UST81' }], idempotencyKey: 'doc' });
  const documentId = doc.document?.id ?? doc.documentId;
  let n = 0;
  const row = (extra) => ({
    id: `dl_probe_${++n}`,
    documentId,
    position: 90 + n,
    itemId,
    description: 'Probe',
    quantityMilli: 2000,
    unitPriceMinor: 1212,
    lineTotalMinor: 2424,
    taxCode: 'UST81',
    supplyDate: null,
    creditedLinePosition: null,
    optional: false,
    sourceLinePosition: null,
    supplyPeriodEnd: null,
    filledFromItemAt: null,
    filledPriceMinor: null,
    filledTaxCode: null,
    filledAccountId: null,
    ...extra,
  });
  return { ...w, set, itemId, documentId, row };
}
const BOX = Object.freeze({ kind: 'unit', unit: 'box', num: 12, den: 1 });
const src = (w, stamp, priceMinor = 1212, quantityMilli = 2000) => ({ id: 'src', itemId: w.itemId, stamp, priceMinor, quantityMilli });
const boxKeys = { unit: 'box', unitNum: 12, unitDen: 1 };
const refused = (fn) => assert.throws(fn, (e) => e instanceof UnitStampMissing);

test('guard 4 at insertDocumentLine: the whole decision, compared by value (units on)', () => {
  const w = world();
  const kept = decideCopied(w.ctx, src(w, BOX));
  refused(() => insertDocumentLine(w.ctx, w.row({ ...boxKeys }))); // no decision
  refused(() => insertDocumentLine(w.ctx, w.row({ unit: 'box', unitNum: 10, unitDen: 1, [DECIDED_KEY]: kept }))); // other unit keys
  refused(() => insertDocumentLine(w.ctx, w.row({ ...boxKeys, unitPriceMinor: 1111, [DECIDED_KEY]: kept }))); // other price
  refused(() => insertDocumentLine(w.ctx, w.row({ ...boxKeys, quantityMilli: 3000, lineTotalMinor: 3636, [DECIDED_KEY]: kept }))); // other quantity
  const labelled = decideCopied(w.ctx, src(w, Object.freeze({ kind: 'stock', label: 'Kiste' })));
  refused(() => insertDocumentLine(w.ctx, w.row({ [DECIDED_KEY]: labelled }))); // the label dropped
  // A resolved price needs PRICED_IN equal to the decided stamp.
  const fill = decideLines(w.ctx, [], [{ itemId: w.itemId, unit: 'box', quantityMilli: 2000, fillFromItem: true }], { idKey: 'id', context: 'create' });
  const resolved = decisionOf(fill.lines[0]);
  assert.equal(resolved.price.source, 'resolved');
  refused(() => insertDocumentLine(w.ctx, w.row({ ...boxKeys, [DECIDED_KEY]: resolved })));
  refused(() => insertDocumentLine(w.ctx, w.row({ ...boxKeys, [DECIDED_KEY]: resolved, [PRICED_IN]: { unit: 'piece', num: 1, den: 1 } })));
  // The decided line passes, written exactly as decided.
  insertDocumentLine(w.ctx, w.row({ id: 'dl_ok', ...boxKeys, [DECIDED_KEY]: kept }));
  insertDocumentLine(w.ctx, w.row({ id: 'dl_ok2', ...boxKeys, [DECIDED_KEY]: resolved, [PRICED_IN]: { unit: 'box', num: 12, den: 1 } }));
  insertDocumentLine(w.ctx, w.row({ id: 'dl_ok3', unit: 'Kiste', [DECIDED_KEY]: labelled }));
  const rows = w.store.db.prepare("SELECT id, unit, unit_num AS n FROM document_line WHERE workspace_id = ? AND id IN ('dl_ok','dl_ok2','dl_ok3') ORDER BY id").all(w.workspaceId).map((r) => ({ ...r }));
  assert.deepEqual(rows, [
    { id: 'dl_ok', unit: 'box', n: 12 },
    { id: 'dl_ok2', unit: 'box', n: 12 },
    { id: 'dl_ok3', unit: 'Kiste', n: null },
  ]);
});

test('guard 4 at insertSoLine, updateLinePrice, restampLine and writeTemplateLines (units on)', () => {
  const w = world();
  const so = w.must('sales_order_create', { contactId: w.contactId, lines: [{ description: 'Frei', quantityMilli: 1000, unitPriceMinor: 307, taxCode: 'UST81' }], idempotencyKey: 'so' });
  const salesOrderId = so.salesOrder?.id ?? so.salesOrderId;
  const soRow = (extra) => ({ id: `sl_${Math.random().toString(36).slice(2, 8)}`, salesOrderId, itemId: w.itemId, description: 'Probe', qty: 2000, unitPriceRappen: 1212, fxRate: null, taxCode: 'UST81', sort: 9, supplyDate: null, sourceLinePosition: null, supplyPeriodEnd: null, createdAt: '2026-07-16T08:00:00.000Z', ancillary: false, ...extra });
  const kept = decideCopied(w.ctx, src(w, BOX));
  refused(() => insertSoLine(w.ctx, soRow({ ...boxKeys })));
  refused(() => insertSoLine(w.ctx, soRow({ ...boxKeys, unitPriceRappen: 1111, [DECIDED_KEY]: kept })));
  insertSoLine(w.ctx, soRow({ ...boxKeys, [DECIDED_KEY]: kept }));
  // The refill and the re-stamp write only a decided line.
  insertDocumentLine(w.ctx, w.row({ id: 'dl_refill', ...boxKeys, [DECIDED_KEY]: kept }));
  refused(() => updateLinePrice(w.ctx, 'dl_refill', { kind: 'legacy' }, unitPriceFor(1300, 'box', 12, 1), 'CHF'));
  refused(() => restampLine(w.ctx, 'dl_refill', { kind: 'decided', stamp: STOCK, keepId: null, quantityMilli: null, price: { source: 'resolved' } }, unitPriceFor(1300, 'box', 12, 1), '2026-07-16', 'CHF'));
  const stored = storedDocumentLine(w.ctx, 'dl_refill');
  const refill = decisionOf(decideLines(w.ctx, [stored], [{ id: 'dl_refill', itemId: w.itemId, fillFromItem: true }], { idKey: 'id', context: 'update' }).lines[0]);
  assert.equal(updateLinePrice(w.ctx, 'dl_refill', refill, unitPriceFor(1300, 'box', 12, 1), 'CHF'), 0, 'the line no longer holds a filled price: nothing written, nothing refused');
  // The template writer: an undecided item line is refused, a decided one written.
  const s = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ description: 'Frei', quantityMilli: 1000, unitPriceMinor: 307, taxCode: 'UST81' }], interval: 'monthly', anchorDate: '2026-07-16', dueDays: 30, idempotencyKey: 's' });
  refused(() => writeTemplateLines(w.ctx, s.schedule.id, { lines: [{ itemId: w.itemId, quantityMilli: 2000, unitPriceMinor: 1212, ...boxKeys }] }));
  refused(() => writeTemplateLines(w.ctx, s.schedule.id, { nextOnly: [{ itemId: w.itemId, quantityMilli: 2000, unitPriceMinor: 1111, ...boxKeys, [DECIDED_KEY]: kept }] }));
  writeTemplateLines(w.ctx, s.schedule.id, { lines: [{ itemId: w.itemId, quantityMilli: 2000, unitPriceMinor: 1212, ...boxKeys, [DECIDED_KEY]: kept }] });
  const json = JSON.parse(w.store.db.prepare('SELECT lines_json FROM recurring_schedule WHERE workspace_id = ? AND id = ?').get(w.workspaceId, s.schedule.id).lines_json);
  assert.deepEqual(json, [{ itemId: w.itemId, quantityMilli: 2000, unitPriceMinor: 1212, unit: 'box', unitNum: 12, unitDen: 1 }]);
});

test('M18: with units off a whole stamp is written only as a kept decision', () => {
  const w = world({ units: false });
  refused(() => insertDocumentLine(w.ctx, w.row({ ...boxKeys })));
  refused(() => insertSoLine(w.ctx, { id: 'sl_x', salesOrderId: 'so_none', itemId: w.itemId, description: null, qty: 2000, unitPriceRappen: 1212, fxRate: null, taxCode: null, sort: 1, supplyDate: null, sourceLinePosition: null, supplyPeriodEnd: null, createdAt: '2026-07-16T08:00:00.000Z', ancillary: false, ...boxKeys }));
  // An undecided label is today's line (D278): written with no stamp.
  insertDocumentLine(w.ctx, w.row({ id: 'dl_label', unit: 'Kiste' }));
  // A kept whole stamp (B1, B6, E1) is written whole.
  insertDocumentLine(w.ctx, w.row({ id: 'dl_kept', ...boxKeys, [DECIDED_KEY]: decideCopied(w.ctx, src(w, BOX)) }));
  const rows = w.store.db.prepare("SELECT id, unit, unit_num AS n FROM document_line WHERE workspace_id = ? AND id IN ('dl_label','dl_kept') ORDER BY id").all(w.workspaceId).map((r) => ({ ...r }));
  assert.deepEqual(rows, [
    { id: 'dl_kept', unit: 'box', n: 12 },
    { id: 'dl_label', unit: null, n: null },
  ]);
});

// --- 5. the stamp is the decision, never line.unit ------------------------------------------------------------------

/** A second item that learns the unit `box` only AFTER a line labelled «box» was written (A10, then L1). */
function labelWorld() {
  const w = world();
  const saft = w.must('create_item', { name: 'Saft 1 l', defaultUnitPriceMinor: 303, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'saft' }).item.id;
  return { ...w, saft };
}

test('must hold 2: a label named like a known unit, with fill, prices as the stock unit and is written with its label', () => {
  const w = labelWorld();
  const doc = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.saft, quantityMilli: 2000, unit: 'box', unitPriceMinor: 3131, taxCode: 'UST81' }], idempotencyKey: 'l-doc' });
  const id = doc.document?.id ?? doc.documentId;
  const lineRow = () => ({ ...w.store.db.prepare('SELECT id, unit, unit_num AS n, unit_price_minor AS p FROM document_line WHERE workspace_id = ? AND document_id = ?').get(w.workspaceId, id) });
  assert.deepEqual({ unit: lineRow().unit, n: lineRow().n, p: lineRow().p }, { unit: 'box', n: null, p: 3131 }, 'A10: the stock unit with its label');
  w.must('item_unit_set', { itemId: w.saft, unit: 'box', num: 12, den: 1, idempotencyKey: 'saft-box' });
  // B3 on the stored label: the fill prices the stock unit (303 a piece), never a box of 12 (3636).
  const r = w.run('update_document', { documentId: id, patch: { lines: [{ id: lineRow().id, itemId: w.saft, quantityMilli: 2000, fillFromItem: true }] }, idempotencyKey: 'l-up' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual({ unit: lineRow().unit, n: lineRow().n, p: lineRow().p }, { unit: 'box', n: null, p: 303 });
  // The filler itself reads the decision, not `line.unit`.
  const stored = storedDocumentLine(w.ctx, lineRow().id);
  const decided = decideLines(w.ctx, [stored], [{ id: stored.id, itemId: w.saft, fillFromItem: true }], { idKey: 'id', context: 'update' }).lines[0];
  assert.equal(decided.unit, 'box');
  const filled = fillLineFromItem(w.ctx, decided, 1, { verb: 'document', legacyContactId: w.contactId, contactId: w.contactId, currency: 'CHF', supplyDate: null, documentDate: '2026-07-16' });
  assert.equal(filled.ok, true, JSON.stringify(filled));
  assert.equal(filled.line.unitPriceMinor, 303);
  assert.deepEqual(filled.line[PRICED_IN], { unit: 'piece', num: 1, den: 1 });
  // M19 at the writer: the decided label line is written with its label and no factor, though `box` is a unit now.
  insertDocumentLine(w.ctx, w.row({ id: 'dl_l1', itemId: w.saft, unit: 'box', unitPriceMinor: 303, lineTotalMinor: 606, [DECIDED_KEY]: decisionOf(decided), [PRICED_IN]: { unit: 'piece', num: 1, den: 1 } }));
  const l1 = w.store.db.prepare("SELECT unit, unit_num AS n FROM document_line WHERE workspace_id = ? AND id = 'dl_l1'").get(w.workspaceId);
  assert.deepEqual({ ...l1 }, { unit: 'box', n: null });
});

test('M20, the read half: an L1 line reads as unitLabel with units on, never for the stock unit, and not with units off', () => {
  const w = labelWorld();
  const doc = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.saft, quantityMilli: 2000, unit: 'Harass', unitPriceMinor: 3131, taxCode: 'UST81' }], idempotencyKey: 'r-doc' });
  const id = doc.document?.id ?? doc.documentId;
  const docLine = () => (w.must('get_document', { documentId: id }).lines ?? w.must('get_document', { documentId: id }).document?.lines)[0];
  assert.equal(docLine().unitLabel, 'Harass');
  assert.equal(docLine().unit, undefined, 'no triple on a label line');
  const q = w.must('quotes_create', { contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.saft, quantityMilli: 2000, unit: 'Harass', unitPriceMinor: 3131, taxCode: 'UST81' }], idempotencyKey: 'r-q' });
  const qId = q.quote?.id ?? q.document?.id ?? q.quoteId;
  const qLines = w.must('quotes_get', { quoteId: qId });
  assert.equal((qLines.lines ?? qLines.quote?.lines ?? qLines.document?.lines)[0].unitLabel, 'Harass');
  const so = w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId: w.saft, quantityMilli: 2000, unit: 'Harass', unitPriceMinor: 3131, taxCode: 'UST81' }, { itemId: w.saft, quantityMilli: 1000, unit: 'piece', unitNum: 1, unitDen: 1, unitPriceMinor: 303, taxCode: 'UST81' }], idempotencyKey: 'r-so' });
  const soId = so.salesOrder?.id ?? so.salesOrderId;
  const soLines = () => w.must('sales_order_get', { salesOrderId: soId }).lines ?? w.must('sales_order_get', { salesOrderId: soId }).salesOrder?.lines;
  assert.equal(soLines()[0].unitLabel, 'Harass');
  // The stock unit's own name (the G0 print stamp of an order line) is never a label.
  w.store.db.prepare("UPDATE so_line SET stamp_unit = 'piece' WHERE workspace_id = ? AND sales_order_id = ? AND sort = 2").run(w.workspaceId, soId);
  assert.equal(soLines()[1].unitLabel, undefined);
  // Units off: no key at all (D278).
  w.set('items.units', 'off');
  assert.equal(docLine().unitLabel, undefined);
  assert.equal(soLines()[0].unitLabel, undefined);
});

// --- 6. the mutant rows -------------------------------------------------------------------------------------------

test('M14: the order draft keeps the decided price of a kept line (guard 4 refuses a price dropped after the decision)', () => {
  const w = world();
  const so = w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId: w.itemId, quantityMilli: 2000, unit: 'box', unitNum: 12, unitDen: 1, unitPriceMinor: 1213, taxCode: 'UST81' }], idempotencyKey: 'm14' });
  const soId = so.salesOrder?.id ?? so.salesOrderId;
  const lineId = w.store.db.prepare('SELECT id FROM so_line WHERE workspace_id = ? AND sales_order_id = ?').get(w.workspaceId, soId).id;
  w.must('item_unit_set', { itemId: w.itemId, unit: 'box', num: 10, den: 1, reason: 'neue Kiste', idempotencyKey: 'm14-f' });
  const r = w.run('sales_order_update', { salesOrderId: soId, lines: [{ soLineId: lineId, itemId: w.itemId, quantityMilli: 3000 }], idempotencyKey: 'm14-u' });
  assert.equal(r.ok, true, JSON.stringify(r));
  const row = w.store.db.prepare('SELECT stamp_unit AS unit, unit_num AS n, unit_price_rappen AS p, qty FROM so_line WHERE workspace_id = ? AND sales_order_id = ?').get(w.workspaceId, soId);
  assert.deepEqual({ ...row }, { unit: 'box', n: 12, p: 1213, qty: 3000 });
});

test('M15: a credit by amount is A1 (the stock unit, the share as a sent price), never a copy of the invoice line', () => {
  const w = world();
  const inv = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, quantityMilli: 2000, unit: 'box', unitNum: 12, unitDen: 1, unitPriceMinor: 1213, taxCode: 'UST81' }], idempotencyKey: 'm15' });
  const invId = inv.document?.id ?? inv.documentId;
  w.must('issue_invoice', { invoiceId: invId, idempotencyKey: 'm15-i' });
  const cn = w.must('create_credit_note', { fromInvoiceId: invId, mode: 'partial', amountMinor: 1037, reason: 'Rabatt', idempotencyKey: 'm15-c' });
  const cnId = cn.document?.id ?? cn.creditNote?.id ?? cn.documentId;
  const row = w.store.db.prepare('SELECT unit, unit_num AS n, quantity_milli AS q, unit_price_minor AS p FROM document_line WHERE workspace_id = ? AND document_id = ?').get(w.workspaceId, cnId);
  assert.deepEqual({ ...row }, { unit: null, n: null, q: 1000, p: 1037 });
});

test('M16: a charge with an item split over two VAT codes is restated on its stamp, so the parts add up to the charge; the each_invoice parts bill as with units off (N2)', () => {
  /** One book's charge parts: one invoice of all of it, then under each_invoice a partial invoice and the remainder. */
  const scenario = (units) => {
    const w = world({ units });
    const ship = w.must('create_item', { name: 'Versand', defaultUnitPriceMinor: 1013, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'ship' }).item.id;
    const hour = w.must('create_item', { name: 'Beratung', defaultUnitPriceMinor: 501, defaultTaxCode: 'UST26', unit: 'hour', idempotencyKey: 'hour' }).item.id;
    // Equal weights (5.01 at each code), so the charge's 10.13 splits 5.07 + 5.06 on 0.5 + 0.5: one part needs its
    // own price (10.12), restated on the copy's stamp (E6). A part that kept the order line's price bills 5.07 twice.
    const order = (key) => {
      const so = w.must('sales_order_create', {
        contactId: w.contactId,
        lines: [
          { itemId: w.itemId, quantityMilli: 3000, unitPriceMinor: 167, taxCode: 'UST81' },
          { itemId: hour, quantityMilli: 1000, unitPriceMinor: 501, taxCode: 'UST26' },
          { itemId: ship, description: 'Versand und Verpackung', quantityMilli: 1000, unitPriceMinor: 1013, ancillary: true },
        ],
        idempotencyKey: key,
      });
      const id = so.salesOrder?.id ?? so.salesOrderId;
      w.must('sales_order_confirm', { salesOrderId: id, idempotencyKey: `${key}-c` });
      return id;
    };
    const charged = (r) =>
      (r.invoiceIds ?? [r.invoiceId]).flatMap((docId) =>
        w.store.db.prepare('SELECT tax_code AS code, unit_price_minor AS p, quantity_milli AS q, line_total_minor AS t FROM document_line WHERE workspace_id = ? AND document_id = ? AND item_id = ? ORDER BY position').all(w.workspaceId, docId, ship).map((x) => ({ ...x })),
      );
    const whole = charged(w.must('sales_order_invoice', { salesOrderId: order('m16a'), idempotencyKey: 'm16a-i' }));
    w.set('sales_orders.shipping_billed_on', 'each_invoice');
    const b = order('m16b');
    const soLine = w.store.db.prepare('SELECT id FROM so_line WHERE workspace_id = ? AND sales_order_id = ? AND sort = 1').get(w.workspaceId, b).id;
    const partial = charged(w.must('sales_order_invoice', { salesOrderId: b, lines: [{ soLineId: soLine, quantityMilli: 1000 }], idempotencyKey: 'm16b-1' }));
    const remainder = charged(w.must('sales_order_invoice', { salesOrderId: b, idempotencyKey: 'm16b-2' }));
    return { whole, partial, remainder };
  };
  const on = scenario(true);
  assert.equal(on.whole.length, 2, JSON.stringify(on.whole));
  assert.equal(on.whole.reduce((n, r) => n + r.t, 0), 1013, `the parts ${JSON.stringify(on.whole)} add up to the charge`);
  assert.ok(on.whole.some((r) => r.p !== 1013), 'one part carries its own restated price');
  // The partial and the remainder (N2) bill exactly what the stock-unit book bills (units off is origin/develop, D278).
  assert.deepEqual(on, scenario(false));
});

test('M17: an unknown unit name is kept as a label on a create and on the Serie run (A10, E2), never refused', () => {
  const w = world();
  const d = w.run('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, quantityMilli: 2000, unit: 'Monat', unitPriceMinor: 1213, taxCode: 'UST81' }], idempotencyKey: 'm17' });
  assert.equal(d.ok, true, JSON.stringify(d));
  const today = String(w.ctx.clock.now()).slice(0, 10);
  const s = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId: w.itemId, description: 'Wartung', quantityMilli: 1000, unit: 'Monat', unitPriceMinor: 1213, taxCode: 'UST81' }], interval: 'monthly', anchorDate: today, dueDays: 30, idempotencyKey: 'm17-s' });
  w.run('run_due_recurring', {});
  const row = w.store.db
    .prepare('SELECT l.outcome, dl.unit, dl.unit_num AS n, dl.unit_price_minor AS p FROM recurring_run_log l JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.document_id = l.document_id WHERE l.workspace_id = ? AND l.schedule_id = ?')
    .get(w.workspaceId, s.schedule.id);
  assert.deepEqual({ ...row }, { outcome: 'drafted', unit: 'Monat', n: null, p: 1213 });
});

test('rule 7 at the resolver (v4.4, F3): a stale box line refilled is refused for a box-price row, else priced by its own factor', () => {
  for (const boxRow of [true, false]) {
    const w = world();
    if (boxRow) {
      const pl = w.must('price_lists_upsert', { name: 'Kundenliste', contactId: w.contactId, idempotencyKey: 'pl' }).priceList.id;
      w.must('price_lists_set_price', { priceListId: pl, itemId: w.itemId, priceMinor: 1103, validFrom: '2026-01-01', unit: 'box', idempotencyKey: 'row-box' });
    }
    const d = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, quantityMilli: 2000, unit: 'box', fillFromItem: true }], idempotencyKey: 'r7' });
    const id = d.document?.id ?? d.documentId;
    const row = () => ({ ...w.store.db.prepare('SELECT id, unit, unit_num AS n, unit_price_minor AS p FROM document_line WHERE workspace_id = ? AND document_id = ?').get(w.workspaceId, id) });
    const before = row();
    assert.deepEqual({ unit: before.unit, n: before.n, p: before.p }, { unit: 'box', n: 12, p: boxRow ? 1103 : 1212 });
    w.must('item_unit_set', { itemId: w.itemId, unit: 'box', num: 10, den: 1, reason: 'neue Kiste', idempotencyKey: 'r7-f' });
    // B3: a fill on the kept line, no unit: resolved on ITS stamp (box 12/1), never moved to the live box 10/1.
    const r = w.run('update_document', { documentId: id, patch: { lines: [{ id: before.id, itemId: w.itemId, quantityMilli: 2000, fillFromItem: true }] }, idempotencyKey: 'r7-u' });
    if (boxRow) {
      assert.equal(r.error, 'unit_factor_changed', JSON.stringify(r));
      assert.deepEqual(row(), before, 'nothing written');
    } else {
      assert.equal(r.ok, true, JSON.stringify(r));
      const after = row();
      assert.deepEqual({ unit: after.unit, n: after.n, p: after.p }, { unit: 'box', n: 12, p: 1212 }, 'the stock price times the line\'s own factor');
    }
  }
});

test('the Serie caller keeps its unit trim (recurring.ts) and refuses a factor on an item-less line, on and off', () => {
  for (const units of [true, false]) {
    const w = world({ units });
    const base = { contactId: w.contactId, interval: 'monthly', anchorDate: '2026-08-01', dueDays: 30 };
    const free = w.run('create_recurring_schedule', { ...base, lines: [{ description: 'Pauschale', quantityMilli: 1000, unit: 'Monat', unitNum: 12, unitDen: 1, unitPriceMinor: 4507, taxCode: 'UST81' }], idempotencyKey: w.key('free') });
    assert.equal(free.error, 'unit_factor_invalid', JSON.stringify(free));
    assert.equal(free.field, 'lines[1].unitNum');
    assert.equal(free.itemId, null);
    const trimmed = w.must('create_recurring_schedule', { ...base, lines: [{ itemId: w.itemId, description: 'Mineral', quantityMilli: 2000, unit: '  Kiste ', unitPriceMinor: 1213, taxCode: 'UST81' }], idempotencyKey: w.key('trim') });
    const [line] = JSON.parse(w.store.db.prepare('SELECT lines_json FROM recurring_schedule WHERE workspace_id = ? AND id = ?').get(w.workspaceId, trimmed.schedule.id).lines_json);
    assert.equal(line.unit, 'Kiste');
    assert.equal(line.unitNum, undefined);
  }
});

test('E1, the Serie duplicate: the stored lines are copied as decided, a box stays a box and a label a label, without the source ids', () => {
  const w = world();
  const s = w.must('create_recurring_schedule', {
    contactId: w.contactId,
    lines: [
      { itemId: w.itemId, description: 'Mineral', quantityMilli: 2000, unit: 'box', unitNum: 12, unitDen: 1, unitPriceMinor: 1213, taxCode: 'UST81' },
      { itemId: w.itemId, description: 'Wartung', quantityMilli: 1000, unit: 'Monat', unitPriceMinor: 4507, taxCode: 'UST81' },
    ],
    interval: 'monthly',
    anchorDate: '2026-08-01',
    dueDays: 30,
    idempotencyKey: 'e1-s',
  });
  const linesOf = (id) => JSON.parse(w.store.db.prepare('SELECT lines_json FROM recurring_schedule WHERE workspace_id = ? AND id = ?').get(w.workspaceId, id).lines_json);
  const before = linesOf(s.schedule.id);
  const d = w.run('duplicate_recurring_schedule', { scheduleId: s.schedule.id, idempotencyKey: 'e1-d' });
  assert.equal(d.ok, true, JSON.stringify(d));
  const after = linesOf(d.schedule.id);
  const shape = (l) => ({ unit: l.unit, unitNum: l.unitNum ?? null, unitDen: l.unitDen ?? null, price: l.unitPriceMinor, qty: l.quantityMilli });
  assert.deepEqual(after.map(shape), before.map(shape));
  assert.deepEqual(after.map(shape), [
    { unit: 'box', unitNum: 12, unitDen: 1, price: 1213, qty: 2000 },
    { unit: 'Monat', unitNum: null, unitDen: null, price: 4507, qty: 1000 },
  ]);
  for (const l of after) assert.ok(!before.some((b) => b.id !== undefined && b.id === l.id), 'no source line id is reused');
});

test('E1, the Serie from an invoice: every copied line gets its own fresh id, and a save naming them is no refusal', () => {
  const w = world();
  const inv = w.must('create_document', {
    type: 'invoice',
    contactId: w.contactId,
    currency: 'CHF',
    lines: [
      { itemId: w.itemId, quantityMilli: 2000, unit: 'box', unitNum: 12, unitDen: 1, unitPriceMinor: 1213, taxCode: 'UST81' },
      { itemId: w.itemId, quantityMilli: 3000, unitPriceMinor: 107, taxCode: 'UST81' },
    ],
    idempotencyKey: 'fi-doc',
  });
  const s = w.must('create_recurring_schedule', { templateDocumentId: inv.document.id, interval: 'monthly', anchorDate: '2026-08-01', dueDays: 30, idempotencyKey: 'fi-s' });
  const lines = JSON.parse(w.store.db.prepare('SELECT lines_json FROM recurring_schedule WHERE workspace_id = ? AND id = ?').get(w.workspaceId, s.schedule.id).lines_json);
  assert.equal(lines.length, 2);
  assert.equal(new Set(lines.map((l) => l.id)).size, 2, `distinct ids: ${JSON.stringify(lines.map((l) => l.id))}`);
  assert.ok(lines.every((l) => /^rtline/.test(l.id)), JSON.stringify(lines.map((l) => l.id)));
  const r = w.run('update_recurring_schedule', { scheduleId: s.schedule.id, patch: { lines: lines.map(({ id, itemId, quantityMilli, unit, unitNum, unitDen, unitPriceMinor, taxCode }) => ({ id, itemId, quantityMilli, unit, unitNum, unitDen, unitPriceMinor, taxCode })) }, idempotencyKey: 'fi-u' });
  assert.equal(r.ok, true, JSON.stringify(r));
});

test('E3a, E3b (v4.6, ruling 1 on r8 F2): with units switched off a box line is copied as stored (box, factor, price) and named on itemPriceKept, the way the Serie run (E3c) reports it; never a refusal of the copy, never 2 pieces', () => {
  const w = world();
  const box = { itemId: w.itemId, unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 2000, unitPriceMinor: 1199, taxCode: 'UST81' };
  const piece = { itemId: w.itemId, quantityMilli: 3000, unitPriceMinor: 103, taxCode: 'UST81' };
  const so = w.must('sales_order_create', { contactId: w.contactId, lines: [box, piece], idempotencyKey: w.key('e3b') });
  const soId = so.salesOrder?.id ?? so.order?.id ?? so.id;
  const docId = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [box, piece], idempotencyKey: w.key('e3a') }).document.id;
  w.set('documents.duplicate.prices', 'current');
  w.set('items.units', 'off');
  // The box line keeps its stored 11.99 for 12 (no unit is priced while units are off); the piece line is today's
  // legacy refill at the item's 1.01.
  // v4.8: the entry names the currency its kept price is read in (the copy keeps the source's CHF).
  const kept = [{ position: 1, error: 'setting_off', currency: 'CHF' }];
  const dupSo = w.run('sales_order_duplicate', { salesOrderId: soId, idempotencyKey: w.key('e3b-d') });
  assert.equal(dupSo.ok, true, JSON.stringify(dupSo));
  assert.deepEqual(dupSo.itemPriceKept, kept);
  const dupSoId = dupSo.salesOrder?.id ?? dupSo.order?.id ?? dupSo.id;
  const soLines = w.store.db.prepare('SELECT stamp_unit AS unit, unit_num AS n, unit_den AS d, qty AS q, unit_price_rappen AS p FROM so_line WHERE workspace_id = ? AND sales_order_id = ? ORDER BY sort').all(w.workspaceId, dupSoId).map((r) => ({ ...r }));
  assert.deepEqual(soLines[0], { unit: 'box', n: 12, d: 1, q: 2000, p: 1199 });
  assert.deepEqual({ n: soLines[1].n, d: soLines[1].d, q: soLines[1].q, p: soLines[1].p }, { n: null, d: null, q: 3000, p: 101 });
  const dupDoc = w.run('duplicate_document', { documentId: docId, idempotencyKey: w.key('e3a-d') });
  assert.equal(dupDoc.ok, true, JSON.stringify(dupDoc));
  assert.deepEqual(dupDoc.itemPriceKept, kept);
  const docLines = w.store.db.prepare('SELECT unit, unit_num AS n, unit_den AS d, quantity_milli AS q, unit_price_minor AS p FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position').all(w.workspaceId, dupDoc.document.id).map((r) => ({ ...r }));
  assert.deepEqual(docLines[0], { unit: 'box', n: 12, d: 1, q: 2000, p: 1199 });
  assert.deepEqual({ n: docLines[1].n, d: docLines[1].d, q: docLines[1].q, p: docLines[1].p }, { n: null, d: null, q: 3000, p: 101 });
  // Units on again: the same duplicates re-price the box at the live factor (12 x 1.01), and nothing is kept.
  w.set('items.units', 'on');
  const onSo = w.run('sales_order_duplicate', { salesOrderId: soId, idempotencyKey: w.key('e3b-on') });
  assert.equal(onSo.ok, true, JSON.stringify(onSo));
  assert.equal(onSo.itemPriceKept, undefined);
  const onDoc = w.run('duplicate_document', { documentId: docId, idempotencyKey: w.key('e3a-on') });
  assert.equal(onDoc.ok, true, JSON.stringify(onDoc));
  assert.equal(onDoc.itemPriceKept, undefined);
  assert.equal(w.store.db.prepare('SELECT unit_price_minor AS p FROM document_line WHERE workspace_id = ? AND document_id = ? AND position = 1').get(w.workspaceId, onDoc.document.id).p, 1212);
});

// --- v4.5 (r8 critic F1): a currency change keeps no price, at every update verb (v4.1 m5) ------------------------

/** A CHF record with one item line (3 pieces at 1.37), the EUR rate kept; the four update verbs each name it by id. */
function currencyWorld() {
  const w = world();
  w.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9377', asOf: '2026-01-01', idempotencyKey: w.key('fx') });
  const line = { itemId: w.itemId, unit: 'piece', unitNum: 1, unitDen: 1, quantityMilli: 3000, unitPriceMinor: 137, taxCode: 'UST81' };
  const resend = (id) => ({ id, itemId: w.itemId, quantityMilli: 3000, taxCode: 'UST81' });
  const docPrice = (id) => w.store.db.prepare('SELECT unit_price_minor AS p FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position').all(w.workspaceId, id).map((r) => r.p);
  const docLineId = (id) => w.store.db.prepare('SELECT id FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position').get(w.workspaceId, id).id;
  return { w, line, resend, docPrice, docLineId };
}
/** The sound answer: refused, or accepted with no line still at the CHF figure 1.37 in the new currency. */
function keepsNoChfPrice(verb, r, prices) {
  assert.ok(!(r.ok && prices.includes(137)), `${verb} kept CHF 1.37 as EUR 1.37: ${JSON.stringify({ r: r.ok ? 'ok' : r.error, prices })}`);
}

test('currency row, update_document: a currency change with an exact id and no price keeps no CHF figure', () => {
  const { w, line, resend, docPrice, docLineId } = currencyWorld();
  const id = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [line], idempotencyKey: w.key('cd') }).document.id;
  const r = w.run('update_document', { documentId: id, patch: { currency: 'EUR', lines: [resend(docLineId(id))] }, idempotencyKey: w.key('cdu') });
  keepsNoChfPrice('update_document', r, docPrice(id));
});

test('currency row, quotes_update: a currency change with an exact id and no price keeps no CHF figure', () => {
  const { w, line, resend, docPrice, docLineId } = currencyWorld();
  const q = w.must('quotes_create', { contactId: w.contactId, currency: 'CHF', lines: [line], idempotencyKey: w.key('cq') });
  const id = q.quote?.id ?? q.document?.id ?? q.id;
  const r = w.run('quotes_update', { quoteId: id, patch: { currency: 'EUR', lines: [resend(docLineId(id))] }, idempotencyKey: w.key('cqu') });
  keepsNoChfPrice('quotes_update', r, docPrice(id));
});

test('currency row, sales_order_update: a draft order changed to EUR with an exact soLineId and no price keeps no CHF figure', () => {
  const { w, line } = currencyWorld();
  const so = w.must('sales_order_create', { contactId: w.contactId, lines: [line], idempotencyKey: w.key('cs') });
  const id = so.salesOrder?.id ?? so.order?.id ?? so.id;
  const lineId = () => w.store.db.prepare('SELECT id FROM so_line WHERE workspace_id = ? AND sales_order_id = ? ORDER BY sort').get(w.workspaceId, id).id;
  const prices = () => w.store.db.prepare('SELECT unit_price_rappen AS p FROM so_line WHERE workspace_id = ? AND sales_order_id = ? ORDER BY sort').all(w.workspaceId, id).map((x) => x.p);
  const r = w.run('sales_order_update', { salesOrderId: id, currency: 'EUR', lines: [{ soLineId: lineId(), itemId: w.itemId, quantityMilli: 3000, taxCode: 'UST81' }], idempotencyKey: w.key('csu') });
  keepsNoChfPrice('sales_order_update', r, prices());
});

test('currency row, update_recurring_schedule: lines, introductory lines and a dated change keep no CHF figure in EUR', () => {
  for (const shape of ['lines', 'introductory', 'effectiveFrom']) {
    const { w, line, resend } = currencyWorld();
    const sid = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ ...line, description: 'Sirup' }], interval: 'monthly', anchorDate: '2026-08-01', dueDays: 30, idempotencyKey: w.key('cr') }).schedule.id;
    const read = () => w.store.db.prepare('SELECT lines_json, pending_change FROM recurring_schedule WHERE workspace_id = ? AND id = ?').get(w.workspaceId, sid);
    const [t0] = JSON.parse(read().lines_json);
    const sent = [{ ...resend(t0.id), description: 'Sirup' }];
    const input =
      shape === 'lines'
        ? { scheduleId: sid, patch: { currency: 'EUR', lines: sent } }
        : shape === 'introductory'
          ? { scheduleId: sid, patch: { currency: 'EUR' }, introductory: { periods: 2, lines: sent } }
          : { scheduleId: sid, patch: { currency: 'EUR', lines: sent }, effectiveFrom: '2026-12-01' };
    const r = w.run('update_recurring_schedule', { ...input, idempotencyKey: w.key(`cru-${shape}`) });
    const after = read();
    if (shape === 'effectiveFrom') {
      // A dated change cannot carry a currency (PENDING_CHANGE_KEYS): refused before any line is decided.
      assert.deepEqual({ error: r.error, field: r.field, reason: r.reason }, { error: 'invalid_input', field: 'currency', reason: 'not_with_effectiveFrom' });
      continue;
    }
    keepsNoChfPrice(`update_recurring_schedule (${shape})`, r, JSON.parse(after.lines_json).map((l) => l.unitPriceMinor));
    if (shape === 'introductory') {
      // v4.6 (ruling 3): the full-price lines that come back after the introductory periods are a line set of this
      // call too: under a currency change they are re-decided in EUR (or refused), never the stored CHF figure.
      const pending = after.pending_change === null ? null : JSON.parse(after.pending_change);
      keepsNoChfPrice('update_recurring_schedule (introductory, the full-price lines)', r, (pending?.lines ?? []).map((l) => l.unitPriceMinor));
      if (r.ok) assert.equal(pending?.lines?.length, 1, JSON.stringify(pending));
    }
  }
});

test('v4.6 (ruling 3): introductory lines with a currency change re-decide the full-price lines in the new currency; a text line priced in the old currency is refused, nothing written', () => {
  const { w, line, resend } = currencyWorld();
  const sirup = { ...line, description: 'Sirup' };
  const text = { description: 'Wartung', quantityMilli: 1000, unitPriceMinor: 4507, taxCode: 'UST81' };
  const make = (lines, tag) => w.must('create_recurring_schedule', { contactId: w.contactId, lines, interval: 'monthly', anchorDate: '2026-08-01', dueDays: 30, idempotencyKey: w.key(tag) }).schedule.id;
  const read = (sid) => w.store.db.prepare('SELECT lines_json, pending_change, currency FROM recurring_schedule WHERE workspace_id = ? AND id = ?').get(w.workspaceId, sid);
  // The item line alone: the full-price line goes to the filler in EUR like any resent line (THE decider with
  // currencyChanges); this item has a CHF price only, so the filler refuses it, named on the full-price set, nothing
  // written (measured 20.12.2026; an item priced in EUR would be re-decided, the B1 currency row of the table).
  const one = make([sirup], 'v46-one');
  const beforeOne = read(one);
  const [t0] = JSON.parse(beforeOne.lines_json);
  const r = w.run('update_recurring_schedule', { scheduleId: one, patch: { currency: 'EUR' }, introductory: { periods: 2, lines: [{ ...resend(t0.id), description: 'Sirup', unitPriceMinor: 59 }] }, idempotencyKey: w.key('v46-one-u') });
  assert.deepEqual({ error: r.error, field: r.field }, { error: 'currency_mismatch', field: 'introductory.fullPrice[1]' });
  assert.deepEqual(read(one), beforeOne);
  // A text line has no item to price it in EUR: its CHF 45.07 is refused, not carried; nothing is written.
  const two = make([sirup, text], 'v46-two');
  const before = read(two);
  const [s0, s1] = JSON.parse(before.lines_json);
  const refused = w.run('update_recurring_schedule', { scheduleId: two, patch: { currency: 'EUR' }, introductory: { periods: 2, lines: [{ ...resend(s0.id), description: 'Sirup', unitPriceMinor: 59 }, { ...text, unitPriceMinor: 4100 }] }, idempotencyKey: w.key('v46-two-u') });
  assert.deepEqual({ error: refused.error, field: refused.field, position: refused.position }, { error: 'currency_mismatch', field: 'introductory.fullPrice[2].unitPriceMinor', position: 2 });
  assert.deepEqual(read(two), before);
  void s1;
  // No currency change: the full-price lines are the stored lines as they are (E7), CHF 1.37 kept on a CHF Serie.
  const three = make([sirup], 'v46-three');
  const [u0] = JSON.parse(read(three).lines_json);
  w.must('update_recurring_schedule', { scheduleId: three, patch: {}, introductory: { periods: 2, lines: [{ ...resend(u0.id), description: 'Sirup', unitPriceMinor: 59 }] }, idempotencyKey: w.key('v46-three-u') });
  assert.deepEqual(JSON.parse(read(three).pending_change).lines.map((l) => l.unitPriceMinor), [137]);
});

/**
 * v4.6 (ruling 3): every caller of the Serie's engine copy (`copiedTemplateLines`, stamp and price KEPT) and why the
 * currency cannot change under it. A copy keeps the stored figure, so a caller where the call can change the currency
 * must decide the set instead (`fullPriceLines` through `checkedLines`) or refuse; a new caller is listed or red.
 */
const TEMPLATE_COPY_CALLERS = {
  fullPriceLines: 'the introductory full-price lines, only when nothing is re-decided (the currency stays, or units off: D278, v4.8)',
  updateRecurringSchedule: 'the index confirmation, refused in the same call as a currency change (units on; units off today\'s, v4.8)',
  duplicateRecurringSchedule: 'the copy carries the source Serie\'s currency',
  decidePeriod: 'the pending change applied at the tick: its lines were re-decided when the currency changed (v4.7, currencyLineSets), so they are in the Serie\'s currency',
  writeOneOffs: 'US-A12.10: a one-off line nobody sent, stored on in the currency its own mark names (the Serie\'s without one)',
  answeredOneOffs: 'US-A12.10: a one-off line nothing prices, at the price a person names in the Serie\'s currency',
};

test('census v4.6 (ruling 3): every copiedTemplateLines caller is listed; the introductory and index callers hold the currency', () => {
  const file = 'src/core/recurring/recurring.ts';
  const c = code(readFileSync(join(ROOT, file), 'utf8'));
  const callers = new Set();
  for (const m of c.matchAll(/\bcopiedTemplateLines\(/g)) {
    const at = enclosing(c, m.index);
    if (at !== 'copiedTemplateLines') callers.add(at);
  }
  assert.deepEqual([...callers].sort(), Object.keys(TEMPLATE_COPY_CALLERS).sort(), 'the copiedTemplateLines callers');
  const full = code(body(file, 'fullPriceLines'));
  assert.ok(full.indexOf('serieCurrency(') >= 0 && full.indexOf('serieCurrency(') < full.indexOf('copiedTemplateLines('), 'fullPriceLines copies only when nothing is re-decided (v4.8: same currency, or units off)');
  assert.match(full, /\breDecidedForCurrency\(/, 'fullPriceLines re-decides the set under a currency change (v4.7, through checkedLines)');
  const update = code(body(file, 'updateRecurringSchedule'));
  assert.match(update, /\bfullPriceLines\(/, 'the introductory branch takes its full-price lines from fullPriceLines');
  const index = update.slice(update.indexOf('confirmIndex !== undefined'));
  assert.ok(index.indexOf('serieCurrency(') >= 0 && index.indexOf('serieCurrency(') < index.indexOf('copiedTemplateLines('), 'the index confirmation refuses a currency change (units on) before it copies');
  // v4.7: the only write of a Serie's currency is updateRecurringSchedule's, and its transaction re-decides every
  // stored line set the call does not send (template lines, a waiting pending change, the next-only lines) BEFORE it
  // writes the currency, so the tick (decidePeriod) never applies a line priced in another currency.
  const writers = [];
  for (const m of c.matchAll(/UPDATE recurring_schedule\s+SET[^`]*\bcurrency = \?/g)) writers.push(enclosing(c, m.index));
  assert.deepEqual(writers, ['updateRecurringSchedule'], 'the writers of a Serie\'s currency');
  const tx = update.slice(update.indexOf('const write = (): Result =>'));
  assert.ok(tx.indexOf('currencyLineSets(') >= 0 && tx.indexOf('currencyLineSets(') < tx.indexOf('currency = ?'), 'the currency write re-decides the stored line sets first, in its transaction');
  const sets = code(body(file, 'currencyLineSets'));
  for (const set of ['row.lines_json', 'pendingChangeOf(row)']) assert.ok(sets.includes(set), `currencyLineSets re-decides ${set}`);
  assert.equal((sets.match(/\breDecidedForCurrency\(/g) ?? []).length, 2, 'one re-decision per stored line set');
  // US-A12.10: the free one-off lines follow in the same transaction; one on a draft keeps its figure.
  assert.ok(tx.indexOf('savedOneOffs(') >= 0 && tx.indexOf('savedOneOffs(') < tx.indexOf('writeSavedOneOffs(') && tx.indexOf('writeSavedOneOffs(') < tx.indexOf('currency = ?'), 'the free one-off lines are re-decided before the currency is written');
  assert.match(code(body(file, 'savedOneOffs')), /\breDecidedForCurrency\(/, 'savedOneOffs re-decides the free one-off lines it leaves');
  assert.match(code(body(file, 'reDecidedForCurrency')), /\bcheckedLines\(/, 'the re-decision goes through checkedLines (THE decider with currencyChanges)');
});

/** v4.7: a Serie in CHF priced from an item with a EUR list price, so a currency change can re-decide it. */
function eurWorld() {
  const fx = currencyWorld();
  const { w } = fx;
  const pl = w.must('price_lists_upsert', { name: 'Euro', contactId: w.contactId, idempotencyKey: w.key('pl') });
  const listId = pl.priceList?.id ?? pl.priceListId ?? pl.id;
  w.must('price_lists_set_price', { priceListId: listId, itemId: w.itemId, priceMinor: 131, currency: 'EUR', validFrom: '2026-01-01', idempotencyKey: w.key('plp') });
  return { ...fx, listId };
}
const readSerie = (w, sid) => w.store.db.prepare('SELECT lines_json, pending_change, next_only, currency FROM recurring_schedule WHERE workspace_id = ? AND id = ?').get(w.workspaceId, sid);
const pricesOf = (json) => (json === null ? [] : (Array.isArray(JSON.parse(json)) ? JSON.parse(json) : JSON.parse(json).lines ?? []).map((l) => l.unitPriceMinor));

test('v4.7 (a): a currency-only patch re-decides every stored item line in the new currency (or refuses naming the line), nothing at the CHF figure', () => {
  const { w, line } = currencyWorld();
  const sid = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ ...line, description: 'Sirup' }], interval: 'monthly', anchorDate: '2026-08-01', dueDays: 30, idempotencyKey: w.key('a') }).schedule.id;
  const before = readSerie(w, sid);
  // A CHF-only item: nothing prices it in EUR, so the change is refused naming the line, nothing written.
  const r = w.run('update_recurring_schedule', { scheduleId: sid, patch: { currency: 'EUR' }, idempotencyKey: w.key('a-u') });
  assert.deepEqual({ error: r.error, field: r.field }, { error: 'currency_mismatch', field: 'lines[1]' });
  assert.deepEqual(readSerie(w, sid), before);
  // A text line with a price: nothing can price it in EUR; refused on its price field.
  const t = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ description: 'Wartung', quantityMilli: 1000, unitPriceMinor: 4507, taxCode: 'UST81' }], interval: 'monthly', anchorDate: '2026-08-01', dueDays: 30, idempotencyKey: w.key('a-t') }).schedule.id;
  const tb = readSerie(w, t);
  const rt = w.run('update_recurring_schedule', { scheduleId: t, patch: { currency: 'EUR' }, idempotencyKey: w.key('a-tu') });
  assert.deepEqual({ error: rt.error, field: rt.field }, { error: 'currency_mismatch', field: 'lines[1].unitPriceMinor' });
  assert.deepEqual(readSerie(w, t), tb);
  // The same patch with its lines restated is the caller's set: it goes through as before.
  w.must('update_recurring_schedule', { scheduleId: t, patch: { currency: 'EUR', lines: [{ description: 'Wartung', quantityMilli: 1000, unitPriceMinor: 4219, taxCode: 'UST81' }] }, idempotencyKey: w.key('a-tl') });
  assert.deepEqual(pricesOf(readSerie(w, t).lines_json), [4219]);
});

test('v4.8 rule 1 (r8 re-check F3, D278): with units off a currency-only patch is today\'s: the currency is written, every stored line set stays as stored, nothing re-decided or named', () => {
  const { w, line } = currencyWorld();
  const sid = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId: w.itemId, description: 'Mineral', unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 2000, unitPriceMinor: 1199, taxCode: 'UST81' }, { ...line, description: 'Sirup' }], interval: 'monthly', anchorDate: '2026-08-01', dueDays: 30, idempotencyKey: w.key('wo') }).schedule.id;
  w.must('update_recurring_schedule', { scheduleId: sid, patch: { lines: [{ ...line, description: 'Sirup' }] }, effectiveFrom: '2026-12-01', idempotencyKey: w.key('wo-p') });
  w.must('update_recurring_schedule', { scheduleId: sid, patch: {}, nextOnly: [{ ...line, description: 'Einmalig' }], idempotencyKey: w.key('wo-n') });
  w.set('items.units', 'off');
  const before = readSerie(w, sid);
  const r = w.run('update_recurring_schedule', { scheduleId: sid, patch: { currency: 'EUR' }, idempotencyKey: w.key('wo-u') });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.itemPriceRedecided, undefined);
  const after = readSerie(w, sid);
  assert.equal(after.currency, 'EUR');
  assert.deepEqual({ lines: after.lines_json, pending: after.pending_change, next: after.next_only }, { lines: before.lines_json, pending: before.pending_change, next: before.next_only });
  // The index confirmation in the same call is today's too (no refusal with units off).
  const ci = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ ...line, description: 'Sirup' }], interval: 'monthly', anchorDate: '2026-08-01', dueDays: 30, idempotencyKey: w.key('wo-ci') }).schedule.id;
  w.must('update_recurring_schedule', { scheduleId: ci, patch: { indexation: 'percent', indexDate: '2026-09-15', indexPercentBp: 250 }, idempotencyKey: w.key('wo-cx') });
  w.store.db.prepare('UPDATE recurring_schedule SET index_proposal = ? WHERE workspace_id = ? AND id = ?').run(JSON.stringify({ indexDate: '2026-09-15', kind: 'percent' }), w.workspaceId, ci);
  const both = w.run('update_recurring_schedule', { scheduleId: ci, patch: { currency: 'EUR' }, confirmIndex: {}, idempotencyKey: w.key('wo-ce') });
  assert.equal(both.ok, true, JSON.stringify(both));
});

test('v4.7 (a, re-decided): with a EUR price for the item the currency-only patch stores the EUR price, the line id and stamp kept', () => {
  const { w, line } = eurWorld();
  const sid = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ ...line, description: 'Sirup' }], interval: 'monthly', anchorDate: '2026-08-01', dueDays: 30, idempotencyKey: w.key('ae') }).schedule.id;
  const [t0] = JSON.parse(readSerie(w, sid).lines_json);
  const r = w.run('update_recurring_schedule', { scheduleId: sid, patch: { currency: 'EUR' }, idempotencyKey: w.key('ae-u') });
  assert.equal(r.ok, true, JSON.stringify(r));
  const after = readSerie(w, sid);
  const [t1] = JSON.parse(after.lines_json);
  assert.equal(after.currency, 'EUR');
  assert.notEqual(t1.unitPriceMinor, 137, JSON.stringify(t1));
  assert.deepEqual({ id: t1.id, unit: t1.unit, num: t1.unitNum ?? null }, { id: t0.id, unit: t0.unit, num: t0.unitNum ?? null });
  // v4.8 rule 2: the answer names the re-priced line, its set, position and both prices.
  assert.deepEqual(r.itemPriceRedecided, [{ field: 'lines', index: 1, from: 137, to: t1.unitPriceMinor }]);
});

test('v4.7 (b): a waiting pending change and next-only lines are re-decided at the currency change, in its transaction; one that cannot be priced refuses the whole change', () => {
  const { w, line, resend } = currencyWorld();
  const sid = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ description: 'Wartung', quantityMilli: 1000, unitPriceMinor: 0, taxCode: 'UST81' }], interval: 'monthly', anchorDate: '2026-08-01', dueDays: 30, idempotencyKey: w.key('b') }).schedule.id;
  // A dated change waits with an item line at CHF 1.37 (the template itself carries only a text line at 0).
  w.must('update_recurring_schedule', { scheduleId: sid, patch: { lines: [{ ...line, description: 'Sirup' }] }, effectiveFrom: '2026-12-01', idempotencyKey: w.key('b-p') });
  const before = readSerie(w, sid);
  assert.deepEqual(pricesOf(before.pending_change), [137]);
  // The CHF-only item cannot be priced in EUR: the currency change is refused naming the pending line, nothing written,
  // so the tick never applies 1.37 as EUR.
  const r = w.run('update_recurring_schedule', { scheduleId: sid, patch: { currency: 'EUR' }, idempotencyKey: w.key('b-u') });
  assert.deepEqual({ error: r.error, field: r.field }, { error: 'currency_mismatch', field: 'pendingChange.lines[1]' });
  assert.deepEqual(readSerie(w, sid), before);
  void resend;
});

test('v4.7 (b, re-decided): with a EUR price the pending change and the next-only lines carry the EUR price after the currency change', () => {
  const { w, line } = eurWorld();
  const sid = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ description: 'Wartung', quantityMilli: 1000, unitPriceMinor: 0, taxCode: 'UST81' }], interval: 'monthly', anchorDate: '2026-08-01', dueDays: 30, idempotencyKey: w.key('be') }).schedule.id;
  w.must('update_recurring_schedule', { scheduleId: sid, patch: { lines: [{ ...line, description: 'Sirup' }] }, effectiveFrom: '2026-12-01', idempotencyKey: w.key('be-p') });
  w.must('update_recurring_schedule', { scheduleId: sid, patch: {}, nextOnly: [{ ...line, description: 'Einmalig' }], idempotencyKey: w.key('be-n') });
  const r = w.run('update_recurring_schedule', { scheduleId: sid, patch: { currency: 'EUR' }, idempotencyKey: w.key('be-u') });
  assert.equal(r.ok, true, JSON.stringify(r));
  const after = readSerie(w, sid);
  assert.equal(after.currency, 'EUR');
  const pending = pricesOf(after.pending_change);
  const next = pricesOf(after.next_only);
  assert.equal(pending.length, 1);
  assert.equal(next.length, 1);
  assert.ok(!pending.includes(137) && !next.includes(137), JSON.stringify({ pending, next }));
  assert.deepEqual(pricesOf(after.lines_json), [0], 'the text line at 0 goes as it is');
  // v4.8 rule 2: every re-priced item line is named; the text line at 0 is not.
  assert.deepEqual(r.itemPriceRedecided, [
    { field: 'pendingChange.lines', index: 1, from: 137, to: pending[0] },
    { field: 'nextOnly', index: 1, from: 137, to: next[0] },
  ]);
});

test('v4.6 (ruling 3 census): an index confirmation in the same call as a currency change is refused (the index restates CHF figures), nothing written; alone it restates', () => {
  const { w, line } = currencyWorld();
  const sid = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ ...line, description: 'Sirup' }], interval: 'monthly', anchorDate: '2026-08-01', dueDays: 30, idempotencyKey: w.key('ci') }).schedule.id;
  w.must('update_recurring_schedule', { scheduleId: sid, patch: { indexation: 'percent', indexDate: '2026-09-15', indexPercentBp: 250 }, idempotencyKey: w.key('ci-x') });
  w.store.db.prepare('UPDATE recurring_schedule SET index_proposal = ? WHERE workspace_id = ? AND id = ?').run(JSON.stringify({ indexDate: '2026-09-15', kind: 'percent' }), w.workspaceId, sid);
  const read = () => w.store.db.prepare('SELECT lines_json, pending_change, currency, index_proposal FROM recurring_schedule WHERE workspace_id = ? AND id = ?').get(w.workspaceId, sid);
  const before = read();
  const r = w.run('update_recurring_schedule', { scheduleId: sid, patch: { currency: 'EUR' }, confirmIndex: {}, idempotencyKey: w.key('ci-eur') });
  assert.deepEqual({ error: r.error, field: r.field }, { error: 'currency_mismatch', field: 'confirmIndex' });
  assert.deepEqual(read(), before);
  const alone = w.run('update_recurring_schedule', { scheduleId: sid, patch: {}, confirmIndex: {}, idempotencyKey: w.key('ci-chf') });
  assert.equal(alone.ok, true, JSON.stringify(alone));
  assert.deepEqual(JSON.parse(read().pending_change).lines.map((l) => l.unitPriceMinor), [Math.round(137 * 1.025)]);
});

/** The decision symbol, read off a decided line (the module does not export a second name for it). */
const DECIDED_KEY = Object.getOwnPropertySymbols(
  decideLines(book({ name: 'Symbol Probe AG' }).ctx, [], [{ itemId: null, description: 'x' }], { idKey: 'id', context: 'create' }).lines[0],
)[0] ?? (await import('../../dist/core/sales/lineDecision.js')).DECIDED;

// --- v4.8 (coordinator ruling on the r8 re-check F3, F4): ONE currency rule, ONE census --------------------------

test('v4.8 rule 2: a pinned line is never re-priced by a currency change; refused naming the pin, nothing written; the person confirms a new price or drops the change', () => {
  const { w, line } = eurWorld();
  // A pinned template line (the tick writes the pin when it applies a confirmed change; set here directly).
  const sid = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ ...line, description: 'Sirup' }], interval: 'monthly', anchorDate: '2026-08-01', dueDays: 30, idempotencyKey: w.key('pin') }).schedule.id;
  const pinned = JSON.parse(readSerie(w, sid).lines_json).map((l) => ({ ...l, pricePinned: true }));
  w.store.db.prepare('UPDATE recurring_schedule SET lines_json = ? WHERE workspace_id = ? AND id = ?').run(JSON.stringify(pinned), w.workspaceId, sid);
  const before = readSerie(w, sid);
  const r = w.run('update_recurring_schedule', { scheduleId: sid, patch: { currency: 'EUR' }, idempotencyKey: w.key('pin-u') });
  assert.deepEqual({ error: r.error, field: r.field, pricePinned: r.pricePinned }, { error: 'currency_mismatch', field: 'lines[1].unitPriceMinor', pricePinned: true });
  assert.match(r.reason, /pinned/);
  assert.deepEqual(readSerie(w, sid), before);
  // Confirming a new price: the lines sent with the change replace the pinned figure.
  const sent = w.run('update_recurring_schedule', { scheduleId: sid, patch: { currency: 'EUR', lines: [{ id: pinned[0].id, itemId: w.itemId, description: 'Sirup', quantityMilli: 3000, unitPriceMinor: 129, taxCode: 'UST81' }] }, idempotencyKey: w.key('pin-s') });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.deepEqual(pricesOf(readSerie(w, sid).lines_json), [129]);
  // A confirmed index waits pinned: the currency change refuses on it, and goes through when the change is dropped.
  const ci = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ ...line, description: 'Sirup' }], interval: 'monthly', anchorDate: '2026-08-01', dueDays: 30, idempotencyKey: w.key('pin-ci') }).schedule.id;
  w.must('update_recurring_schedule', { scheduleId: ci, patch: { indexation: 'percent', indexDate: '2026-09-15', indexPercentBp: 250 }, idempotencyKey: w.key('pin-cx') });
  w.store.db.prepare('UPDATE recurring_schedule SET index_proposal = ? WHERE workspace_id = ? AND id = ?').run(JSON.stringify({ indexDate: '2026-09-15', kind: 'percent' }), w.workspaceId, ci);
  w.must('update_recurring_schedule', { scheduleId: ci, patch: {}, confirmIndex: {}, idempotencyKey: w.key('pin-cc') });
  const waiting = readSerie(w, ci);
  const rp = w.run('update_recurring_schedule', { scheduleId: ci, patch: { currency: 'EUR' }, idempotencyKey: w.key('pin-ce') });
  assert.deepEqual({ error: rp.error, field: rp.field, pricePinned: rp.pricePinned }, { error: 'currency_mismatch', field: 'pendingChange.lines[1].unitPriceMinor', pricePinned: true });
  assert.match(rp.reason, /cancelPendingChange/);
  assert.deepEqual(readSerie(w, ci), waiting);
  const dropped = w.run('update_recurring_schedule', { scheduleId: ci, patch: { currency: 'EUR' }, cancelPendingChange: true, idempotencyKey: w.key('pin-cd') });
  assert.equal(dropped.ok, true, JSON.stringify(dropped));
  assert.equal(readSerie(w, ci).pending_change, null);
});

test('v4.8 rule 1 (r8 re-check F4, R8-P8): an order duplicate never carries a kept price into another currency; in its own currency the kept entry names that currency', () => {
  const w = world();
  w.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9377', asOf: '2026-01-01', idempotencyKey: w.key('fx') });
  const so = w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId: w.itemId, unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 2000, unitPriceMinor: 1193 }], idempotencyKey: w.key('so') });
  const soId = so.salesOrder?.id ?? so.order?.id ?? so.id;
  const eur = w.must('create_contact', { name: 'Comptoir Zwanzig SARL', kind: 'company', partyRole: 'customer', address: { street: 'Erfundenweg', houseNo: '11', zip: '9997', city: 'Nirgendwo' }, defaultCurrency: 'EUR', idempotencyKey: w.key('c') });
  const eurId = eur.contact?.id ?? eur.id;
  w.set('contacts.document_currency', 'contact');
  w.set('items.units', 'off');
  const orders = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM sales_order WHERE workspace_id = ?').get(w.workspaceId).n;
  const n0 = orders();
  const r = w.run('sales_order_duplicate', { salesOrderId: soId, contactId: eurId, idempotencyKey: w.key('dup-eur') });
  assert.deepEqual(
    { error: r.error, position: r.position, priceCurrency: r.priceCurrency, documentCurrency: r.documentCurrency, setting: r.setting },
    { error: 'currency_mismatch', position: 1, priceCurrency: 'CHF', documentCurrency: 'EUR', setting: 'items.units' },
  );
  assert.equal(orders(), n0, 'nothing written');
  const same = w.run('sales_order_duplicate', { salesOrderId: soId, idempotencyKey: w.key('dup-chf') });
  assert.equal(same.ok, true, JSON.stringify(same));
  assert.deepEqual(same.itemPriceKept, [{ position: 1, error: 'setting_off', currency: 'CHF' }]);
});

/**
 * v4.8 rule 3, THE CURRENCY CENSUS: every engine path that writes the currency of a record holding priced lines, or
 * copies stored lines into a new record, by function. A writer and a copy that may take another currency go through
 * THE currency rule (`currencyDecision`); a copy that keeps its source's currency says so in its call. A new writer or
 * copy site is listed here or red. The units-off answer of each is pinned against `origin/develop` by the golden's
 * `currency` half (`g1-golden/record.mjs`).
 */
const CURRENCY_WRITERS = {
  'src/core/sales/document.ts:updateDocumentLocked': 'update_document (and quotes_update, which writes through it)',
  'src/core/sales/salesOrders.ts:updateSalesOrderLocked': 'sales_order_update on a draft',
  'src/core/recurring/recurring.ts:updateRecurringSchedule': 'update_recurring_schedule',
};
const CURRENCY_DECIDERS = {
  'src/core/sales/document.ts:updateDocumentLocked': 'the decider\'s currencyChanges, the G0 stamps and the stamp clear',
  'src/core/sales/quotes.ts:updateQuote': 'the decider\'s currencyChanges before the quote filler',
  'src/core/sales/salesOrders.ts:updateSalesOrderLocked': 'the decider\'s currencyChanges',
  'src/core/sales/salesOrders.ts:duplicateSalesOrder': 'a copy for another customer takes that customer\'s currency',
  'src/core/recurring/recurring.ts:checkedLines': 'the decider\'s currencyChanges for every Serie line set',
  'src/core/recurring/recurring.ts:serieCurrency': 'the Serie\'s one reading of the rule (null is the base currency)',
};
const SERIE_RULE_READERS = ['fullPriceLines', 'currencyLineSets', 'updateRecurringSchedule'];
/** Copy sites: a creator called with stored lines. `keeps`: the call passes the source's currency unconditionally. */
// r8 m-a: a call split over lines (`createDocument(\n  ctx,`) is matched too.
const COPY_CREATORS = /\b(createDocument|createSalesOrder|createRecurringSchedule|createQuote)\(\s*ctx,/g;
/** A creator that calls another with its own caller's input, never stored lines: not a copy (r8 m-a). */
const NOT_COPY_SITES = new Set(['src/core/sales/quotes.ts:createQuote']);
/**
 * r8 m-a: every function that inserts a document, order or Serie record itself rather than through a creator. A
 * `creator` writes the currency its caller named (or the book's / contact's, as develop); a copy that inserts its own
 * record (`keeps`) passes its source's currency in the insert and no customer's.
 */
const SELF_INSERTERS = {
  'document src/core/sales/document.ts:createDocument': 'creator',
  'document src/core/sales/document.ts:createMigratedDocument': 'creator',
  'document src/core/sales/document.ts:convertDocument': 'keeps',
  'sales_order src/core/sales/salesOrders.ts:createSalesOrder': 'creator',
  'recurring_schedule src/core/recurring/recurring.ts:createRecurringSchedule': 'creator',
};
const CURRENCY_COPY_SITES = {
  'src/core/sales/quotes.ts:reviseQuote': 'keeps',
  'src/core/sales/creditNote.ts:createCreditNote': 'keeps',
  'src/core/sales/document.ts:duplicateDocument': 'plan',
  'src/core/sales/salesOrders.ts:salesOrderFromQuote': 'keeps',
  'src/core/sales/salesOrders.ts:salesOrderInvoiceLocked': 'keeps',
  'src/core/sales/salesOrders.ts:duplicateSalesOrder': 'helper',
  'src/core/sales/salesAgreements.ts:callOffSalesAgreement': 'keeps',
  'src/core/recurring/recurring.ts:duplicateRecurringSchedule': 'keeps',
};
/** Creators called with no stored line (a new record from hours, a draw, a receipt, a demo, a verb): not copies. */
const NOT_COPIES = new Set([
  'src/core/retainers/draws.ts',
  'src/core/billing/timeBilling.ts',
  'src/core/cash/pos/sale.ts',
  'src/core/onboarding/demo.ts',
  'src/api/registry.ts',
  'src/api/recurring-actions.ts',
  'src/api/quote-actions.ts',
  'src/api/sales-order-actions.ts',
]);

test('v4.8 rule 3, the currency census: every writer of a record\'s currency and every copy into another currency goes through currencyDecision', () => {
  const writers = new Set();
  const deciders = new Set();
  const copies = new Map();
  const inserters = new Set();
  for (const { rel, text } of SRC) {
    if (rel.startsWith('src/core/group/')) continue;
    const c = code(text);
    // Writers: a document's, an order's or a Serie's currency column set by an update.
    for (const m of c.matchAll(/sets\.push\('currency = \?'\)|columns\.currency = |UPDATE (?:document|sales_order|recurring_schedule)\s+SET[^`'"]*\bcurrency = \?/g)) writers.add(`${rel}:${enclosing(c, m.index)}`);
    for (const m of c.matchAll(/\bcurrencyDecision\(/g)) {
      const at = enclosing(c, m.index);
      if (at !== 'currencyDecision') deciders.add(`${rel}:${at}`);
    }
    for (const m of c.matchAll(/INSERT\s+(?:OR\s+\w+\s+)?INTO\s+(document|sales_order|recurring_schedule)\s*\(/g)) inserters.add(`${m[1]} ${rel}:${enclosing(c, m.index)}`);
    if (NOT_COPIES.has(rel)) continue;
    for (const m of c.matchAll(COPY_CREATORS)) {
      const at = enclosing(c, m.index);
      if (at === m[1] || NOT_COPY_SITES.has(`${rel}:${at}`)) continue;
      copies.set(`${rel}:${at}`, code(body(rel, at)));
    }
  }
  // r8 m-a: the records inserted outside a creator are listed; a self-inserting copy keeps its source's currency.
  assert.deepEqual([...inserters].sort(), Object.keys(SELF_INSERTERS).sort(), 'the functions that insert a document, an order or a Serie');
  for (const [site, how] of Object.entries(SELF_INSERTERS)) {
    if (how !== 'keeps') continue;
    const [, at] = site.split(' ');
    const [rel, name] = at.split(':');
    const fn = code(body(rel, name));
    assert.match(fn, /\n\s+\w+\.currency,\n/, `${at} inserts its source's currency`);
    assert.doesNotMatch(fn, /documentCurrencyFor\(/, `${at} takes no customer's currency`);
  }
  assert.deepEqual([...writers].sort(), Object.keys(CURRENCY_WRITERS).sort(), 'the writers of a record\'s currency');
  assert.deepEqual([...deciders].sort(), Object.keys(CURRENCY_DECIDERS).sort(), 'the callers of currencyDecision');
  for (const w of Object.keys(CURRENCY_WRITERS)) assert.ok(deciders.has(w) || w.endsWith(':updateRecurringSchedule'), `${w} reads THE currency rule`);
  const rec = code(readFileSync(join(ROOT, 'src/core/recurring/recurring.ts'), 'utf8'));
  for (const name of SERIE_RULE_READERS) assert.match(code(body('src/core/recurring/recurring.ts', name)), /\bserieCurrency\(/, `${name} reads the Serie's currency rule`);
  assert.doesNotMatch(rec, /\bcurrencyChangesIn\(/, 'no second reading of a Serie currency change');
  // The re-decision runs only under `redecide` (units on): the guard precedes every re-decision in its reader.
  const sets = code(body('src/core/recurring/recurring.ts', 'currencyLineSets'));
  assert.ok(sets.indexOf("kind !== 'redecide'") >= 0 && sets.indexOf("kind !== 'redecide'") < sets.indexOf('reDecidedForCurrency('), 'currencyLineSets re-decides only under redecide');
  const full = code(body('src/core/recurring/recurring.ts', 'fullPriceLines'));
  assert.ok(full.indexOf("kind !== 'redecide'") >= 0 && full.indexOf("kind !== 'redecide'") < full.indexOf('reDecidedForCurrency('), 'fullPriceLines re-decides only under redecide');
  const update = code(body('src/core/recurring/recurring.ts', 'updateRecurringSchedule'));
  assert.match(update.slice(update.indexOf('confirmIndex !== undefined')), /serieCurrency\(ctx, row, lineScope\)\.kind === 'redecide'/, 'the index refusal only under redecide');
  // Copies: every site listed; a `keeps` site passes its source's currency unconditionally, a `helper` site decides.
  assert.deepEqual([...copies.keys()].sort(), Object.keys(CURRENCY_COPY_SITES).sort(), 'the copy sites');
  for (const [site, how] of Object.entries(CURRENCY_COPY_SITES)) {
    const fn = copies.get(site);
    // The function's create input names the source's currency on its own line (a null Serie currency is the book's
    // own, so `...(source.currency !== null ? { currency: source.currency } : {})` keeps it), and no other currency.
    if (how === 'keeps') assert.match(fn, /\n\s+(?:\.\.\.\(\w+\.currency !== null \? \{ )?currency: \w+\.currency\b/, `${site} keeps its source's currency`);
    if (how === 'keeps') assert.doesNotMatch(fn, /documentCurrencyFor\(/, `${site} takes no customer's currency`);
    if (how === 'helper') assert.ok(deciders.has(site), `${site} decides through currencyDecision`);
  }
  // The document duplicate's plan carries the source's currency.
  assert.match(code(body('src/core/sales/document.ts', 'planDuplicate')), /currency: source\.currency/, 'planDuplicate keeps the source currency');
});


/**
 * v4.9 (coordinator ruling 20.12.2026, D278): `so_line.price_row_id` is a link a later units-on switch reads (it would
 * take a units-off line for a list-priced one), so with units off it stays NULL, as develop writes it. Units on, the
 * order line keeps the row the list answered; a units-off copy of such a line (the order duplicate) writes none.
 */
test('v4.9: so_line.price_row_id is written only with units on; a units-off order and a units-off copy write NULL', () => {
  const w = world();
  const pl = w.must('price_lists_upsert', { name: 'Kundenliste', contactId: w.contactId, idempotencyKey: w.key('pl') }).priceList.id;
  w.must('price_lists_set_price', { priceListId: pl, itemId: w.itemId, priceMinor: 1103, validFrom: '2026-01-01', idempotencyKey: w.key('plp') });
  const rowOf = (soId) => w.store.db.prepare('SELECT price_row_id, unit_price_rappen FROM so_line WHERE workspace_id = ? AND sales_order_id = ? ORDER BY sort').all(w.workspaceId, soId);
  const idOf = (r) => r.salesOrder?.id ?? r.order?.id ?? r.id;
  const on = idOf(w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId: w.itemId, quantityMilli: 3000, taxCode: 'UST81' }], idempotencyKey: w.key('so-on') }));
  const [lineOn] = rowOf(on);
  assert.equal(lineOn.unit_price_rappen, 1103, 'the list priced the line');
  assert.equal(typeof lineOn.price_row_id, 'string', 'units on: the order line keeps the row the list answered');
  w.set('items.units', 'off');
  const off = idOf(w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId: w.itemId, quantityMilli: 3000, taxCode: 'UST81' }], idempotencyKey: w.key('so-off') }));
  assert.deepEqual(rowOf(off), [{ price_row_id: null, unit_price_rappen: 1103 }], 'units off: the same price, no price row');
  const dup = idOf(w.must('sales_order_duplicate', { salesOrderId: on, idempotencyKey: w.key('dup-off') }));
  assert.equal(rowOf(dup)[0].price_row_id, null, 'units off: the copy of a list-priced line writes no price row');
});

test('v4.9: document_line.price_row_id is written only with units on; a units-off document and a units-off copy write NULL', () => {
  const w = world();
  const pl = w.must('price_lists_upsert', { name: 'Kundenliste', contactId: w.contactId, idempotencyKey: w.key('pl') }).priceList.id;
  w.must('price_lists_set_price', { priceListId: pl, itemId: w.itemId, priceMinor: 1103, validFrom: '2026-01-01', idempotencyKey: w.key('plp') });
  const rowOf = (docId) => w.store.db.prepare('SELECT price_row_id, unit_price_minor FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position').all(w.workspaceId, docId);
  const idOf = (r) => r.document?.id ?? r.documentId ?? r.id;
  const make = (k) => idOf(w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: w.itemId, quantityMilli: 2000, fillFromItem: true }], idempotencyKey: w.key(k) }));
  const on = make('doc-on');
  const [lineOn] = rowOf(on);
  assert.equal(lineOn.unit_price_minor, 1103, 'the list priced the line');
  assert.equal(typeof lineOn.price_row_id, 'string', 'units on: the document line keeps the row the list answered');
  w.set('items.units', 'off');
  assert.deepEqual(rowOf(make('doc-off')), [{ price_row_id: null, unit_price_minor: 1103 }], 'units off: the same price, no price row');
  const dup = idOf(w.must('duplicate_document', { documentId: on, idempotencyKey: w.key('dup-off') }));
  assert.equal(rowOf(dup)[0].price_row_id, null, 'units off: the copy of a list-priced line writes no price row');
});

test('v4.9 census: the price_row_id writes of so_line and document_line are the two line writers, gated on unitsOn', () => {
  // Every statement that writes the column with a value; the draft reset `price_row_id = NULL` (update_document) clears.
  const writes = [];
  for (const { rel, text } of SRC) {
    const c = code(text);
    for (const m of c.matchAll(/(?:INSERT INTO|UPDATE) (so_line|document_line)\b[^`'"]*\bprice_row_id\b(?! = NULL)/g)) writes.push(`${m[1]} ${rel}:${enclosing(c, m.index)}`);
    // US-A10.31: the INSERT and the rewrite of a document line write the one column list, from the one value list.
    for (const m of c.matchAll(/INSERT INTO document_line \(id, document_id, workspace_id, \$\{DOCUMENT_LINE_COLUMNS|UPDATE document_line SET \$\{/g)) writes.push(`document_line ${rel}:${enclosing(c, m.index)}`);
  }
  assert.deepEqual(writes.sort(), ['document_line src/core/sales/lineWriter.ts:insertDocumentLine', 'document_line src/core/sales/lineWriter.ts:updateDocumentLine', 'so_line src/core/sales/lineWriter.ts:insertSoLine'], 'the price_row_id writers');
  for (const fn of ['insertDocumentLine', 'updateDocumentLine']) assert.match(code(body('src/core/sales/lineWriter.ts', fn)), /const values = documentLineValues\(ctx, row\);/, `${fn}: the guarded values`);
  const so = code(body('src/core/sales/lineWriter.ts', 'insertSoLine'));
  assert.match(so, /const priceRowId = unitsOn\(ctx\) && typeof row\.priceRowId === 'string' \? row\.priceRowId : null;/, 'so_line: the price row is bound only with units on');
  assert.doesNotMatch(so.replace(/const priceRowId = [^;]+;/, ''), /row\.priceRowId/, 'so_line: no other read of the caller\'s price row');
  const doc = code(body('src/core/sales/lineWriter.ts', 'documentLineValues'));
  assert.deepEqual(doc.match(/[^\n]*row\.priceRowId[^\n]*/g).map((l) => l.trim()), ['hasItem && unitsOn(ctx) ? row.priceRowId : null,'], 'document_line: the price row is bound only with units on');
});

test('v4.8 (r8 m-b, E3c): the Serie run\'s kept entry names the currency its kept price is read in, the Serie\'s', () => {
  const w = world();
  const sid = w.must('create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId: w.itemId, description: 'Sirup', unit: 'box', unitNum: 12, unitDen: 1, quantityMilli: 2000, unitPriceMinor: 1211, taxCode: 'UST81' }], interval: 'monthly', anchorDate: '2026-07-16', dueDays: 30, idempotencyKey: w.key('s') }).schedule.id;
  w.set('recurring.item_price', 'item_current');
  w.set('items.units', 'off');
  w.must('run_due_recurring', {});
  const log = w.store.db.prepare('SELECT outcome, note FROM recurring_run_log WHERE workspace_id = ? AND schedule_id = ?').all(w.workspaceId, sid);
  assert.equal(log.length, 1, JSON.stringify(log));
  assert.deepEqual(JSON.parse(log[0].note ?? '{}').itemPriceKept, [{ position: 1, error: 'setting_off', currency: 'CHF' }]);
});
