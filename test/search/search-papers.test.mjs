// What a person remembers of a paper finds it («Muster 1250»), one wrong letter is forgiven when nothing holds what was typed, and
// people, machines and contracts are found by name. And what a caller may not read is neither shown nor matched. Invented data only.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { markSpans } from '../../dist/core/search/marks.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

function world(seed = 'pa') {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId, accId } = mintWorkspace(deps, 'Werkstatt Beispiel GmbH', `${seed}-ws`);
  let n = 0;
  const callAs = (actor, name, input = {}) => getAction(name).run({ ...deps, actor }, { workspaceId, ...input });
  const call = (name, input) => callAs('studio', name, input);
  const must = (name, input = {}) => {
    const r = call(name, { idempotencyKey: `${seed}-${(n += 1)}`, ...input });
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r).slice(0, 400)}`);
    return r;
  };
  const search = (q, extra = {}, actor = 'studio') => {
    const r = callAs(actor, 'search_global', { q, limit: 50, ...extra });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.failedKinds, []);
    return r;
  };
  const hits = (q, extra, actor) => search(q, extra, actor).results.map((r) => r.entityId).sort();
  const muster = must('create_contact', { partyRole: 'customer', name: 'Müller Muster AG' }).contact.id;
  const other = must('create_contact', { partyRole: 'customer', name: 'Seeblick Gastro' }).contact.id;
  const vendor = must('create_contact', { partyRole: 'vendor', name: 'Holzhandel Tannwald' }).contact.id;
  const invoice = (contactId, minor, description) =>
    must('create_document', { type: 'invoice', contactId, lines: [{ description, quantityMilli: 1000, unitPriceMinor: minor, taxCode: 'none' }] }).document.id;
  /** The agent's seat with a role that holds exactly these rights. */
  const seat = (capabilities) => {
    must('invite_member', { email: `${seed}@beispiel.ch`, role: 'viewer' });
    const role = must('define_role', { name: 'Nur das', capabilities });
    const member = call('list_members', {}).members.find((m) => m.actorId === 'agent');
    must('set_role', { memberId: member.memberId, role: role.roleId });
  };
  return { deps, workspaceId, accId, call, callAs, must, search, hits, muster, other, vendor, invoice, seat };
}

/** One paper of every kind and one record of every kind that is found by a name. */
function full(seed) {
  const w = world(seed);
  const ids = {
    document: w.invoice(w.muster, 125000, 'Tisch aus Eiche'),
    decoy: w.invoice(w.other, 99000, 'Stuhl aus Buche'),
    vendor_bill: w.must('create_vendor_bill', { taxCode: 'none', vendorId: w.vendor, billDate: '2026-07-01', amountMinor: 43210, expenseAccountId: w.accId('6500'), vendorReference: 'TW-77' }).vendorBillId,
    sales_order: w.must('sales_order_create', { contactId: w.muster, lines: [{ description: 'Regal aus Ahorn', quantityMilli: 1000, unitPriceMinor: 50000, taxCode: 'none' }] }).salesOrder.id,
    po: w.must('po_upsert', { supplierContactId: w.vendor, lines: [{ description: 'Bretter Fichte', qty: 2, unitPriceRappen: 33300 }] }).poId,
    employee: w.must('hr_employee_upsert', { employee: { firstName: 'Rahel', lastName: 'Beispielmann', startsOn: '2026-01-01', employmentPct: 80, ahvNr: '756.1234.5678.97' } }).employee.id,
    retainer: w.must('retainer_create', { contactId: w.muster, period: 'quarterly', feeRappen: 300000, includedHours: 0, startsOn: '2026-10-01' }).retainer.id,
    recurring_schedule: w.must('create_recurring_schedule', { contactId: w.muster, name: 'Hallenmiete', lines: [{ description: 'Miete', unitPriceMinor: 80000 }], interval: 'monthly', anchorDate: '2026-08-01' }).schedule.id,
  };
  return { ...w, ids };
}

test('«Muster 1250» finds the invoice, and only it; its customer, day and amount stand on the hit', () => {
  const w = full('m1');
  const r = w.search('Muster 1250');
  assert.deepEqual(r.results.map((h) => h.entityId), [w.ids.document]);
  assert.equal(r.results[0].snippet, 'Müller Muster AG');
  assert.equal(r.results[0].amountMinor, 125000);
  for (const q of ["1'250.00 muster", 'mueller 1250', 'eiche', 'tisch muller']) assert.deepEqual(w.hits(q, { entityKinds: ['document'] }), [w.ids.document], q);
  assert.deepEqual(w.hits('Muster 990'), [], 'the amount of another customer');
});

test('a bill, an order and a purchase order are found by their partner and their lines', () => {
  const w = full('m2');
  assert.deepEqual(w.hits('tannwald', { entityKinds: ['vendor_bill'] }), [w.ids.vendor_bill]);
  assert.deepEqual(w.hits('tannwald 432.10'), [w.ids.vendor_bill]);
  assert.deepEqual(w.hits('ahorn'), [w.ids.sales_order]);
  assert.deepEqual(w.hits('tannwald fichte'), [w.ids.po]);
  assert.deepEqual(w.hits('tannwald 666'), [w.ids.po]);
});

test('the customer comes before the papers that are only theirs, and every page holds each hit once', () => {
  const w = full('m3');
  const r = w.search('Müller Muster AG');
  assert.equal(r.results[0].entityId, w.muster);
  assert.equal(new Set(r.results.map((h) => `${h.entityKind}:${h.entityId}`)).size, r.total);
  assert.ok(r.results.length > 3);
});

test('a contract that borrows the name of its customer comes after the customer, however new it is', () => {
  const w = full('m7');
  // The clock of a test stands still, so the later record is made the newer one by hand.
  w.deps.store.db.prepare("UPDATE retainer SET created_at = '2099-01-01T00:00:00.000Z'").run();
  w.deps.store.db.prepare("UPDATE recurring_schedule SET created_at = '2099-01-01T00:00:00.000Z'").run();
  for (const q of ['Müller Muster AG', 'Muster']) assert.equal(w.search(q).results[0].entityId, w.muster, q);
  assert.equal(w.search('Hallenmiete').results[0].entityId, w.ids.recurring_schedule);
});

test('a draft is not found by the English word it is called by without a number', () => {
  const w = full('m8');
  for (const q of ['invoice', 'invoicr', 'quote']) assert.deepEqual(w.hits(q, { entityKinds: ['document'] }), [], q);
});

test('an employee, a retainer and a recurring invoice are found by name, an employee never by the AHV number', () => {
  const w = full('m4');
  assert.deepEqual(w.hits('beispielmann rahel'), [w.ids.employee]);
  assert.deepEqual(w.hits('hallenmiete'), [w.ids.recurring_schedule]);
  assert.deepEqual(w.hits('muster', { entityKinds: ['retainer'] }), [w.ids.retainer]);
  assert.deepEqual(w.hits('756.1234.5678.97'), []);
  w.must('hr_employee_archive', { employeeId: w.ids.employee });
  assert.deepEqual(w.hits('beispielmann'), []);
});

test('one wrong letter is forgiven only when nothing holds what was typed', () => {
  const w = full('m5');
  const r = w.search('Tanwald', { entityKinds: ['contact'] });
  assert.deepEqual(r.results.map((h) => h.entityId), [w.vendor]);
  assert.equal(r.typos, true);
  assert.deepEqual(w.hits('Mustre 1250'), [w.ids.document], 'the amount still has to be right');
  assert.deepEqual(w.hits('Beispielmnan'), [w.ids.employee]);
  assert.equal('typos' in w.search('Tannwald'), false);
  // A decoy one letter away from what is typed right is not added to what is found.
  const near = w.must('create_contact', { partyRole: 'customer', name: 'Seeblock Gastro' }).contact.id;
  assert.ok(!w.hits('Seeblick').includes(near));
  assert.deepEqual(w.hits('Tan'), w.hits('tan'), 'short words are taken as typed');
  assert.deepEqual(w.hits('TW-78'), [], 'a number is never guessed');
});

test('the call says it first, then the person\'s setting, one letter by default', () => {
  const w = full('m6');
  assert.deepEqual(w.hits('Tanwald', { typos: 'off' }), []);
  w.must('prefs_set', { key: 'search.typo_tolerance', value: 'off' });
  assert.deepEqual(w.hits('Tanwald'), []);
  assert.ok(w.hits('Tanwald', { typos: 'one' }).length > 0);
  assert.equal(w.call('search_global', { q: 'Tanwald', typos: 'two' }).error, 'invalid_input');
});

test('who may not read contacts finds no paper by its customer, and is not told the name', () => {
  const w = full('r1');
  w.seat(['read_sales']);
  assert.deepEqual(w.hits('Muster', {}, 'agent'), []);
  assert.deepEqual(w.hits('Mustre', {}, 'agent'), [], 'nor by a wrong letter');
  assert.deepEqual(w.hits('Muster 1250', {}, 'agent'), []);
  const r = w.search('eiche', {}, 'agent');
  assert.deepEqual(r.results.map((h) => h.entityId), [w.ids.document]);
  assert.ok(!JSON.stringify(r).includes('Muster'));
});

test('who may not read costs finds no purchase order by its amount and is not told it', () => {
  const w = full('r2');
  w.seat(['read_master_data']);
  assert.deepEqual(w.hits('tannwald 666', {}, 'agent'), []);
  const [po] = w.search('fichte', {}, 'agent').results;
  assert.equal(po.entityId, w.ids.po);
  assert.equal(po.amountMinor, undefined);
  assert.deepEqual(w.hits('beispielmann', {}, 'agent'), [], 'nor an employee');
  assert.deepEqual(w.hits('Beispielmnan', {}, 'agent'), []);
  assert.deepEqual(w.hits('432.10', {}, 'agent'), [], 'nor a bill');
});

test('a contract needs its own right: billing for a retainer, sales for a recurring invoice', () => {
  const w = full('r3');
  w.seat(['read_master_data', 'read_books']);
  for (const q of ['muster', 'hallenmiete']) {
    const kinds = w.search(q, {}, 'agent').results.map((r) => r.entityKind);
    assert.ok(!kinds.includes('retainer') && !kinds.includes('recurring_schedule'), q);
  }
  const b = full('r4');
  b.seat(['read_master_data', 'billing.read']);
  assert.deepEqual(b.hits('muster', { entityKinds: ['retainer', 'recurring_schedule'] }, 'agent'), [b.ids.retainer]);
});

test('nothing of another company is found, by no way in', () => {
  const w = full('t1');
  const second = mintWorkspace(w.deps, 'Zweite Firma GmbH', 't1-second').workspaceId;
  for (const q of ['Muster', 'Mustre', '1250', 'tannwald', 'fichte', 'beispielmann', 'hallenmiete', 'ahorn']) {
    const r = getAction('search_global').run({ ...w.deps, actor: 'studio' }, { workspaceId: second, q });
    assert.deepEqual(r.results, [], q);
  }
});

test('the marks stand where the search reads: accents, ß and an umlaut spelled with an e', () => {
  const marked = (text, q) => markSpans(text, q).map(([a, b]) => text.slice(a, b));
  assert.deepEqual(marked('Müller Muster AG', 'muller'), ['Müller']);
  assert.deepEqual(marked('Müller Muster AG', 'mueller mus'), ['Müller', 'Mus']);
  assert.deepEqual(marked('Mueller', 'mull'), ['Muell']);
  assert.deepEqual(marked('Große Strasse', 'grosse'), ['Große']);
  assert.deepEqual(marked('Mu\u0308ller AG', 'muller'), ['Mu\u0308ller']);
  assert.deepEqual(marked('Muster', 'must uste'), ['Muste']);
  assert.deepEqual(marked('Muster AG', '1250'), []);
  assert.deepEqual(marked('a.b (c)', '.b (c)'), ['.b', '(c)']);
  assert.deepEqual(markSpans('Muster', ''), []);
});
