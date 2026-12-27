// @ts-nocheck
// C00 US-C00.9: what an erasure leaves is said, and nothing of the kind is left unsaid. The first test fills every text of
// the book with the person's name and compares what still holds it afterwards with the answer, read independently of the
// engine's own list. Invented names only.
import assert from 'node:assert/strict';
import test from 'node:test';

import { world } from './customer-standing-support.mjs';
import { CUSTOMER_RECORDS } from '../../dist/core/sales/customerRecordWas.js';
import { OWN_WORDS } from '../../dist/core/sales/erasedName.js';

const NAME = 'Zita Baumgartner';
const OTHER = 'Restaurant Lindenhof GmbH';
const TEXT = `${NAME}\nAhornweg 7\n3400 Burgdorf`;

const columnsOf = (w, table) => w.store.db.prepare(`PRAGMA table_info("${table}")`).all();
const tablesOf = (w) =>
  w.store.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((t) => t.name);
const one = (w, table, id) => w.store.db.prepare(`SELECT * FROM "${table}" WHERE id = ?`).get(id);
const erase = (w, contactId, key = 'erase') => w.must('contacts_anonymise', { contactId, idempotencyKey: key });
/** `table.column` to the number of rows that hold `word`. */
function holders(w, word) {
  const out = {};
  for (const table of tablesOf(w)) {
    for (const c of columnsOf(w, table)) {
      const { n } = w.store.db.prepare(`SELECT COUNT(*) AS n FROM "${table}" WHERE CAST("${c.name}" AS TEXT) LIKE ?`).get(`%${word}%`);
      if (n > 0) out[`${table}.${c.name}`] = n;
    }
  }
  return out;
}
const said = (list) => Object.fromEntries(list.flatMap((l) => l.columns.map((c) => [`${l.table}.${c}`, l.rows])));

/** One customer with a record of each kind that can be given to somebody else, and a deal and a price list. */
function book() {
  const w = world();
  w.set('sales_orders.call_off', 'on');
  const zita = w.customer(NAME, { address: { street: 'Ahornweg', houseNo: '7', zip: '3400', city: 'Burgdorf', country: 'CH' } });
  const other = w.customer(OTHER);
  const lines = [{ description: 'Eiche', quantityMilli: 1000, unitPriceMinor: 100, taxCode: 'UST81' }];
  const agreement = (contactId, more = {}) => w.must('sales_agreement_save', { contactId, lines, idempotencyKey: w.key('agr'), ...more }).agreement.id;
  return { w, zita, other, agreement };
}
function records({ w, zita, agreement }) {
  const id = (r, name) => r[name]?.id ?? r[`${name}Id`];
  const r = {
    sales_agreement: agreement(zita),
    sales_order: w.must('sales_order_create', { contactId: zita, lines: [w.line()], idempotencyKey: 'so' }).salesOrder.id,
    project: id(w.must('project_create', { contactId: zita, name: 'Umbau', idempotencyKey: 'p' }), 'project'),
    retainer: id(w.must('retainer_create', { contactId: zita, period: 'monthly', feeRappen: 50000, startsOn: '2026-07-01', taxCode: 'UST81', idempotencyKey: 'rt' }), 'retainer'),
    recurring_schedule: id(w.must('create_recurring_schedule', { contactId: zita, lines: [w.line()], interval: 'monthly', anchorDate: '2026-08-16', name: 'Wartung', idempotencyKey: 'rs' }), 'schedule'),
    deal: id(w.must('deals_create', { contactId: zita, title: 'Empfang', valueMinor: 100000, idempotencyKey: 'd' }), 'deal'),
    price_list: id(w.must('price_lists_upsert', { name: 'Preise', contactId: zita, idempotencyKey: 'pl' }), 'priceList'),
  };
  w.must('project_phase_add', { projectId: r.project, name: 'Montage', idempotencyKey: 'ph' });
  w.must('create_item', { name: 'Leim', defaultUnitPriceMinor: 1000, idempotencyKey: 'i' });
  w.must('tasks_create', { title: 'Anrufen', assigneeUserId: 'studio', entityKind: 'contact', entityId: zita, idempotencyKey: 't' });
  w.invoice(w.customer('Muster Bau GmbH'));
  return r;
}

