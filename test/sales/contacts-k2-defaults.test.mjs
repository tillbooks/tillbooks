// C00 US-C00.10, money slice K2 (D231): contact defaults into documents.
//
// Three defects, each pinned here on ROWS, never on a returned id alone:
//  - use-currency: a new document without a currency takes the contact's currency
//    (`contacts.document_currency` = `contact`, the default), `base` keeps the base currency, an
//    explicit currency always wins, and a CHF book sees no change. The same resolver serves the A10
//    document, the C02 quote (it rides createDocument) and the D03 sales order.
//  - io-cols: the import carries every create_contact field (street, house number, country, currency,
//    terms), and a currency outside A06 or terms outside 0 to 365 refuse the file with
//    `invalid_import_row` naming row and field, committing nothing.
//  - use-tombstone: a merged tombstone refuses `contact_merged` naming the survivor; an archived
//    contact warns `contact_archived` and is accepted only with an audited override reason.
//
// The money-path invariants: a draft create posts NOTHING (no journal row: posted entries stay
// append-only because none is written here); a keyed create is idempotent on ROWS (one document, one
// timeline note, one audit row on a replay); §H-TENANT (a neighbour's contact is invisible: refused as
// a reference, and its currency never leaks into a document). Fixtures are synthetic by construction.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createContact,
  archiveContact,
  mergeContacts,
  importContacts,
  createDocument,
  createQuote,
  createSalesOrder,
} from '../../dist/core/sales/index.js';
import { documentCurrencyFor, contactDocumentGuard } from '../../dist/core/sales/contact.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { setup, newWorkspace } from './support.mjs';
import { book } from './line-fill-support.mjs';

const OSTERMANN = 'Kanzleibedarf Ostermann KG';
const LINE = [{ description: 'Ordner A4', unitPriceMinor: 1250 }];

function must(result, what) {
  assert.equal(result.ok, true, `${what}: ${JSON.stringify(result)}`);
  return result;
}

function eurContact(ctx, extra = {}) {
  return must(
    createContact(ctx, { partyRole: 'vendor', name: OSTERMANN, defaultCurrency: 'EUR', ...extra }),
    'EUR contact',
  ).contact.id;
}

function count(store, sql, ...params) {
  return store.db.prepare(sql).get(...params).n;
}

const docRows = (store, ws) => count(store, 'SELECT COUNT(*) AS n FROM document WHERE workspace_id = ?', ws);
const journalRows = (store, ws) => count(store, 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?', ws);

// --- use-currency -----------------------------------------------------------------------------------

test('K2 use-currency: a document for a EUR contact without a currency is EUR, and posts nothing', () => {
  const { ctx, store, workspaceId } = setup();
  const contactId = eurContact(ctx);
  const journalBefore = journalRows(store, workspaceId);
  const doc = must(createDocument(ctx, { type: 'invoice', contactId, lines: LINE }), 'create');
  assert.equal(doc.document.currency, 'EUR');
  const stored = store.db.prepare('SELECT currency FROM document WHERE workspace_id = ? AND id = ?').get(workspaceId, doc.document.id);
  assert.equal(stored.currency, 'EUR', 'the ROW says EUR, not only the answer');
  assert.equal(journalRows(store, workspaceId), journalBefore, 'a draft posts no journal entry');
});

test('K2 use-currency: an explicit currency always wins', () => {
  const { ctx } = setup();
  const contactId = eurContact(ctx);
  const doc = must(createDocument(ctx, { type: 'invoice', contactId, currency: 'CHF', lines: LINE }), 'create');
  assert.equal(doc.document.currency, 'CHF');
});

test('K2 use-currency: with contacts.document_currency at base the document takes CHF', () => {
  const { ctx } = setup();
  const contactId = eurContact(ctx);
  must(settingsSet(ctx, { key: 'contacts.document_currency', value: 'base', reason: 'Alles in Franken', idempotencyKey: 'k2-s1' }), 'setting');
  assert.equal(documentCurrencyFor(ctx, contactId), 'CHF');
  const doc = must(createDocument(ctx, { type: 'invoice', contactId, lines: LINE }), 'create');
  assert.equal(doc.document.currency, 'CHF');
});

test('K2 use-currency: a CHF book sees no change (a contact created without a currency is CHF)', () => {
  const { ctx } = setup();
  const chf = must(createContact(ctx, { partyRole: 'customer', name: 'Papeterie Lindenhof GmbH' }), 'contact').contact.id;
  assert.equal(documentCurrencyFor(ctx, chf), 'CHF');
  assert.equal(documentCurrencyFor(ctx, null), 'CHF', 'no contact: the base currency');
  assert.equal(documentCurrencyFor(ctx, 'contact_does_not_exist'), 'CHF', 'an unknown id: the base currency');
  const doc = must(createDocument(ctx, { type: 'invoice', contactId: chf, lines: LINE }), 'create');
  assert.equal(doc.document.currency, 'CHF');
  const bare = must(createDocument(ctx, { type: 'invoice', lines: LINE }), 'create without contact');
  assert.equal(bare.document.currency, 'CHF');
});

test('K2 use-currency: the quote (C02) and the sales order (D03) take the same default', () => {
  const { ctx } = setup();
  const contactId = eurContact(ctx, { partyRole: 'customer' });
  const quote = must(createQuote(ctx, { contactId, lines: LINE }), 'quote');
  assert.equal(quote.document.currency, 'EUR');
  const order = must(createSalesOrder(ctx, { contactId, lines: LINE }), 'order');
  assert.equal(order.salesOrder.currency, 'EUR', JSON.stringify(order.salesOrder));
  const chfOrder = must(createSalesOrder(ctx, { contactId, currency: 'CHF', lines: LINE }), 'order chf');
  assert.equal(chfOrder.salesOrder.currency, 'CHF');
});

test('K2 use-currency §H-TENANT: a neighbour\'s EUR contact neither resolves nor leaks its currency', () => {
  const { ctx, deps, store, workspaceId } = setup();
  const other = newWorkspace(deps, 'Nachbar GmbH');
  const foreign = eurContact(other);
  assert.equal(documentCurrencyFor(ctx, foreign), 'CHF', 'the neighbour\'s currency is not read');
  const before = docRows(store, workspaceId);
  const refused = createDocument(ctx, { type: 'invoice', contactId: foreign, lines: LINE });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'invalid_reference');
  assert.equal(docRows(store, workspaceId), before, 'nothing written');
  assert.equal(contactDocumentGuard(ctx, foreign, undefined), null, 'the guard reads only this tenant');
});

