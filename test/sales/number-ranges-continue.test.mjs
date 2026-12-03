// @ts-nocheck
// A10 US-A10.15 (owner, 02.12.2026): continuing number ranges, `documents.number_start.<type>`.
//
// THE INVARIANTS A CRITIC SHOULD ATTACK (each test names the one it holds):
//  I1 continue: the next number of a series is max(counter, start), gap-free from the start on.
//  I2 forward only: a start at or below the highest number used this year is refused (number_start_below_issued),
//     a reset included; the value in force is never refused.
//  I3 audited: a change after a migration, or one that skips numbers, needs a reason (reason_required); the
//     settings history records who, when, from, to and the reason.
//  I4 unique: a number a document already carries (a migrated one, stored verbatim) is never handed out again.
//  I5 idempotent and spend-nothing: a replayed issue returns its number; a refused issue spends none.
//  I6 §H-TENANT: one book's start and series never move another's.
//  I7 year boundary: a start holds only for the year it was set in; a new year begins at 0001 unless a person
//     sets a start in that year (the same value as last year included), and that start never moves the old year.
//  I8 append-only: an issued number is never changed or deleted, the counter never moves back (storage triggers),
//     and a start change never renumbers an issued document.
//
// SYNTHETIC BY CONSTRUCTION: an invented creditor, customer, amounts and source numbers on an in-memory store.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace, setCreditorProfile } from '../../dist/core/setup/index.js';
import { seedTaxCodes } from '../../dist/core/vat/index.js';
import { settingsSet, settingsReset, settingsHistory, getSetting } from '../../dist/core/settings/index.js';
import {
  createDocument,
  issueInvoice,
  transitionDocument,
  createMigratedDocument,
  DOCUMENT_TYPES,
} from '../../dist/core/sales/index.js';
import {
  listNumberRanges,
  NUMBERED_DOCUMENT_TYPES,
  NUMBER_START_KEY,
} from '../../dist/core/sales/documentNumbering.js';
import { getAction } from '../../dist/api/registry.js';
import { createPlan, importOpenItems } from '../../dist/core/migration/index.js';
import { setOpeningBalances } from '../../dist/core/ledger/index.js';
import { handleRest } from '../../dist/api/rest.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

const AT = '2026-07-16T00:00:00.000Z';

const CREDITOR = {
  creditorName: 'Beispiel Werkstatt GmbH',
  address: { street: 'Seeweg', buildingNo: '7', zip: '6000', town: 'Luzern', country: 'CH' },
  qrIban: 'CH4431999123000889012',
};

/** A fresh book on its own store, or a second book on `shared` (§H-TENANT). */
function book({ at = AT, shared = null, name = 'Beispiel Werkstatt GmbH' } = {}) {
  const clock = fixedClock(at);
  const ids = shared?.ids ?? sequenceIdGen();
  const store = shared?.store ?? new SqliteStore({ clock });
  const deps = { store, clock, ids };
  const workspaceId = createWorkspace(deps, { name }).workspaceId;
  pinLegacyIssue(store.db, workspaceId);
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids });
  seedTaxCodes(ctx);
  store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll', mwst_no = 'CHE-109.322.551 MWST' WHERE id = ?").run(workspaceId);
  setCreditorProfile(ctx, CREDITOR);
  const contactId = `ct_${workspaceId}`;
  store.db
    .prepare(
      `INSERT INTO contact (id, workspace_id, party_role, name, address_street, address_house_no, address_zip, address_city, address_country, email, default_currency, payment_terms_days, created_at)
       VALUES (?, ?, 'customer', 'Kundin AG', 'Rainstrasse', '3', '6003', 'Luzern', 'CH', 'rechnung@kundin.example', 'CHF', 30, ?)`,
    )
    .run(contactId, workspaceId, at);
  return { ctx, store, ids, workspaceId, contactId };
}

/** The same book seen at another moment (the year boundary): same store, same tenant, another clock. */
function at(b, when) {
  const clock = fixedClock(when);
  return { ...b, ctx: makeContext(b.store, { workspaceId: b.workspaceId, actor: 'user_1', clock, ids: b.ids }) };
}

function must(result) {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result;
}

let seq = 0;
const key = (p) => `${p}-${(seq += 1)}`;

function issueOneInvoice(b, k = key('inv')) {
  const draft = must(
    createDocument(b.ctx, { type: 'invoice', contactId: b.contactId, currency: 'CHF', lines: [{ description: 'Service', unitPriceMinor: 50000, taxCode: 'UST81' }] }),
  );
  return must(issueInvoice(b.ctx, { invoiceId: draft.document.id, idempotencyKey: k })).document.number;
}

function issueOneQuote(b) {
  const q = must(createDocument(b.ctx, { type: 'quote', contactId: b.contactId, lines: [{ description: 'Angebot', unitPriceMinor: 10000 }] }));
  return must(transitionDocument(b.ctx, { documentId: q.document.id, to: 'issued' })).document.number;
}

function setStart(b, type, value, reason) {
  return settingsSet(b.ctx, { key: NUMBER_START_KEY[type], value, idempotencyKey: key(`start-${type}`), ...(reason !== undefined ? { reason } : {}) });
}

function counter(b, type, year = '2026') {
  return (
    b.store.db.prepare('SELECT next_value FROM document_number_seq WHERE workspace_id = ? AND type = ? AND year = ?').get(b.workspaceId, type, year)?.next_value ??
    null
  );
}

function allNumbers(b) {
  return b.store.db.prepare('SELECT id, number FROM document WHERE workspace_id = ? AND number IS NOT NULL ORDER BY id').all(b.workspaceId);
}