test('every text of the book that still names an erased person stands in the answer, with its number of rows', () => {
  const b = book();
  const { w, zita, other } = b;
  const own = records(b);
  // The name into every text column of every table that takes it: one that holds a code, a key or JSON refuses or is left.
  let filled = 0;
  w.store.db.pragma('foreign_keys = OFF');
  for (const table of tablesOf(w)) {
    if (['contact', 'workspace', 'account', 'audit_log', 'workspace_member'].includes(table) || !columnsOf(w, table).some((c) => c.name === 'workspace_id')) continue;
    for (const c of columnsOf(w, table)) {
      if (!/TEXT/i.test(c.type) || /(^|_)(ids?|keys?|json|hash|status|kind|type|state|at|on|date|currency|tool|verb|actor|by|code|period|interval)$/.test(c.name)) continue;
      const sample = w.store.db.prepare(`SELECT "${c.name}" AS v FROM "${table}" WHERE "${c.name}" IS NOT NULL LIMIT 1`).get();
      if (/^[[{]/.test(sample?.v ?? '')) continue;
      try {
        filled += w.store.db.prepare(`UPDATE "${table}" SET "${c.name}" = ?`).run(`Für ${NAME} notiert`).changes > 0 ? 1 : 0;
      } catch {
        // A constraint or a frozen row.
      }
    }
  }
  w.store.db.prepare('UPDATE contact SET name = ? WHERE id = ?').run(NAME, zita);
  assert.ok(filled > 60, `the book is filled (${filled} columns)`);

  const answer = erase(w, zita);
  assert.deepEqual(said([...answer.nameLeft, ...answer.leftInPayroll.nameLeft]), holders(w, NAME), 'what the answer names is what stands');
  for (const [table, id] of Object.entries(own)) {
    for (const column of OWN_WORDS[table]) assert.doesNotMatch(String(one(w, table, id)[column]), /Baumgartner/, `${table}.${column} of the person's own record`);
  }
  assert.equal(answer.textsRedacted.ownRecords, Object.keys(own).length);
  assert.equal(answer.nameLeft.find((l) => l.table === 'item' && l.columns[0] === 'name').reason, 'text_left_as_typed');
  assert.equal(answer.nameLeft.find((l) => l.table === 'document').reason, 'OR958f');
  assert.doesNotMatch(JSON.stringify(answer.nameLeft), /Baumgartner/, 'never the words');
  assert.equal(one(w, 'contact', other).name, OTHER);
});

test('the name goes from the reference of the person\'s own Serie and from its planned change, which stays readable', () => {
  const { w, zita } = book();
  const line = { description: 'Pflege', unitPriceMinor: 42000, taxCode: 'UST81' };
  const id = w.must('create_recurring_schedule', { contactId: zita, lines: [line], interval: 'monthly', anchorDate: '2026-08-16', customerReference: `${NAME} 7`, idempotencyKey: 'rs' }).schedule.id;
  w.must('update_recurring_schedule', { scheduleId: id, patch: { customerReference: `${NAME} 8`, notes: `Für ${NAME}` }, effectiveFrom: '2026-09-16', idempotencyKey: 'plan' });
  w.must('end_recurring_schedule', { scheduleId: id, idempotencyKey: 'end' });
  const answer = erase(w, zita);
  const row = one(w, 'recurring_schedule', id);
  assert.match(row.customer_reference, / 7$/);
  assert.doesNotMatch(row.customer_reference + row.pending_change, /Baumgartner/);
  const planned = JSON.parse(row.pending_change);
  assert.deepEqual([planned.effectiveFrom, / 8$/.test(planned.customerReference)], ['2026-09-16', true]);
  assert.deepEqual(answer.nameLeft.filter((l) => l.table === 'recurring_schedule'), []);
});

test('a customer whose name reads like a word of the planned change leaves that change whole', () => {
  for (const name of ['Lines', 'UST81', 'Notes', 'Std']) {
    const { w } = book();
    const who = w.customer(name);
    const line = { description: 'Pflege', unit: 'Std', quantityMilli: 1000, unitPriceMinor: 42000, taxCode: 'UST81' };
    const id = w.must('create_recurring_schedule', { contactId: who, lines: [line], interval: 'monthly', anchorDate: '2026-08-16', idempotencyKey: `rs-${name}` }).schedule.id;
    w.must('update_recurring_schedule', { scheduleId: id, patch: { lines: [{ ...line, unitPriceMinor: 50000 }], notes: `Rabatt ${name}` }, effectiveFrom: '2026-09-16', idempotencyKey: `plan-${name}` });
    const before = JSON.parse(one(w, 'recurring_schedule', id).pending_change);
    w.must('end_recurring_schedule', { scheduleId: id, idempotencyKey: `end-${name}` });
    erase(w, who);
    const after = JSON.parse(one(w, 'recurring_schedule', id).pending_change);
    assert.deepEqual(after.lines, before.lines, name);
    assert.deepEqual(Object.keys(after), Object.keys(before), name);
    assert.doesNotMatch(after.notes, new RegExp(name), name);
  }
});

test('the name goes from the person\'s own agreement, and one of another customer keeps it and is named', () => {
  const { w, zita, other, agreement } = book();
  const mine = agreement(zita, { title: `Rahmen ${NAME}`, customerReference: `${NAME} privat`, notes: `${NAME} ruft an` });
  const theirs = agreement(other, { customerReference: `Empfohlen von ${NAME}` });
  const answer = erase(w, zita);
  assert.deepEqual([one(w, 'sales_agreement', mine).title, one(w, 'sales_agreement', mine).customer_reference, one(w, 'sales_agreement', mine).notes], ['Rahmen [anonymisiert]', '[anonymisiert] privat', '[anonymisiert] ruft an']);
  assert.equal(one(w, 'sales_agreement', theirs).customer_reference, `Empfohlen von ${NAME}`);
  assert.deepEqual(answer.nameLeft.filter((l) => l.table === 'sales_agreement'), [{ table: 'sales_agreement', columns: ['customer_reference'], rows: 1, reason: 'text_left_as_typed' }]);
});

test('a second customer with the very same name is not reported, and keeps every record', () => {
  const { w, zita, agreement } = book();
  const namesake = w.customer(NAME);
  const theirs = agreement(namesake, { title: `Rahmen ${NAME}` });
  const answer = erase(w, zita);
  assert.equal(one(w, 'contact', namesake).name, NAME);
  assert.equal(one(w, 'sales_agreement', theirs).title, `Rahmen ${NAME}`);
  assert.deepEqual(answer.nameLeft.filter((l) => ['contact', 'sales_agreement'].includes(l.table)), []);
});

test('a short name is looked for beside the person only', () => {
  const { w, agreement } = book();
  const kurt = w.customer('Kunz');
  const mine = agreement(kurt, { title: 'Rahmen Kunz' });
  const theirs = agreement(w.customer('Muster Bau GmbH'), { title: 'Bau Kunz Areal' });
  const answer = erase(w, kurt);
  assert.equal(one(w, 'sales_agreement', mine).title, 'Rahmen [anonymisiert]');
  assert.equal(one(w, 'sales_agreement', theirs).title, 'Bau Kunz Areal');
  assert.deepEqual(answer.nameLeft, []);
});

test('a short sentence stays in a record that is another customer\'s today, in each kind that can change hands', () => {
  const b = book();
  const { w, zita, other } = b;
  const own = records(b);
  w.block(zita, 'invoices', 'Zahlt nicht');
  const remark = { sales_agreement: 'notes', sales_order: 'notes', recurring_schedule: 'notes' };
  const move = {
    sales_agreement: (id) => w.must('sales_agreement_save', { agreementId: id, contactId: other, notes: 'Lindenhof: Zahlt nicht', idempotencyKey: 'm1' }),
    sales_order: (id) => w.must('sales_order_update', { salesOrderId: id, contactId: other, notes: 'Lindenhof: Zahlt nicht', idempotencyKey: 'm2' }),
    recurring_schedule: (id) => w.must('update_recurring_schedule', { scheduleId: id, patch: { contactId: other, notes: 'Lindenhof: Zahlt nicht' }, idempotencyKey: 'm3' }),
  };
  for (const kind of Object.keys(remark)) {
    assert.ok(CUSTOMER_RECORDS.includes(kind));
    move[kind](own[kind]);
  }
  const always = b.agreement(other, { notes: 'Zahlt nicht' });
  const answer = erase(w, zita);
  for (const [kind, column] of Object.entries(remark)) {
    assert.equal(one(w, kind, own[kind])[column], 'Lindenhof: Zahlt nicht', kind);
    assert.deepEqual(answer.typedWordsLeft.filter((l) => l.table === kind), [{ table: kind, columns: [column], rows: 1, reason: 'reason_about_another' }], kind);
  }
  assert.equal(one(w, 'sales_agreement', always).notes, 'Zahlt nicht');
});

test('a sentence typed about the erased person alone goes from a record that changed hands, and so does a short one beside their name', () => {
  const { w, zita, other, agreement } = book();
  w.block(zita, 'invoices', 'Lebt seither allein mit Kindern');
  w.block(zita, 'invoices', 'Zahlt nicht');
  const long = agreement(zita, { notes: 'Achtung: Lebt seither allein mit Kindern' });
  const named = agreement(zita, { notes: `${NAME}: Zahlt nicht` });
  for (const id of [long, named]) w.must('sales_agreement_save', { agreementId: id, contactId: other, idempotencyKey: w.key('mv') });
  erase(w, zita);
  assert.equal(one(w, 'sales_agreement', long).notes, 'Achtung: [anonymisiert]');
  assert.equal(one(w, 'sales_agreement', named).notes, `${NAME}: [anonymisiert]`, 'the sentence goes; the name in another customer\'s record is named in the answer');
});

// --- the typed delivery address ----------------------------------------------------------------------------------

function orders() {
  const b = book();
  const { w, zita } = b;
  const supplierContactId = w.must('create_contact', { partyRole: 'vendor', name: 'Holz Muster AG', idempotencyKey: 'v' }).contact.id;
  const itemId = w.must('create_item', { name: 'Leim', defaultUnitPriceMinor: 1000, idempotencyKey: 'i' }).item.id;
  const lines = [{ itemId, qty: 4, unitPriceRappen: 900, taxCode: 'VST-M' }];
  const save = (more) => w.must('po_upsert', { ...(more.poId === undefined ? { supplierContactId, lines } : {}), idempotencyKey: w.key('po'), ...more }).poId;
  const toZita = (more = {}) => save({ deliverToKind: 'customer', deliverToContactId: zita, deliverToText: TEXT, ...more });
  return { ...b, save, toZita, text: (id) => one(w, 'purchase_order', id).deliver_to_text };
}
const ADDRESS = /Ahornweg 7|Baumgartner/;

test('an order that leaves its customer loses the typed address, unless the call brings another', () => {
  const { save, toZita, text, w, other } = orders();
  for (const [what, change, wants] of [
    ['our own place, the form sends the text back', { deliverToKind: 'own', deliverToContactId: null, deliverToText: TEXT }, null],
    ['our own place, nothing said about the text', { deliverToKind: 'own' }, null],
    ['a location', { deliverToKind: 'location', deliverToContactId: null }, null],
    ['another customer, the form sends the text back', { deliverToContactId: other, deliverToText: TEXT }, null],
    ['our own place with its own text', { deliverToKind: 'own', deliverToContactId: null, deliverToText: 'Werkhof Tor 3' }, 'Werkhof Tor 3'],
    ['the same customer, another line of the order', { note: 'Bitte anrufen' }, TEXT],
    ['the same customer said again', { deliverToKind: 'customer' }, TEXT],
  ]) {
    const id = toZita();
    save({ poId: id, ...change });
    assert.equal(text(id), wants, what);
  }
  const own = save({ deliverToKind: 'own', deliverToText: 'Werkhof Tor 3' });
  save({ poId: own, deliverToKind: 'location' });
  assert.equal(text(own), 'Werkhof Tor 3', 'an address of ours stays');
  w.store.close();
});

test('a copy of an order says whose the address is, and loses it with the person', () => {
  const { w, zita, toZita, text } = orders();
  const copy = w.must('po_duplicate', { poId: toZita(), idempotencyKey: 'dup' }).poId;
  assert.deepEqual([one(w, 'purchase_order', copy).deliver_to_contact_id, text(copy)], [zita, TEXT]);
  erase(w, zita);
  assert.equal(text(copy), null);
  assert.deepEqual(Object.keys(holders(w, 'Ahornweg 7')), []);
});

// What an older book left: a kind, a recipient and a text that no call of today stores together.
const leave = (w, id, kind, contact, text) => w.store.db.prepare('UPDATE purchase_order SET deliver_to_kind = ?, deliver_to_contact_id = ?, deliver_to_text = ? WHERE id = ?').run(kind, contact, text, id);
const frozen = (w, id) => w.store.db.prepare("SELECT status, json_extract(header_snapshot, '$.deliverToText') AS t FROM po_version WHERE po_id = ? ORDER BY rowid").all(id);
const freeze = (w, id) => w.must('po_version_list', { poId: id });

test('an order of an older book without a recipient loses the name typed there for the person, in its versions too, and is named', () => {
  const { w, zita, toZita, save, text } = orders();
  const id = toZita();
  leave(w, id, 'own', null, TEXT);
  freeze(w, id);
  // Another book holds the same call by a forged reference: it proves nothing here.
  const ws2 = w.must('create_workspace', { name: 'Andere GmbH', idempotencyKey: 'ws2' }).workspaceId;
  const foreign = save({ deliverToKind: 'own', deliverToText: `Garage ${NAME}` });
  w.store.db
    .prepare("INSERT INTO idempotency (workspace_id, verb, key, result_json, created_at) VALUES (?, 'po_upsert', 'x', ?, '2026-07-16T08:00:00.000Z')")
    .run(ws2, JSON.stringify({ po: { id: foreign, deliverToKind: 'customer', deliverToContactId: zita, deliverToText: `Garage ${NAME}` } }));
  const answer = erase(w, zita);
  assert.doesNotMatch(text(id), /Baumgartner/);
  assert.match(text(id), /Ahornweg 7\n3400 Burgdorf/, 'the street can be ours: it stays and is named');
  assert.deepEqual(frozen(w, id).map((v) => v.t), [text(id)], 'the active version equals the order');
  assert.equal(text(foreign), `Garage ${NAME}`);
  assert.equal(said(answer.nameLeft)['purchase_order.deliver_to_text'], 2);
  assert.equal(said(answer.nameLeft)['po_version.header_snapshot'], 1);
});

test('a frozen version loses what was typed for the person on an order that says something else today', () => {
  for (const typed of [TEXT, 'Halle 3']) {
    for (const [what, change, today] of [
      ['the text was emptied', { deliverToText: null }, null],
      ['it goes to our own place', { deliverToKind: 'own', deliverToText: 'Werkhof Tor 3' }, 'Werkhof Tor 3'],
    ]) {
      const { w, zita, toZita, save, text } = orders();
      const id = toZita({ deliverToText: typed });
      freeze(w, id);
      save({ poId: id, ...change });
      assert.equal(frozen(w, id)[0].t, typed);
      erase(w, zita);
      assert.equal(text(id), today, what);
      assert.deepEqual(frozen(w, id).map((v) => v.t), [null], `${what}: ${typed}`);
      w.store.close();
    }
  }
});

test('an address that only looks like the person\'s stays on an order without a recipient, and is named', () => {
  const { w, zita, toZita, save, text } = orders();
  const again = toZita({ deliverToText: 'Werkhof Tor 3' });
  save({ poId: again, deliverToKind: 'own', deliverToContactId: null });
  save({ poId: again, deliverToText: 'Werkhof Tor 3' });
  const kept = {
    'our own firm in the same building': 'Schreinerei Talbach GmbH\nAhornweg 7\n3400 Burgdorf',
    'our own yard, received by the person': `Schreinerei Talbach GmbH\nWerkhof 3\n3000 Bern\nAnnahme: ${NAME}`,
    'somebody of the same household': 'Hans Muster\nAhornweg 7\n3400 Burgdorf',
  };
  const ids = Object.entries(kept).map(([what, t]) => [what, save({ deliverToKind: 'own', deliverToText: t }), t]);
  const answer = erase(w, zita);
  assert.equal(text(again), 'Werkhof Tor 3', 'our own address, typed again after the order had left the person');
  for (const [what, id, t] of ids) assert.equal(text(id), t, what);
  assert.equal(answer.orderAddressesBlanked.purchaseOrdersDeliverTo, 0);
  assert.equal(answer.nameLeft.find((l) => l.table === 'purchase_order').rows, 4);
});

test('no other order is touched, whatever words it shares, and one that names the person or a typed address is named', () => {
  const { w, zita, other, toZita, save, text } = orders();
  const site = 'Baustelle Hofweg 3\n3000 Bern';
  toZita({ deliverToText: site });
  toZita();
  const theirs = save({ deliverToKind: 'customer', deliverToContactId: other, deliverToText: site });
  const copyOfTheirs = w.must('po_duplicate', { poId: theirs, idempotencyKey: 'd1' }).poId;
  leave(w, copyOfTheirs, 'customer', null, site);
  const byHand = save({ deliverToKind: 'customer', deliverToText: TEXT, note: 'Für das Restaurant' });
  // Once the person's, another customer's today: it is judged by whose it is today.
  const moved = toZita();
  leave(w, moved, 'customer', other, TEXT);
  const kept = [theirs, copyOfTheirs, byHand, moved];
  const before = kept.map(text);
  const answer = erase(w, zita);
  assert.deepEqual(kept.map(text), before);
  assert.equal(answer.orderAddressesBlanked.purchaseOrdersDeliverTo, 2);
  assert.equal(said(answer.nameLeft)['purchase_order.deliver_to_text'], 4);
});

test('our own address stays: on an order that left the customer, in their building, and beside a link an older book left', () => {
  const { w, zita, toZita, save, text } = orders();
  const yard = 'Schreinerei Talbach GmbH\nAhornweg 7\n3400 Burgdorf';
  const contactOf = (id) => one(w, 'purchase_order', id).deliver_to_contact_id;
  const [atOnce, inTwo, saved, linked, named] = [toZita(), toZita(), toZita(), toZita(), toZita()];
  save({ poId: atOnce, deliverToKind: 'own', deliverToText: yard });
  save({ poId: inTwo, deliverToKind: 'location' });
  save({ poId: inTwo, deliverToText: yard });
  // For our own place first, then for the person, then ours again.
  const back = save({ deliverToKind: 'own', deliverToText: yard });
  save({ poId: back, deliverToKind: 'customer', deliverToContactId: zita });
  leave(w, back, 'own', null, yard);
  leave(w, saved, 'own', zita, yard);
  leave(w, linked, 'own', zita, 'Halle 3');
  leave(w, named, 'own', zita, `${yard}\nAnnahme: ${NAME}`);
  save({ poId: saved, deliverToKind: 'own', deliverToContactId: null, deliverToText: yard });
  assert.deepEqual([atOnce, inTwo, saved].map(contactOf), [null, null, null]);
  freeze(w, linked);
  const answer = erase(w, zita);
  for (const id of [atOnce, inTwo, saved, back]) assert.equal(text(id), yard);
  assert.equal(text(linked), 'Halle 3');
  assert.ok(text(named).startsWith(`${yard}\nAnnahme: `) && !text(named).includes('Baumgartner'));
  assert.equal(answer.orderAddressesBlanked.purchaseOrdersDeliverTo, 0);
  assert.equal(said(answer.nameLeft)['purchase_order.deliver_to_text'], 6);
  assert.equal(said(answer.nameLeft)['po_version.header_snapshot'], 1);
});

test('a text typed for the person on this very order is named whatever it says, in its frozen version too', () => {
  for (const typed of ['Bergblick', 'Halle 3', 'Zita B.', '3999 Hinterdorf', '079 000 00 00']) {
    const { w, zita, toZita, text } = orders();
    const id = toZita({ deliverToText: typed });
    freeze(w, id);
    leave(w, id, 'own', null, typed);
    const answer = erase(w, zita);
    assert.equal(text(id), typed);
    assert.deepEqual(frozen(w, id).map((v) => v.t), [typed]);
    const rows = said(answer.nameLeft);
    assert.deepEqual([rows['purchase_order.deliver_to_text'], rows['po_version.header_snapshot']], [1, 1], typed);
    w.store.close();
  }
});

test('a typed line of one word counts beside the person only, and a town never', () => {
  const { w, zita, toZita } = orders();
  toZita({ deliverToText: 'Bergblick\nHinterdorf 3\nSchweiz' });
  const project = (name) => w.must('project_create', { name, contactId: zita, idempotencyKey: w.key('p') });
  project('Umbau Bergblick');
  project('Lager Schweiz');
  w.must('create_item', { name: 'Tisch Bergblick', defaultUnitPriceMinor: 1000, idempotencyKey: 'i2' });
  const rows = said(erase(w, zita).nameLeft);
  assert.equal(rows['project.name'], 1);
  assert.equal(rows['item.name'], undefined);
});

test('a name of two letters and a typed address without a number are named where they stay', () => {
  const { w, zita, toZita, agreement } = orders();
  const li = w.customer('Li');
  agreement(li, { title: 'Rahmen Li' });
  toZita({ deliverToText: 'Ferienhaus Bergblick, Hinterdorf' });
  w.must('create_item', { name: 'Schloss Ferienhaus Bergblick, Hinterdorf', defaultUnitPriceMinor: 1000, idempotencyKey: 'i2' });
  assert.deepEqual(erase(w, li, 'e1').nameLeft, [{ table: 'sales_agreement', columns: ['title'], rows: 1, reason: 'text_left_as_typed' }]);
  assert.ok(erase(w, zita, 'e2').nameLeft.some((l) => l.table === 'item' && l.columns[0] === 'name' && l.rows === 1));
});

test('a name in a history no act can change is said to stand there for that reason', () => {
  const { w, zita } = book();
  const itemId = w.must('create_item', { name: `Schrank ${NAME}`, defaultUnitPriceMinor: 1000, idempotencyKey: 'i' }).item.id;
  w.must('update_item', { itemId, patch: { name: 'Schrank' }, idempotencyKey: 'i3' });
  const answer = erase(w, zita);
  assert.deepEqual([...new Set(answer.nameLeft.filter((l) => l.table === 'item_history').map((l) => l.reason))], ['append_only_history']);
});

test('an order that is delivered to somebody else, or to our own place by chance in the same street, keeps its address', () => {
  const { w, zita, other, toZita, save, text } = orders();
  toZita({ deliverToText: 'Werkhof Tor 3' });
  const ours = save({ deliverToKind: 'own', deliverToText: 'Werkhof Tor 3' });
  const theirs = save({ deliverToKind: 'customer', deliverToContactId: other, deliverToText: 'Restaurant Lindenhof\nAhornweg 7\n3400 Burgdorf' });
  const number = save({ deliverToKind: 'own', deliverToText: 'Lager\nAhornweg 71\n3400 Burgdorf' });
  const answer = erase(w, zita);
  assert.equal(text(ours), 'Werkhof Tor 3');
  assert.match(text(theirs), ADDRESS);
  assert.match(text(number), /Ahornweg 71/);
  // Both hold an address that was typed for the person too: TILL cannot tell whose it is, so it says where.
  assert.deepEqual(answer.nameLeft.filter((l) => l.table === 'purchase_order'), [{ table: 'purchase_order', columns: ['deliver_to_text'], rows: 2, reason: 'text_left_as_typed' }]);
});

test('§H-TENANT: the look and the repair stay in their own book', () => {
  const { w, zita } = book();
  const before = w.store.db.prepare('SELECT id FROM workspace').all().length;
  const ws = w.must('create_workspace', { name: 'Andere GmbH', idempotencyKey: 'ws2' }).workspaceId;
  assert.notEqual(ws, w.workspaceId);
  assert.equal(before, 1);
  w.store.db.pragma('foreign_keys = OFF');
  // Another book names the same contact id by a forged reference.
  const forged = w.store.db.prepare(`INSERT INTO price_list (id, workspace_id, name, contact_id, created_at) VALUES ('pl-x', ?, ?, ?, '2026-07-16T08:00:00.000Z')`);
  forged.run(ws, `Preise ${NAME}`, zita);
  const answer = erase(w, zita);
  assert.equal(one(w, 'price_list', 'pl-x').name, `Preise ${NAME}`);
  assert.deepEqual(answer.nameLeft, []);
});