// --- use-tombstone ----------------------------------------------------------------------------------

test('K2 use-tombstone: a merged tombstone is refused and names the survivor, nothing written', () => {
  const { ctx, store, workspaceId } = setup();
  const survivor = eurContact(ctx);
  const duplicate = must(createContact(ctx, { partyRole: 'vendor', name: 'Ostermann Kanzleibedarf' }), 'dup').contact.id;
  must(mergeContacts(ctx, { sourceId: duplicate, targetId: survivor, idempotencyKey: 'k2-m1' }), 'merge');
  const before = docRows(store, workspaceId);
  const refused = createDocument(ctx, { type: 'invoice', contactId: duplicate, lines: LINE });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'contact_merged');
  assert.equal(refused.survivorId, survivor);
  assert.equal(refused.field, 'contactId');
  // An override reason does not open a tombstone: only an archived contact is overridable.
  const stillRefused = createDocument(ctx, { type: 'invoice', contactId: duplicate, lines: LINE, overrideReason: 'trotzdem' });
  assert.equal(stillRefused.error, 'contact_merged');
  const quote = createQuote(ctx, { contactId: duplicate, lines: LINE });
  assert.equal(quote.error, 'contact_merged', 'the quote rides createDocument');
  assert.equal(docRows(store, workspaceId), before, 'no document row for a tombstone');
});

