// @ts-nocheck
// C00 US-C00.9, the open item named on 01.12.2026 (D253's named follow-up): `automation_run.action_input` is the
// RESOLVED input of a rule's action, so a rule can copy a contact's fields (`contact.created` carries the contact)
// or a counter sale's buyer (`pos.sale_posted` carries the typed name and address) into the run log. The erasure
// reaches it through the same copy-sweep chokepoint as the stored results: the link set (the identity's ids, the
// erased sales and receipts, distinctive full names as whole tokens, and the run's own event reference) and the
// needle split (global needles everywhere, the address parts and the typed address only on linked runs).
// An unrelated run that shares the address words, and names another buyer, keeps every word.
// Synthetic by construction: invented names and addresses.

import test from 'node:test';
import assert from 'node:assert/strict';

import { ERASURE_BLANKED_FIELDS, ERASURE_RETAINED_FIELDS } from '../../dist/core/sales/contactMerge.js';
import { isIdShaped } from '../../dist/core/agent/trace.js';
import { derivedIdempotencyKey } from '../../dist/core/automation/fire.js';
import { posWorld } from '../cash/pos-support.mjs';

const BUYER = 'Ottilie Zwyssig';
const BUYER_MAIL = 'ottilie.zwyssig@example.ch';
const ADDRESS = 'Zwyssigweg 4, 9999 Erfunden';
const OTHER = 'Emil Brändli';
const TOKEN = '[anonymisiert]';

