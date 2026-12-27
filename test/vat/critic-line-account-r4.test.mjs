// @ts-nocheck
/**
 * Critic round 4 of V8 (a revenue account sent on a line), the build from the paper, commit `7d9f9e42e`. A non-author's
 * check: `docs/critics/line-account-r4.md`. Its three `DEFECT` tests are pins now (see the note above them); each
 * `CONFIRMED` test passes and pins what was measured on the REAL roads (a rule firing, `call_tool`, an approved
 * Vorschlag), which the author's table measures only by calling the verb directly.
 *
 * Invented data only: Velowerk Sihl (Saldo, Reparatur on 3400, Handel on 3200), Atelier Feldmann GmbH, Kundin Muster AG.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { velowerk } from './velowerk-world.mjs';
import { book, confirmedOrder, invoiceLines } from '../sales/so-w0-support.mjs';

const FIELD = 'revenueAccountId';
const SETTING = 'mcp.unknown_nested_fields';
const MODES = ['refuse', 'warn', 'ignore'];
const line = (more = {}) => ({ description: 'Reparatur frei', quantityMilli: 1000, unitPriceMinor: 300_000, taxCode: 'UST81', ...more });

/** Velowerk Sihl under `mode`, with a keyed REST door for a seat. */
function world(mode) {
  const w = velowerk();
  if (mode !== 'refuse') w.do('settings_set', { key: SETTING, value: mode });
  let n = 0;
  w.rest = (actor, name, input = {}) => handleRest(name, { workspaceId: w.workspaceId, idempotencyKey: `r4-${(n += 1)}`, ...input }, w.deps(actor)).body;
  w.documents = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM document').get().n;
  return w;
}
const named = (warnings, field) => (warnings ?? []).filter((x) => x.code === 'unknown_field' && x.field === field).length;
/** A G01 rule that makes an invoice draft for every new contact, its line carrying `more`; then a new contact. */
function ruleFires(w, more) {
  const rule = w.rest('studio', 'create_automation_rule', {
    name: 'Entwurf beim neuen Kontakt',
    trigger: { event: 'contact.created' },
    action: { tool: 'create_document', inputTemplate: { type: 'invoice', contactId: '{{result.contact.id}}', lines: [line(more)] } },
  });
  assert.equal(rule.ok, true, JSON.stringify(rule).slice(0, 300));
  const before = w.documents();
  assert.equal(w.rest('studio', 'create_contact', { partyRole: 'customer', name: 'Atelier Feldmann GmbH' }).ok, true);
  const run = w.store.db.prepare('SELECT status, error_code AS error FROM automation_run ORDER BY rowid DESC').get();
  return { made: w.documents() - before, run: { ...run } };
}
const lastLine = (w) => {
  const { id: _i, document_id: _d, created_at: _c, updated_at: _u, ...rest } = w.store.db.prepare('SELECT l.* FROM document_line l ORDER BY l.rowid DESC').get();
  return rest;
};

// --- defects ------------------------------------------------------------------------------------------------

// The author turned the three into pins after the repair (26.12.2026): the behaviour is the paper's (C1), what was wrong
// were ten files of older fixtures (they name `quantityMilli` now) and the sentence in US-A11.39 and the CHANGELOG.

test('PINNED (was DEFECT 1): a mistyped line field (`quantity`) sent past the door is refused by name on the default, on an invoice and on a quote', () => {
  const w = world('refuse');
  const draft = w.call('create_document', { type: 'invoice', contactId: w.customer, lines: [{ description: 'Beratung', quantity: 1, unitPriceMinor: 120_000 }], idempotencyKey: 'fixture-1' });
  const quote = w.call('quotes_create', { contactId: w.customer, currency: 'CHF', lines: [{ description: 'Muster', quantity: 1, unitPriceMinor: 10_000 }], idempotencyKey: 'fixture-2' });
  assert.deepEqual([draft.error, draft.field, quote.error, quote.field], ['unknown_field', 'lines[0].quantity', 'unknown_field', 'lines[0].quantity']);
});

