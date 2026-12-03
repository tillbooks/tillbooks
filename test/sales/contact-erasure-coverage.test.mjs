// K1 round 2 (US-C00.9, code critic finding 3): THE PERSONAL-COLUMN GUARD the spec requires.
//
// Every personal column of `contact`, and every personal column of a contact-keyed table, is in exactly
// one of two declared lists in src/core/sales/contactMerge.ts: `ERASURE_BLANKED_FIELDS` (the erasure
// blanks, redacts, deletes or purges it) or `ERASURE_RETAINED_FIELDS` (kept as a business record, with the
// reason, and named in the erasure report). Round 1 swept the places a brief listed and missed
// `document.sent_to_email`; this guard makes the next one fail instead.
//
// THE POPULATION, read rather than listed:
//   - every column of the live `contact` table, less `CONTACT_NON_PERSONAL_COLUMNS` (ids, roles, terms);
//   - every entry of the curated PII registry `PII_COLUMNS` (src/core/landscape/sanitize.ts, the list a
//     sanitized environment copy masks) whose table is contact-keyed: a table with a column in
//     `CONTACT_REF_CLASSES`, or one of the declared `LINKED` tables reached through a decision row.
//
// HOW IT BITES: the classifier test adds a synthetic personal column and sees it flagged; dropping
// `document.sent_to_email` from `ERASURE_BLANKED_FIELDS` fails the population test on it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  CONTACT_REF_CLASSES,
  ERASURE_BLANKED_FIELDS,
  ERASURE_RETAINED_FIELDS,
  CONTACT_NON_PERSONAL_COLUMNS,
} from '../../dist/core/sales/contactMerge.js';
import { setup } from './support.mjs';

/** Tables that carry no contact column themselves but belong to one through a decision row. */
const LINKED = {
  bank_txn_detail: 'bank_line_decision.bank_txn_id names the line, bank_line_decision.contact_id the party',
  bank_txn: 'bank_line_decision.bank_txn_id names the line, bank_line_decision.contact_id the party',
  // K1 r3 (code critic r2 finding 5, owner decision b): linked to the person through the invoice it settled,
  // and through the person's bank key.
  reconciliation_match: 'reconciliation_match.invoice_id names a document of the identity',
  bank_standard: 'a Buchungsregel keyed by the person\'s bank key (iban:<IBAN>)',
};

/** The curated PII registry, read from its source (it is module-private there). */
function piiRegistry() {
  const source = readFileSync(fileURLToPath(new URL('../../src/core/landscape/sanitize.ts', import.meta.url)), 'utf8');
  const block = source.slice(source.indexOf('const PII_COLUMNS'), source.indexOf('];', source.indexOf('const PII_COLUMNS')));
  const entries = [...block.matchAll(/\{ table: '(\w+)', column: '(\w+)', category: '\w+' \}/g)].map((m) => `${m[1]}.${m[2]}`);
  assert.ok(entries.length >= 20, `the PII registry must parse (saw ${entries.length})`);
  return entries;
}

/**
 * D253 (the order-address port): since D259 the masked copy classifies columns in `maskShape.ts`, and its explicit
 * person columns (`pii(...)`) are the newer half of the registry: `sales_order.confirmation_sent_to` and
 * `purchase_order.mailed_to` live only there, so a population read from `PII_COLUMNS` alone never saw them.
 * Only the EXPLICIT entries are read; a column the mask catches by a name rule alone (`NAME_RULES`) is not in the
 * population yet (named follow-up against US-C00.9).
 */
function maskShapePii() {
  const source = readFileSync(fileURLToPath(new URL('../../src/core/landscape/maskShape.ts', import.meta.url)), 'utf8');
  const entries = [...source.matchAll(/\['(\w+)\.(\w+)', pii\('\w+'\)\]/g)].map((m) => `${m[1]}.${m[2]}`);
  assert.ok(entries.length >= 20, `the mask-shape registry must parse (saw ${entries.length})`);
  return entries;
}

/**
 * K1 round 2b: tables whose rows hold FREE TEXT about a contact through a polymorphic pair. The ones in
 * `CONTACT_REF_CLASSES` with a `kindWhere` are found from the class list; these are the ones the merge guard
 * names as not a contact id but whose rows still hold the person (a file linked to the contact, a Hausbuch
 * note keyed by the person's bank key, and that note's history).
 */
const LINKED_TEXT = {
  stored_file: 'a file linked to the contact (entity_kind contact), moved by E00 repointFileLinks',
  hausbuch_note: 'a counterparty note keyed by the person\'s IBAN or name (the bank key)',
  hausbuch_note_change: 'the append-only history of such a note',
};

/** The free-text column names a polymorphic row can hold the person in. */
const FREE_TEXT = /^(title|notes?|text|memo|comment|remark|description|reason|summary_params|value|scope_label|scope_ref|filename|tags|source_row_ref|subject|body|old_text|new_text|old_scope_json|new_scope_json)$/;

const declared = (list) => new Set(list.flatMap((f) => f.columns.map((c) => `${f.table}.${c}`)));

/** The personal columns in neither list. */
export function unclassified(population, blanked, retained) {
  return [...population].filter((k) => !blanked.has(k) && !retained.has(k)).sort();
}

