// US-C00.8 (D231, K1 paper critic finding 6): every column that names a contact is in exactly one of the
// three declared classes of `CONTACT_REF_CLASSES` (repoint, resolve on read, historic).
//
// THE CHOKEPOINT, NOT AN ENUMERATION. The population is read off a fresh store's live schema by three
// independent means, because each alone misses columns:
//   1. `PRAGMA foreign_key_list` on every table: every column declared `REFERENCES contact(id)`;
//   2. the DECLARED no-FK columns below: columns that name a contact but carry no REFERENCES clause,
//      invisible to the pragma (the paper critic found five);
//   3. a NAME heuristic over every column of every table (`contact_id`, `*_contact_id`, `vendor_id`,
//      `*supplier_id`, `debtor_id`, `counterparty_id`), so a sixth undeclared one is caught by its name.
// A column the heuristic flags that is NOT a contact reference goes in `NOT_A_CONTACT_REF` with why.
//
// HOW IT BITES: add a table with a `contact_id` column (with or without REFERENCES) and this fails until
// the column is classed; drop an entry from `CONTACT_REF_CLASSES` and this fails on the column it named.

import test from 'node:test';
import assert from 'node:assert/strict';

import { CONTACT_REF_CLASSES } from '../../dist/core/sales/contactMerge.js';
import { setup } from './support.mjs';

/** Contact references with no REFERENCES clause: the pragma cannot see them. */
const DECLARED_NO_FK = [
  'mail_message.contact_id',
  'mail_thread.contact_id',
  'recurring_schedule.contact_id',
  'contact.company_contact_id',
  'dunning_item.debtor_id',
];

/** Names the heuristic matches that do not name a contact, each with the reason. */
const NOT_A_CONTACT_REF = {};

const NAME_HEURISTIC = /^(contact_id|.+_contact_id|vendor_id|.*supplier_id|debtor_id|counterparty_id)$/;

function liveSchema(store) {
  const tables = store.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((r) => r.name);
  const columns = new Set();
  const byFk = new Set();
  const byName = new Set();
  for (const t of tables) {
    for (const col of store.db.prepare(`PRAGMA table_info("${t}")`).all()) {
      columns.add(`${t}.${col.name}`);
      if (NAME_HEURISTIC.test(col.name)) byName.add(`${t}.${col.name}`);
    }
    for (const fk of store.db.prepare(`PRAGMA foreign_key_list("${t}")`).all()) {
      if (fk.table === 'contact') byFk.add(`${t}.${fk.from}`);
    }
  }
  return { tables, columns, byFk, byName };
}

test('every contact-naming column of the live schema is in exactly one class', () => {
  const { store } = setup();
  const { columns, byFk, byName } = liveSchema(store);
  assert.ok(byFk.size >= 20, `the FK pragma must see the contact references (saw ${byFk.size})`);

  const classed = CONTACT_REF_CLASSES.map((c) => `${c.table}.${c.column}`);
  const counts = new Map();
  for (const key of classed) counts.set(key, (counts.get(key) ?? 0) + 1);
  const doubled = [...counts].filter(([, n]) => n > 1).map(([k]) => k);
  assert.deepEqual(doubled, [], 'one entry per column: a status split is a `where` on the entry');

  const population = new Set([...byFk, ...DECLARED_NO_FK, ...[...byName].filter((k) => !(k in NOT_A_CONTACT_REF))]);
  const unclassed = [...population].filter((k) => !counts.has(k)).sort();
  assert.deepEqual(unclassed, [], 'a contact-naming column in none of the classes: add it to CONTACT_REF_CLASSES');

  const ghosts = classed.filter((k) => !columns.has(k)).sort();
  assert.deepEqual(ghosts, [], 'a class entry naming a column that does not exist');

  for (const k of DECLARED_NO_FK) assert.ok(columns.has(k), `declared no-FK column ${k} must exist`);
  for (const k of Object.keys(NOT_A_CONTACT_REF)) assert.ok(columns.has(k), `exempted column ${k} must exist`);
  store.close();
});