test('PINNED (was DEFECT 2): a stored rule whose line carries an unknown field makes no draft on the default, and its run fails with unknown_field', () => {
  assert.deepEqual(ruleFires(world('refuse'), { zzz: 1 }), { made: 0, run: { status: 'failed', error: 'unknown_field' } });
});

test('PINNED (was DEFECT 2b): the same inside `patch`, past the door', () => {
  const w = world('refuse');
  const r = w.call('update_document', { documentId: w.draft([[null, 100_000]]), patch: { notes: 'Muster', zzz: 1 }, idempotencyKey: 'patch-zzz' });
  assert.deepEqual([r.ok, r.error, r.field, r.setting], [false, 'unknown_field', 'patch.zzz', SETTING]);
});

// --- confirmed ----------------------------------------------------------------------------------------------

test('CONFIRMED a rule firing create_document with the account on a line follows the table: refuse makes nothing and the run fails unknown_field, warn and ignore make the draft with the line of the call without the field', () => {
  const plain = world('refuse');
  assert.deepEqual(ruleFires(plain, {}), { made: 1, run: { status: 'ok', error: null } });
  const want = lastLine(plain);
  for (const mode of MODES) {
    const w = world(mode);
    const got = ruleFires(w, { [FIELD]: '3400' });
    if (mode === 'refuse') assert.deepEqual(got, { made: 0, run: { status: 'failed', error: 'unknown_field' } });
    else {
      assert.deepEqual(got, { made: 1, run: { status: 'ok', error: null } }, mode);
      assert.deepEqual(lastLine(w), want, `${mode}: the line differs from the one without the field`);
    }
  }
});

test('CONFIRMED call_tool goes THROUGH the door (it is no road past it): refuse writes nothing, warn names the field once, ignore is silent', () => {
  for (const mode of MODES) {
    const w = world(mode);
    const before = w.documents();
    const r = w.rest('studio', 'call_tool', { name: 'create_document', args: { workspaceId: w.workspaceId, idempotencyKey: 'ct', type: 'invoice', contactId: w.customer, lines: [line({ [FIELD]: '3400' })] } });
    if (mode === 'refuse') assert.deepEqual([r.ok, r.error, r.field, r.setting, w.documents() - before], [false, 'unknown_field', `lines[0].${FIELD}`, SETTING, 0]);
    else assert.deepEqual([r.ok, named(r.warnings, `lines[0].${FIELD}`), w.documents() - before], [true, mode === 'warn' ? 1 : 0, 1], mode);
  }
});

/** An agent's order update that asks for more than is free is a Vorschlag while `stock.oversell` refuses. */
function proposal(draftMode, approveMode) {
  const w = world(draftMode);
  w.do('settings_set', { key: 'stock.oversell', value: 'refuse' });
  const order = w.do('sales_order_create', { contactId: w.customer, lines: [line()] }).salesOrder.id;
  const prices = () => w.store.db.prepare('SELECT * FROM so_line WHERE sales_order_id = ?').all(order).map((r) => JSON.stringify(r).includes('77700'));
  const drafted = w.rest('agent', 'sales_order_update', { salesOrderId: order, lines: [line({ unitPriceMinor: 77_700, [FIELD]: '3400' })], allowMoreThanFree: true, overrideReason: 'Kundin wartet', agentReason: 'Muster' });
  const pending = () => w.rest('studio', 'list_drafted_actions', { status: 'pending' }).actions.length;
  if (drafted.ok !== true) return { drafted, pending: pending(), written: prices() };
  if (approveMode !== draftMode) w.do('settings_set', { key: SETTING, value: approveMode });
  const approved = w.rest('studio', 'approve_drafted_action', { actionId: drafted.actionId });
  return { drafted, approved, pending: pending(), written: prices() };
}