function migrated(b, number, issueDate = '2026-03-10') {
  return must(
    createMigratedDocument(b.ctx, {
      type: 'invoice',
      contactId: b.contactId,
      number,
      issueDate,
      dueDate: '2026-04-09',
      currency: 'CHF',
      lines: [{ description: 'Altbestand', netMinor: 10000, taxMinor: 810, taxCode: 'UST81' }],
    }),
  );
}

// --- the shape -------------------------------------------------------------------------------------------

test('the four series are exactly A10 document types, each with its own start key at default 1', () => {
  assert.deepEqual([...NUMBERED_DOCUMENT_TYPES].sort(), [...DOCUMENT_TYPES].sort());
  const b = book();
  for (const type of NUMBERED_DOCUMENT_TYPES) assert.equal(getSetting(b.ctx, NUMBER_START_KEY[type]), 1, type);
});

// --- I1 continue -------------------------------------------------------------------------------------------

test('I1: at the default start the series is exactly the D32 one (R-2026-0001, 0002)', () => {
  const b = book();
  assert.equal(issueOneInvoice(b), 'R-2026-0001');
  assert.equal(issueOneInvoice(b), 'R-2026-0002');
});

test('I1: a book continuing from R-2026-0346 issues 0347, 0348, 0349 with no hole, and the counter stands at 350', () => {
  const b = book();
  must(setStart(b, 'invoice', 347));
  assert.deepEqual([issueOneInvoice(b), issueOneInvoice(b), issueOneInvoice(b)], ['R-2026-0347', 'R-2026-0348', 'R-2026-0349']);
  assert.equal(counter(b, 'invoice'), 350);
  // The start moved only its own series: the quote series still starts at 0001.
  assert.equal(issueOneQuote(b), 'O-2026-0001');
});

test('I1: the counter grows past its four-digit width without truncating or repeating', () => {
  const b = book();
  must(setStart(b, 'quote', 9998));
  assert.deepEqual([issueOneQuote(b), issueOneQuote(b), issueOneQuote(b)], ['O-2026-9998', 'O-2026-9999', 'O-2026-10000']);
});

// --- I2 forward only ---------------------------------------------------------------------------------------

test('I2: a start at or below the highest number issued this year is refused number_start_below_issued, naming the minimum', () => {
  const b = book();
  must(setStart(b, 'invoice', 347));
  issueOneInvoice(b);
  issueOneInvoice(b); // R-2026-0348 is the highest
  // (347 is the value in force: that one answers changed: false, the next test. 1, the default, changes nothing
  // once the series ran past the start, so it is allowed: the critic r1 minor test below.)
  for (const value of [2, 300, 346, 348]) {
    const refused = setStart(b, 'invoice', value, 'Versuch');
    assert.equal(refused.ok, false, `start ${value}`);
    assert.equal(refused.error, 'number_start_below_issued');
    assert.equal(refused.minimum, 349);
    assert.equal(refused.highestNumber, 'R-2026-0348');
  }
  assert.equal(getSetting(b.ctx, NUMBER_START_KEY.invoice), 347, 'a refusal writes nothing');
  // The next number after the highest is allowed without a reason: it leaves no gap.
  must(setStart(b, 'invoice', 349));
  assert.equal(issueOneInvoice(b), 'R-2026-0349');
});

test('I2: a reset to the default is refused while the start is still ahead of the series (it would pull the next number back)', () => {
  const b = book();
  issueOneInvoice(b); // 0001
  issueOneInvoice(b); // 0002
  must(setStart(b, 'invoice', 50, 'Lücke für die Altbelege'));
  const refused = settingsReset(b.ctx, { key: NUMBER_START_KEY.invoice, idempotencyKey: key('reset'), reason: 'zurück' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'number_start_below_issued');
  assert.equal(getSetting(b.ctx, NUMBER_START_KEY.invoice), 50);
  assert.equal(issueOneInvoice(b), 'R-2026-0050');
});

test('I2 (critic r1 minor): a reset once the series ran past the start changes nothing, so it is allowed', () => {
  const b = book();
  must(setStart(b, 'invoice', 50));
  assert.equal(issueOneInvoice(b), 'R-2026-0050');
  const reset = must(settingsReset(b.ctx, { key: NUMBER_START_KEY.invoice, idempotencyKey: key('reset') }));
  assert.equal(reset.changed, true);
  assert.equal(getSetting(b.ctx, NUMBER_START_KEY.invoice), 1);
  assert.equal(issueOneInvoice(b), 'R-2026-0051', 'the next number did not move');
  // A lower start other than the default is still refused: it means nothing and is likely a typo.
  assert.equal(setStart(b, 'invoice', 30).error, 'number_start_below_issued');
});

test('I2: setting the value already in force is never refused, even after the series ran past it (changed: false)', () => {
  const b = book();
  must(setStart(b, 'invoice', 10));
  issueOneInvoice(b);
  issueOneInvoice(b);
  const same = must(setStart(b, 'invoice', 10));
  assert.equal(same.changed, false);
});

test('I2: the highest number used counts a stored series number the counter never saw (a migrated R-2026-0400)', () => {
  const b = book();
  migrated(b, 'R-2026-0400');
  const refused = setStart(b, 'invoice', 400, 'Fortsetzung nach Migration');
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'number_start_below_issued');
  assert.equal(refused.minimum, 401);
  must(setStart(b, 'invoice', 401, 'Fortsetzung nach Migration'));
});

// --- I3 audited --------------------------------------------------------------------------------------------