test('every class entry is well formed: a reason, readers for resolve-on-read, a valid predicate', () => {
  const { store, workspaceId } = setup();
  for (const c of CONTACT_REF_CLASSES) {
    const key = `${c.table}.${c.column}`;
    assert.ok(['repoint', 'resolve_on_read', 'historic'].includes(c.class), `${key}: class`);
    assert.ok(typeof c.reason === 'string' && c.reason.length > 0, `${key}: a reason`);
    if (c.class === 'resolve_on_read') assert.ok(c.readers.length > 0, `${key}: names its readers`);
    if (c.class === 'repoint' && c.where !== undefined) {
      assert.ok(c.otherwise !== undefined, `${key}: a status split says what the other rows are`);
      // The predicate is real SQL over the row: preparing it proves every column it names exists.
      store.db.prepare(`SELECT COUNT(*) AS n FROM ${c.table} WHERE workspace_id = ? AND (${c.where})`).get(workspaceId);
      if (c.otherwise.class === 'resolve_on_read') assert.ok(c.otherwise.readers.length > 0, `${key}: names its readers`);
    }
  }
  store.close();
});

test('the paper critic class table holds: employee repoints, bank_line_decision resolves on read, the batch item is historic', () => {
  const byKey = Object.fromEntries(CONTACT_REF_CLASSES.map((c) => [`${c.table}.${c.column}`, c]));
  assert.equal(byKey['employee.contact_id'].class, 'repoint');
  assert.equal(byKey['bank_line_decision.contact_id'].class, 'resolve_on_read');
  assert.equal(byKey['payment.counterparty_id'].class, 'resolve_on_read');
  assert.equal(byKey['payment_batch_item.vendor_id'].class, 'historic');
  assert.equal(byKey['payment_plan_line.vendor_id'].class, 'historic');
  assert.equal(byKey['vendor_bill.contact_id'].where, "status = 'draft'");
  assert.equal(byKey['vendor_bill.contact_id'].otherwise.class, 'resolve_on_read');
  assert.equal(byKey['creditor_bank_profile.contact_id'].clash, 'bank_profile');
  assert.equal(byKey['price_list.contact_id'].clash, 'price_list');
  assert.equal(byKey['supplier_item_price.supplier_contact_id'].clash, 'supplier_price');
});

// --- K1 round 2b: THE POLYMORPHIC GUARD ---------------------------------------------------------------
//
// A `(<x>_kind, <x>_id)` pair names a contact only on some rows, so neither the FK pragma nor the name
// heuristic above sees it (the vendor Skonto default, a contact's tasks and custom field values went
// unmoved by a merge). Every such pair in the live schema is either classed in `CONTACT_REF_CLASSES` on its
// id column with a `kindWhere` that names its kind column, or named below with the reason it never holds a
// contact (or is classed whole). HOW IT BITES: the mutation test drops the Skonto class and the guard names it.

/** Pairs whose every kind is a contact: classed whole on the id column, no kind predicate needed. */
const WHOLE_CONTACT_PAIRS = {
  'payment.counterparty_kind': 'COUNTERPARTY_KINDS is customer | supplier: always a contact (classed on counterparty_id)',
};