test('K2 use-tombstone: an archived contact warns and is accepted only with an audited reason', () => {
  const { ctx, store, workspaceId } = setup();
  const contactId = eurContact(ctx);
  must(archiveContact(ctx, { contactId }), 'archive');
  const before = docRows(store, workspaceId);

  const warned = createDocument(ctx, { type: 'invoice', contactId, lines: LINE });
  assert.equal(warned.ok, false);
  assert.equal(warned.error, 'contact_archived');
  assert.equal(warned.warning, true);
  assert.equal(warned.overrideWith, 'overrideReason');
  const blank = createDocument(ctx, { type: 'invoice', contactId, lines: LINE, overrideReason: '   ' });
  assert.equal(blank.error, 'contact_archived', 'a blank reason is no reason');
  const tooLong = createDocument(ctx, { type: 'invoice', contactId, lines: LINE, overrideReason: 'x'.repeat(501) });
  assert.equal(tooLong.error, 'invalid_input');
  assert.equal(tooLong.field, 'overrideReason');
  assert.equal(docRows(store, workspaceId), before, 'a warning writes nothing');

  const notesBefore = count(store, "SELECT COUNT(*) AS n FROM contact_activity WHERE workspace_id = ? AND contact_id = ? AND kind = 'note'", workspaceId, contactId);
  const accepted = must(
    createDocument(ctx, { type: 'invoice', contactId, lines: LINE, overrideReason: 'Letzte Lieferung vor der Auflösung', idempotencyKey: 'k2-arch-1' }),
    'override',
  );
  assert.deepEqual(accepted.warnings, [{ code: 'contact_archived', contactId, overrideReason: 'Letzte Lieferung vor der Auflösung' }]);
  assert.equal(accepted.document.currency, 'EUR');
  const docId = accepted.document.id;

  const notes = store.db
    .prepare("SELECT body, user_id FROM contact_activity WHERE workspace_id = ? AND contact_id = ? AND kind = 'note'")
    .all(workspaceId, contactId);
  assert.equal(notes.length, notesBefore + 1, 'the reason is on the contact timeline');
  assert.ok(notes.at(-1).body.includes('Letzte Lieferung vor der Auflösung'));
  assert.ok(notes.at(-1).body.includes(docId));
  assert.equal(notes.at(-1).user_id, 'user_1', 'who gave the reason');
  const audits = store.db
    .prepare("SELECT actor FROM audit_log WHERE workspace_id = ? AND entity_kind = 'document' AND entity_id = ? AND action = 'contact_archived_override'")
    .all(workspaceId, docId);
  assert.equal(audits.length, 1, 'the override is on the audit chain');

  // Idempotent on ROWS: the same key replays the answer and writes no second document, note or audit row.
  const replay = must(
    createDocument(ctx, { type: 'invoice', contactId, lines: LINE, overrideReason: 'Letzte Lieferung vor der Auflösung', idempotencyKey: 'k2-arch-1' }),
    'replay',
  );
  assert.equal(replay.document.id, docId);
  assert.equal(docRows(store, workspaceId), before + 1);
  assert.equal(
    count(store, "SELECT COUNT(*) AS n FROM contact_activity WHERE workspace_id = ? AND contact_id = ? AND kind = 'note'", workspaceId, contactId),
    notesBefore + 1,
  );
  assert.equal(
    count(store, "SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND action = 'contact_archived_override'", workspaceId),
    1,
  );
});

test('K2 use-tombstone: a live contact needs no reason, and a given one is not recorded', () => {
  const { ctx, store, workspaceId } = setup();
  const contactId = eurContact(ctx);
  const doc = must(createDocument(ctx, { type: 'invoice', contactId, lines: LINE, overrideReason: 'unnötig' }), 'create');
  assert.equal(doc.warnings, undefined);
  assert.equal(count(store, "SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND action = 'contact_archived_override'", workspaceId), 0);
});

// --- io-cols ----------------------------------------------------------------------------------------

test('K2 io-cols: a file with street, house number, country, currency and terms imports every one', () => {
  const { ctx, store, workspaceId } = setup();
  const imported = must(
    importContacts(ctx, {
      rows: [
        {
          partyRole: 'vendor',
          name: OSTERMANN,
          address: { street: 'Hafenstrasse', houseNo: '12a', zip: '20457', city: 'Hamburg', country: 'DE' },
          defaultCurrency: 'EUR',
          paymentTermsDays: 45,
          lang: 'en',
        },
      ],
      idempotencyKey: 'k2-imp-1',
    }),
    'import',
  );
  assert.equal(imported.created, 1);
  const row = store.db
    .prepare('SELECT * FROM contact WHERE workspace_id = ? AND id = ?')
    .get(workspaceId, imported.createdIds[0]);
  assert.equal(row.address_street, 'Hafenstrasse');
  assert.equal(row.address_house_no, '12a');
  assert.equal(row.address_country, 'DE');
  assert.equal(row.address_zip, '20457');
  assert.equal(row.address_city, 'Hamburg');
  assert.equal(row.default_currency, 'EUR');
  assert.equal(row.payment_terms_days, 45);
  assert.equal(row.lang, 'en');
  // And the imported currency is what a new document takes.
  const doc = must(createDocument(ctx, { type: 'invoice', contactId: row.id, lines: LINE }), 'doc');
  assert.equal(doc.document.currency, 'EUR');
});

