// @ts-nocheck
/**
 * V8 of the VAT benchmark, built from the paper (`docs/planning/vat-origin-day-design.md`, «V8 again, on paper», with
 * the driver's ruling and the reader's four corrections): THE MEASURED TABLE. The story US-A11.39, the CHANGELOG entry
 * and the comment on `LINE_READ_FIELDS` say this table and no sentence beyond it. A cell that changes fails here.
 *
 * | mode             | all six verbs, on every road (REST, MCP, person, agent, and past the door)                 |
 * | refuse (default) | `unknown_field`, the field's path, the setting named; nothing written                      |
 * | warn             | written; the field named once in `warnings`; lines stored and booked as without the field  |
 * | ignore           | written; silent; lines stored and booked as without the field                              |
 *
 * `document_edit` and `create_credit_note` are no part of the six: they refuse the field under every mode.
 *
 * Invented data only: Velowerk Sihl (Saldo, Reparatur on 3400, Handel on 3200, default revenue account 3200).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { handleRest } from '../../dist/api/rest.js';
import { callTool } from '../../dist/api/mcp.js';
import { velowerk } from './velowerk-world.mjs';

const FIELD = 'revenueAccountId';
const SETTING = 'mcp.unknown_nested_fields';
const line = (more = {}) => ({ description: 'Reparatur frei', quantityMilli: 1000, unitPriceMinor: 300_000, taxCode: 'UST81', ...more });

let seq = 0;
const key = () => `lat-${(seq += 1)}`;
/** The four roads through the door and the one past it (the verb called directly, as an approved proposal or a batch item calls it). */
function roads(w) {
  const rest = (actor) => (name, input) => handleRest(name, { workspaceId: w.workspaceId, idempotencyKey: key(), ...input }, w.deps(actor)).body;
  const mcp = (actor) => (name, input) => JSON.parse(callTool(w.deps(actor), name, { workspaceId: w.workspaceId, idempotencyKey: key(), ...input }).content[0].text);
  const past = (name, input) => w.call(name, { idempotencyKey: key(), ...input });
  return { 'REST person': rest('studio'), 'REST agent': rest('agent'), 'MCP person': mcp('studio'), 'MCP agent': mcp('agent'), 'past the door': past };
}
const TRACE = new Set(['agent_session', 'agent_turn', 'agent_call']);
function digest(db) {
  const h = createHash('sha256');
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
    if (TRACE.has(name)) continue;
    h.update(name);
    for (const row of db.prepare(`SELECT * FROM "${name}"`).all()) h.update(JSON.stringify(row));
  }
  return h.digest('hex');
}
/** One book with a draft, a quote and a draft order to update, and the six calls. `more` rides on the line. */
function six(mode) {
  const w = velowerk();
  if (mode !== 'refuse') w.do('settings_set', { key: SETTING, value: mode });
  const draft = w.draft([[null, 100_000]]);
  const quote = w.do('quotes_create', { contactId: w.customer, lines: [line()] }).document.id;
  const order = w.do('sales_order_create', { contactId: w.customer, lines: [line()] }).salesOrder.id;
  const calls = (more) => [
    ['create_document', { type: 'invoice', contactId: w.customer, lines: [line(more)] }, `lines[0].${FIELD}`],
    ['update_document', { documentId: draft, patch: { lines: [line(more)] } }, `patch.lines[0].${FIELD}`],
    ['quotes_create', { contactId: w.customer, lines: [line(more)] }, `lines[0].${FIELD}`],
    ['quotes_update', { quoteId: quote, patch: { lines: [line(more)] } }, `patch.lines[0].${FIELD}`],
    ['sales_order_create', { contactId: w.customer, lines: [line(more)] }, `lines[0].${FIELD}`],
    ['sales_order_update', { salesOrderId: order, lines: [line(more)] }, `lines[0].${FIELD}`],
  ];
  return { w, draft, quote, order, calls };
}
const named = (r, path) => (r.warnings ?? []).filter((x) => x.code === 'unknown_field' && x.field === path);
/** The lines a call left behind, without ids and clocks. */
const linesOf = (w, r) => {
  const id = r.document?.id ?? null;
  const so = r.salesOrder?.id ?? null;
  const clean = (rows) => rows.map(({ id: _i, document_id: _d, sales_order_id: _s, created_at: _c, updated_at: _u, ...rest }) => rest);
  if (id !== null) return clean(w.store.db.prepare('SELECT * FROM document_line WHERE document_id = ? ORDER BY position').all(id));
  if (so !== null) return clean(w.store.db.prepare('SELECT * FROM so_line WHERE sales_order_id = ? ORDER BY sort').all(so));
  return null;
};

