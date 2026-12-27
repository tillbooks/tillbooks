// K1 (US-C00.8, D231): a merge moves everything that belongs to the duplicate, and the money readers
// see the merged party as one. Each test reproduces the defect the K1 paper critic named before it
// asserts, on rows and on the money figures the readers return.
//
// SYNTHETIC BY CONSTRUCTION: every name is invented; every IBAN is either the published SIX sample
// CH9300762011623852957 or built here with a correct ISO 7064 check digit.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';
import {
  createContact,
  createItem,
  mergeContacts,
  upsertPriceList,
  setPriceListPrice,
  resolvePrice,
} from '../../dist/core/sales/index.js';
import { createRetainer } from '../../dist/core/retainers/index.js';
import { supplierPriceUpsert } from '../../dist/core/purchase/supplierPriceIo.js';
import { resolveSupplierPrice } from '../../dist/core/purchase/supplierPrices.js';
import { createVendorBill, postVendorBill, listVendorBills } from '../../dist/core/purchase/index.js';
import {
  createBankAccount,
  setCreditorBankProfile,
  createPaymentBatch,
  generatePain001,
  markBatchPaid,
} from '../../dist/core/banking/index.js';
import { recordPayment, openGuthabenOf } from '../../dist/core/payments/payment.js';
import { approveClaim, reimburseClaim } from '../../dist/core/hr/index.js';
import { setup as salesSetup } from './support.mjs';
import { setup as paymentsSetup, addCustomer, issueInvoice, GROSS_MINOR } from '../payments/support.mjs';
import { setup as hrSetup, addEmployee, addVendorContact, submittedClaim } from '../hr/support.mjs';

const AT = '2026-10-01T08:00:00.000Z';
const SAMPLE_IBAN = 'CH9300762011623852957';

function must(res, what) {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
}

function synthIban(iid, account) {
  const bban = `${iid}${account}`;
  const numeric = `${bban}CH00`.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let rem = 0;
  for (const ch of numeric) rem = (rem * 10 + Number(ch)) % 97;
  return `CH${String(98 - rem).padStart(2, '0')}${bban}`;
}
const DEBTOR_IBAN = synthIban('09000', '000000000001');
const OTHER_IBAN = synthIban('09000', '700000000042');

