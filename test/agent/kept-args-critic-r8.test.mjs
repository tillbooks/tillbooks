// @ts-nocheck
// D343 (C00 §2d), eighth independent look: what the rule «a call keeps no text its act does not declare» may not break.
// Written against b4db984c6d. The tests marked `todo` are red there: B1 and B2 of
// `docs/planning/critics/erp-open-guard-r8.md`. Invented data only.
import assert from 'node:assert/strict';
import test from 'node:test';

import { callTool } from '../../dist/api/mcp.js';
import { ACTIONS } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { keptArgs } from '../../dist/core/agent/keptArgs.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const S = 'Marktgasse 5, 3011 Bern';
const typesOf = (spec) => (spec?.type === undefined ? undefined : [spec.type].flat());
const kindOf = (v) => (Array.isArray(v) ? 'array' : typeof v);

function served() {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps);
  let n = 0;
  const must = (name, input = {}) => {
    const r = handleRest(name, { workspaceId, idempotencyKey: `k${(n += 1)}`, ...input }, deps).body;
    assert.ok(r.ok, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  const agent = (name, input) => JSON.parse(callTool({ ...deps, actor: 'agent' }, name, { workspaceId, idempotencyKey: `m${(n += 1)}`, ...input }).content[0].text);
  return { db: deps.store.db, workspaceId, must, agent };
}

// B1: the mark is a record, so a text where the act takes a record passes the check that refused it.
test('every act: a text where a record belongs does not become a record', () => {
  const turned = [];
  for (const { name, inputSchema } of ACTIONS) {
    for (const [field, spec] of Object.entries(inputSchema.properties ?? {})) {
      const types = typesOf(spec);
      if (types?.includes('object') && !types.includes('string') && kindOf(keptArgs(name, { [field]: S })[field]) === 'object') turned.push(`${name}.${field}`);
      const items = typesOf(spec.items);
      if (items?.includes('object') && kindOf(keptArgs(name, { [field]: [S] })[field][0]) === 'object') turned.push(`${name}.${field}[]`);
    }
  }
  assert.deepEqual(turned, []);
});
for (const [name, input, field] of [
  ['create_contact', { partyRole: 'customer', name: 'Kurt Muster', address: S }, 'address'],
  ['set_creditor_profile', { address: S }, 'address'],
  ['bank_sync', { dateRange: 'letzter Monat' }, 'dateRange'],
  ['procurement_spend_summary', { filter: 'nur Muster AG' }, 'filter'],
  ['call_tool', { name: 'list_contacts', args: '{"search": "Kurt Muster"}' }, 'args'],
]) {
  test(`${name}: a text in «${field}» is refused by its name, not taken as an empty record`, () => {
    const answer = served().agent(name, input);
    assert.deepEqual([answer.ok, answer.error, answer.field], [false, 'invalid_input', field], JSON.stringify(answer).slice(0, 300));
  });
}
test('update_contact: a patch written as JSON text is refused, not answered with ok and nothing changed', () => {
  const b = served();
  const contactId = b.must('create_contact', { partyRole: 'customer', name: 'Zita Baumgartner' }).contact.id;
  const answer = b.agent('update_contact', { contactId, patch: '{"email": "zita@example.ch"}' });
  assert.deepEqual([answer.ok, answer.field], [false, 'patch'], JSON.stringify(answer).slice(0, 300));
});

// B2: a declared record whose KEYS are the caller's own words (the type column of a payment provider's export).
const KINDS = { 'Express Checkout Payment': 'sale', 'Payment Refund': 'refund', 'Payment Fee': 'processing_fee' };
const MAPPING = { columns: { day: 'Datum', amount: 'Betrag', id: 'Nr', kind: 'Typ' }, kindMap: KINDS };
test('settlement: a type cell of two words keeps its name in the mapping, up to the approval', () => {
  const b = served();
  const { actionId } = b.agent('set_settlement_table_mapping', { system: 'webshop', processor: 'muster', headers: ['Datum', 'Betrag', 'Nr', 'Typ'], mapping: MAPPING });
  b.must('approve_drafted_action', { actionId });
  const [{ mapping }] = b.must('get_settlement_table_mapping', { system: 'webshop', processor: 'muster' }).mappings;
  assert.deepEqual(mapping.kindMap, Object.fromEntries(Object.entries(KINDS).map(([k, v]) => [k.toLowerCase(), v])));
});
test('settlement: an agent reads a table with two-word types as sale, refund and fee', () => {
  const content = 'Datum;Betrag;Nr;Typ\n2026-06-01;100.00;A1;Express Checkout Payment\n2026-06-02;-20.00;A2;Payment Refund\n2026-06-03;-3.00;A3;Payment Fee\n';
  const answer = served().agent('settlement_from_table', { system: 'webshop', processor: 'muster', mapping: MAPPING, content });
  assert.deepEqual(answer.rows.map((r) => r.parsed.kind), ['sale', 'refund', 'processing_fee']);
});

test('holds: a reason cut short in the audit log is named, with a quotation in it and in the middle of a word', () => {
  const b = served();
  const contactId = b.must('create_contact', { partyRole: 'customer', name: 'Zita Baumgartner' }).contact.id;
  const reason = `Der Kunde hat mir am Telefon gesagt, dass er "nie mehr" zahlt und ${'seither krank zu Hause liegt und '.repeat(8)}Ende`;
  b.must('contacts_set_standing', { contactId, blockScope: 'orders', blockReason: reason });
  const left = b.must('contacts_anonymise', { contactId }).typedWordsLeft.map((l) => `${l.table}.${l.columns[0]}`);
  const where = b.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().flatMap(({ name }) =>
    b.db.prepare(`SELECT * FROM "${name}"`).all().flatMap((row) => Object.entries(row).filter(([, v]) => typeof v === 'string' && /am Telefon gesagt/.test(v)).map(([c]) => `${name}.${c}`)));
  assert.deepEqual([...new Set(left)].sort(), [...new Set(where)].sort());
});
test('holds: a sentence as the name of a field stands nowhere in the book', () => {
  const b = served();
  const contactId = b.must('create_contact', { partyRole: 'customer', name: 'Zita Baumgartner' }).contact.id;
  b.agent('contacts_set_standing', { contactId, blockScope: 'orders', blockReason: 'Zahlungsverzug', 'Hat seine Stelle verloren': 1 });
  assert.equal(b.db.prepare("SELECT count(*) AS n FROM agent_call WHERE args_json LIKE '%Stelle verloren%'").get().n, 0);
});

// Added with the repair, by its author.
test('a call nested eight thousand deep in an undeclared field is answered, and a call_tool inside a call_tool too', () => {
  let deep = 'Hat seine Stelle verloren';
  for (let i = 0; i < 8000; i += 1) deep = [deep];
  assert.doesNotThrow(() => JSON.stringify(keptArgs('list_items', { zzz: deep })));
  let call = { name: 'list_items', args: { zzz: 'Hat seine Stelle verloren' } };
  for (let i = 0; i < 1000; i += 1) call = { name: 'call_tool', args: call };
  assert.doesNotMatch(JSON.stringify(keptArgs('call_tool', call)), /Stelle verloren/);
});