test('I3: a start that skips numbers after ones issued this year needs a reason (reason_required, leaves_gap); the history keeps it', () => {
  const b = book();
  issueOneInvoice(b); // R-2026-0001
  const refused = setStart(b, 'invoice', 500);
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'reason_required');
  assert.equal(refused.why, 'leaves_gap');
  must(setStart(b, 'invoice', 500, 'Nummern 2 bis 499 im Altsystem vergeben'));
  assert.equal(issueOneInvoice(b), 'R-2026-0500');
  const history = must(settingsHistory(b.ctx, { key: NUMBER_START_KEY.invoice }));
  assert.equal(history.changes.length, 1, 'only the accepted change is recorded');
  const [c] = history.changes;
  assert.equal(c.reason, 'Nummern 2 bis 499 im Altsystem vergeben');
  assert.equal(c.actor, 'user_1');
  assert.equal(c.oldValue, null);
  assert.equal(c.newValue, 500);
  assert.equal(typeof c.at, 'string');
});

test('I3: a fresh book (no migration, nothing issued) sets its start without a reason', () => {
  const b = book();
  must(setStart(b, 'invoice', 347));
  assert.equal(must(settingsHistory(b.ctx, { key: NUMBER_START_KEY.invoice })).changes[0].reason, null);
});

test('I3: after a migration every change of a start needs a reason (reason_required, after_migration)', () => {
  const b = book();
  migrated(b, 'RE-00346');
  const refused = setStart(b, 'invoice', 347);
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'reason_required');
  assert.equal(refused.why, 'after_migration');
  const blank = setStart(b, 'invoice', 347, '   ');
  assert.equal(blank.error, 'reason_required', 'a blank reason is no reason');
  must(setStart(b, 'invoice', 347, 'Fortsetzung der bexio-Rechnungen'));
  assert.equal(issueOneInvoice(b), 'R-2026-0347');
});

test('I3: a migration plan alone makes the book follow a migration', () => {
  const b = book();
  b.store.db
    .prepare("INSERT INTO migration_plan (id, workspace_id, status, created_at) VALUES ('mp_1', ?, 'draft', ?)")
    .run(b.workspaceId, AT);
  assert.equal(setStart(b, 'quote', 20).error, 'reason_required');
  assert.equal(must(listNumberRanges(b.ctx)).followsMigration, true);
});

// --- I4 unique ---------------------------------------------------------------------------------------------

test('I4: a number a migrated document already carries is stepped over, never handed out twice', () => {
  const b = book();
  migrated(b, 'R-2026-0002');
  assert.equal(issueOneInvoice(b), 'R-2026-0001');
  assert.equal(issueOneInvoice(b), 'R-2026-0003', 'R-2026-0002 is taken by the migrated item');
  assert.equal(issueOneInvoice(b), 'R-2026-0004');
  const numbers = allNumbers(b).map((r) => r.number);
  assert.equal(new Set(numbers).size, numbers.length, 'every number in the book is unique');
});

test('I4: a start landing on a taken number steps past it too', () => {
  const b = book();
  migrated(b, 'R-2026-0347');
  // 347 is used (stored), so the start must be above it; 348 is free.
  must(setStart(b, 'invoice', 348, 'Fortsetzung'));
  migrated(b, 'R-2026-0348'); // a later import takes the start itself
  assert.equal(issueOneInvoice(b), 'R-2026-0349');
});

test('I4 (critic r1 REPRO-2): a migrated open item never takes a number the native series already handed out', () => {
  const b = book();
  assert.equal(issueOneInvoice(b), 'R-2026-0001');
  const res = createMigratedDocument(b.ctx, {
    type: 'invoice', contactId: b.contactId, number: 'R-2026-0001', issueDate: '2026-03-10', dueDate: '2026-04-09', currency: 'CHF',
    lines: [{ description: 'Altbestand', netMinor: 10000, taxMinor: 810, taxCode: 'UST81' }],
  });
  const numbers = allNumbers(b).map((r) => r.number);
  assert.equal(new Set(numbers).size, numbers.length, `duplicate numbers: ${JSON.stringify(numbers)} (migrated ok=${res.ok})`);
  assert.equal(res.ok, false);
  assert.equal(res.error, 'number_taken');
  assert.equal(res.number, 'R-2026-0001');
  assert.deepEqual(res.takenBy, { type: 'invoice', origin: 'native' });
  assert.equal(numbers.length, 1, 'the refusal wrote nothing');
});

test('I4 (per type, coordinator 02.12.2026): an invoice and a credit note may share a migrated number; two invoices may not', () => {
  const b = book();
  migrated(b, 'RE-00042');
  // bexio numbers invoices and credit notes in separate ranges: the same source number on a credit note is accepted.
  must(
    createMigratedDocument(b.ctx, {
      type: 'credit_note', contactId: b.contactId, number: 'RE-00042', issueDate: '2026-03-11', currency: 'CHF',
      lines: [{ description: 'Altbestand', netMinor: 1000, taxMinor: 81, taxCode: 'UST81' }],
    }),
  );
  // A second INVOICE with that number is refused, before anything is written.
  const before = allNumbers(b).length;
  const second = createMigratedDocument(b.ctx, {
    type: 'invoice', contactId: b.contactId, number: 'RE-00042', issueDate: '2026-03-12', currency: 'CHF',
    lines: [{ description: 'Altbestand', netMinor: 1000, taxMinor: 81, taxCode: 'UST81' }],
  });
  assert.equal(second.ok, false);
  assert.equal(second.error, 'number_taken');
  assert.deepEqual(second.takenBy, { type: 'invoice', origin: 'migrated' });
  assert.equal(allNumbers(b).length, before);
  assert.deepEqual(allNumbers(b).map((r) => r.number), ['RE-00042', 'RE-00042']);
});