/** Pairs that never hold a contact id, each with why. */
const NOT_CONTACT_PAIRS = {
  'document_part.source_kind': 'BillingSourceKind: an order, a delivery note, a quote, time, an expense or a contract period, never a contact',
  'payment_allocation.target_kind': 'ALLOCATION_TARGET_KINDS: document | vendor_bill | dunning_fee',
  'captures.target_kind': 'CAPTURE_TARGET_KINDS: vendor_bill | expense_line',
  'payment_vat_piece.target_kind': 'the target of the payment allocation the piece belongs to: document | vendor_bill | dunning_fee (D249)',
  'payment_vat_piece.kind': 'the piece type, write_off | recovery (D249), not a target kind; target_id pairs with target_kind',
  'stored_file.entity_kind': 'moved by E00 repointFileLinks, which mergeContacts calls (the A41.3 writer guard keeps stored_file out of the class list)',
  'voice_exemplar.source_kind': 'VOICE_SOURCE_KINDS: sent_mail | document (purged by the E05 erasure hook)',
  'model_decision.subject_kind': 'the bank inbox model subject: a bank line',
  'dispatches.document_kind': 'a document kind beside document_id; the contact is dispatches.contact_id (classed)',
  'ebics_order_log.related_kind': 'a bank order: statement or payment batch',
  'managed_order_log.related_kind': 'a bank order: statement or payment batch',
  'item_block_override.line_kind': 'D299: the overridden line, po_line | dn_line | stock_movement (a line or movement id), never a contact',
  'document_part.source_kind': 'D311: what a source head stands for (an order, a delivery, a quote, time, an expense, a contract), never a contact',
  'implementation_task.owner_kind': 'OWNER_KINDS: human | agent | system (a seat, never a contact)',
  'implementation_task.evidence_kind': 'a file, check, sign-off or archive query',
  'checklist_run_item.evidence_kind': 'CHECKLIST_EVIDENCE_KINDS: files and records of a checklist',
  'file_drop_link.target_kind': 'DROP_TARGET_KINDS: journal_entry | vendor_bill | bank_txn | drafted_action',
  'capture_settlement.entity_kind': 'the booked record that took a receipt (vendor bill, expense claim, journal entry)',
  'receipt_override.target_kind': 'the booked record a receipt evidences',
  'stock_movement.ref_kind': 'what caused a stock movement (stocktake, receipt)',
  'lot_reservation_change.cause': 'why the goods of a line changed (a person, a merge, a direct delivery); cause_ref is the record that did it, never a contact',
  'asset.purchase_document_type': 'D241: the purchase document of an asset (vendor_bill or another booked record), never a contact; the supplier is asset.supplier_contact_id (classed)',
  'supplier_prepayment_release.use_kind': 'the use taken back: a refund or a write-off of an Anzahlung, never a contact',
  'hausbuch_note.scope_kind': 'a counterparty note is keyed by the BANK key (iban: / name:), never a contact id; the erasure sweeps its text',
  // K1 round 3: the pairs the wider shape finds (code critic r2 finding 1), none a contact by their enums.
  'bank_txn_link.kind': 'a bank line link: payment, journal entry or payment batch',
  'agent_call.kind': 'the trace of one call: the entity it touched, then (historic, never re-pointed)',
  'purchase_order.source_document_type': 'the sales document or requisition a PO was raised from',
  'asset_transaction.source_document_type': 'the booking document behind an asset transaction',
  'capture_settlement.kind': 'closed | override; entity_id is the booked record that took the receipt',
  // D236 Einkauf: the Veranlagungsverfügung's record and a backorder requisition's source, neither a contact.
  'procurement_evv.entity_kind': 'EVV_ENTITY_KINDS: goods_receipt | vendor_bill (the record the BAZG assessment is filed on)',
  'requisition_source.source_kind': 'a backorder requisition\'s source: sales_order_line',
  // G24 K1: the configuration ledger's source (direct | package | revert); source_ref is a package apply or the change
  // set a revert takes back, never a contact.
  // D00 US-D00.25: where an item change began, never a contact.
  'item_history.origin': 'DispatchOrigin.kind; origin_ref names a transport, a scheduler step, a rule, a Vorschlag or a plugin',
  'customer_override.entity_kind': 'D343: the document or sales_order let through with a reason, never a contact; the contact is customer_override.contact_id (classed)',
  'config_change.source': 'direct | package | revert; source_ref names a package apply or a change set, never a contact',
};

/**
 * Every discriminator/id pair of the live schema: `table.discriminatorColumn` -> the id column it scopes.
 * K1 round 3 (code critic r2 finding 1): the shape is not only `<x>_kind` + `<x>_id|<x>_ref` (that missed
 * `rate_card.scope` + `scope_ref`), so four shapes are read:
 *   - `<x>_kind` + `<x>_id` | `<x>_ref`;
 *   - `<x>` + `<x>_id` | `<x>_ref` (scope + scope_ref);
 *   - `kind` + `target_id` | `entity_ref` | `entity_id` | `ref_id`;
 *   - `<x>_type` + `<x>_id`.
 */
