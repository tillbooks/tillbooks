/**
 * A10 US-A10.18 (slice S5a, D232): `duplicate_document`, and the COLUMN ALLOWLIST that keeps it honest.
 *
 * The allowlist classifies EVERY column of `document` and `document_line`, read from the live schema,
 * per purpose (a repeat, a correction). A column added later fails the first test until someone decides
 * whether a duplicate copies it, which is the point: the list of what never travels (number, snapshot,
 * payment state, token, picks, links) cannot silently grow a hole. Fixtures are synthetic.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { seedTaxCodes } from '../../dist/core/vat/index.js';
import { getAction } from '../../dist/api/registry.js';
import { planDuplicate, duplicateDocument } from '../../dist/core/sales/index.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

const AT = '2026-07-16T00:00:00.000Z';

/**
 * What a duplicate does with each column. `copy`: the new draft carries the source's value. `keep`
 * (correction only): kept. `fresh`: the new draft gets its own value (id, created_at, status...).
 * `never`: not copied (NULL or the column default on the new draft). Per purpose, `[repeat, correction]`.
 */
const DOCUMENT_COLUMNS = {
  id: ['fresh', 'fresh'],
  workspace_id: ['copy', 'copy'],
  type: ['copy', 'copy'],
  number: ['never', 'never'],
  status: ['fresh', 'fresh'],
  contact_id: ['copy', 'copy'],
  currency: ['copy', 'copy'],
  source_document_id: ['never', 'never'],
  posted_entry_id: ['never', 'never'],
  subtotal_minor: ['fresh', 'fresh'],
  tax_minor: ['never', 'never'],
  total_minor: ['fresh', 'fresh'],
  issue_date: ['never', 'never'],
  due_date: ['never', 'never'],
  notes: ['copy', 'copy'],
  created_at: ['fresh', 'fresh'],
  origin: ['never', 'never'],
  order_effect: ['never', 'never'],
  sent_to_email: ['never', 'never'],
  credited_document_id: ['never', 'never'],
  supply_date: ['never', 'keep'],
  valid_until: ['copy', 'copy'],
  deal_id: ['never', 'never'],
  intro: ['copy', 'copy'],
  outro: ['copy', 'copy'],
  version: ['never', 'never'],
  supersedes_id: ['never', 'never'],
  accept_token_hash: ['never', 'never'],
  accepted_by: ['never', 'never'],
  decline_reason: ['never', 'never'],
  accepted_selection: ['never', 'never'],
  rendered_template_id: ['never', 'never'],
  rendered_template_snapshot: ['never', 'never'],
  // D235 W1 (US-D03.18): the Zahlungsfrist an invoice from a sales order carries; a duplicate is no longer the
  // order's invoice, so it takes the contact's terms again.
  payment_terms_days: ['never', 'never'],
  // A00 §12: the rule that counts those days, one pair with them.
  payment_terms_rule: ['never', 'never'],
  // A10 US-A10.10 (D315): the document's title and the customer's reference are its texts.
  title: ['copy', 'copy'],
  customer_reference: ['copy', 'copy'],
  // A11 US-A11.33: the cost centre of a sale goes along with every copy, on the document and on the line.
  cost_center_id: ['copy', 'copy'],
  draft_version: ['never', 'never'],
  // G21 US-G21.9: the rate an open item was taken over at from another system; a copy is a new document of today.
  migrated_fx_rate: ['never', 'never'],
};
const LINE_COLUMNS = {
  id: ['fresh', 'fresh'],
  document_id: ['fresh', 'fresh'],
  workspace_id: ['copy', 'copy'],
  position: ['copy', 'copy'],
  item_id: ['copy', 'copy'],
  description: ['copy', 'copy'],
  quantity_milli: ['copy', 'copy'],
  unit_price_minor: ['copy', 'copy'],
  line_total_minor: ['copy', 'copy'],
  tax_code: ['copy', 'copy'],
  supply_date: ['never', 'keep'],
  // D232 S3a: the service period end travels with its start: dropped on a repeat, kept on a correction.
  supply_period_end: ['never', 'keep'],
  credited_line_position: ['never', 'never'],
  revenue_account_id: ['never', 'never'],
  optional: ['copy', 'copy'],
  source_line_position: ['never', 'never'],
  filled_from_item_at: ['never', 'never'],
  // D00 S4a: a set line's basis is judged again when the set is filled on the new document.
  set_basis: ['never', 'never'],
  // D239 (pj-acct-revenue): the service account a B02-generated hours line books. Written by B02's generation
  // only and NULL everywhere else (billing/schema.ts): a duplicate claims no hours, so its line is a free line
  // and books like one (the item's account, else invoices.default_revenue_account). The correction purpose
  // (A11 S1b, refused at the verb today) re-decides this when it lands: its credit note reverses on the issued
  // line's revenue_account_id stamp, so a correction that should book the same account must carry it then.
  account_override_id: ['never', 'never'],
  // D00 US-D00.54 / .56: a copy is never a fill (no filled values) and never an issue (no cost stamp).
  filled_price_minor: ['never', 'never'],
  filled_tax_code: ['never', 'never'],
  filled_account_id: ['never', 'never'],
  cost_price_minor: ['never', 'never'],
  cost_source: ['never', 'never'],
  // D00 G1 (R1, critic F2): the unit stamp and the price row travel with the line (src/core/sales/lineCopy.ts).
  unit: ['copy', 'copy'],
  unit_num: ['copy', 'copy'],
  unit_den: ['copy', 'copy'],
  price_row_id: ['copy', 'copy'],
  // A10 US-A10.28, US-A10.29: a line still waits for its price on the copy, and a price keeps saying where it came from.
  price_open: ['copy', 'copy'],
  price_origin: ['copy', 'copy'],
  // D04.2: the copy keeps what its price was made of.
  price_trace_id: ['copy', 'copy'],
  // V7: the copy means the account its source meant (`invoices.draft_account_copy` = source).
  written_account_id: ['copy', 'copy'],
  // N37: only a credit note's line has it.
  skonto_minor: ['never', 'never'],
  // D04.3a: the discount of a line goes along with its price.
  discount_kind: ['copy', 'copy'],
  discount_value: ['copy', 'copy'],
  discount_qty: ['copy', 'copy'],
  // A10 US-A10.32: what a line was agreed at goes along; why an invoice departed from it is that invoice's own.
  agreed_price_minor: ['copy', 'copy'],
  agreed_unit: ['copy', 'copy'],
  agreed_unit_num: ['copy', 'copy'],
  agreed_unit_den: ['copy', 'copy'],
  agreed_deviation_reason: ['never', 'never'],
  cost_center_id: ['copy', 'copy'],
};