test('I4: the storage refuses a second row with a taken number, by INSERT or by UPDATE, and only inside one book', () => {
  const b = book();
  const number = issueOneInvoice(b); // R-2026-0001
  const issued = allNumbers(b)[0].id;
  // A raw copy of the issued row under a new id: refused by the trigger, whatever path writes it.
  b.store.db.exec('DROP TABLE IF EXISTS temp.dup_doc');
  b.store.db.prepare('CREATE TEMP TABLE dup_doc AS SELECT * FROM document WHERE id = ?').run(issued);
  b.store.db.exec("UPDATE temp.dup_doc SET id = 'doc_dup_probe'");
  assert.throws(() => b.store.db.exec('INSERT INTO document SELECT * FROM temp.dup_doc'), /document_number_taken/);
  // Per type: the same number on another type passes the storage (an invoice and a credit note may share one).
  b.store.db.exec("UPDATE temp.dup_doc SET type = 'credit_note'");
  b.store.db.exec('INSERT INTO document SELECT * FROM temp.dup_doc');
  assert.equal(allNumbers(b).filter((r) => r.number === number).length, 2);
  // A draft (no number yet) given a taken number by a raw UPDATE: refused too.
  const draft = must(
    createDocument(b.ctx, { type: 'invoice', contactId: b.contactId, currency: 'CHF', lines: [{ description: 'Service', unitPriceMinor: 100, taxCode: 'UST81' }] }),
  );
  assert.throws(() => b.store.db.prepare('UPDATE document SET number = ? WHERE id = ?').run(number, draft.document.id), /document_number_taken/);
  // §H-TENANT: another book in the same file may carry the same number (its own series).
  const other = book({ shared: b, name: 'Zweite Firma AG' });
  assert.equal(issueOneInvoice(other), 'R-2026-0001');
  migrated(other, 'R-2026-0007');
});

test('I4: a G21 open-items import naming a taken number (or one number twice) is refused whole, nothing written', () => {
  const b = book();
  assert.equal(issueOneInvoice(b), 'R-2026-0001');
  const plan = must(createPlan(b.ctx, { sourceSystem: 'csv', cutoverDate: '2026-06-30', idempotencyKey: key('plan') }));
  must(setOpeningBalances(b.ctx, { asOf: '2026-01-01', lines: [{ account: '1100', debitMinor: 21620 }, { account: '2800', creditMinor: 21620 }], idempotencyKey: key('opening') }));
  const row = (number) => ({
    contactId: b.contactId, number, issueDate: '2026-06-15', dueDate: '2026-07-15', currency: 'CHF', declaredTotalMinor: 10810,
    lines: [{ description: 'Übernommene Rechnung', netMinor: 10000, taxMinor: 810, taxCode: 'UST81', supplyDate: '2026-06-15' }],
  });
  const migratedCount = () => b.store.db.prepare("SELECT COUNT(*) AS n FROM document WHERE workspace_id = ? AND origin = 'migrated'").get(b.workspaceId).n;
  // The FIRST row is free, the second is taken by the native series: the free one must not be left written.
  const clash = importOpenItems(b.ctx, { planId: plan.planId, side: 'ar', rows: [row('SRC-1'), row('R-2026-0001')], idempotencyKey: key('imp') });
  assert.equal(clash.ok, false);
  assert.equal(clash.error, 'number_taken');
  assert.deepEqual(clash.numbers.map((n) => n.number), ['R-2026-0001']);
  assert.equal(migratedCount(), 0, 'a refused import leaves no row behind');
  const twice = importOpenItems(b.ctx, { planId: plan.planId, side: 'ar', rows: [row('SRC-2'), row('SRC-2')], idempotencyKey: key('imp') });
  assert.equal(twice.error, 'number_taken');
  assert.equal(migratedCount(), 0);
  must(importOpenItems(b.ctx, { planId: plan.planId, side: 'ar', rows: [row('SRC-1'), row('SRC-2')], idempotencyKey: key('imp') }));
  assert.equal(migratedCount(), 2);
});

// --- I5 idempotent and spend-nothing -----------------------------------------------------------------------

test('I5: a replayed issue returns the same number from the start and spends no second one', () => {
  const b = book();
  must(setStart(b, 'invoice', 347));
  const draft = must(createDocument(b.ctx, { type: 'invoice', contactId: b.contactId, currency: 'CHF', lines: [{ description: 'Service', unitPriceMinor: 50000, taxCode: 'UST81' }] }));
  const first = must(issueInvoice(b.ctx, { invoiceId: draft.document.id, idempotencyKey: 'same-key' }));
  const replay = must(issueInvoice(b.ctx, { invoiceId: draft.document.id, idempotencyKey: 'same-key' }));
  assert.equal(first.document.number, 'R-2026-0347');
  assert.equal(replay.document.number, 'R-2026-0347');
  assert.equal(counter(b, 'invoice'), 348);
  assert.equal(issueOneInvoice(b), 'R-2026-0348');
});

test('I5: a refused issue consumes no number from the start', () => {
  const b = book();
  must(setStart(b, 'quote', 30));
  const noCustomer = must(createDocument(b.ctx, { type: 'quote', lines: [{ description: 'Angebot', unitPriceMinor: 10000 }] }));
  const refused = transitionDocument(b.ctx, { documentId: noCustomer.document.id, to: 'issued' });
  assert.equal(refused.ok, false);
  assert.equal(counter(b, 'quote'), null, 'no counter row was written');
  assert.equal(issueOneQuote(b), 'O-2026-0030');
});

test('I5: a replayed settings_set answers the first result and writes one history row', () => {
  const b = book();
  const input = { key: NUMBER_START_KEY.order, value: 12, idempotencyKey: 'order-start' };
  const first = must(settingsSet(b.ctx, input));
  const again = must(settingsSet(b.ctx, input));
  assert.deepEqual(again, first);
  assert.equal(must(settingsHistory(b.ctx, { key: NUMBER_START_KEY.order })).changes.length, 1);
});

// --- I6 §H-TENANT ------------------------------------------------------------------------------------------