function populationOf(store) {
  const contactColumns = store.db.prepare('PRAGMA table_info("contact")').all().map((c) => c.name);
  const personalOnContact = contactColumns.filter((c) => !CONTACT_NON_PERSONAL_COLUMNS.includes(c)).map((c) => `contact.${c}`);
  const keyed = new Set([...CONTACT_REF_CLASSES.map((c) => c.table), 'contact', ...Object.keys(LINKED)]);
  const pii = [...new Set([...piiRegistry(), ...maskShapePii()])].filter((k) => keyed.has(k.split('.')[0]));
  // K1 round 2b: the free text of every polymorphic table that can hold a contact.
  const polymorphic = new Set([...CONTACT_REF_CLASSES.filter((c) => c.kindWhere !== undefined).map((c) => c.table), ...Object.keys(LINKED_TEXT)]);
  // A class's own id column (`rate_card.scope_ref` holds a contact id) is the reference, never free text.
  const idColumns = new Set(CONTACT_REF_CLASSES.map((c) => `${c.table}.${c.column}`));
  const freeText = [...polymorphic].flatMap((t) =>
    store.db
      .prepare(`PRAGMA table_info("${t}")`)
      .all()
      .map((c) => c.name)
      .filter((c) => FREE_TEXT.test(c) && !idColumns.has(`${t}.${c}`))
      .map((c) => `${t}.${c}`),
  );
  // D233 x C00 (integration critic blocker): a frozen PARTY snapshot on a contact-keyed row (`*party_snapshot`,
  // JSON holding the name, the address and the email) is personal data in its own right. A template snapshot
  // (`document.rendered_template_snapshot`: ids and footer lines) is not.
  const snapshots = [...new Set(CONTACT_REF_CLASSES.map((c) => c.table))].flatMap((t) =>
    store.db
      .prepare(`PRAGMA table_info("${t}")`)
      .all()
      .map((c) => c.name)
      .filter((c) => /party_snapshot$/.test(c))
      .map((c) => `${t}.${c}`),
  );
  return { contactColumns, population: new Set([...personalOnContact, ...pii, ...freeText, ...snapshots]) };
}

test('the classifier: a personal column in neither list is flagged', () => {
  const blanked = declared(ERASURE_BLANKED_FIELDS);
  const retained = declared(ERASURE_RETAINED_FIELDS);
  assert.deepEqual(unclassified(new Set(['contact.name', 'contact.phone_mobile']), blanked, retained), ['contact.phone_mobile']);
  const withoutSentTo = new Set([...blanked].filter((k) => k !== 'document.sent_to_email'));
  assert.deepEqual(unclassified(new Set(['document.sent_to_email']), withoutSentTo, retained), ['document.sent_to_email']);
});

test('every personal column of contact and of a contact-keyed table is blanked or retained, never neither', () => {
  const { store } = setup();
  const { contactColumns, population } = populationOf(store);
  const blanked = declared(ERASURE_BLANKED_FIELDS);
  const retained = declared(ERASURE_RETAINED_FIELDS);
  assert.deepEqual(unclassified(population, blanked, retained), [], 'a personal column the erasure neither removes nor names as retained');
  const both = [...blanked].filter((k) => retained.has(k)).sort();
  assert.deepEqual(both, [], 'a column in both lists');
  for (const c of CONTACT_NON_PERSONAL_COLUMNS) assert.ok(contactColumns.includes(c), `non-personal column contact.${c} must exist`);
  // Every declared column exists, so a list entry cannot outlive its column.
  for (const key of [...blanked, ...retained]) {
    const [table, column] = key.split('.');
    const cols = store.db.prepare(`PRAGMA table_info("${table}")`).all().map((c) => c.name);
    assert.ok(cols.includes(column), `declared column ${key} must exist`);
  }
  store.close();
});

test('the reminder party snapshot is in the population and named as retained (D233 x C00)', () => {
  const { store } = setup();
  const { population } = populationOf(store);
  assert.ok(population.has('dunning_item.party_snapshot'), 'the frozen reminder party blocks are scanned');
  const retained = new Set([...declared(ERASURE_RETAINED_FIELDS)].filter((k) => k !== 'dunning_item.party_snapshot'));
  assert.ok(unclassified(population, declared(ERASURE_BLANKED_FIELDS), retained).includes('dunning_item.party_snapshot'), 'it bites without the entry');
  store.close();
});

test('the order addresses are in the population and classified (D253, read from the mask-shape registry)', () => {
  const { store } = setup();
  const { population } = populationOf(store);
  const keys = ['purchase_order.mailed_to', 'purchase_order.deliver_to_text', 'sales_order.confirmation_sent_to', 'sales_order.delivery_address'];
  for (const k of keys) assert.ok(population.has(k), `${k} is in the scanned population`);
  // It bites: without the order entries in either list, each is flagged.
  const blanked = new Set([...declared(ERASURE_BLANKED_FIELDS)].filter((k) => !keys.includes(k)));
  const retained = new Set([...declared(ERASURE_RETAINED_FIELDS)].filter((k) => !keys.includes(k)));
  assert.deepEqual(unclassified(population, blanked, retained), [...keys].sort());
  store.close();
});

test('the polymorphic free-text population is real: tasks, custom fields, notifications, files, notes', () => {
  const { store } = setup();
  const { population } = populationOf(store);
  for (const k of ['task.title', 'task.notes', 'custom_field_value.value', 'inbox_item.summary_params', 'stored_file.title', 'hausbuch_note.text', 'hausbuch_note_change.old_text', 'migration_step_row.source_row_ref']) {
    assert.ok(population.has(k), `${k} is in the scanned population`);
  }
  // It bites: without the task entry in the blanked list, the task text is flagged.
  const blanked = new Set([...declared(ERASURE_BLANKED_FIELDS)].filter((k) => !k.startsWith('task.')));
  assert.deepEqual(unclassified(population, blanked, declared(ERASURE_RETAINED_FIELDS)), ['task.notes', 'task.title']);
  store.close();
});