test('CONFIRMED an approved Vorschlag (sales_order_update) follows the table: refuse files nothing; warn is written and names the field once at the draft and once at the approval; ignore is written, silent', () => {
  const path = `lines[0].${FIELD}`;
  const refused = proposal('refuse', 'refuse');
  assert.deepEqual([refused.drafted.ok, refused.drafted.error, refused.drafted.field, refused.drafted.setting, refused.pending, refused.written], [false, 'unknown_field', path, SETTING, 0, [false]]);
  const warned = proposal('warn', 'warn');
  assert.deepEqual([warned.drafted.drafted, named(warned.drafted.warnings, path), warned.approved.ok, warned.approved.status, named(warned.approved.result.warnings, path), warned.pending, warned.written], [true, 1, true, 'executed', 1, 0, [true]]);
  const silent = proposal('ignore', 'ignore');
  assert.deepEqual([silent.drafted.drafted, named(silent.drafted.warnings, path), silent.approved.ok, named(silent.approved.result.warnings, path), silent.written], [true, 0, true, 0, [true]]);
});

test('CONFIRMED a Vorschlag drafted while the setting did not refuse is refused at the approval once it refuses: unknown_field with the path, the order stands, the Vorschlag stays pending', () => {
  for (const draftMode of ['warn', 'ignore']) {
    const p = proposal(draftMode, 'refuse');
    assert.deepEqual([p.drafted.drafted, p.approved.ok, p.approved.error, p.approved.field, p.approved.setting, p.pending, p.written], [true, false, 'unknown_field', `lines[0].${FIELD}`, SETTING, 1, [false]], draftMode);
  }
});

test('CONFIRMED update_document and quotes_update keep their own guards under every mode: the top level, an issued document, an unknown line id, an id named twice', () => {
  for (const mode of MODES) {
    const w = world(mode);
    const draft = w.draft([[null, 100_000]]);
    const quote = w.do('quotes_create', { contactId: w.customer, lines: [line()] }).document.id;
    const id = w.store.db.prepare('SELECT id FROM document_line WHERE document_id = ?').get(draft).id;
    for (const road of [(name, input) => w.try(name, input), (name, input) => w.rest('studio', name, input), (name, input) => w.rest('agent', name, input)]) {
      const told = (r) => [r.ok, r.error, r.field ?? null];
      assert.deepEqual(told(road('update_document', { documentId: draft, zzz: 1, patch: { notes: 'x' } })), [false, 'unknown_field', 'zzz'], mode);
      assert.deepEqual(told(road('quotes_update', { quoteId: quote, zzz: 1, patch: { lines: [line()] } })), [false, 'unknown_field', 'zzz'], mode);
      assert.deepEqual(told(road('update_document', { documentId: draft, patch: { lines: [line({ id: 'docline_nope' })] } })), [false, 'line_id_unknown', 'id'], mode);
      assert.deepEqual(told(road('update_document', { documentId: draft, patch: { lines: [line({ id }), line({ id })] } })), [false, 'invalid_input', 'id'], mode);
    }
    const issued = w.invoice([[null, 100_000]]);
    const r = w.try('update_document', { documentId: issued, patch: { lines: [line({ zzz: 1 })] } });
    // Under warn and ignore the verb runs and its own draft-only guard answers; under refuse the field is refused first.
    assert.deepEqual([r.ok, r.error], [false, mode === 'refuse' ? 'unknown_field' : 'illegal_transition'], mode);
    assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM document_line WHERE document_id = ?').get(issued).n, 1);
  }
});