test('I6: one book continuing at 347 never moves another book in the same file, nor is judged by it', () => {
  const a = book({ name: 'Erste AG' });
  const b = book({ shared: a, name: 'Zweite AG' });
  must(setStart(a, 'invoice', 347));
  assert.equal(issueOneInvoice(a), 'R-2026-0347');
  assert.equal(issueOneInvoice(b), 'R-2026-0001', 'the other book keeps its own series');
  // B is judged by B's series only: 2 is above B's highest (1), though A has used 347.
  must(setStart(b, 'invoice', 2));
  assert.equal(getSetting(a.ctx, NUMBER_START_KEY.invoice), 347);
  const rangesA = must(listNumberRanges(a.ctx)).ranges.find((r) => r.type === 'invoice');
  const rangesB = must(listNumberRanges(b.ctx)).ranges.find((r) => r.type === 'invoice');
  assert.equal(rangesA.nextNumber, 'R-2026-0348');
  assert.equal(rangesB.nextNumber, 'R-2026-0002');
  // A migrated R-2026-0005 in B never makes A step over 0005, nor makes A follow a migration.
  migrated(b, 'R-2026-0005');
  assert.equal(must(listNumberRanges(a.ctx)).followsMigration, false);
});

// --- I7 year boundary --------------------------------------------------------------------------------------

test('I7: a start set in 2026 does not move 2027: the new year begins at R-2027-0001', () => {
  const b = book();
  must(setStart(b, 'invoice', 348));
  assert.equal(issueOneInvoice(b), 'R-2026-0348');
  const next = at(b, '2027-01-05T09:00:00.000Z');
  assert.equal(issueOneInvoice(next), 'R-2027-0001', 'the 2026 start lapsed with its year');
  assert.equal(issueOneInvoice(next), 'R-2027-0002');
  assert.equal(counter(b, 'invoice', '2026'), 349, 'the 2026 counter did not move');
  // In 2027 the start reads as the default everywhere: the settings layer, the read and the Studio field.
  assert.equal(getSetting(next.ctx, NUMBER_START_KEY.invoice), 1);
  const range = must(listNumberRanges(next.ctx)).ranges.find((r) => r.type === 'invoice');
  assert.equal(range.start, 1);
  assert.equal(range.nextNumber, 'R-2027-0003');
  // The 2026 change stays in the history.
  const history = must(settingsHistory(next.ctx, { key: NUMBER_START_KEY.invoice })).changes;
  assert.equal(history.length, 1);
  assert.equal(history[0].newValue, 348);
});

test('I7: every series lapses at the year end, quotes too, and an unused 2026 start never reaches 2027', () => {
  const b = book();
  must(setStart(b, 'quote', 500));
  must(setStart(b, 'invoice', 900)); // set, never issued under, in 2026
  const next = at(b, '2027-02-01T08:00:00.000Z');
  assert.equal(issueOneQuote(next), 'O-2027-0001');
  assert.equal(issueOneInvoice(next), 'R-2027-0001');
});

test('I7: a start for 2027 is set in 2027, the same value as 2026 included, and moves only 2027', () => {
  const b = book();
  must(setStart(b, 'invoice', 348));
  assert.equal(issueOneInvoice(b), 'R-2026-0348');
  const next = at(b, '2027-01-05T09:00:00.000Z');
  // Against the lapsed 2026 row the same value is a real change (changed: true), not a no-op.
  const set = must(setStart(next, 'invoice', 348));
  assert.equal(set.changed, true);
  assert.equal(set.previousValue, 1);
  assert.equal(issueOneInvoice(next), 'R-2027-0348');
  assert.equal(counter(b, 'invoice', '2026'), 349, 'the 2027 start did not move 2026');
  assert.equal(must(settingsHistory(next.ctx, { key: NUMBER_START_KEY.invoice })).changes.length, 2);
});

test('I7: in the new year a reset is a no-op (the default is already in force) and 1 is never refused', () => {
  const b = book();
  must(setStart(b, 'invoice', 348));
  issueOneInvoice(b); // R-2026-0348
  const next = at(b, '2027-01-05T09:00:00.000Z');
  assert.equal(must(settingsReset(next.ctx, { key: NUMBER_START_KEY.invoice, idempotencyKey: key('reset-2027') })).changed, false);
  assert.equal(must(setStart(next, 'invoice', 1)).changed, false);
  assert.equal(issueOneInvoice(next), 'R-2027-0001');
});

test('I7 (critic r1 REPRO-1, the critic UTC instants): the issue reads the clock once; a tick past midnight never drops the start', () => {
  const b = book({ at: '2026-12-31T23:59:59.999Z' });
  // The repro's instants are a UTC year end, so it runs in the UTC cut; the Zurich year end is the next test.
  must(settingsSet(b.ctx, { key: 'time.zone', value: 'UTC', idempotencyKey: key('tz') }));
  must(setStart(b, 'invoice', 347)); // R-2026-0001..0346 were issued in the old system
  // A clock that answers the NEW year to any read made from inside the start floor or the lapse check: the
  // number's year was decided by the issue's own (single) read, so the floor must be judged against that year.
  let flip = false;
  const clock = { now: () => (flip && /numberStartLapsed|numberStartOf|currentYear/.test(new Error().stack) ? '2027-01-01T00:00:00.000Z' : '2026-12-31T23:59:59.999Z') };
  const c = { ...b, ctx: makeContext(b.store, { workspaceId: b.workspaceId, actor: 'user_1', clock, ids: b.ids }) };
  flip = true;
  const number = issueOneInvoice(c);
  assert.equal(number, 'R-2026-0347', `got ${number}: the 2026 start was read as lapsed while the number is a 2026 one`);
});