test('refuse (default): all six verbs on all five roads answer unknown_field with the path and the setting, and write nothing', () => {
  const { w, calls } = six('refuse');
  for (const [road, call] of Object.entries(roads(w))) {
    for (const value of ['3400', 3400, null]) {
      for (const [name, input, path] of calls({ [FIELD]: value })) {
        const before = digest(w.store.db);
        const r = call(name, input);
        assert.deepEqual([r.ok, r.error, r.field, r.setting], [false, 'unknown_field', path, SETTING], `${road} ${name} ${JSON.stringify(value)}: ${JSON.stringify(r).slice(0, 200)}`);
        assert.equal(digest(w.store.db), before, `${road} ${name}: something was written`);
      }
    }
  }
});

for (const mode of ['warn', 'ignore']) {
  test(`${mode}: all six verbs on all five roads write; the field is ${mode === 'warn' ? 'named once in warnings' : 'not named'}; the lines are those of the call without the field`, () => {
    for (const road of ['REST person', 'REST agent', 'MCP person', 'MCP agent', 'past the door']) {
      // Two books in step: one gets the field, the other the same calls without it.
      const withField = six(mode);
      const without = six(mode);
      const a = withField.calls({ [FIELD]: '3400' });
      const b = without.calls({});
      for (let i = 0; i < a.length; i += 1) {
        const [name, input, path] = a[i];
        const r = roads(withField.w)[road](name, input);
        const plain = roads(without.w)[road](b[i][0], b[i][1]);
        assert.equal(r.ok, true, `${road} ${name} under ${mode}: ${JSON.stringify(r).slice(0, 300)}`);
        assert.equal(plain.ok, true, `${road} ${name} without the field: ${JSON.stringify(plain).slice(0, 300)}`);
        assert.equal(named(r, path).length, mode === 'warn' ? 1 : 0, `${road} ${name}: ${JSON.stringify(r.warnings ?? [])}`);
        assert.deepEqual(linesOf(withField.w, r), linesOf(without.w, plain), `${road} ${name}: the stored lines differ from the call without the field`);
      }
    }
  });
}

test('booked as without the field, under warn and ignore: a free line that names 3400 books on the default 3200, an item line that names 3200 on its item\'s 3400', () => {
  for (const mode of ['warn', 'ignore']) {
    const w = velowerk();
    w.do('settings_set', { key: SETTING, value: mode });
    const c = w.do('create_document', { type: 'invoice', contactId: w.customer, supplyDate: '2026-05-17', lines: [line({ [FIELD]: '3400' }), line({ itemId: w.item('3400'), [FIELD]: '3200' })] });
    w.do('issue_invoice', { invoiceId: c.document.id });
    const booked = w.store.db
      .prepare("SELECT a.number AS n FROM document d JOIN journal_line l ON l.entry_id = d.posted_entry_id JOIN account a ON a.id = l.account_id WHERE d.id = ? AND a.number LIKE '3%' ORDER BY l.rowid")
      .all(c.document.id)
      .map((r) => r.n);
    assert.deepEqual(booked, ['3200', '3400'], mode);
  }
});