test('CONFIRMED the cost of warn and ignore stops at a line that bills an order: a mistyped id with a changed quantity is refused line_ids_needed and the link stands; with the same content the line keeps its link', () => {
  const payload = (l, extra = {}) => ({ description: l.description, quantityMilli: l.quantity_milli, unitPriceMinor: l.unit_price_minor, taxCode: l.tax_code, ...(l.supply_date === null ? {} : { supplyDate: l.supply_date }), ...extra });
  for (const mode of ['warn', 'ignore']) {
    const w = book();
    w.must('settings_set', { key: SETTING, value: mode, idempotencyKey: w.key('s') });
    const orderId = confirmedOrder(w, [{ description: 'Montage', quantityMilli: 2000, unitPriceMinor: 12_000, taxCode: 'UST81' }, { description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 30_000, taxCode: 'UST81' }]);
    const inv = w.must('sales_order_invoice', { salesOrderId: orderId, idempotencyKey: w.key('soi') });
    const [a, b] = invoiceLines(w, inv.invoiceId);
    const links = () => w.store.db.prepare('SELECT invoice_line_id AS line, qty FROM so_line_invoice WHERE workspace_id = ? ORDER BY so_line_id').all(w.workspaceId).map((r) => [r.line, r.qty]);
    const save = (lines) => w.run('update_document', { documentId: inv.invoiceId, patch: { lines }, idempotencyKey: w.key('u') });
    const same = save([payload(a, { Id: a.id }), { id: b.id, ...payload(b) }]);
    assert.equal(same.ok, true, JSON.stringify(same).slice(0, 200));
    assert.deepEqual(links(), [[a.id, 2000], [b.id, 1000]], `${mode}: the same content keeps the link`);
    const changed = save([payload(a, { Id: a.id, quantityMilli: 1500 }), { id: b.id, ...payload(b) }]);
    assert.deepEqual([changed.ok, changed.error], [false, 'line_ids_needed'], mode);
    assert.deepEqual(links(), [[a.id, 2000], [b.id, 1000]], `${mode}: nothing moved`);
  }
});

test('CONFIRMED a field of the wrong type at the top level beside an unknown line field keeps invalid_input, at the door and past it, under the default', () => {
  const w = world('refuse');
  const input = { type: 'invoice', contactId: 5, lines: [line({ zzz: 1 })] };
  for (const r of [w.try('create_document', input), w.rest('studio', 'create_document', input)]) assert.deepEqual([r.ok, r.error, r.field], [false, 'invalid_input', 'contactId']);
});

test('CONFIRMED a confirmed order under sales_orders.edit_after_confirm = remainder follows the table too (the story measured a draft order)', () => {
  for (const mode of MODES) {
    const w = book();
    if (mode !== 'refuse') w.must('settings_set', { key: SETTING, value: mode, idempotencyKey: w.key('s') });
    w.must('settings_set', { key: 'sales_orders.edit_after_confirm', value: 'remainder', idempotencyKey: w.key('s') });
    const orderId = confirmedOrder(w, [{ description: 'Montage', quantityMilli: 2000, unitPriceMinor: 12_000, taxCode: 'UST81' }]);
    const count = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM so_line WHERE sales_order_id = ?').get(orderId).n;
    const r = w.run('sales_order_update', { salesOrderId: orderId, lines: [{ description: 'Anfahrt', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81', [FIELD]: '3400' }], idempotencyKey: w.key('su') });
    if (mode === 'refuse') assert.deepEqual([r.ok, r.error, r.field, r.setting, count()], [false, 'unknown_field', `lines[0].${FIELD}`, SETTING, 1]);
    else assert.deepEqual([r.ok, named(r.warnings, `lines[0].${FIELD}`), count()], [true, mode === 'warn' ? 1 : 0, 2], mode);
  }
});

test('CONFIRMED (turned after the repair of finding 4): call_tool with its own unknown `zzz` and the inner verb\'s `zzz` names both: the transport keeps one warning only for a path below the top level', () => {
  const w = world('refuse');
  const r = w.rest('studio', 'call_tool', { zzz: 1, name: 'create_document', args: { workspaceId: w.workspaceId, idempotencyKey: 'ct-zzz', zzz: 1, type: 'invoice', contactId: w.customer, lines: [line()] } });
  assert.deepEqual([r.ok, named(r.warnings, 'zzz')], [true, 2]);
});
