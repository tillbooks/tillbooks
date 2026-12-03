// @ts-nocheck
// D253 (privacy critic blocker on the parked `claude/d253-masked-copy-rebuild`, c5ae4d74f, ported onto develop):
// the order addresses of the contact erasure (US-C00.9).
//   - `purchase_order.mailed_to` (the address a purchase order was mailed to the person as supplier),
//     `purchase_order.deliver_to_text` (the drop-ship address typed for the person as recipient) and
//     `sales_order.confirmation_sent_to` (the address an order confirmation was mailed to) are blanked, like
//     `document.sent_to_email`, and the result reports them as `orderAddressesBlanked`;
//   - `sales_order.delivery_address` (the order as agreed) and `payment_batch_item.creditor_address` (the frozen
//     pain.001 creditor block) are retained business records (OR 958f), declared with a reason and a counted row
//     number. Like the creditor name and IBAN, the address of an item of a batch discarded before its file goes;
//   - the I01 version images (`po_version.header_snapshot`) of a drop-ship order lose the address with the live column,
//     so the active version still equals the live order (OP14);
//   - critic r1 and r2: the blanked values join the LINKED copy-sweep needles (a mailed-to address, which may be a third
//     party's, with the carrying order or document in the link set; the drop-ship text whole and each line), so a keyed
//     replay of `po_upsert` no longer hands the address back and nobody else's row loses it; version images
//     of an order delivering to the person go whatever they say (fail closed), and an image of a re-pointed order is
//     found by its text.
// Synthetic by construction: invented names and addresses, the SIX sample IBAN.

import test from 'node:test';
import assert from 'node:assert/strict';

import { anonymiseContact, createContact } from '../../dist/core/sales/index.js';
import { ERASURE_BLANKED_FIELDS, ERASURE_RETAINED_FIELDS } from '../../dist/core/sales/contactMerge.js';
import { setup, newWorkspace } from './support.mjs';
import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const AT = '2026-10-01T08:00:00.000Z';
const SAMPLE_IBAN = 'CH9300762011623852957';
const EMAIL = 'weg@example.ch';
const DROP_SHIP = 'Erfunden Weg\nWegstrasse 1\n9999 Wegdorf';
const DELIVERY = 'Wegstrasse 1\n9999 Wegdorf';
const CREDITOR_ADDRESS = JSON.stringify({ street: 'Wegstrasse', buildingNo: '1', zip: '9999', town: 'Wegdorf', country: 'CH' });

