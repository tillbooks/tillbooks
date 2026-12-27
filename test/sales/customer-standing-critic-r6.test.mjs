// @ts-nocheck
// D343 (C00 §2d, Erasure), sixth independent look. Every probe goes through the served door (`handleRest`, `callTool`).
// Written against 8b10d29d98 and the merge b1a7564064, where the tests of B1 to B3 and S1
// (`docs/planning/critics/erp-open-guard-r6.md`) were red there. Invented data only.
import assert from 'node:assert/strict';
import test from 'node:test';

import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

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
    db, deps, person, agent, must, where,
    customer: (name) => must('create_contact', { partyRole: 'customer', name }).contact.id,
    block: (contactId, blockReason) => must('contacts_set_standing', { contactId, blockScope: 'orders', blockReason }),
    erase: (contactId) => must('contacts_anonymise', { contactId }),
  };
}
const saidPlaces = (answer) => answer.typedWordsLeft.map((l) => `${l.table}.${l.columns[0]}`);

const S = 'Hat seine Stelle wegen Alkohol verloren';
const LIKE_S = /Stelle wegen Alkohol/;
/** Every place that still says it is named in the answer. */
const allSaid = (b, answer, re = LIKE_S) => assert.deepEqual([...new Set(saidPlaces(answer))].sort(), [...new Set(b.where(re))].sort());

test('the answer about an order that was given to another customer keeps the reason it was held for, and the erasure says so', () => {
  const b = served();
  b.must('settings_set', { key: 'sales_orders.allow_hold', value: 'on' });
  const gone = b.customer('Zita Baumgartner'), other = b.customer('Restaurant Lindenhof GmbH');
  const id = b.must('sales_order_create', { contactId: gone, lines: [LINE] }).salesOrder.id;
  b.must('sales_order_hold', { salesOrderId: id, reason: S });
  b.block(gone, S);
  b.must('sales_order_update', { salesOrderId: id, contactId: other });
  allSaid(b, b.erase(gone));
});

test('an agent\'s call that lost a deal of the person, when the deal is somebody else\'s today', () => {
  const b = served();
  const gone = b.customer('Zita Baumgartner'), other = b.customer('Restaurant Lindenhof GmbH');
  b.block(gone, S);
  const dealId = b.must('deals_create', { title: 'Terrasse', contactId: gone, valueMinor: 1000 }).deal.id;
  assert.equal(b.agent('deals_mark', { dealId, status: 'lost', lostReason: S }).ok, true);
  b.must('deals_mark', { dealId, status: 'open' });
  b.must('deals_update', { dealId, patch: { contactId: other } });
  allSaid(b, b.erase(gone));
});

test('the audit log keeps the first 200 signs of a long reason, and the answer says so', () => {
  const b = served();
  const long = `${S} und dann mit dem Rest gespielt, das Haus der Eltern belehnt, den Bruder um Geld gebeten, die Miete nicht mehr bezahlt, das Auto verkauft und am Ende auch noch die Uhr der Mutter versetzt`;
  assert.ok(long.length > 200 && long.length <= 500);
  b.must('settings_set', { key: 'sales_orders.allow_hold', value: 'on' });
  const gone = b.customer('Zita Baumgartner');
  const id = b.must('sales_order_create', { contactId: gone, lines: [LINE] }).salesOrder.id;
  b.block(gone, long);
  b.must('sales_order_hold', { salesOrderId: id, reason: long });
  b.must('sales_order_cancel', { salesOrderId: id, reason: 'Erledigt' });
  allSaid(b, b.erase(gone));
});

for (const [what, reason] of [
  ['twenty-six thousand signs of prose', 'Der Kunde hat mir am Telefon erklärt, dass er seit März keine Löhne mehr zahlen könne, '.repeat(300)],
  ['one word of sixty thousand signs', `${'x'.repeat(60000)} zahlt nie mehr`],
]) {
  test(`a reason that was refused for its length does not stop the erasure: ${what}`, () => {
    const b = served();
    const gone = b.customer('Zita Baumgartner');
    assert.equal(b.agent('contacts_set_standing', { contactId: gone, blockScope: 'orders', blockReason: reason }).error, 'invalid_input');
    b.must('contacts_log_activity', { contactId: gone, kind: 'note', body: 'Am Telefon nicht erreicht' });
    const answer = b.person('contacts_anonymise', { contactId: gone });
    assert.equal(answer.ok, true, JSON.stringify(answer).slice(0, 200));
    assert.deepEqual(b.where(/am Telefon erklärt|xxxx/), []);
  });
}

test('holds: an approval that had already written keeps its state after the erasure, writes nothing twice and closes', () => {
  const b = served();
  const gone = b.customer('Zita Baumgartner');
  b.must('contacts_set_credit_limit', { contactId: gone, limitMinor: 50000 });
  const { actionId } = b.agent('contacts_set_credit_limit', { contactId: gone, limitMinor: 100000, reason: S });
  b.must('approve_drafted_action', { actionId });
  b.db.prepare("UPDATE agent_action SET status = 'pending', result_json = NULL, resolved_at = NULL, resolved_by = NULL WHERE id = ?").run(actionId); // The process died here.
  allSaid(b, b.erase(gone));
  const changes = () => b.db.prepare('SELECT COUNT(*) AS n FROM contact_limit_change').get().n;
  const before = changes();
  assert.equal(b.db.prepare('SELECT status FROM agent_action').get().status, 'pending');
  assert.equal(b.must('approve_drafted_action', { actionId }).status, 'executed');
  assert.equal(changes(), before);
});