function must(res, what) {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res).slice(0, 600)}`);
  return res;
}

const runs = (db, ws) =>
  db
    .prepare('SELECT id, trigger_event, event_ref, status, action_tool, action_input FROM automation_run WHERE workspace_id = ? ORDER BY started_at, id')
    .all(ws)
    .map((r) => ({ ...r }));

/** Every run of a rule, by the rule's name. */
const runsOf = (db, ws, ruleName) =>
  db
    .prepare('SELECT r.id, r.event_ref, r.action_input FROM automation_run r JOIN automation_rule u ON u.id = r.rule_id WHERE r.workspace_id = ? AND u.name = ? ORDER BY r.started_at, r.id')
    .all(ws, ruleName)
    .map((r) => ({ ...r }));

/**
 * A shop with two rules whose action input copies a party: one on every new contact (name, e-mail, street, town),
 * one on every counter sale (the buyer's typed name and address). The person buys once (a small cash sale, below
 * every GwG threshold, so the buyer goes), and another buyer at the same address buys once too.
 */
function world() {
  const t = posWorld();
  // The G22 default rules fire on a schedule only; the two rules below are the run log under test.
  must(
    t.c('create_automation_rule', {
      name: 'Neuer Kontakt merken',
      trigger: { event: 'contact.created' },
      action: {
        tool: 'contacts_tag',
        inputTemplate: { contactId: '{{result.contact.id}}', segments: ['neu {{result.contact.name}}', '{{input.email}}', '{{input.address.street}} {{input.address.houseNo}}, {{input.address.city}}'] },
      },
      idempotencyKey: 'rule-contact',
    }),
    'contact rule',
  );
  must(
    t.c('create_automation_rule', {
      name: 'Kassenverkauf merken',
      trigger: { event: 'pos.sale_posted' },
      action: { tool: 'contacts_tag', inputTemplate: { contactId: '{{input.contactId}}', segments: ['Kauf {{input.buyerName}}', '{{input.buyerAddress}}'] } },
      idempotencyKey: 'rule-sale',
    }),
    'sale rule',
  );
  const buyer = must(
    t.c('create_contact', { name: BUYER, kind: 'person', partyRole: 'customer', email: BUYER_MAIL, address: { street: 'Zwyssigweg', houseNo: '4', zip: '9999', city: 'Erfunden' }, idempotencyKey: 'buyer' }),
    'buyer',
  ).contact.id;
  const other = must(
    t.c('create_contact', { name: OTHER, kind: 'person', partyRole: 'customer', address: { street: 'Zwyssigweg', houseNo: '4', zip: '9999', city: 'Erfunden' }, idempotencyKey: `other:${buyer}` }),
    'other',
  ).contact.id;
  const sale = (key, contactId, buyerName) =>
    must(
      t.c('pos_sale_post', {
        lines: [{ description: 'Schneidebrett Nussbaum', unitPriceMinor: 4_500 }],
        tenders: [{ tender: 'cash', amountMinor: 4_500 }],
        contactId,
        buyerName,
        buyerAddress: ADDRESS,
        idempotencyKey: key,
      }),
      key,
    ).sale.saleId;
  const ids = { buyerSale: sale('sale-buyer', buyer, BUYER), otherSale: sale('sale-other', other, OTHER) };
  return { ...t, db: t.deps.store.db, buyer, other, ids };
}

test('automation_run.action_input is declared erased, not retained', () => {
  const has = (list) => list.some((f) => f.table === 'automation_run' && f.columns.includes('action_input'));
  assert.ok(has(ERASURE_BLANKED_FIELDS), 'automation_run.action_input is in ERASURE_BLANKED_FIELDS');
  assert.equal(ERASURE_BLANKED_FIELDS.find((f) => f.table === 'automation_run').how, 'redacted');
  assert.ok(!has(ERASURE_RETAINED_FIELDS), 'and in no retained list');
});

test('the erasure redacts the person from every run that copied them; an unrelated run with the same address words stays', () => {
  const t = world();
  const before = runs(t.db, t.workspaceId);
  const contactRuns = runsOf(t.db, t.workspaceId, 'Neuer Kontakt merken');
  const saleRuns = runsOf(t.db, t.workspaceId, 'Kassenverkauf merken');
  assert.equal(contactRuns.length, 2, `control: one run per new contact (${JSON.stringify(before)})`);
  assert.equal(saleRuns.length, 2, `control: one run per counter sale (${JSON.stringify(before)})`);
  const [buyerContactRun, otherContactRun] = contactRuns;
  // Code critic r1 F2: the other contact was created under a caller key that ENDS in the person's contact id, so its
  // run's occurrence reads `contact.created:<other id>:other:<person id>`. Only the entity position links a run.
  assert.ok(otherContactRun.event_ref.endsWith(`:${t.buyer}`), `control: the caller key ends in the person's id (${otherContactRun.event_ref})`);
  const [buyerSaleRun, otherSaleRun] = saleRuns;
  assert.match(buyerContactRun.action_input, new RegExp(BUYER), 'control: the contact run copied the name');
  assert.match(buyerContactRun.action_input, new RegExp(BUYER_MAIL.replace(/\./g, '\\.')), 'control: and the e-mail');
  assert.match(buyerSaleRun.action_input, /Zwyssigweg 4, 9999 Erfunden/, 'control: the sale run copied the typed address');
  assert.match(otherSaleRun.action_input, /Zwyssigweg 4, 9999 Erfunden/, 'control: the unrelated run carries the same address words');

  const res = must(t.c('contacts_anonymise', { contactId: t.buyer, idempotencyKey: 'erase' }), 'erase');
  assert.equal(res.automationRunsRedacted, 2, `the result counts the two runs it rewrote (${JSON.stringify(res).slice(0, 400)})`);

  const after = Object.fromEntries(runs(t.db, t.workspaceId).map((r) => [r.id, r]));
  // The person's own runs: no name, e-mail, street, town or typed address is left; the structure and the ids stay.
  for (const run of [buyerContactRun, buyerSaleRun]) {
    const input = after[run.id].action_input;
    for (const needle of [BUYER, BUYER_MAIL, 'Zwyssigweg', 'Erfunden', '9999']) {
      assert.ok(!input.toLowerCase().includes(needle.toLowerCase()), `${needle} left the run ${run.id}: ${input}`);
    }
    assert.match(input, new RegExp(TOKEN.replace(/[[\]]/g, '\\$&')), 'the redaction marker stands in its place');
    const parsed = JSON.parse(input);
    const was = JSON.parse(run.action_input);
    assert.equal(parsed.contactId, t.buyer, 'the contact id stays (an id, not personal data)');
    assert.equal(parsed.idempotencyKey, was.idempotencyKey, 'the derived key stays, so a retry still answers from the memo');
    assert.deepEqual(Object.keys(parsed).sort(), Object.keys(was).sort(), 'the document keeps its shape');
    assert.equal(after[run.id].event_ref, run.event_ref, 'the occurrence key is untouched');
  }
  // The other buyer's runs: every word stays, the shared address words too.
  assert.equal(after[otherContactRun.id].action_input, otherContactRun.action_input, 'the other contact run is untouched');
  assert.equal(after[otherSaleRun.id].action_input, otherSaleRun.action_input, 'the unrelated sale run keeps its address words');
  assert.match(after[otherSaleRun.id].action_input, new RegExp(OTHER));
  // Every other fact of every row stays as it was.
  for (const r of before) {
    const a = after[r.id];
    for (const col of ['trigger_event', 'event_ref', 'status', 'action_tool']) assert.equal(a[col], r[col], `${r.id}.${col} is unchanged`);
  }
});