function setup() {
  const clock = fixedClock(AT);
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  const make = (name) => {
    const workspaceId = createWorkspace({ store, clock, ids }, { name }).workspaceId;
    pinLegacyIssue(store.db, workspaceId); // Verkauf S1a (D232): an existing book (U3), this suite is not about the preflight
    const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids });
    seedTaxCodes(ctx);
    store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll' WHERE id = ?").run(workspaceId);
    const contactId = `ct_${name}`;
    store.db
      .prepare(
        `INSERT INTO contact (id, workspace_id, party_role, name, default_currency, payment_terms_days, created_at)
         VALUES (?, ?, 'customer', 'Atelier Feldmann GmbH', 'CHF', 30, ?)`,
      )
      .run(contactId, workspaceId, AT);
    const run = (verb, input) => getAction(verb).run(ctx, { workspaceId, ...input });
    return { ctx, workspaceId, contactId, run };
  };
  return { store, ...make('A'), second: () => make('B') };
}

const columnsOf = (store, table) => store.db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name).sort();

test('the allowlist classifies every column of document and document_line (a new column fails here)', () => {
  const { store } = setup();
  assert.deepEqual(columnsOf(store, 'document'), Object.keys(DOCUMENT_COLUMNS).sort(), 'classify the new document column in DOCUMENT_COLUMNS');
  assert.deepEqual(columnsOf(store, 'document_line'), Object.keys(LINE_COLUMNS).sort(), 'classify the new line column in LINE_COLUMNS');
});