test('I7 (critic r1 REPRO-1 at the Zurich year end): 23:59:59.999 on 31.12. Swiss time numbers 2026 with the 2026 start', () => {
  const b = book({ at: '2026-12-31T22:59:59.999Z' }); // 23:59:59.999 in Zurich (CET, UTC+1)
  must(setStart(b, 'invoice', 347));
  let flip = false;
  const clock = { now: () => (flip && /numberStartLapsed|numberStartOf|currentYear/.test(new Error().stack) ? '2026-12-31T23:00:00.000Z' : '2026-12-31T22:59:59.999Z') };
  const c = { ...b, ctx: makeContext(b.store, { workspaceId: b.workspaceId, actor: 'user_1', clock, ids: b.ids }) };
  flip = true;
  assert.equal(issueOneInvoice(c), 'R-2026-0347');
});

test('I7: the floor of a year is the start set in that year, whatever the clock says now', () => {
  const b = book();
  must(setStart(b, 'invoice', 348));
  const later = at(b, '2027-03-01T09:00:00.000Z');
  // Read in 2027, the 2026 series still knows its own start; the 2027 series does not inherit it.
  const ranges2027 = must(listNumberRanges(later.ctx)).ranges.find((r) => r.type === 'invoice');
  assert.equal(ranges2027.nextNumber, 'R-2027-0001');
  assert.equal(issueOneInvoice(b), 'R-2026-0348');
});

test('I7 (critic r1 REPRO-3, adjusted to the fix): a start set at 00:30 on 1 Jan Zurich (23:30Z) is a 2027 start and holds all 2027', () => {
  // The critic's repro asserted the bug (the year read as 2026, the start lapsing 40 minutes later). Fixed, the
  // moment is 1 January 2027 in the book's zone: the start is 2027's, and it is still in force at 00:10Z.
  const b = book({ at: '2026-12-31T23:30:00.000Z' });
  must(setStart(b, 'invoice', 347));
  assert.equal(must(listNumberRanges(b.ctx)).year, '2027');
  const later = at(b, '2027-01-01T00:10:00.000Z');
  assert.equal(getSetting(later.ctx, NUMBER_START_KEY.invoice), 347, 'the start set this local morning holds');
  assert.equal(issueOneInvoice(later), 'R-2027-0347');
});

test('I7 (critic r2 R2-G): a Zurich 2027 start keeps its year after a later switch of the book to UTC', () => {
  // Set at 00:30 on 1 January Zurich: a 2027 start. The year is stored with it, so a UTC switch days later
  // (whose cut would read 23:30Z on 31.12. as 2026) cannot move it back into 2026 and lapse it.
  const b = book({ at: '2026-12-31T23:30:00.000Z' });
  must(setStart(b, 'invoice', 347));
  const next = at(b, '2027-01-05T09:00:00.000Z');
  must(settingsSet(next.ctx, { key: 'time.zone', value: 'UTC', idempotencyKey: key('tz') }));
  assert.equal(getSetting(next.ctx, NUMBER_START_KEY.invoice), 347, 'the 2027 start is still in force');
  assert.equal(issueOneInvoice(next), 'R-2027-0347');
});

test('I7 (critic r2 R2-F): a zone switch at the year end never dates a 2027 invoice back into 2026', () => {
  // 31.12. 23:20Z is 01.01.2027 00:20 in Zurich: R-2027-0001 dated 2027-01-01. A switch to UTC now would make
  // today 2026-12-31, so the next invoice would carry a later number with an earlier date: the switch is refused.
  const b = book({ at: '2026-12-31T23:20:00.000Z' });
  assert.equal(issueOneInvoice(b), 'R-2027-0001');
  const refused = settingsSet(b.ctx, { key: 'time.zone', value: 'UTC', idempotencyKey: key('tz') });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'zone_change_backdates');
  assert.equal(refused.today, '2026-12-31');
  assert.equal(refused.latestIssueDay, '2027-01-01');
  assert.equal(getSetting(b.ctx, 'time.zone'), 'Europe/Zurich', 'the zone did not move');
  const n = issueOneInvoice(b);
  assert.equal(n, 'R-2027-0002');
  const dates = b.store.db
    .prepare("SELECT number, issue_date FROM document WHERE workspace_id = ? AND type = 'invoice' AND number IS NOT NULL ORDER BY number")
    .all(b.workspaceId)
    .map((r) => [r.number, r.issue_date]);
  assert.deepEqual(dates, [['R-2027-0001', '2027-01-01'], ['R-2027-0002', '2027-01-01']], 'numbers and dates rise together');
  // Once UTC has reached that day the switch goes through, and the next invoice is not dated earlier.
  const later = at(b, '2027-01-01T00:00:00.000Z');
  must(settingsSet(later.ctx, { key: 'time.zone', value: 'UTC', idempotencyKey: key('tz') }));
  assert.equal(issueOneInvoice(later), 'R-2027-0003');
  assert.equal(later.store.db.prepare('SELECT issue_date FROM document WHERE workspace_id = ? AND number = ?').get(later.workspaceId, 'R-2027-0003').issue_date, '2027-01-01');
});

test('I7 (critic r2 S1b): a zone switch is judged by every numbered type, never refused when it backdates nothing', () => {
  const b = book({ at: '2026-12-31T23:20:00.000Z' });
  // A quote alone dated 2027-01-01 already holds the switch back: the zone is one for the whole book.
  assert.equal(issueOneQuote(b), 'O-2027-0001');
  assert.equal(settingsSet(b.ctx, { key: 'time.zone', value: 'UTC', idempotencyKey: key('tz') }).error, 'zone_change_backdates');
  // Setting the zone already in force is no switch, and a fresh book with nothing issued switches freely.
  must(settingsSet(b.ctx, { key: 'time.zone', value: 'Europe/Zurich', idempotencyKey: key('tz') }));
  const fresh = book({ at: '2026-12-31T23:20:00.000Z', name: 'Frisch GmbH' });
  must(settingsSet(fresh.ctx, { key: 'time.zone', value: 'UTC', idempotencyKey: key('tz') }));
  // Back from UTC to Zurich moves today forward, never back: allowed even with documents issued.
  issueOneInvoice(fresh);
  must(settingsSet(fresh.ctx, { key: 'time.zone', value: 'Europe/Zurich', idempotencyKey: key('tz') }));
});