test('a replay of the erasure rewrites nothing again and reports the same count', () => {
  const t = world();
  const first = must(t.c('contacts_anonymise', { contactId: t.buyer, idempotencyKey: 'erase' }), 'erase');
  assert.equal(first.automationRunsRedacted, 2, 'control: the erasure rewrote the two runs');
  const snapshot = runs(t.db, t.workspaceId);
  const again = must(t.c('contacts_anonymise', { contactId: t.buyer, idempotencyKey: 'erase' }), 'replay');
  assert.equal(again.automationRunsRedacted, first.automationRunsRedacted);
  assert.deepEqual(runs(t.db, t.workspaceId), snapshot, 'the replay writes nothing');
});

test('the derived idempotency key of a firing is id-shaped, so no erasure rewrites inside it', () => {
  for (const ruleId of ['arule_3f1c9a2e-7b10-4051-9d2e-0a1b2c3d4e5f', 'arule_12', 'builtin:checklist_autostart:month_close']) {
    assert.ok(isIdShaped(derivedIdempotencyKey(ruleId, 'contact.created:contact_1')), ruleId);
  }
  // Prose is still prose: a caller cannot use the reserved prefix, and a name after it is not a key.
  assert.equal(isIdShaped('auto:Ottilie Zwyssig:0123456789abcdef'), false);
  assert.equal(isIdShaped('auto:arule_1:4051'), false);
  assert.equal(isIdShaped('auto:builtin:ottilie_zwyssig:0123456789abcdef'), false, 'only the G22 built-in ids');
});

test('code critic r1 F1: a postal code equal to a uuid segment of the rule id leaves the derived key intact', () => {
  const t = posWorld();
  const base = t.h.ids;
  // A minted v4 rule id whose third segment is 4051, the postal code of the person below.
  t.h.ids = { next: (p) => (p === 'arule' ? 'arule_3f1c9a2e-7b10-4051-9d2e-0a1b2c3d4e5f' : base.next(p)) };
  must(
    t.c('create_automation_rule', {
      name: 'Adresse merken',
      trigger: { event: 'contact.created' },
      action: { tool: 'contacts_tag', inputTemplate: { contactId: '{{result.contact.id}}', segments: ['{{input.address.zip}} {{input.address.city}}'] } },
      idempotencyKey: 'rule-zip',
    }),
    'rule',
  );
  t.h.ids = base;
  const person = must(
    t.c('create_contact', { name: 'Probe Pfister', kind: 'person', partyRole: 'customer', address: { street: 'Rheinweg', houseNo: '1', zip: '4051', city: 'Basel' }, idempotencyKey: 'p' }),
    'contact',
  ).contact.id;
  const db = t.deps.store.db;
  const [run] = runsOf(db, t.workspaceId, 'Adresse merken');
  const was = JSON.parse(run.action_input);
  assert.match(was.idempotencyKey, /-4051-/, 'control: the derived key carries the segment');
  assert.deepEqual(was.segments, ['4051 Basel'], 'control: the run copied the postal code');
  const res = must(t.c('contacts_anonymise', { contactId: person, idempotencyKey: 'erase' }), 'erase');
  assert.equal(res.automationRunsRedacted, 1);
  const now = JSON.parse(db.prepare('SELECT action_input FROM automation_run WHERE id = ?').get(run.id).action_input);
  assert.equal(now.idempotencyKey, was.idempotencyKey, 'the derived key a retry depends on is unchanged');
  assert.equal(now.workspaceId, was.workspaceId);
  assert.ok(!now.segments[0].includes('4051') && !now.segments[0].includes('Basel'), `the address words went: ${now.segments[0]}`);
});