/** A source of each type with every copyable column set, issued so the never-columns carry values. */
function richQuote(store, run, contactId) {
  const q = run('quotes_create', {
    contactId,
    validUntil: '2026-12-31',
    intro: 'Gerne offerieren wir',
    outro: 'Freundliche Grüsse',
    lines: [
      { description: 'Konzept', quantityMilli: 1500, unitPriceMinor: 100000, taxCode: 'UST81', supplyDate: '2026-07-01', supplyPeriodEnd: '2026-07-31', discount: { percentBp: 250 } },
      { description: 'Option', unitPriceMinor: 5000, taxCode: 'UST81', optional: true },
    ],
  });
  store.db.prepare("UPDATE document SET notes = 'intern', supply_date = '2026-07-02' WHERE id = ?").run(q.document.id);
  const { costCenterId } = run('create_cost_center', { code: 'WERK', name: 'Werkstatt' });
  store.db.prepare('UPDATE document SET cost_center_id = ? WHERE id = ?').run(costCenterId, q.document.id);
  store.db.prepare('UPDATE document_line SET cost_center_id = ? WHERE document_id = ? AND position = 1').run(costCenterId, q.document.id);
  assert.ok(run('quotes_send', { quoteId: q.document.id, idempotencyKey: 's' }).ok);
  assert.ok(run('quotes_accept', { quoteId: q.document.id, actor: 'user_1', pickedOptions: [2], idempotencyKey: 'a' }).ok);
  return q.document.id;
}

function assertDuplicate(store, sourceId, copyId, purposeIndex) {
  const src = store.db.prepare('SELECT * FROM document WHERE id = ?').get(sourceId);
  const dup = store.db.prepare('SELECT * FROM document WHERE id = ?').get(copyId);
  for (const [column, rule] of Object.entries(DOCUMENT_COLUMNS)) {
    const r = rule[purposeIndex];
    if (r === 'copy' || r === 'keep') {
      if (column === 'valid_until') continue; // copied only while ahead, asserted on its own below
      assert.deepEqual(dup[column], src[column], `document.${column} is copied`);
    }
    if (r === 'never' && src[column] !== null && !['origin', 'version', 'draft_version', 'tax_minor'].includes(column)) {
      assert.notDeepEqual(dup[column], src[column], `document.${column} must not travel`);
    }
  }
  assert.equal(dup.status, 'draft');
  assert.equal(dup.number, null);
  assert.equal(dup.version, 1);
  assert.equal(dup.draft_version, 1);
  assert.equal(dup.origin, 'native');
  const srcLines = store.db.prepare('SELECT * FROM document_line WHERE document_id = ? ORDER BY position').all(sourceId);
  const dupLines = store.db.prepare('SELECT * FROM document_line WHERE document_id = ? ORDER BY position').all(copyId);
  assert.equal(dupLines.length, srcLines.length);
  srcLines.forEach((s, i) => {
    for (const [column, rule] of Object.entries(LINE_COLUMNS)) {
      const r = rule[purposeIndex];
      if (r === 'copy' || r === 'keep') assert.deepEqual(dupLines[i][column], s[column], `document_line.${column} is copied`);
      if (r === 'never' && s[column] !== null) assert.equal(dupLines[i][column], null, `document_line.${column} must not travel`);
    }
  });
}

test('a repeat of a quote copies exactly the allowlist and nothing else', () => {
  const { store, run, contactId } = setup();
  const src = richQuote(store, run, contactId);
  const dup = run('duplicate_document', { documentId: src, idempotencyKey: 'd' });
  assert.ok(dup.ok, JSON.stringify(dup));
  assert.equal(dup.duplicatedFromId, src);
  assertDuplicate(store, src, dup.document.id, 0);
  const row = store.db.prepare('SELECT valid_until, supply_date, accepted_selection, deal_id FROM document WHERE id = ?').get(dup.document.id);
  assert.deepEqual({ ...row }, { valid_until: '2026-12-31', supply_date: null, accepted_selection: null, deal_id: null });
  assert.deepEqual(dup.lines.map((l) => l.supplyDate), [null, null], 'a repeat job is a new supply');
  assert.deepEqual(dup.lines.map((l) => l.supplyPeriodEnd), [null, null], 'a repeat drops the service period with its start');
  assert.deepEqual(dup.lines.map((l) => l.optional), [false, true]);
  assert.equal(dup.document.totalMinor, 146250, 'the option still counts in no total');
});