export function kindPairs(store) {
  const out = new Map();
  const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name);
  for (const t of tables) {
    const cols = store.db.prepare(`PRAGMA table_info("${t}")`).all().map((c) => c.name);
    const has = (c) => cols.includes(c);
    for (const c of cols) {
      let id;
      const kind = /^(.+)_kind$/.exec(c);
      const type = /^(.+)_type$/.exec(c);
      if (kind !== null) id = [`${kind[1]}_id`, `${kind[1]}_ref`].find(has);
      else if (type !== null) id = [`${type[1]}_id`].find(has);
      else if (c === 'kind') id = ['target_id', 'entity_ref', 'entity_id', 'ref_id'].find(has);
      else id = [`${c}_id`, `${c}_ref`].find(has);
      if (id !== undefined) out.set(`${t}.${c}`, id);
    }
  }
  return out;
}

/** The pairs neither classed with a kind predicate nor named. */
export function unclassedPairs(pairs, classes) {
  const missing = [];
  for (const [pair, idCol] of pairs) {
    const [table, kindCol] = pair.split('.');
    if (pair in WHOLE_CONTACT_PAIRS || pair in NOT_CONTACT_PAIRS) continue;
    const entry = classes.find((c) => c.table === table && c.column === idCol);
    if (entry === undefined || typeof entry.kindWhere !== 'string' || !entry.kindWhere.includes(kindCol)) missing.push(`${pair} -> ${idCol}`);
  }
  return missing.sort();
}

test('every polymorphic kind/id pair is classed with its kind predicate, or named as never a contact', () => {
  const { store, workspaceId } = setup();
  const pairs = kindPairs(store);
  assert.ok(pairs.size >= 20, `the scan must see the kind/id pairs (saw ${pairs.size})`);
  assert.deepEqual(unclassedPairs(pairs, CONTACT_REF_CLASSES), [], 'a kind/id pair that can name a contact: class it with kindWhere, or name it');
  const stale = [...Object.keys(WHOLE_CONTACT_PAIRS), ...Object.keys(NOT_CONTACT_PAIRS)].filter((k) => !pairs.has(k)).sort();
  assert.deepEqual(stale, [], 'a named pair the schema no longer has');
  for (const k of Object.keys(WHOLE_CONTACT_PAIRS)) {
    const [table] = k.split('.');
    assert.ok(CONTACT_REF_CLASSES.some((c) => c.table === table && c.column === pairs.get(k)), `${k}: classed whole`);
  }
  // Every kind predicate is real SQL over its row.
  for (const c of CONTACT_REF_CLASSES.filter((x) => x.kindWhere !== undefined)) {
    store.db.prepare(`SELECT COUNT(*) AS n FROM ${c.table} WHERE workspace_id = ? AND (${c.kindWhere})`).get(workspaceId);
  }
  store.close();
});

test('the polymorphic guard bites: without the Skonto class it names skonto_term', () => {
  const { store } = setup();
  const mutated = CONTACT_REF_CLASSES.filter((c) => c.table !== 'skonto_term');
  assert.deepEqual(unclassedPairs(kindPairs(store), mutated), ['skonto_term.scope_kind -> scope_id']);
  // K1 round 3: the wider shape sees `scope` + `scope_ref`; without the rate card class the guard names it.
  const noRateCard = CONTACT_REF_CLASSES.filter((c) => c.table !== 'rate_card');
  assert.deepEqual(unclassedPairs(kindPairs(store), noRateCard), ['rate_card.scope -> scope_ref']);
  const unscoped = CONTACT_REF_CLASSES.map((c) => (c.table === 'task' ? { ...c, kindWhere: undefined } : c));
  assert.deepEqual(unclassedPairs(kindPairs(store), unscoped), ['task.entity_kind -> entity_id'], 'a class without its kind predicate is not enough');
  store.close();
});