test('I7 (critic r3 R3-B): a numbered document dated far ahead never blocks a switch that moves today forward', () => {
  const b = book();
  must(settingsSet(b.ctx, { key: 'time.zone', value: 'UTC', idempotencyKey: key('tz') }));
  // A migrated source invoice and a native row, both dated 2099: UTC back to Zurich never backdates anything.
  for (const [id, number, origin] of [['fut-m', 'RE-9001', 'migrated'], ['fut-n', 'R-2099-0001', 'native']]) {
    b.store.db
      .prepare(
        "INSERT INTO document (id, workspace_id, type, number, status, origin, currency, created_at, issue_date) VALUES (?, ?, 'invoice', ?, 'issued', ?, 'CHF', ?, '2099-01-31')",
      )
      .run(id, b.workspaceId, number, origin, AT);
  }
  must(settingsSet(b.ctx, { key: 'time.zone', value: 'Europe/Zurich', idempotencyKey: key('tz') }));
});

test('I7 (critic r3): only a NATIVE issue day holds back a switch that moves today back', () => {
  // 23:20Z on 31.12.: Zurich is on 01.01.2027, UTC still on 31.12.2026. A migrated item dated 01.01.2027 alone
  // does not hold the switch back; a native invoice issued now (dated 01.01.2027) does.
  const b = book({ at: '2026-12-31T23:20:00.000Z' });
  b.store.db
    .prepare(
      "INSERT INTO document (id, workspace_id, type, number, status, origin, currency, created_at, issue_date) VALUES ('mig', ?, 'invoice', 'RE-1', 'issued', 'migrated', 'CHF', ?, '2027-01-01')",
    )
    .run(b.workspaceId, AT);
  must(settingsSet(b.ctx, { key: 'time.zone', value: 'UTC', idempotencyKey: key('tz') }));
  must(settingsSet(b.ctx, { key: 'time.zone', value: 'Europe/Zurich', idempotencyKey: key('tz') }));
  assert.equal(issueOneInvoice(b), 'R-2027-0001');
  assert.equal(settingsSet(b.ctx, { key: 'time.zone', value: 'UTC', idempotencyKey: key('tz') }).error, 'zone_change_backdates');
});

test('I7 (critic r3): a switch that moves today back but not below the latest native issue day goes through', () => {
  const b = book(); // 16.07. 00:00Z: the invoice is dated 2026-07-16 in Zurich
  assert.equal(issueOneInvoice(b), 'R-2026-0001');
  // At 22:30Z Zurich is on 17.07., UTC on 16.07.: today moves back a day, yet not below 16.07., the latest used day.
  const evening = at(b, '2026-07-16T22:30:00.000Z');
  must(settingsSet(evening.ctx, { key: 'time.zone', value: 'UTC', idempotencyKey: key('tz') }));
  assert.equal(issueOneInvoice(evening), 'R-2026-0002');
});

test('I7 (critic r2 S1a): the year a start holds for is stored when it is set, in the zone of that moment', () => {
  const b = book({ at: '2026-12-31T23:30:00.000Z' });
  must(setStart(b, 'invoice', 347));
  const rows = () =>
    b.store.db.prepare('SELECT type, year, start FROM document_number_start WHERE workspace_id = ? ORDER BY year').all(b.workspaceId);
  assert.deepEqual(rows().map((r) => ({ ...r })), [{ type: 'invoice', year: '2027', start: 347 }]);
  // A reset stores the default for that year; another year keeps its own row.
  const later = at(b, '2028-02-01T09:00:00.000Z');
  must(settingsSet(later.ctx, { key: NUMBER_START_KEY.invoice, value: 12, idempotencyKey: key('s') }));
  must(settingsReset(later.ctx, { key: NUMBER_START_KEY.invoice, idempotencyKey: key('r') }));
  assert.deepEqual(rows().map((r) => ({ ...r })), [
    { type: 'invoice', year: '2027', start: 347 },
    { type: 'invoice', year: '2028', start: 1 },
  ]);
});

test('I7: an invoice issued at 31.12. 23:30Z (01.01. 00:30 Zurich) is R-2027-0001, dated 2027-01-01, entry and number agree', () => {
  const b = book({ at: '2026-12-31T23:30:00.000Z' });
  const number = issueOneInvoice(b);
  assert.equal(number, 'R-2027-0001');
  const doc = b.store.db.prepare('SELECT issue_date, posted_entry_id FROM document WHERE workspace_id = ? AND number = ?').get(b.workspaceId, number);
  assert.equal(doc.issue_date, '2027-01-01');
  const entry = b.store.db.prepare('SELECT * FROM journal_entry WHERE workspace_id = ? AND id = ?').get(b.workspaceId, doc.posted_entry_id);
  assert.equal(entry.date, '2027-01-01', 'the ledger entry carries the invoice date (one day for the VAT period)');
  assert.equal(counter(b, 'invoice', '2026'), null, 'nothing was numbered in 2026');
});

test('I7: time.zone UTC (the one zone of the book) keeps the UTC cut: the same instant is R-2026-0001, dated 2026-12-31', () => {
  const b = book({ at: '2026-12-31T23:30:00.000Z' });
  must(settingsSet(b.ctx, { key: 'time.zone', value: 'UTC', idempotencyKey: key('tz') }));
  const number = issueOneInvoice(b);
  assert.equal(number, 'R-2026-0001');
  assert.equal(b.store.db.prepare('SELECT issue_date FROM document WHERE workspace_id = ? AND number = ?').get(b.workspaceId, number).issue_date, '2026-12-31');
});