test('the correction purpose keeps the Leistungsdatum and the copied prices (refused at the verb until S1b)', () => {
  const { ctx, store, run, contactId } = setup();
  const src = richQuote(store, run, contactId);
  const plan = planDuplicate(ctx, src, 'correction', 'current');
  assert.ok(plan.ok, JSON.stringify(plan));
  assert.equal(plan.create.supplyDate, '2026-07-02');
  assert.deepEqual(plan.create.lines.map((l) => l.supplyDate), ['2026-07-01', null]);
  assert.deepEqual(plan.create.lines.map((l) => l.supplyPeriodEnd ?? null), ['2026-07-31', null], 'a correction keeps the service period end');
  assert.deepEqual(plan.create.lines.map((l) => l.unitPriceMinor), [100000, 5000], 'the price mode does not apply');
  assert.equal(plan.create.dueDate, null, 'only the terms are re-read, at issue');
  const refused = run('duplicate_document', { documentId: src, correctsDocumentId: src, idempotencyKey: 'c' });
  assert.equal(refused.error, 'not_available');
});

test('every type but a credit note duplicates; a credit note refuses invalid_type (credit_note_is_derived)', () => {
  const { store, run, contactId } = setup();
  for (const type of ['invoice', 'order', 'quote']) {
    const d = run('create_document', { type, contactId, notes: 'n', lines: [{ description: 'Arbeit', unitPriceMinor: 1000, taxCode: 'UST81' }] });
    const dup = run('duplicate_document', { documentId: d.document.id, idempotencyKey: `d-${type}` });
    assert.ok(dup.ok, `${type}: ${JSON.stringify(dup)}`);
    assert.equal(dup.document.type, type);
    assertDuplicate(store, d.document.id, dup.document.id, 0);
  }
  const cn = run('create_document', { type: 'credit_note', contactId, lines: [{ unitPriceMinor: 1000 }] });
  const refused = run('duplicate_document', { documentId: cn.document.id });
  assert.equal(refused.error, 'invalid_type');
  assert.equal(refused.reason, 'credit_note_is_derived');
});

test('an issued invoice duplicates into a draft with no number, posting or dates', () => {
  const { store, run, contactId } = setup();
  const inv = run('create_document', { type: 'invoice', contactId, supplyDate: '2026-07-10', lines: [{ description: 'Arbeit', unitPriceMinor: 20000, taxCode: 'UST81' }] });
  assert.ok(run('issue_invoice', { invoiceId: inv.document.id, idempotencyKey: 'i' }).ok);
  const dup = run('duplicate_document', { documentId: inv.document.id, idempotencyKey: 'd' });
  assert.ok(dup.ok, JSON.stringify(dup));
  assertDuplicate(store, inv.document.id, dup.document.id, 0);
  assert.equal(dup.document.postedEntryId, null);
  assert.equal(dup.document.issueDate, null);
});

test('replay with the key returns the first duplicate and adds no rows; the key is scoped by source', () => {
  const { ctx, store, workspaceId, run, contactId } = setup();
  const a = run('create_document', { type: 'invoice', contactId, lines: [{ unitPriceMinor: 1000 }] });
  const b = run('create_document', { type: 'invoice', contactId, lines: [{ unitPriceMinor: 2000 }] });
  const first = run('duplicate_document', { documentId: a.document.id, idempotencyKey: 'same' });
  const n = store.db.prepare('SELECT COUNT(*) AS n FROM document WHERE workspace_id = ?').get(workspaceId).n;
  const again = run('duplicate_document', { documentId: a.document.id, idempotencyKey: 'same' });
  assert.equal(again.document.id, first.document.id);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM document WHERE workspace_id = ?').get(workspaceId).n, n);
  // At the boundary the same key with another documentId is a conflict (N01), never a silent replay ...
  assert.equal(run('duplicate_document', { documentId: b.document.id, idempotencyKey: 'same' }).error, 'idempotency_key_conflict');
  // ... and the engine scopes the key by source, so an in-process caller reusing it makes b's own copy.
  const other = duplicateDocument(ctx, { documentId: b.document.id, idempotencyKey: 'same' });
  assert.notEqual(other.document.id, first.document.id);
  assert.equal(other.document.totalMinor, 2000);
});