test('holds: another workspace with the same words in every place keeps them, and is not counted', () => {
  const b = served();
  const gone = b.customer('Zita Baumgartner');
  b.block(gone, S);
  const ws2 = mintWorkspace(b.deps, 'Zweite AG', 'ws2').workspaceId;
  const theirs = (name, input) => handleRest(name, { workspaceId: ws2, idempotencyKey: `z-${name}`, ...input }, b.deps).body;
  assert.ok(theirs('post_entry', { date: '2026-07-01', source: 'manual', description: S, lines: [{ account: '1020', debit: 100, credit: 0 }, { account: '3000', debit: 0, credit: 100 }] }).ok);
  const answer = b.erase(gone);
  assert.deepEqual(answer.typedWordsLeft, []);
  assert.equal(b.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND description = ?').get(ws2, S).n, 1);
});

test('a reason that ends in a per cent sign does not take the start of another sentence out of somebody else\'s note', () => {
  const b = served();
  const gone = b.customer('Zita Baumgartner'), other = b.customer('Restaurant Lindenhof GmbH');
  b.block(gone, 'Zahlt immer nur noch 50%');
  const body = 'Zahlt immer nur noch 50 Franken Anzahlung';
  b.must('contacts_log_activity', { contactId: other, kind: 'note', body });
  b.erase(gone);
  assert.deepEqual(b.db.prepare("SELECT body FROM contact_activity WHERE contact_id = ? AND kind = 'note'").all(other).map((r) => r.body), [body]);
});

// Added with the repair, by its author.
test('a sentence that ends in a number does not take the start of another amount', () => {
  const b = served();
  const gone = b.customer('Zita Baumgartner'), other = b.customer('Restaurant Lindenhof GmbH');
  b.block(gone, 'Zahlt immer nur noch 50');
  const notes = ['Zahlt immer nur noch 50.50 an', "Zahlt immer nur noch 50'000 an"];
  for (const body of notes) b.must('contacts_log_activity', { contactId: other, kind: 'note', body });
  b.erase(gone);
  assert.deepEqual(b.db.prepare("SELECT body FROM contact_activity WHERE contact_id = ? AND kind = 'note' ORDER BY rowid").all(other).map((r) => r.body), notes);
});

test('a remark that holds only the start of the sentence stays and is said; one that only starts alike with fewer words is not', () => {
  const b = served();
  const gone = b.customer('Zita Baumgartner'), other = b.customer('Restaurant Lindenhof GmbH');
  b.block(gone, `${S} und hat dann mit dem Rest gespielt`);
  b.must('contacts_log_activity', { contactId: other, kind: 'note', body: `${S} und hat dann mit` });
  // The note, and the answer that was given when it was written.
  const said = b.erase(gone).typedWordsLeft;
  assert.deepEqual(said.map((l) => [l.table, l.rows, l.reason]), [['contact_activity', 1, 'only_the_start'], ['idempotency', 1, 'only_the_start']]);
  const next = b.customer('Nora Frei');
  b.block(next, `${S.replace('Alkohol', 'Spielsucht')} und hat dann mit dem Rest gespielt`);
  b.must('contacts_log_activity', { contactId: other, kind: 'note', body: 'Hat seine Stelle gewechselt' });
  assert.deepEqual(b.erase(next).typedWordsLeft, []);
});

test('a reason that is another customer\'s today is said with its own reason, and a posted text beside it with its own', () => {
  const b = served();
  const gone = b.customer('Zita Baumgartner'), other = b.customer('Restaurant Lindenhof GmbH');
  b.block(gone, S);
  const dealId = b.must('deals_create', { title: 'Terrasse', contactId: other, valueMinor: 1000 }).deal.id;
  b.must('deals_mark', { dealId, status: 'lost', lostReason: S });
  b.must('post_entry', { date: '2026-07-01', source: 'manual', description: S, lines: [{ account: '1020', debit: 100, credit: 0 }, { account: '3000', debit: 0, credit: 100 }] });
  const answer = b.erase(gone);
  allSaid(b, answer);
  assert.equal(b.db.prepare('SELECT lost_reason FROM deal WHERE id = ?').get(dealId).lost_reason, S);
  const why = Object.fromEntries(answer.typedWordsLeft.map((l) => [`${l.table}.${l.columns[0]}`, l.reason]));
  assert.equal(why['deal.lost_reason'], 'reason_about_another');
  assert.equal(why['journal_entry.description'], 'OR958f');
});

test('the place of a reason that is another customer\'s today carries that reason, and a short one of theirs is not said', () => {
  const b = served();
  const gone = b.customer('Zita Baumgartner'), other = b.customer('Restaurant Lindenhof GmbH');
  b.block(gone, `${S}. Zahlt nicht.`);
  const lost = (reason) => {
    const dealId = b.must('deals_create', { title: 'Terrasse', contactId: other, valueMinor: 1000 }).deal.id;
    assert.equal(b.agent('deals_mark', { dealId, status: 'lost', lostReason: reason }).ok, true);
  };
  lost('Zahlt nicht');
  assert.deepEqual(saidPlaces(b.erase(gone)), []);
  const next = b.customer('Nora Frei');
  b.block(next, S);
  lost(S);
  const said = b.erase(next).typedWordsLeft;
  assert.deepEqual([...new Set(said.map((l) => l.reason))], ['reason_about_another']);
  assert.ok(said.some((l) => l.table === 'agent_call'), JSON.stringify(said));
});