test('K2 io-cols: a currency outside A06 refuses the file naming row and field, nothing committed', () => {
  const { ctx, store, workspaceId } = setup();
  const before = count(store, 'SELECT COUNT(*) AS n FROM contact WHERE workspace_id = ?', workspaceId);
  const refused = importContacts(ctx, {
    rows: [
      { partyRole: 'customer', name: 'Papeterie Lindenhof GmbH', defaultCurrency: 'CHF' },
      { partyRole: 'vendor', name: OSTERMANN, defaultCurrency: 'GBP' },
    ],
    idempotencyKey: 'k2-imp-2',
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'invalid_import_row');
  assert.equal(refused.row, 1);
  assert.equal(refused.field, 'defaultCurrency');
  assert.equal(count(store, 'SELECT COUNT(*) AS n FROM contact WHERE workspace_id = ?', workspaceId), before, 'row 0 was not committed either');
});

test('K2 io-cols: terms outside 0 to 365 refuse the file naming row and field, nothing committed', () => {
  const { ctx, store, workspaceId } = setup();
  const before = count(store, 'SELECT COUNT(*) AS n FROM contact WHERE workspace_id = ?', workspaceId);
  for (const [value, key] of [[366, 'a'], [-1, 'b'], [10.5, 'c'], ['30 Tage', 'd']]) {
    const refused = importContacts(ctx, {
      rows: [
        { partyRole: 'customer', name: 'Papeterie Lindenhof GmbH', paymentTermsDays: 30 },
        { partyRole: 'vendor', name: OSTERMANN, paymentTermsDays: value },
      ],
      idempotencyKey: `k2-imp-terms-${key}`,
    });
    assert.equal(refused.error, 'invalid_import_row', `terms ${JSON.stringify(value)}`);
    assert.equal(refused.row, 1);
    assert.equal(refused.field, 'paymentTermsDays');
  }
  assert.equal(count(store, 'SELECT COUNT(*) AS n FROM contact WHERE workspace_id = ?', workspaceId), before);
  // The bounds themselves are accepted: 0 (due immediately) and 365.
  const edge = must(
    importContacts(ctx, {
      rows: [
        { partyRole: 'customer', name: 'Sofort AG', paymentTermsDays: 0 },
        { partyRole: 'customer', name: 'Jahresfrist AG', paymentTermsDays: 365 },
      ],
      idempotencyKey: 'k2-imp-edge',
    }),
    'edge',
  );
  assert.equal(edge.created, 2);
});

// --- K2 x D00 S1: a filled line prices in the currency the document will carry -----------------------

test('K2 x S1: a filled line on a EUR contact without a currency prices in EUR, never CHF under EUR', () => {
  const b = book();
  const contactId = eurContact(b.ctx);
  const eur = must(createDocument(b.ctx, { type: 'invoice', contactId, lines: [{ itemId: b.euro, fillFromItem: true }] }), 'EUR fill');
  assert.equal(eur.document.currency, 'EUR');
  assert.equal(eur.lines[0].unitPriceMinor, 10000, 'the item\'s EUR price, taken as it stands');
  // A franc-priced item on a EUR document is refused, never written as francs under a EUR header.
  const chfItem = createDocument(b.ctx, { type: 'invoice', contactId, lines: [{ itemId: b.coded, fillFromItem: true }] });
  assert.equal(chfItem.ok, false, JSON.stringify(chfItem));
  assert.equal(chfItem.error, 'currency_mismatch');
});

// --- K2 integration critic 23.11.2026 (probes P1, P1b): the quote prices like the invoice ------------------

test('P1: a quote for a EUR contact with a franc-priced item refuses like the invoice, never CHF under EUR', () => {
  const b = book();
  const contactId = eurContact(b.ctx);
  const q = createQuote(b.ctx, { contactId, lines: [{ itemId: b.coded, quantityMilli: 1000 }] });
  const inv = createDocument(b.ctx, { type: 'invoice', contactId, lines: [{ itemId: b.coded, quantityMilli: 1000, fillFromItem: true }] });
  assert.equal(inv.ok, false, JSON.stringify(inv));
  assert.equal(q.ok, false, JSON.stringify(q));
  assert.equal(q.error, inv.error, 'the quote and the invoice give the same answer');
  assert.equal(q.error, 'currency_mismatch');
});

test('P1b: a quote for a EUR contact with a EUR-priced item is EUR at the item\'s EUR price', () => {
  const b = book();
  const contactId = eurContact(b.ctx);
  const q = must(createQuote(b.ctx, { contactId, lines: [{ itemId: b.euro, quantityMilli: 1000 }] }), 'EUR quote');
  assert.equal(q.document.currency, 'EUR');
  assert.equal(q.lines[0].unitPriceMinor, 10000, 'the item\'s EUR price, taken as it stands');
});
