// @ts-nocheck
// D343 (C00 §2d, Erasure), fifth independent look. Every probe goes through the served door (`handleRest`, `callTool`).
// Written against a5a9ad114f, where the first ten were red. Invented data only.
import assert from 'node:assert/strict';
import test from 'node:test';

import { callTool } from '../../dist/api/mcp.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { world } from './customer-standing-support.mjs';
import { stockItem } from './so-w0-support.mjs';

const LINE = { description: 'Tisch', quantityMilli: 1000, unitPriceMinor: 1000, taxCode: 'UST81' };

function served() {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps);
  let keys = 0;
  const as = (actor) => (name, input = {}) => handleRest(name, { workspaceId, idempotencyKey: `k${(keys += 1)}`, ...input }, { ...deps, actor }).body;
  const agent = (name, input) => JSON.parse(callTool({ ...deps, actor: 'agent' }, name, { workspaceId, idempotencyKey: `m${(keys += 1)}`, ...input }).content[0].text);
  const person = as('studio');
  const must = (name, input) => {
    const r = person(name, input);
    assert.ok(r.ok, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  const db = deps.store.db;
  /** Every cell of the whole database that says it, as `table.column`. */
  const where = (re) =>
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().flatMap(({ name }) =>
      db.prepare(`SELECT * FROM "${name}"`).all().flatMap((row) => Object.entries(row).filter(([, v]) => typeof v === 'string' && re.test(v)).map(([c]) => `${name}.${c}`)));
  return {
    db, person, agent, must, where,
    customer: (name) => must('create_contact', { partyRole: 'customer', name }).contact.id,
    block: (contactId, blockReason) => must('contacts_set_standing', { contactId, blockScope: 'orders', blockReason }),
    erase: (contactId) => must('contacts_anonymise', { contactId }),
  };
}
const saidPlaces = (answer) => answer.typedWordsLeft.map((l) => `${l.table}.${l.columns[0]}`);

test('B1: the reason that carried an order past the block stands in the audit log, and the answer says so', () => {
  const w = world();
  const S = 'Braucht es für die kranke Tochter';
  w.set('stock.oversell', 'refuse');
  const itemId = stockItem(w, 1).id ?? w.store.db.prepare('SELECT id FROM item').get().id;
  const gone = w.customer('Zita Baumgartner');
  const order = w.must('sales_order_create', { contactId: gone, lines: [{ itemId, quantityMilli: 5000, unitPriceMinor: 1000 }], idempotencyKey: 'so' }).salesOrder.id;
  w.block(gone, 'all', 'Zahlt nicht');
  const r = getAction('sales_order_confirm').run({ ...w.ctx, origin: undefined, actor: 'user_1' }, { workspaceId: w.workspaceId, salesOrderId: order, overrideCustomer: true, allowMoreThanFree: true, overrideReason: S, idempotencyKey: 'c' });
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual(w.rows.overrides().map((o) => o.reason), [S]);
  w.store.db.prepare("UPDATE sales_order SET status = 'cancelled'").run();
  const answer = w.must('contacts_anonymise', { contactId: gone, idempotencyKey: 'e' });
  const stands = JSON.stringify(w.must('get_audit_log', {})).includes('kranke Tochter');
  assert.equal(saidPlaces(answer).includes('audit_log.action'), stands);
});

test('B1: the reason of a held order in the audit log is said too', () => {
  const b = served();
  const S = 'Lebt seither allein mit Kindern';
  b.must('settings_set', { key: 'sales_orders.allow_hold', value: 'on' });
  const gone = b.customer('Zita Baumgartner');
  const order = b.must('sales_order_create', { contactId: gone, lines: [LINE] }).salesOrder.id;
  b.block(gone, S);
  b.must('sales_order_hold', { salesOrderId: order, reason: S });
  b.must('sales_order_cancel', { salesOrderId: order, reason: 'Erledigt' });
  const answer = b.erase(gone);
  assert.deepEqual([...new Set(saidPlaces(answer))].sort(), [...new Set(b.where(/seither allein/))].sort());
});

test('B2: what somebody typed as the reason about ANOTHER customer stays, in the same words', () => {
  const b = served();
  const S = 'Zahlt seit Monaten gar nicht';
  b.must('settings_set', { key: 'sales_orders.allow_hold', value: 'on' });
  const gone = b.customer('Zita Baumgartner'), stays = b.customer('Restaurant Lindenhof GmbH');
  b.block(gone, S);
  const order = () => b.must('sales_order_create', { contactId: stays, lines: [LINE] }).salesOrder.id;
  const held = order(), cancelled = order();
  b.must('sales_order_hold', { salesOrderId: held, reason: S });
  b.must('sales_order_cancel', { salesOrderId: cancelled, reason: S });
  const dealId = b.must('deals_create', { title: 'Terrasse', contactId: stays, valueMinor: 1000 }).deal.id;
  b.must('deals_mark', { dealId, status: 'lost', lostReason: S });
  const waits = b.agent('sales_order_release', { salesOrderId: held, reason: `${S}, aber jetzt` });
  assert.equal(waits.drafted, true, JSON.stringify(waits));
  b.erase(gone);
  const one = (sql, id) => Object.values(b.db.prepare(sql).get(id))[0];
  assert.deepEqual(
    [one('SELECT hold_reason FROM sales_order WHERE id = ?', held), one('SELECT cancel_reason FROM sales_order WHERE id = ?', cancelled), one('SELECT lost_reason FROM deal WHERE id = ?', dealId), one('SELECT status FROM agent_action WHERE id = ?', waits.actionId)],
    [S, S, S, 'pending'],
  );
});

test('B3: a short sentence in a booking that names nobody is said', () => {
  const b = served();
  const gone = b.customer('Zita Baumgartner');
  b.block(gone, 'Lebt in Trennung');
  b.must('post_entry', { date: '2026-07-01', source: 'manual', description: 'Erlass, lebt in Trennung', lines: [{ account: '1020', debit: 100, credit: 0 }, { account: '3000', debit: 0, credit: 100 }] });
  const answer = b.erase(gone);
  assert.deepEqual(b.where(/in Trennung/), ['journal_entry.description']);
  assert.deepEqual(saidPlaces(answer), ['journal_entry.description']);
});

const S4 = 'Führt drei Prozesse gegen Müller';
for (const [what, typed, quoted] of [
  ['typed in quotation marks', `«${S4}»`, S4],
  ['typed with a semicolon at the end', `${S4};`, S4],
  ['the other Unicode form of the umlauts', S4, S4.normalize('NFD')],
  ['straight for curly quotation marks', 'Tante sagt “nie wieder zahlen”', 'Tante sagt "nie wieder zahlen"'],
  ['a point of a numbered list', '1. Schuldet allen Geld\n2. hat seit Mai Krebs', 'hat seit Mai Krebs'],
]) {
  test(`B4: the same sentence goes, ${what}`, () => {
    const b = served();
    const gone = b.customer('Zita Baumgartner');
    b.block(gone, typed);
    b.must('tasks_create', { title: `Nachfragen: ${quoted}`, assigneeUserId: 'studio' });
    b.erase(gone);
    // A closing sign that was no part of the sentence may stay.
    assert.match(b.db.prepare('SELECT title FROM task').get().title, /^Nachfragen: \[anonymisiert\]"?$/);
  });
}

test('B5: a place that the same erasure empties a moment later is not named as kept', () => {
  const b = served();
  const S = 'Hat sich im Mai scheiden lassen';
  const gone = b.customer('Zita Baumgartner');
  b.block(gone, S);
  b.must('define_field', { entityKind: 'contact', key: 'umstand', labelI18n: { 'de-CH': 'Umstand', en: 'Umstand' }, type: 'text' });
  b.must('set_field_value', { entityKind: 'contact', entityId: gone, fieldKey: 'umstand', value: S });
  const answer = b.erase(gone);
  assert.deepEqual(b.where(/scheiden/), []);
  assert.deepEqual(answer.typedWordsLeft, []);
});

test('held: replaced blocks, the merged duplicate, refused and wrapped calls, notes in capitals and the erasure\'s own proposal leave nothing', () => {
  const b = served();
  const R = ['Hat sich im Mai scheiden lassen', 'Muss in eine Klinik nach Davos', 'Trinkt seit dem Unfall zu viel', 'Bekommt bald Geld von der Tante', 'Wartet auf das Urteil in Bern', 'Sein Sohn hat alles verspielt', 'Hat Schulden beim Schwager in Chur'];
  const gone = b.customer('Zita Baumgartner'), twin = b.customer('Z. Baumgartner'), stays = b.customer('Restaurant Lindenhof GmbH');
  b.block(gone, R[0]);
  b.block(gone, R[1]);
  b.block(twin, R[2]);
  b.must('contacts_merge', { sourceId: twin, targetId: gone });
  b.agent('contacts_set_standing', { contactId: gone, blockScope: 'orders', blockReason: R[3], agentReason: R[4] });
  b.agent('call_tool', { name: 'contacts_set_standing', args: { contactId: gone, blockScope: 'nope', blockReason: R[5] } });
  b.agent('explain_permission', { verb: 'contacts_set_standing', input: { contactId: gone, blockScope: 'all', blockReason: R[6] } });
  const invoiceId = b.must('create_document', { type: 'invoice', contactId: stays, lines: [LINE] }).document.id;
  // What was only asked through `explain_permission` is not kept by the book at all (field names only), so it is not quoted.
  for (const r of R.slice(0, 6)) b.agent('issue_invoice', { invoiceId, agentReason: `Anders als bei ihr: ${r.toUpperCase()}.` });
  const re = new RegExp(R.join('|'), 'i');
  assert.ok(b.where(re).length > 20);
  const own = b.agent('contacts_anonymise', { contactId: gone, agentReason: `Weg damit: ${R[0]}` });
  assert.equal(own.drafted, true, JSON.stringify(own));
  const done = b.person('approve_drafted_action', { actionId: own.actionId });
  assert.ok(done.ok, JSON.stringify(done));
  assert.deepEqual(b.where(re), []);
  assert.equal(b.must('get_audit_log', {}).chainVerified, true);
});

test('held: a failure in the middle leaves the book as it was; the same call again answers the same and writes nothing', () => {
  const b = served();
  const S = 'Hat sich im Mai scheiden lassen';
  const gone = b.customer('Zita Baumgartner');
  b.block(gone, S);
  b.must('tasks_create', { title: S, assigneeUserId: 'studio' });
  const dump = () => JSON.stringify(b.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((t) => b.db.prepare(`SELECT * FROM "${t.name}"`).all()));
  b.db.function('boom', () => { throw new Error('boom'); });
  b.db.exec('CREATE TRIGGER boom BEFORE UPDATE ON task BEGIN SELECT boom(); END');
  const before = dump();
  const call = { contactId: gone, idempotencyKey: 'once' };
  assert.equal(b.person('contacts_anonymise', call).ok, false);
  assert.equal(dump(), before);
  b.db.exec('DROP TRIGGER boom');
  const first = b.must('contacts_anonymise', call);
  const after = dump();
  assert.deepEqual(b.must('contacts_anonymise', call), first);
  assert.equal(dump(), after);
  assert.deepEqual(b.where(/scheiden/), []);
});