test('not among the six: document_edit and create_credit_note refuse the field under every mode', () => {
  for (const mode of ['refuse', 'warn', 'ignore']) {
    const { w, draft } = six(mode);
    const lineId = w.store.db.prepare('SELECT id FROM document_line WHERE document_id = ?').get(draft).id;
    const add = w.call('document_edit', { documentId: draft, ops: [{ op: 'line_add', line: line({ [FIELD]: '3400' }) }], idempotencyKey: key() });
    const set = w.call('document_edit', { documentId: draft, ops: [{ op: 'line_set', lineId, fields: { [FIELD]: '3400' } }], idempotencyKey: key() });
    // Past the door the edit's own check answers (`invalid_input`, the field named); at the door it is `unknown_field`.
    assert.deepEqual([add.ok, add.error, add.field, set.ok, set.error, set.field], [false, 'invalid_input', `line.${FIELD}`, false, 'invalid_input', `fields.${FIELD}`], `${mode}: ${JSON.stringify([add, set]).slice(0, 300)}`);
    const door = handleRest('document_edit', { workspaceId: w.workspaceId, idempotencyKey: key(), documentId: draft, ops: [{ op: 'line_add', line: line({ [FIELD]: '3400' }) }] }, w.deps('studio')).body;
    assert.equal(door.ok, false, `${mode}: ${JSON.stringify(door).slice(0, 200)}`);
    const id = w.invoice([['3400', 300_000]]);
    const cn = w.call('create_credit_note', { fromInvoiceId: id, mode: 'partial', lines: [{ position: 1, quantityMilli: 500, [FIELD]: '3400' }], reason: 'Muster', idempotencyKey: key() });
    assert.deepEqual([cn.ok, cn.error], [false, 'unknown_field'], `${mode}: ${JSON.stringify(cn).slice(0, 300)}`);
  }
});

test('the cost of warn and ignore on an update: a mistyped id on a line makes the line a new one', () => {
  for (const mode of ['warn', 'ignore']) {
    const { w, draft } = six(mode);
    const before = w.store.db.prepare('SELECT id FROM document_line WHERE document_id = ?').get(draft).id;
    // `Id` where `id` was meant: an unknown field, so under warn and ignore the line carries no id and is written anew.
    const r = w.call('update_document', { documentId: draft, patch: { lines: [line({ Id: before, unitPriceMinor: 100_000 })] }, idempotencyKey: key() });
    assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
    const after = w.store.db.prepare('SELECT id FROM document_line WHERE document_id = ?').all(draft).map((x) => x.id);
    assert.equal(after.length, 1);
    assert.notEqual(after[0], before, 'the line is a new one');
  }
  // Under the default the same call is refused and the line stands.
  const { w, draft } = six('refuse');
  const before = w.store.db.prepare('SELECT id FROM document_line WHERE document_id = ?').get(draft).id;
  const r = w.call('update_document', { documentId: draft, patch: { lines: [line({ Id: before })] }, idempotencyKey: key() });
  assert.deepEqual([r.ok, r.error, r.field], [false, 'unknown_field', 'patch.lines[0].Id']);
  assert.equal(w.store.db.prepare('SELECT id FROM document_line WHERE document_id = ?').get(draft).id, before);
});

test('the top level of an update stays fixed: an unknown field beside patch is refused under every mode', () => {
  for (const mode of ['refuse', 'warn', 'ignore']) {
    const { w, draft, quote } = six(mode);
    const d = w.call('update_document', { documentId: draft, zzz: 1, patch: { lines: [line()] }, idempotencyKey: key() });
    const q = w.call('quotes_update', { quoteId: quote, zzz: 1, patch: { lines: [line()] }, idempotencyKey: key() });
    assert.deepEqual([d.ok, d.error, q.ok, q.error], [false, 'unknown_field', false, 'unknown_field'], mode);
  }
});

test('known: a call stored with the field under ignore replays under ignore, and is refused once the setting refuses again', () => {
  const w = velowerk();
  w.do('settings_set', { key: SETTING, value: 'ignore' });
  const input = { type: 'invoice', contactId: w.customer, lines: [line({ [FIELD]: '3400' })], idempotencyKey: 'stored-call' };
  const first = w.call('create_document', input);
  assert.equal(first.ok, true);
  assert.equal(w.call('create_document', input).document.id, first.document.id, 'replayed');
  w.do('settings_set', { key: SETTING, value: 'refuse' });
  const again = w.call('create_document', input);
  assert.deepEqual([again.ok, again.error], [false, 'unknown_field']);
});