test('a validity that has passed is not copied; the duplicate is never born expired', () => {
  const { store, run, contactId } = setup();
  const q = run('quotes_create', { contactId, validUntil: '2026-08-01', lines: [{ unitPriceMinor: 1000 }] });
  store.db.prepare("UPDATE document SET valid_until = '2026-01-31' WHERE id = ?").run(q.document.id);
  const dup = run('duplicate_document', { documentId: q.document.id, idempotencyKey: 'd' });
  assert.equal(store.db.prepare('SELECT valid_until FROM document WHERE id = ?').get(dup.document.id).valid_until, null);
});

test('a merged contact refuses contact_merged naming the survivor', () => {
  const { store, run, contactId, workspaceId } = setup();
  const d = run('create_document', { type: 'invoice', contactId, lines: [{ unitPriceMinor: 1000 }] });
  store.db
    .prepare("INSERT INTO contact (id, workspace_id, party_role, name, default_currency, payment_terms_days, created_at) VALUES ('ct_live', ?, 'customer', 'Atelier Feldmann GmbH', 'CHF', 30, ?)")
    .run(workspaceId, AT);
  store.db.prepare("UPDATE contact SET merged_into_id = 'ct_live' WHERE id = ?").run(contactId);
  const r = run('duplicate_document', { documentId: d.document.id });
  assert.equal(r.error, 'contact_merged');
  assert.equal(r.survivorId, 'ct_live');
});

test('documents.duplicate.prices = current re-prices item lines; a free line keeps its price', () => {
  const { store, run, contactId } = setup();
  const item = run('create_item', { name: 'Beratungsstunde', defaultUnitPriceMinor: 15000, defaultTaxCode: 'UST81', idempotencyKey: 'it' });
  assert.ok(item.ok, JSON.stringify(item));
  const itemId = item.item?.id ?? item.id;
  const d = run('create_document', {
    type: 'invoice',
    contactId,
    lines: [
      { itemId, unitPriceMinor: 12000, taxCode: 'UST81' },
      { description: 'Spesen', unitPriceMinor: 3000 },
    ],
  });
  const asCopied = run('duplicate_document', { documentId: d.document.id, idempotencyKey: 'a' });
  assert.deepEqual(asCopied.lines.map((l) => l.unitPriceMinor), [12000, 3000], 'decision 14: as copied by default');
  assert.ok(run('settings_set', { key: 'documents.duplicate.prices', value: 'current', idempotencyKey: 's' }).ok);
  const current = run('duplicate_document', { documentId: d.document.id, idempotencyKey: 'b' });
  assert.deepEqual(current.lines.map((l) => l.unitPriceMinor), [15000, 3000]);
  void store;
});

test('§H-TENANT: a foreign document answers not_found, the same as an unknown one', () => {
  const { run, contactId, second } = setup();
  const d = run('create_document', { type: 'invoice', contactId, lines: [{ unitPriceMinor: 1000 }] });
  const other = second();
  assert.equal(other.run('duplicate_document', { documentId: d.document.id }).error, 'not_found');
  assert.equal(other.run('duplicate_document', { documentId: 'doc_nope' }).error, 'not_found');
});

test('critic 5: prices = current keeps the copied price when the item is priced in another currency', () => {
  const { run, contactId } = setup();
  const item = run('create_item', { name: 'Lizenz', defaultUnitPriceMinor: 15000, defaultTaxCode: 'UST81', idempotencyKey: 'it' });
  const itemId = item.item?.id ?? item.id;
  const d = run('create_document', { type: 'invoice', contactId, currency: 'EUR', lines: [{ itemId, unitPriceMinor: 11000, taxCode: 'UST81' }] });
  assert.ok(d.ok, JSON.stringify(d));
  assert.ok(run('settings_set', { key: 'documents.duplicate.prices', value: 'current', idempotencyKey: 's' }).ok);
  const dup = run('duplicate_document', { documentId: d.document.id, idempotencyKey: 'd' });
  assert.ok(dup.ok, JSON.stringify(dup));
  assert.equal(dup.document.currency, 'EUR');
  assert.deepEqual(dup.lines.map((l) => l.unitPriceMinor), [11000], 'a CHF price never lands on a EUR document');
});