/** Row counts of every table a merge writes, so a replay can be held to "writes nothing". */
function rowCounts(store, workspaceId, ids) {
  const out = {};
  const tables = [
    ['document', 'contact_id'],
    ['retainer', 'contact_id'],
    ['price_list', 'contact_id'],
    ['supplier_item_price', 'supplier_contact_id'],
    ['creditor_bank_profile', 'contact_id'],
    ['employee', 'contact_id'],
    ['vendor_bill', 'contact_id'],
    ['portal_grant', 'contact_id'],
  ];
  for (const [t, c] of tables) {
    for (const id of ids) {
      out[`${t}@${id}`] = store.db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE workspace_id = ? AND ${c} = ?`).get(workspaceId, id).n;
    }
  }
  out.priceListItems = store.db.prepare('SELECT COUNT(*) AS n FROM price_list_item WHERE workspace_id = ?').get(workspaceId).n;
  out.liveGrants = store.db.prepare('SELECT COUNT(*) AS n FROM portal_grant WHERE workspace_id = ? AND revoked_at IS NULL').get(workspaceId).n;
  out.tombstones = store.db.prepare('SELECT COUNT(*) AS n FROM contact WHERE workspace_id = ? AND merged_into_id IS NOT NULL').get(workspaceId).n;
  out.idempotency = store.db.prepare('SELECT COUNT(*) AS n FROM idempotency WHERE workspace_id = ?').get(workspaceId).n;
  return out;
}

/** A vendor world with a bank account a payment batch can debit (the A18 critic fixture's shape). */
function vendorWorld() {
  const store = new SqliteStore({ clock: fixedClock(AT) });
  const clock = fixedClock(AT);
  const workspaceId = must(createWorkspace({ store, clock, ids: systemIdGen }, { name: 'Erfundene Werkstatt GmbH' }), 'ws').workspaceId;
  pinLegacyIssue(store.db, workspaceId); // Verkauf S1a (D232): an existing book (U3), this suite is not about the preflight
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids: systemIdGen });
  const acc = (number) => store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number)?.id;
  const bank = must(createBankAccount(ctx, { name: 'Zahlkonto', iban: DEBTOR_IBAN, ledgerAccountId: acc('1020'), idempotencyKey: 'bank' }), 'bank').bankAccountId;
  let n = 0;
  const vendor = (tag) => must(createContact(ctx, { partyRole: 'vendor', name: `Erfunden ${tag} AG`, idempotencyKey: `v-${tag}` }), 'vendor').contact.id;
  const bill = (vendorId, tag) => {
    n += 1;
    const b = must(
      createVendorBill(ctx, { taxCode: 'none', vendorId, billDate: '2026-09-01', vendorReference: `SYN-${tag}`, amountMinor: 20_000 + n, expenseAccountId: acc('6500'), idempotencyKey: `bill-${tag}` }),
      'bill',
    );
    must(postVendorBill(ctx, { vendorBillId: b.vendorBillId, idempotencyKey: `post-${tag}` }), 'post');
    return b.vendorBillId;
  };
  return { store, workspaceId, ctx, acc, bank, vendor, bill };
}

// --- price lists and retainers (findings 4, US-C00.8) ---------------------------------------------

test('a merge of two customers with a price list each: price_resolve gives the union, a clash keeps the survivor\'s price', () => {
  const { ctx, store, workspaceId } = salesSetup();
  const dup = must(createContact(ctx, { partyRole: 'customer', name: 'Doppel AG' }), 'dup').contact.id;
  const keep = must(createContact(ctx, { partyRole: 'customer', name: 'Bleibt AG' }), 'keep').contact.id;
  const item = (name, price) => must(createItem(ctx, { name, defaultUnitPriceMinor: price }), name).item.id;
  const onlyDup = item('Nur Doppel', 1000);
  const both = item('Beide', 2000);
  const onlyKeep = item('Nur Bleibt', 3000);
  const dupList = must(upsertPriceList(ctx, { name: 'Doppel', contactId: dup }), 'dup list').priceList.id;
  const keepList = must(upsertPriceList(ctx, { name: 'Bleibt', contactId: keep }), 'keep list').priceList.id;
  must(setPriceListPrice(ctx, { priceListId: dupList, itemId: onlyDup, priceMinor: 900, validFrom: '2026-01-01' }), 'p1');
  must(setPriceListPrice(ctx, { priceListId: dupList, itemId: both, priceMinor: 1500, validFrom: '2026-01-01' }), 'p2');
  must(setPriceListPrice(ctx, { priceListId: keepList, itemId: both, priceMinor: 1800, validFrom: '2026-01-01' }), 'p3');
  must(setPriceListPrice(ctx, { priceListId: keepList, itemId: onlyKeep, priceMinor: 2700, validFrom: '2026-01-01' }), 'p4');
  const dupRetainer = must(createRetainer(ctx, { contactId: dup, period: 'monthly', feeRappen: 100000, includedHours: 10, startsOn: '2026-01-01', idempotencyKey: 'r-dup' }), 'r dup');
  must(createRetainer(ctx, { contactId: keep, period: 'monthly', feeRappen: 50000, includedHours: 5, startsOn: '2026-01-01', idempotencyKey: 'r-keep' }), 'r keep');

  // The reproduction: before K1 the duplicate's agreed price fell back to the base price.
  const merged = must(mergeContacts(ctx, { sourceId: dup, targetId: keep, idempotencyKey: 'm' }), 'merge').merged;
  const price = (itemId) => must(resolvePrice(ctx, { itemId, contactId: keep, at: '2026-06-01' }), 'resolve');
  assert.equal(price(onlyDup).priceMinor, 900, 'the duplicate\'s agreed price now quotes for the survivor');
  assert.equal(price(onlyDup).source, 'contact');
  assert.equal(price(both).priceMinor, 1800, 'a clashing item keeps the survivor\'s price');
  assert.equal(price(onlyKeep).priceMinor, 2700);
  assert.deepEqual(merged.priceItemsNotMoved, [{ priceListId: dupList, itemId: both }]);
  assert.equal(merged.repointed['price_list_item.copied'], 1);
  // Code critic finding 5: append-only history is copied, never updated; the duplicate's rows stay.
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM price_list_item WHERE workspace_id = ? AND price_list_id = ?').get(workspaceId, dupList).n, 2);
  assert.equal(merged.repointed['price_list.contact_id'], 0, 'one contact-scope list per contact');
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM price_list WHERE workspace_id = ? AND contact_id = ?').get(workspaceId, keep).n, 1);

  // The duplicate's retainer belongs to the survivor.
  const retainerContact = store.db.prepare('SELECT contact_id AS c FROM retainer WHERE workspace_id = ? AND id = ?').get(workspaceId, dupRetainer.retainer.id).c;
  assert.equal(retainerContact, keep);
  assert.equal(merged.repointed['retainer.contact_id'], 1);

  // §H-IDEMPOTENT on ROWS: a keyed replay returns the stored result and writes nothing.
  const before = rowCounts(store, workspaceId, [dup, keep]);
  const replay = must(mergeContacts(ctx, { sourceId: dup, targetId: keep, idempotencyKey: 'm' }), 'replay');
  assert.deepEqual(replay.merged, merged);
  assert.deepEqual(rowCounts(store, workspaceId, [dup, keep]), before, 'a replay writes nothing');
  store.close();
});

test('a survivor with no price list takes the duplicate\'s whole list', () => {
  const { ctx, store, workspaceId } = salesSetup();
  const dup = must(createContact(ctx, { partyRole: 'customer', name: 'Liste AG' }), 'dup').contact.id;
  const keep = must(createContact(ctx, { partyRole: 'customer', name: 'Ohne AG' }), 'keep').contact.id;
  const it = must(createItem(ctx, { name: 'Stunde', defaultUnitPriceMinor: 15000 }), 'item').item.id;
  const list = must(upsertPriceList(ctx, { name: 'Liste', contactId: dup }), 'list').priceList.id;
  must(setPriceListPrice(ctx, { priceListId: list, itemId: it, priceMinor: 12000, validFrom: '2026-01-01' }), 'price');
  const merged = must(mergeContacts(ctx, { sourceId: dup, targetId: keep }), 'merge').merged;
  assert.equal(merged.repointed['price_list.contact_id'], 1);
  assert.deepEqual(merged.priceItemsNotMoved, []);
  assert.equal(must(resolvePrice(ctx, { itemId: it, contactId: keep, at: '2026-06-01' }), 'r').priceMinor, 12000);
  assert.equal(store.db.prepare('SELECT contact_id AS c FROM price_list WHERE workspace_id = ? AND id = ?').get(workspaceId, list).c, keep);
  store.close();
});

test('supplier prices: an item only the duplicate prices moves, a clashing item keeps the survivor\'s rows', () => {
  const { ctx, store, workspaceId } = salesSetup();
  const dup = must(createContact(ctx, { partyRole: 'vendor', name: 'Lieferant Alt AG' }), 'dup').contact.id;
  const keep = must(createContact(ctx, { partyRole: 'vendor', name: 'Lieferant Neu AG' }), 'keep').contact.id;
  const a = must(createItem(ctx, { name: 'Schraube', defaultUnitPriceMinor: 100, costPriceMinor: 50 }), 'a').item.id;
  const b = must(createItem(ctx, { name: 'Mutter', defaultUnitPriceMinor: 100, costPriceMinor: 50 }), 'b').item.id;
  must(supplierPriceUpsert(ctx, { supplierContactId: dup, itemId: a, priceRappen: 40, validFrom: '2026-01-01' }), 'sa');
  must(supplierPriceUpsert(ctx, { supplierContactId: dup, itemId: b, priceRappen: 41, validFrom: '2026-03-01' }), 'sb dup');
  must(supplierPriceUpsert(ctx, { supplierContactId: keep, itemId: b, priceRappen: 45, validFrom: '2026-01-01' }), 'sb keep');
  const merged = must(mergeContacts(ctx, { sourceId: dup, targetId: keep }), 'merge').merged;
  assert.equal(resolveSupplierPrice(ctx, { supplierContactId: keep, itemId: a, at: '2026-06-01' }).priceRappen, 40);
  assert.equal(resolveSupplierPrice(ctx, { supplierContactId: keep, itemId: b, at: '2026-06-01' }).priceRappen, 45, 'the survivor\'s agreed price is not overtaken by a later duplicate row');
  assert.deepEqual(merged.supplierPricesNotMoved, [{ itemId: b, rows: 1 }]);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM supplier_item_price WHERE workspace_id = ? AND supplier_contact_id = ?').get(workspaceId, dup).n, 1);
  store.close();
});

// --- the bank profile and the payment batch (findings 1 and 5) ------------------------------------

test('a vendor merge keeps the payable IBAN: one profile moves, and the duplicate\'s posted bill pays at it', () => {
  const w = vendorWorld();
  const dup = w.vendor('dup1');
  const keep = w.vendor('keep1');
  const billId = w.bill(dup, 'b1');
  must(setCreditorBankProfile(w.ctx, { vendorId: dup, iban: SAMPLE_IBAN, idempotencyKey: 'cbp' }), 'cbp');
  const merged = must(mergeContacts(w.ctx, { sourceId: dup, targetId: keep, idempotencyKey: 'm' }), 'merge').merged;
  assert.equal(merged.repointed['creditor_bank_profile.contact_id'], 1);
  assert.equal(merged.bankProfileKept, null);
  // The posted bill keeps naming the tombstone (frozen), and still pays: the batch reads the survivor's profile.
  const batch = must(createPaymentBatch(w.ctx, { bankAccountId: w.bank, itemIds: [billId], executionDate: '2027-01-11', idempotencyKey: 'batch' }), 'batch').batchId;
  const item = w.store.db.prepare('SELECT vendor_id, creditor_iban FROM payment_batch_item WHERE workspace_id = ? AND batch_id = ?').get(w.workspaceId, batch);
  assert.deepEqual(item, { vendor_id: keep, creditor_iban: SAMPLE_IBAN });
  // A resolve-on-read reader: the vendor filter over either id finds the bill.
  assert.deepEqual(must(listVendorBills(w.ctx, { vendorId: keep }), 'list').bills.map((b) => b.id), [billId]);
  assert.deepEqual(must(listVendorBills(w.ctx, { vendorId: dup }), 'list dup').bills.map((b) => b.id), [billId]);
  w.store.close();
});

test('two bank profiles: the survivor\'s stays, the duplicate\'s stays on the tombstone, named', () => {
  const w = vendorWorld();
  const dup = w.vendor('dup2');
  const keep = w.vendor('keep2');
  must(setCreditorBankProfile(w.ctx, { vendorId: dup, iban: OTHER_IBAN, idempotencyKey: 'cbp-dup' }), 'cbp dup');
  must(setCreditorBankProfile(w.ctx, { vendorId: keep, iban: SAMPLE_IBAN, idempotencyKey: 'cbp-keep' }), 'cbp keep');
  const merged = must(mergeContacts(w.ctx, { sourceId: dup, targetId: keep }), 'merge').merged;
  assert.equal(merged.bankProfileKept, 'target');
  assert.equal(merged.repointed['creditor_bank_profile.contact_id'], 0);
  const iban = (id) => w.store.db.prepare('SELECT iban FROM creditor_bank_profile WHERE workspace_id = ? AND contact_id = ?').get(w.workspaceId, id)?.iban;
  assert.equal(iban(keep), SAMPLE_IBAN);
  assert.equal(iban(dup), OTHER_IBAN);
  w.store.close();
});

test('a generated (and a draft) payment batch naming the duplicate refuses the merge; once paid, the merge runs', () => {
  const w = vendorWorld();
  const dup = w.vendor('dup3');
  const keep = w.vendor('keep3');
  must(setCreditorBankProfile(w.ctx, { vendorId: dup, iban: SAMPLE_IBAN, idempotencyKey: 'cbp' }), 'cbp');
  const batch = must(createPaymentBatch(w.ctx, { bankAccountId: w.bank, itemIds: [w.bill(dup, 'b3')], executionDate: '2027-01-11', idempotencyKey: 'batch' }), 'batch').batchId;
  const before = rowCounts(w.store, w.workspaceId, [dup, keep]);
  const draft = mergeContacts(w.ctx, { sourceId: dup, targetId: keep, idempotencyKey: 'm' });
  assert.equal(draft.error, 'contact_in_open_payment_batch');
  assert.deepEqual(draft.batches.map((b) => [b.batchId, b.status]), [[batch, 'draft']]);
  must(generatePain001(w.ctx, { batchId: batch, idempotencyKey: 'gen' }), 'gen');
  const generated = mergeContacts(w.ctx, { sourceId: dup, targetId: keep, idempotencyKey: 'm' });
  assert.equal(generated.error, 'contact_in_open_payment_batch', 'the reproduction: a generated batch let the merge through');
  assert.deepEqual(generated.batches.map((b) => b.status), ['generated']);
  const after = rowCounts(w.store, w.workspaceId, [dup, keep]);
  assert.equal(after.tombstones, before.tombstones, 'a refusal moves nothing');
  // The paid batch books against the still-live duplicate, then the merge (same key: a refusal is not memoised) runs.
  must(markBatchPaid(w.ctx, { batchId: batch, confirmation: true, valueDate: '2026-10-05', idempotencyKey: 'paid' }), 'paid');
  must(mergeContacts(w.ctx, { sourceId: dup, targetId: keep, idempotencyKey: 'm' }), 'merge after paid');
  w.store.close();
});

// --- the portal grant (security review of K1, MEDIUM) ---------------------------------------------

test('a merge revokes the duplicate\'s live portal grants and leaves the survivor\'s untouched', () => {
  const { ctx, store, workspaceId } = salesSetup();
  const dup = must(createContact(ctx, { partyRole: 'customer', name: 'Portal Alt AG' }), 'dup').contact.id;
  const keep = must(createContact(ctx, { partyRole: 'customer', name: 'Portal Neu AG' }), 'keep').contact.id;
  const grant = (id, contactId, revokedAt = null) =>
    store.db
      .prepare(
        `INSERT INTO portal_grant (id, workspace_id, contact_id, kind, token_hash, scopes, expires_at, revoked_at, local_artifact_json, created_by, created_at, updated_at)
         VALUES (?, ?, ?, 'customer', ?, '[]', '2027-12-31', ?, '{}', 'user_1', ?, ?)`,
      )
      .run(id, workspaceId, contactId, `hash-${id}`, revokedAt, AT, AT);
  grant('g-dup', dup);
  grant('g-dup-old', dup, '2026-05-01T00:00:00.000Z');
  grant('g-keep', keep);
  const merged = must(mergeContacts(ctx, { sourceId: dup, targetId: keep, idempotencyKey: 'm' }), 'merge').merged;
  assert.equal(merged.portalGrantsRevoked, 1);
  const row = (id) => store.db.prepare('SELECT contact_id, revoked_at FROM portal_grant WHERE workspace_id = ? AND id = ?').get(workspaceId, id);
  assert.equal(row('g-dup').contact_id, dup, 'a grant never moves onto the survivor');
  assert.notEqual(row('g-dup').revoked_at, null, 'the duplicate\'s live grant is revoked');
  assert.equal(row('g-dup-old').revoked_at, '2026-05-01T00:00:00.000Z', 'an earlier revocation keeps its own stamp');
  assert.equal(row('g-keep').revoked_at, null, 'the survivor\'s grant is untouched');
  assert.equal(row('g-keep').contact_id, keep);
  store.close();
});

// --- the employee (finding 3) ---------------------------------------------------------------------

test('an employee merge keeps the expense reimbursement payable, to the survivor', () => {
  const t = hrSetup();
  const dup = addVendorContact(t.ctx, 'Alex Doppel', 'emp-dup');
  const keep = addVendorContact(t.ctx, 'Alex Muster', 'emp-keep');
  const { employeeId } = addEmployee(t.ctx, { contactId: dup }, 'k1');
  const { claimId } = submittedClaim(t.ctx, employeeId, {}, 'k1-clm');
  must(mergeContacts(t.ctx, { sourceId: dup, targetId: keep, idempotencyKey: 'm' }), 'merge');
  must(approveClaim(t.ctx, { claimId, confirm: true, idempotencyKey: 'k1-ap' }), 'approve');
  // The reproduction: `requireEmployeeContact` refused `merged`, so the claim could never be paid out.
  const paid = must(reimburseClaim(t.ctx, { claimId, bankAccountId: t.bankId, confirm: true, idempotencyKey: 'k1-rb' }), 'reimburse');
  const counterparty = t.store.db.prepare('SELECT counterparty_id AS c FROM payment WHERE workspace_id = ? AND id = ?').get(t.workspaceId, paid.paymentId).c;
  assert.equal(counterparty, keep);
  t.store.close?.();
});

// --- resolve-on-read readers (finding 2) ----------------------------------------------------------

test('openGuthabenOf: the duplicate\'s parked Guthaben is the survivor\'s Guthaben', () => {
  const t = paymentsSetup();
  const dup = addCustomer(t.ctx, 'Alte Firma AG', 'dup');
  const keep = t.customerId;
  const paidInvoice = issueInvoice(t.ctx, { contactId: dup, key: 'inv-dup' });
  const payment = must(
    recordPayment(t.ctx, {
      direction: 'incoming',
      date: '2026-07-19',
      amountMinor: GROSS_MINOR + 5000,
      bankAccountId: t.bankId,
      counterpartyId: dup,
      allocations: [{ documentId: paidInvoice.id, amountMinor: GROSS_MINOR }],
      onAccountMinor: 5000,
      intent: 'post_payment',
      idempotencyKey: 'pay-dup',
    }),
    'pay',
  );
  must(mergeContacts(t.ctx, { sourceId: dup, targetId: keep, idempotencyKey: 'm' }), 'merge');
  const open = openGuthabenOf(t.ctx, keep, 'incoming');
  assert.deepEqual(open.map((g) => [g.paymentId, g.openMinor]), [[payment.paymentId, 5000]], 'the reproduction: before K1 this was empty');
  assert.deepEqual(openGuthabenOf(t.ctx, dup, 'incoming'), open, 'the tombstone id reads the same identity');
});

test('finding 6: a source merged into another contact is refused, and the refusal is not memoised', () => {
  const { ctx, store, workspaceId } = salesSetup();
  const a = must(createContact(ctx, { partyRole: 'customer', name: 'Eins AG' }), 'a').contact.id;
  const b = must(createContact(ctx, { partyRole: 'customer', name: 'Zwei AG' }), 'b').contact.id;
  const c = must(createContact(ctx, { partyRole: 'customer', name: 'Drei AG' }), 'c').contact.id;
  must(mergeContacts(ctx, { sourceId: a, targetId: b }), 'a into b');
  const memos = () => store.db.prepare("SELECT COUNT(*) AS n FROM idempotency WHERE workspace_id = ? AND key = 'again'").get(workspaceId).n;
  const refused = mergeContacts(ctx, { sourceId: a, targetId: c, idempotencyKey: 'again' });
  assert.equal(refused.error, 'already_merged');
  assert.equal(memos(), 0, 'a refusal is never stored under the key');
  store.close();
});

// --- K1 round 3 (code critic r2 finding 1): the client rate card ------------------------------------

test('an hour on the same project is valued at the client rate before and after the merge (CHF 180)', async () => {
  const { createProject } = await import('../../dist/core/projects/index.js');
  const { rateCardUpsert, timeLog } = await import('../../dist/core/time/index.js');
  const { ctx, store, workspaceId } = salesSetup();
  const dup = must(createContact(ctx, { kind: 'company', partyRole: 'customer', name: 'Doppel Kunde AG', idempotencyKey: 'rc-c1' }), 'dup').contact.id;
  const keep = must(createContact(ctx, { kind: 'company', partyRole: 'customer', name: 'Bleibt Kunde AG', idempotencyKey: 'rc-c2' }), 'keep').contact.id;
  must(rateCardUpsert(ctx, { scope: 'default', rateMinor: 10000, validFrom: '2026-01-01', idempotencyKey: 'rc-d' }), 'default card');
  must(rateCardUpsert(ctx, { scope: 'client', scopeRef: dup, rateMinor: 18000, validFrom: '2026-01-01', idempotencyKey: 'rc-c' }), 'client card');
  const projectId = must(createProject(ctx, { name: 'Website', contactId: dup, idempotencyKey: 'rc-p' }), 'project').project.id;
  const before = must(timeLog(ctx, { userId: 'user_1', projectId, startedAt: '2026-07-16', minutes: 60, idempotencyKey: 'rc-t1' }), 'before').entry;
  assert.equal(before.rateMinor, 18000);
  const merged = must(mergeContacts(ctx, { sourceId: dup, targetId: keep, idempotencyKey: 'rc-m' }), 'merge').merged;
  assert.equal(merged.repointed['rate_card.scope_ref'], 1);
  assert.deepEqual(merged.rateCardsNotMoved, []);
  const after = must(timeLog(ctx, { userId: 'user_1', projectId, startedAt: '2026-07-16', minutes: 60, idempotencyKey: 'rc-t2' }), 'after').entry;
  assert.equal(after.rateMinor, 18000, 'the reproduction: the hour fell back to the CHF 100 default');
  assert.equal(after.rateScope, 'client');
  store.close();
});

test('a survivor with its own open client rate keeps it; the duplicate\'s card stays on the tombstone, named', async () => {
  const { rateCardUpsert } = await import('../../dist/core/time/index.js');
  const { ctx, store, workspaceId } = salesSetup();
  const dup = must(createContact(ctx, { kind: 'company', partyRole: 'customer', name: 'Doppel Kunde AG', idempotencyKey: 'rk-c1' }), 'dup').contact.id;
  const keep = must(createContact(ctx, { kind: 'company', partyRole: 'customer', name: 'Bleibt Kunde AG', idempotencyKey: 'rk-c2' }), 'keep').contact.id;
  must(rateCardUpsert(ctx, { scope: 'client', scopeRef: dup, rateMinor: 18000, validFrom: '2026-01-01', idempotencyKey: 'rk-a' }), 'dup card');
  must(rateCardUpsert(ctx, { scope: 'client', scopeRef: keep, rateMinor: 15000, validFrom: '2026-01-01', idempotencyKey: 'rk-b' }), 'keep card');
  const merged = must(mergeContacts(ctx, { sourceId: dup, targetId: keep, idempotencyKey: 'rk-m' }), 'merge').merged;
  assert.equal(merged.repointed['rate_card.scope_ref'], 0);
  assert.equal(merged.rateCardsNotMoved.length, 1);
  const open = store.db.prepare("SELECT rate_minor AS r FROM rate_card WHERE workspace_id = ? AND scope = 'client' AND scope_ref = ? AND valid_to IS NULL").get(workspaceId, keep);
  assert.equal(open.r, 15000, 'the survivor\'s agreed rate stands');
  store.close();
});

test('P5: a survivor with only an ENDED client card keeps its chain; the duplicate\'s cards are not spliced in', async () => {
  const { rateCardUpsert, rateCardEnd, resolveRate, rateCardList } = await import('../../dist/core/time/index.js');
  const { ctx, store } = salesSetup();
  const keep = must(createContact(ctx, { partyRole: 'customer', name: 'Survivor AG', idempotencyKey: 'p5-a' }), 'keep').contact.id;
  const dup = must(createContact(ctx, { partyRole: 'customer', name: 'Dup AG', idempotencyKey: 'p5-b' }), 'dup').contact.id;
  const sa = must(rateCardUpsert(ctx, { scope: 'client', scopeRef: keep, rateMinor: 15000, validFrom: '2025-01-01', idempotencyKey: 'p5-a1' }), 'keep card').rateCard.id;
  must(rateCardEnd(ctx, { rateCardId: sa, validTo: '2026-12-31', idempotencyKey: 'p5-ae' }), 'end');
  must(rateCardUpsert(ctx, { scope: 'client', scopeRef: dup, rateMinor: 12000, validFrom: '2024-06-01', idempotencyKey: 'p5-b1' }), 'dup card');
  const rateAt = (at) => resolveRate(ctx, { contactId: keep, at }).resolved?.rateMinor;
  const before = ['2024-08-01', '2025-06-01', '2026-08-01'].map(rateAt);
  const merged = must(mergeContacts(ctx, { sourceId: dup, targetId: keep, idempotencyKey: 'p5-m' }), 'merge').merged;
  assert.equal(merged.repointed['rate_card.scope_ref'], 0, 'the duplicate\'s chain stays on the tombstone');
  assert.equal(merged.rateCardsNotMoved.length, 1);
  const chain = rateCardList(ctx, { scope: 'client' }).rateCards.filter((c) => c.scopeRef === keep);
  assert.deepEqual(chain.map((c) => c.rateMinor), [15000], 'one chain, the survivor\'s own');
  assert.deepEqual(['2024-08-01', '2025-06-01', '2026-08-01'].map(rateAt), before, 'no past date changes rate');
  const next = rateCardUpsert(ctx, { scope: 'client', scopeRef: keep, rateMinor: 16000, validFrom: '2027-01-01', idempotencyKey: 'p5-a2' });
  assert.equal(next.ok, true, JSON.stringify(next));
  store.close();
});


// --- K1 round 3 (code critic r2 finding 4): a PROPOSED dunning run follows the merge ------------------------

test('a proposed dunning run letters the survivor after a merge; nothing names the tombstone', async () => {
  const { SCENARIOS, fixture } = await import('../api/conformance-contract.mjs');
  const fx = fixture();
  fx.deps.actor = 'studio';
  SCENARIOS.propose_dunning_run(fx);
  const run = fx.call('propose_dunning_run', { idempotencyKey: 'k1-p' });
  assert.equal(run.ok, true, JSON.stringify(run));
  const db = fx.deps.store.db;
  const item = db.prepare('SELECT debtor_id, document_id FROM dunning_item WHERE run_id = ?').get(run.runId);
  const surv = fx.call('create_contact', { partyRole: 'customer', kind: 'company', name: 'Bleibt Kunde AG', email: 'neu@bleibt.example', idempotencyKey: 'k1-s' });
  const merged = fx.call('contacts_merge', { sourceId: item.debtor_id, targetId: surv.contact.id, idempotencyKey: 'k1-m' });
  assert.equal(merged.ok, true, JSON.stringify(merged));
  assert.equal(merged.merged.repointed['dunning_item.debtor_id'], 1);
  const debtors = db.prepare('SELECT debtor_id FROM dunning_item WHERE run_id = ?').all(run.runId).map((r) => r.debtor_id);
  assert.deepEqual(debtors, [surv.contact.id], 'the reproduction: the item still named the duplicate');
});