function must(res, what) {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res).slice(0, 600)}`);
  return res;
}

/** Insert a row with every NOT NULL column without a default filled (an enum's first literal, a time, a 1), then `values`. */
function insertRow(db, table, values) {
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table).sql;
  const names = Object.keys(values);
  const vals = Object.values(values);
  for (const c of db.pragma(`table_info("${table}")`)) {
    if (names.includes(c.name) || !c.notnull || c.dflt_value !== null || c.pk) continue;
    const literal = new RegExp(`CHECK\\s*\\(\\s*"?${c.name}"?\\s+IN\\s*\\(\\s*'([^']+)'`, 'i').exec(sql)?.[1];
    names.push(c.name);
    vals.push(literal ?? (/INT|REAL/i.test(c.type) ? 1 : c.name.endsWith('_at') || c.name.endsWith('_date') || c.name === 'date' ? AT : `${table}-${c.name}`));
  }
  db.prepare(`INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...vals);
}

test('the D253 order columns are classified: erased, or retained with a reason', () => {
  const declared = (list) => new Set(list.flatMap((f) => f.columns.map((c) => `${f.table}.${c}`)));
  const blanked = declared(ERASURE_BLANKED_FIELDS);
  const retained = declared(ERASURE_RETAINED_FIELDS);
  for (const k of ['purchase_order.mailed_to', 'purchase_order.deliver_to_text', 'sales_order.confirmation_sent_to']) {
    assert.ok(blanked.has(k), `${k} is erased`);
    assert.ok(!retained.has(k), `${k} is not also retained`);
  }
  for (const k of ['sales_order.delivery_address', 'payment_batch_item.creditor_address']) {
    assert.ok(retained.has(k), `${k} is retained`);
    assert.ok(!blanked.has(k), `${k} is not also erased`);
  }
  const so = ERASURE_RETAINED_FIELDS.find((f) => f.table === 'sales_order');
  assert.match(so.reason, /OR958f/);
});

/** A person who is both supplier and customer, with orders that carry the person's addresses. */
function world() {
  const w = setup();
  const db = w.store.db;
  const ws = w.workspaceId;
  const p = must(createContact(w.ctx, { partyRole: 'both', kind: 'person', name: 'Erfunden Weg', email: EMAIL, idempotencyKey: 'p' }), 'person').contact.id;
  const other = must(createContact(w.ctx, { partyRole: 'vendor', kind: 'company', name: 'Lieferant AG', email: 'bestellung@lieferant.example', idempotencyKey: 'o' }), 'other').contact.id;
  db.pragma('foreign_keys = OFF');
  // The person as supplier: the order was mailed to the person.
  insertRow(db, 'purchase_order', { id: 'po-1', workspace_id: ws, number: 'B-1', supplier_contact_id: p, status: 'closed', created_at: AT, updated_at: AT, mailed_to: EMAIL });
  // Another supplier ships straight to the person (drop-ship): the address typed for the person.
  insertRow(db, 'purchase_order', { id: 'po-2', workspace_id: ws, number: 'B-2', supplier_contact_id: other, status: 'closed', created_at: AT, updated_at: AT, mailed_to: 'bestellung@lieferant.example', deliver_to_kind: 'customer', deliver_to_contact_id: p, deliver_to_text: DROP_SHIP });
  // The other supplier's own order, shipped to a typed address of somebody else: none of the person's business.
  // The I01 version images of the drop-ship order freeze the address (two versions), and of the other order its own.
  const header = (deliverToText) => JSON.stringify({ number: 'B-2', supplierContactId: other, status: 'sent', revision: 1, currency: 'CHF', totalRappen: 0, totalBaseRappen: 0, fxRate: null, expectedOn: null, note: null, sourceDocumentType: null, sourceDocumentId: null, deliverToText });
  insertRow(db, 'po_version', { id: 'pv-1', workspace_id: ws, po_id: 'po-2', version_number: 1, status: 'superseded', header_snapshot: header(DROP_SHIP), lines_snapshot: '[]', created_at: AT });
  insertRow(db, 'po_version', { id: 'pv-2', workspace_id: ws, po_id: 'po-2', version_number: 2, status: 'active', header_snapshot: header(DROP_SHIP), lines_snapshot: '[]', created_at: AT });
  insertRow(db, 'po_version', { id: 'pv-3', workspace_id: ws, po_id: 'po-3', version_number: 1, status: 'active', header_snapshot: header('Lager Nord\n1111 Irgendwo'), lines_snapshot: '[]', created_at: AT });
  insertRow(db, 'purchase_order', { id: 'po-3', workspace_id: ws, number: 'B-3', supplier_contact_id: other, status: 'closed', created_at: AT, updated_at: AT, mailed_to: 'bestellung@lieferant.example', deliver_to_kind: 'other', deliver_to_text: 'Lager Nord\n1111 Irgendwo' });
  // The person as customer: the confirmation was mailed, the delivery address is the order as agreed.
  insertRow(db, 'sales_order', { id: 'so-1', workspace_id: ws, contact_id: p, status: 'closed', confirmation_sent_to: EMAIL, delivery_address: DELIVERY });
  insertRow(db, 'sales_order', { id: 'so-2', workspace_id: ws, contact_id: p, status: 'closed', confirmation_sent_to: null, delivery_address: null });
  insertRow(db, 'sales_order', { id: 'so-3', workspace_id: ws, contact_id: other, status: 'closed', confirmation_sent_to: 'bestellung@lieferant.example', delivery_address: 'Lager Nord' });
  // A pain.001 file was generated for one batch; another batch was discarded before its file.
  insertRow(db, 'payment_batch', { id: 'pb-1', workspace_id: ws, bank_account_id: 'ba-1', execution_date: '2026-09-02', status: 'generated', generated_at: AT, idempotency_key: 'pb-1', created_at: AT, created_by: 'studio' });
  insertRow(db, 'payment_batch_item', { id: 'pbi-1', batch_id: 'pb-1', workspace_id: ws, vendor_bill_id: 'vb-1', vendor_id: p, amount_minor: 10000, currency: 'CHF', creditor_iban: SAMPLE_IBAN, creditor_name: 'Erfunden Weg', creditor_address: CREDITOR_ADDRESS, created_at: AT });
  insertRow(db, 'payment_batch', { id: 'pb-2', workspace_id: ws, bank_account_id: 'ba-1', execution_date: '2026-08-02', status: 'discarded', generated_at: null, idempotency_key: 'pb-2', created_at: AT, created_by: 'studio' });
  insertRow(db, 'payment_batch_item', { id: 'pbi-2', batch_id: 'pb-2', workspace_id: ws, vendor_bill_id: 'vb-2', vendor_id: p, amount_minor: 10000, currency: 'CHF', creditor_iban: SAMPLE_IBAN, creditor_name: 'Erfunden Weg', creditor_address: CREDITOR_ADDRESS, created_at: AT });
  db.pragma('foreign_keys = ON');
  return { w, db, ws, p, other };
}

test('anonymiseContact blanks the order addresses of the identity and counts the retained order records', () => {
  const { w, db, p } = world();
  try {
    const erased = must(anonymiseContact(w.ctx, { contactId: p, idempotencyKey: 'e' }), 'erase');
    assert.deepEqual(erased.orderAddressesBlanked, { purchaseOrdersMailedTo: 1, purchaseOrdersDeliverTo: 1, poVersionsDeliverTo: 2, salesOrdersConfirmationSentTo: 1 });

    const po = (id) => ({ ...db.prepare('SELECT mailed_to, deliver_to_contact_id, deliver_to_text FROM purchase_order WHERE id = ?').get(id) });
    assert.equal(po('po-1').mailed_to, null, 'the address the order was mailed to the person');
    assert.equal(po('po-2').deliver_to_text, null, 'the drop-ship address typed for the person');
    assert.equal(po('po-2').deliver_to_contact_id, p, 'the link stays (open work beside the supplier, D236)');
    assert.equal(po('po-2').mailed_to, 'bestellung@lieferant.example', "the other supplier's address is not the person's");
    assert.deepEqual(po('po-3'), { mailed_to: 'bestellung@lieferant.example', deliver_to_contact_id: null, deliver_to_text: 'Lager Nord\n1111 Irgendwo' });
    const version = (id) => JSON.parse(db.prepare('SELECT header_snapshot AS h FROM po_version WHERE id = ?').get(id).h);
    for (const id of ['pv-1', 'pv-2']) {
      assert.equal(version(id).deliverToText, null, `${id}: the version image loses the drop-ship address`);
      assert.equal(version(id).number, 'B-2', `${id}: every other member of the image stays`);
    }
    assert.equal(version('pv-3').deliverToText, 'Lager Nord\n1111 Irgendwo', "another order's version is untouched");
    assert.ok(!JSON.stringify(db.prepare('SELECT * FROM purchase_order').all()).includes('Wegstrasse'), 'no order row keeps the drop-ship address');

    const so = (id) => ({ ...db.prepare('SELECT confirmation_sent_to, delivery_address FROM sales_order WHERE id = ?').get(id) });
    assert.deepEqual(so('so-1'), { confirmation_sent_to: null, delivery_address: DELIVERY }, 'the confirmation address goes, the order as agreed stays');
    assert.deepEqual(so('so-3'), { confirmation_sent_to: 'bestellung@lieferant.example', delivery_address: 'Lager Nord' });

    const retained = Object.fromEntries(erased.retained.map((r) => [r.table, r]));
    assert.equal(retained.sales_order.rows, 1, 'the one order of the identity that names a delivery address');
    assert.deepEqual(retained.sales_order.columns, ['delivery_address']);
    assert.ok(retained.payment_batch_item.columns.includes('creditor_address'));
    assert.equal(retained.payment_batch_item.rows, 1, 'only the item behind a generated file');

    const item = (id) => db.prepare('SELECT creditor_name, creditor_iban, creditor_address FROM payment_batch_item WHERE id = ?').get(id);
    assert.equal(item('pbi-1').creditor_address, CREDITOR_ADDRESS, 'the creditor block of a generated pain.001 stays');
    assert.deepEqual({ ...item('pbi-2') }, { creditor_name: null, creditor_iban: '', creditor_address: null }, 'a discarded draft never reached a bank');
    assert.equal(erased.paymentSnapshotsCleared.items, 1);

    // A second erasure (a new key) finds nothing left to blank.
    const again = must(anonymiseContact(w.ctx, { contactId: p, idempotencyKey: 'e2' }), 'erase again');
    assert.deepEqual(again.orderAddressesBlanked, { purchaseOrdersMailedTo: 0, purchaseOrdersDeliverTo: 0, poVersionsDeliverTo: 0, salesOrdersConfirmationSentTo: 0 });
  } finally {
    w.store.close();
  }
});

test("§H-TENANT: the erasure blanks only its own workspace's order addresses", () => {
  const w = setup();
  try {
    const other = newWorkspace(w.deps, 'Andere GmbH');
    const db = w.store.db;
    const p = must(createContact(w.ctx, { partyRole: 'both', kind: 'person', name: 'Erfunden Weg', email: EMAIL, idempotencyKey: 'p' }), 'contact').contact.id;
    db.pragma('foreign_keys = OFF');
    // The other workspace's orders name the same contact id (a forged cross-tenant reference): they must stay.
    insertRow(db, 'purchase_order', { id: 'po-x', workspace_id: other.workspaceId, number: 'B-9', supplier_contact_id: p, status: 'closed', created_at: AT, updated_at: AT, mailed_to: 'other@example.ch', deliver_to_kind: 'customer', deliver_to_contact_id: p, deliver_to_text: 'Anderswo 1' });
    insertRow(db, 'po_version', { id: 'pv-x', workspace_id: other.workspaceId, po_id: 'po-x', version_number: 1, status: 'active', header_snapshot: JSON.stringify({ number: 'B-9', deliverToText: 'Anderswo 1' }), lines_snapshot: '[]', created_at: AT });
    insertRow(db, 'sales_order', { id: 'so-x', workspace_id: other.workspaceId, contact_id: p, status: 'closed', confirmation_sent_to: 'other@example.ch', delivery_address: 'Anderswo 1' });
    db.pragma('foreign_keys = ON');
    const erased = must(anonymiseContact(w.ctx, { contactId: p, idempotencyKey: 'e' }), 'erase');
    assert.deepEqual(erased.orderAddressesBlanked, { purchaseOrdersMailedTo: 0, purchaseOrdersDeliverTo: 0, poVersionsDeliverTo: 0, salesOrdersConfirmationSentTo: 0 });
    assert.equal(erased.retained.find((r) => r.table === 'sales_order').rows, 0, 'the other book\'s order is not counted');
    assert.deepEqual({ ...db.prepare("SELECT mailed_to, deliver_to_text FROM purchase_order WHERE id = 'po-x'").get() }, { mailed_to: 'other@example.ch', deliver_to_text: 'Anderswo 1' });
    assert.equal(db.prepare("SELECT confirmation_sent_to AS v FROM sales_order WHERE id = 'so-x'").get().v, 'other@example.ch');
    assert.equal(JSON.parse(db.prepare("SELECT header_snapshot AS h FROM po_version WHERE id = 'pv-x'").get().h).deliverToText, 'Anderswo 1');
  } finally {
    w.store.close();
  }
});

test('critic r1: through the real verbs, a keyed replay of po_upsert no longer hands the drop-ship address back', () => {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Einkauf AG', 'd253-orders');
  const run = (name, input) => must(getAction(name).run(deps, { workspaceId, ...input }), name);
  const person = run('create_contact', { partyRole: 'both', kind: 'person', name: 'Erfunden Weg', email: EMAIL, idempotencyKey: 'p' }).contact.id;
  const supplier = run('create_contact', { partyRole: 'vendor', kind: 'company', name: 'Lieferant AG', idempotencyKey: 's' }).contact.id;
  const item = run('create_item', { name: 'Rohstoff', defaultUnitPriceMinor: 12000, idempotencyKey: 'i' }).item.id;
  const ADDRESS = 'Ferienhaus Bergblick\nAlpweg 77\n3999 Hinterdorf';
  const upsert = { supplierContactId: supplier, deliverToKind: 'customer', deliverToContactId: person, deliverToText: ADDRESS, lines: [{ itemId: item, qty: 1, unitPriceRappen: 12000 }], idempotencyKey: 'po' };
  const po = run('po_upsert', upsert);
  run('po_version_list', { poId: po.poId }); // materialises version 1, which freezes the address
  // Another order to somebody else, typed the same street by chance: none of the person's business.
  const otherPo = run('po_upsert', { supplierContactId: supplier, deliverToKind: 'customer', deliverToText: 'Lager Nord\nAlpweg 77\n1111 Irgendwo', lines: [{ itemId: item, qty: 1, unitPriceRappen: 12000 }], idempotencyKey: 'po-other' });
  run('po_version_list', { poId: otherPo.poId });
  const db = deps.store.db;
  assert.ok(JSON.stringify(db.prepare('SELECT result_json FROM idempotency WHERE workspace_id = ?').all(workspaceId)).includes('Alpweg 77'), 'control: the stored result carries the address');

  run('contacts_anonymise', { contactId: person, idempotencyKey: 'erase' });

  const replay = JSON.stringify(run('po_upsert', upsert));
  for (const part of ['Ferienhaus Bergblick', 'Alpweg 77', '3999 Hinterdorf']) assert.ok(!replay.includes(part), `the replay hands back "${part}"`);
  const own = JSON.stringify(db.prepare('SELECT * FROM po_version WHERE workspace_id = ? AND po_id = ?').all(workspaceId, po.poId));
  assert.ok(!own.includes('Alpweg 77'), 'the version image keeps the address');
  const other = db.prepare('SELECT deliver_to_text AS t FROM purchase_order WHERE workspace_id = ? AND id = ?').get(workspaceId, otherPo.poId).t;
  assert.equal(other, 'Lager Nord\nAlpweg 77\n1111 Irgendwo', "another recipient's order is untouched");
  const otherVersion = db.prepare('SELECT header_snapshot AS h FROM po_version WHERE workspace_id = ? AND po_id = ?').get(workspaceId, otherPo.poId).h;
  assert.equal(JSON.parse(otherVersion).deliverToText, other, "and so is its version image");
  deps.store.close();
});

test('critic r1 and r2, security review: every image of an order delivering to the person goes (fail closed); a re-pointed order\'s image is found by a live text', () => {
  const { w, db, ws, p, other } = world();
  try {
    // po-2 delivers to the person today; its superseded first image holds an earlier recipient's text (re-pointed since).
    db.prepare("UPDATE po_version SET header_snapshot = json_set(header_snapshot, '$.deliverToText', 'Jemand Anders\nAndersweg 5') WHERE id = 'pv-1'").run();
    // An order re-pointed AWAY from the person keeps the person's address in a superseded image.
    db.pragma('foreign_keys = OFF');
    db.prepare(
      `INSERT INTO purchase_order (id, workspace_id, number, supplier_contact_id, status, created_at, updated_at, deliver_to_kind, deliver_to_text)
       VALUES ('po-4', ?, 'B-4', ?, 'closed', ?, ?, 'customer', 'Neuer Empfang 9')`,
    ).run(ws, other, AT, AT);
    const head = (t) => JSON.stringify({ number: 'B-4', deliverToText: t });
    db.prepare("INSERT INTO po_version (id, workspace_id, po_id, version_number, status, header_snapshot, lines_snapshot, created_at) VALUES ('pv-4a', ?, 'po-4', 1, 'superseded', ?, '[]', ?)").run(ws, head(DROP_SHIP), AT);
    // Critic r2: a text taken from an IMAGE (pv-1's, an earlier recipient's) never selects another order's image; only
    // a live text typed for the person does, or (critic r3, security review) a text naming the person by name.
    db.prepare("INSERT INTO po_version (id, workspace_id, po_id, version_number, status, header_snapshot, lines_snapshot, created_at) VALUES ('pv-4c', ?, 'po-4', 3, 'superseded', ?, '[]', ?)").run(ws, head('Jemand Anders\nAndersweg 5'), AT);
    db.prepare("INSERT INTO po_version (id, workspace_id, po_id, version_number, status, header_snapshot, lines_snapshot, created_at) VALUES ('pv-4d', ?, 'po-4', 4, 'superseded', ?, '[]', ?)").run(ws, head('Erfunden Weg\nAltweg 3\n9999 Wegdorf'), AT);
    db.prepare("INSERT INTO po_version (id, workspace_id, po_id, version_number, status, header_snapshot, lines_snapshot, created_at) VALUES ('pv-4b', ?, 'po-4', 2, 'active', ?, '[]', ?)").run(ws, head('Neuer Empfang 9'), AT);
    db.pragma('foreign_keys = ON');
    const erased = must(anonymiseContact(w.ctx, { contactId: p, idempotencyKey: 'e' }), 'erase');
    const text = (id) => JSON.parse(db.prepare('SELECT header_snapshot AS h FROM po_version WHERE id = ?').get(id).h).deliverToText;
    assert.equal(text('pv-1'), null, 'every image of an order delivering to the person goes, whatever it says (fail closed)');
    assert.equal(text('pv-2'), null, 'the active image mirrors the blanked order');
    assert.equal(text('pv-4a'), null, "the person's address in an image of a re-pointed order goes");
    assert.equal(text('pv-4b'), 'Neuer Empfang 9', 'the active image of that order mirrors its live text and stays');
    assert.equal(text('pv-4c'), 'Jemand Anders\nAndersweg 5', "an image text never selects another order's image");
    assert.equal(text('pv-4d'), null, "another order's superseded image that names the person goes");
    assert.equal(erased.orderAddressesBlanked.poVersionsDeliverTo, 4);
  } finally {
    w.store.close();
  }
});

test('critic r1, r2 and r4: a mailed-to address leaves the copies of that paper and nobody else\'s rows', () => {
  const w = setup();
  try {
    const db = w.store.db;
    const ws = w.workspaceId;
    const p = must(createContact(w.ctx, { partyRole: 'both', kind: 'person', name: 'Erfunden Weg', email: EMAIL, idempotencyKey: 'p' }), 'person').contact.id;
    // The Treuhänder the person's papers were mailed to serves other clients of the book too.
    const OVERRIDE = 'buchhaltung@treuhand.example';
    db.pragma('foreign_keys = OFF');
    insertRow(db, 'purchase_order', { id: 'po-m', workspace_id: ws, number: 'B-7', supplier_contact_id: p, status: 'sent', created_at: AT, updated_at: AT, mailed_to: OVERRIDE });
    insertRow(db, 'sales_order', { id: 'so-m', workspace_id: ws, contact_id: p, status: 'closed', confirmation_sent_to: 'auftragerfunden@example.org' });
    // The Treuhänder's address is used for another client's papers too.
    const client = must(createContact(w.ctx, { partyRole: 'vendor', kind: 'company', name: 'Andere Klientin AG', idempotencyKey: 'c' }), 'client').contact.id;
    insertRow(db, 'purchase_order', { id: 'po-c', workspace_id: ws, number: 'B-8', supplier_contact_id: client, status: 'sent', created_at: AT, updated_at: AT, mailed_to: OVERRIDE });
    db.pragma('foreign_keys = ON');
    // The send verbs store their result keyed on the ORDER, with no contact id in it: linked through the order id.
    const put = db.prepare('INSERT INTO idempotency (workspace_id, key, verb, result_json, created_at) VALUES (?, ?, ?, ?, ?)');
    put.run(ws, 'k-po', 'po_mail', JSON.stringify({ ok: true, poId: 'po-m', sentTo: OVERRIDE }), AT);
    put.run(ws, 'k-so', 'sales_order_send', JSON.stringify({ ok: true, orderId: 'so-m', sentTo: 'auftragerfunden@example.org' }), AT);
    put.run(ws, 'k-x', 'po_mail', JSON.stringify({ ok: true, poId: 'po-z', sentTo: 'einkauf@lieferant.example' }), AT);
    // Another client's paper went to the same Treuhänder: that row is not the person's and keeps the address.
    put.run(ws, 'k-shared', 'po_mail', JSON.stringify({ ok: true, poId: 'po-c', sentTo: OVERRIDE }), AT);
    // Critic r4: a mailed-to address is never a global needle, even one nobody else uses (it may be the shop's own
    // mailbox): a free-standing copy naming no id keeps it, the named residual of US-C00.9.
    put.run(ws, 'k-free', 'agent_note', JSON.stringify({ ok: true, text: 'Bestätigung an auftragerfunden@example.org' }), AT);
    must(anonymiseContact(w.ctx, { contactId: p, idempotencyKey: 'e' }), 'erase');
    const stored = (key) => db.prepare('SELECT result_json AS j FROM idempotency WHERE workspace_id = ? AND key = ?').get(ws, key).j;
    assert.ok(!stored('k-po').includes(OVERRIDE), 'the purchase order mail result keeps the address');
    assert.ok(!stored('k-so').includes('auftragerfunden@example.org'), 'the confirmation result keeps the address');
    assert.ok(stored('k-x').includes('einkauf@lieferant.example'), "another supplier's result is untouched");
    assert.ok(stored('k-shared').includes(OVERRIDE), "a third party's shared address stays on another client's row");
    assert.ok(stored('k-free').includes('auftragerfunden@example.org'), 'an unlinked copy is never swept by a mailed-to address');
    assert.equal(db.prepare("SELECT mailed_to AS v FROM purchase_order WHERE id = 'po-c'").get().v, OVERRIDE, "the other client's order keeps it");
  } finally {
    w.store.close();
  }
});