// --- I8 append-only ----------------------------------------------------------------------------------------

test('I8: an issued number cannot be changed or removed, and an A10 counter cannot move back or vanish', () => {
  const b = book();
  issueOneInvoice(b);
  const doc = allNumbers(b)[0];
  const db = b.store.db;
  assert.throws(() => db.prepare("UPDATE document SET number = 'R-2026-0999' WHERE id = ?").run(doc.id), /document_number_immutable/);
  assert.throws(() => db.prepare('UPDATE document SET number = NULL WHERE id = ?').run(doc.id), /document_number_immutable/);
  assert.throws(() => db.prepare('DELETE FROM document WHERE id = ?').run(doc.id), /document_number_immutable/);
  assert.throws(
    () => db.prepare("UPDATE document_number_seq SET next_value = 1 WHERE workspace_id = ? AND type = 'invoice'").run(b.workspaceId),
    /document_number_counter_backwards/,
  );
  assert.throws(
    () => db.prepare("DELETE FROM document_number_seq WHERE workspace_id = ? AND type = 'invoice'").run(b.workspaceId),
    /document_number_counter_backwards/,
  );
  // Critic r1 minor: the series a number belongs to is its type and its book, so neither moves under it.
  assert.throws(() => db.prepare("UPDATE document SET type = 'quote' WHERE id = ?").run(doc.id), /document_number_immutable/);
  const other = book({ shared: b, name: 'Zweite Firma AG' });
  assert.throws(() => db.prepare('UPDATE document SET workspace_id = ? WHERE id = ?').run(other.workspaceId, doc.id), /document_number_immutable/);
  // An update that leaves the number as it is passes (other columns of an issued row still move, e.g. status).
  db.prepare('UPDATE document SET number = number, type = type, workspace_id = workspace_id WHERE id = ?').run(doc.id);
  assert.equal(allNumbers(b)[0].number, 'R-2026-0001');
});

test('I8: a start change renumbers nothing already issued, in any series', () => {
  const b = book();
  issueOneInvoice(b);
  issueOneQuote(b);
  const before = allNumbers(b);
  must(setStart(b, 'invoice', 900, 'Neuer Bereich'));
  must(setStart(b, 'quote', 70, 'Neuer Bereich'));
  assert.deepEqual(allNumbers(b), before);
  assert.equal(issueOneInvoice(b), 'R-2026-0900');
});

// --- the read and its two faces ----------------------------------------------------------------------------

test('list_number_ranges: every series with its start, highest used, next number and the smallest allowed start', () => {
  const b = book();
  must(setStart(b, 'invoice', 347));
  issueOneInvoice(b);
  const read = must(listNumberRanges(b.ctx));
  assert.equal(read.year, '2026');
  assert.equal(read.followsMigration, false);
  assert.deepEqual(read.ranges.map((r) => r.type), ['invoice', 'quote', 'order', 'credit_note']);
  const inv = read.ranges.find((r) => r.type === 'invoice');
  assert.deepEqual(
    { start: inv.start, highestIssued: inv.highestIssued, highestNumber: inv.highestNumber, nextNumber: inv.nextNumber, minimumStart: inv.minimumStart, migrated: inv.migrated },
    { start: 347, highestIssued: 347, highestNumber: 'R-2026-0347', nextNumber: 'R-2026-0348', minimumStart: 348, migrated: null },
  );
  const quote = read.ranges.find((r) => r.type === 'quote');
  assert.deepEqual({ highestIssued: quote.highestIssued, nextNumber: quote.nextNumber, minimumStart: quote.minimumStart }, { highestIssued: null, nextNumber: 'O-2026-0001', minimumStart: 1 });
});

test('list_number_ranges: the migration hint is the highest source number of this year plus one, and is never applied', () => {
  const b = book();
  migrated(b, 'RE-00344', '2026-02-01');
  migrated(b, 'RE-00346', '2026-05-20');
  migrated(b, 'RE-00999', '2025-12-30'); // last year's: not this year's series
  const before = JSON.stringify(b.store.db.prepare('SELECT * FROM document_number_seq').all());
  const inv = must(listNumberRanges(b.ctx)).ranges.find((r) => r.type === 'invoice');
  assert.deepEqual(inv.migrated, { highestNumber: 'RE-00346', suggestedStart: 347 });
  assert.equal(inv.start, 1, 'the hint is not applied');
  assert.equal(inv.nextNumber, 'R-2026-0001');
  assert.equal(JSON.stringify(b.store.db.prepare('SELECT * FROM document_number_seq').all()), before, 'the read wrote nothing');
});

test('list_number_ranges: MCP and REST answer the same body; settings_set refuses the same way through the registry', () => {
  const b = book();
  issueOneInvoice(b);
  issueOneInvoice(b); // R-2026-0002: a start of 2 is below the highest and not the value in force
  const deps = { store: b.store, clock: fixedClock(AT), ids: b.ids };
  const mcp = getAction('list_number_ranges').run(deps, { workspaceId: b.workspaceId });
  const rest = handleRest('list_number_ranges', { workspaceId: b.workspaceId }, deps);
  assert.equal(mcp.ok, true, JSON.stringify(mcp));
  assert.equal(rest.status, 200);
  assert.deepEqual(rest.body, mcp);
  const refused = handleRest('settings_set', { workspaceId: b.workspaceId, key: NUMBER_START_KEY.invoice, value: 2, idempotencyKey: 'rest-low', reason: 'x' }, deps);
  assert.equal(refused.status, 422);
  assert.equal(refused.body.error, 'number_start_below_issued');
});
