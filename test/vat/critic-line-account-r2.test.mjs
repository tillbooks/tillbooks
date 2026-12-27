// @ts-nocheck
/**
 * Second check of V8 (VAT benchmark of 26.12.2026), by a non-author: commit 1a79c4402, `revenueAccountId` taken off
 * `LINE_READ_FIELDS`, so a line that names a revenue account is an unknown field inside a line.
 *
 * Tests named CONFIRMED pass: they hold what was measured. Tests named DEFECT fail on this head ON PURPOSE: each one
 * states what the story US-A11.39 and the CHANGELOG say and the code does not do. Report: docs/critics/line-account-r2.md.
 *
 * Invented data only: Velowerk Sihl (Saldo, Reparatur on 3400, Handel on 3200, default revenue account 3200) and
 * Atelier Feldmann GmbH (one approved hour, billed through B02).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { handleRest } from '../../dist/api/rest.js';
import { callTool } from '../../dist/api/mcp.js';
import { velowerk } from './velowerk-world.mjs';
import { w0World, approvedEntry } from '../retainers/w0-support.mjs';

const FIELD = 'revenueAccountId';
const line = (more = {}) => ({ description: 'Reparatur frei', quantityMilli: 1000, unitPriceMinor: 300_000, taxCode: 'UST81', ...more });

let seq = 0;
const key = () => `cr2-${(seq += 1)}`;
function doors(w) {
  const rest = (name, input, actor = 'studio') => handleRest(name, { workspaceId: w.workspaceId, idempotencyKey: key(), ...input }, w.deps(actor)).body;
  const mcp = (name, input, actor = 'agent') => JSON.parse(callTool(w.deps(actor), name, { workspaceId: w.workspaceId, idempotencyKey: key(), ...input }).content[0].text);
  return { rest, mcp };
}
/** The agent's trace records that a call came, also a refused one: the only tables a refusal may touch. */
const TRACE = new Set(['agent_session', 'agent_turn', 'agent_call']);
function tables(db) {
  const out = {};
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
    if (TRACE.has(name)) continue;
    const h = createHash('sha256');
    for (const row of db.prepare(`SELECT * FROM "${name}"`).all()) h.update(JSON.stringify(row));
    out[name] = h.digest('hex');
  }
  return out;
}
const changed = (a, b) => Object.keys(b).filter((name) => a[name] !== b[name]);
/** Every place in an answer where the key stands. */
function places(value, path = '', out = []) {
  if (Array.isArray(value)) value.forEach((x, i) => places(x, `${path}[${i}]`, out));
  else if (value !== null && typeof value === 'object') {
    for (const [k, x] of Object.entries(value)) {
      if (k === FIELD) out.push(`${path}.${k}`);
      places(x, `${path}.${k}`, out);
    }
  }
  return out;
}
const revenueOf = (store, documentId) =>
  store.db
    .prepare(
      `SELECT a.number AS n, l.credit_minor AS c FROM document d JOIN journal_line l ON l.entry_id = d.posted_entry_id JOIN account a ON a.id = l.account_id
        WHERE d.id = ? AND a.number LIKE '3%' ORDER BY l.rowid`,
    )
    .all(documentId)
    .map((r) => `${r.n}:${r.c}`);
const told = (r) => [r.ok, r.error ?? null, r.field ?? null];

/** One book with a draft, a quote and an order to update, and the eight calls that take lines from `LINE_STAMPS`. */
function sixVerbs() {
  const w = velowerk();
  const d = doors(w);
  const draft = w.draft([[null, 100_000]]);
  const quote = d.rest('quotes_create', { contactId: w.customer, lines: [line()] }).document.id;
  const order = d.rest('sales_order_create', { contactId: w.customer, lines: [line()] }).salesOrder.id;
  const calls = (v) => [
    ['create_document', { type: 'invoice', contactId: w.customer, lines: [line(), line({ [FIELD]: v })] }, `lines[1].${FIELD}`],
    ['create_document', { type: 'quote', contactId: w.customer, lines: [line({ [FIELD]: v })] }, `lines[0].${FIELD}`],
    ['create_document', { type: 'credit_note', contactId: w.customer, lines: [line({ [FIELD]: v })] }, `lines[0].${FIELD}`],
    ['update_document', { documentId: draft, patch: { lines: [line({ [FIELD]: v })] } }, `patch.lines[0].${FIELD}`],
    ['quotes_create', { contactId: w.customer, lines: [line({ [FIELD]: v })] }, `lines[0].${FIELD}`],
    ['quotes_update', { quoteId: quote, patch: { lines: [line({ [FIELD]: v })] } }, `patch.lines[0].${FIELD}`],
    ['sales_order_create', { contactId: w.customer, lines: [line({ [FIELD]: v })] }, `lines[0].${FIELD}`],
    ['sales_order_update', { salesOrderId: order, lines: [line({ [FIELD]: v })] }, `lines[0].${FIELD}`],
  ];
  return { w, ...d, draft, quote, order, calls };
}

// --- confirmed ---------------------------------------------------------------------------------------------

test('CONFIRMED the default refuses on all six verbs, for nine kinds of value, at both doors, for a person and an agent: 288 calls, no table changed', () => {
  const { w, rest, mcp, calls } = sixVerbs();
  let n = 0;
  for (const v of ['3400', 3400, { number: '3400' }, ['3400'], true, false, null, '', 0]) {
    for (const [name, input, path] of calls(v)) {
      for (const door of [rest, mcp]) {
        for (const actor of ['studio', 'agent']) {
          const before = tables(w.store.db);
          const r = door(name, input, actor);
          assert.deepEqual(told(r), [false, 'unknown_field', path], `${name} ${actor} ${JSON.stringify(v)}: ${JSON.stringify(r).slice(0, 200)}`);
          assert.equal(r.setting, 'mcp.unknown_nested_fields');
          assert.equal(r.didYouMean, null, 'no other field is offered as if the account could be chosen there');
          assert.deepEqual(changed(before, tables(w.store.db)), [], `${name}: a table changed`);
          n += 1;
        }
      }
    }
  }
  assert.equal(n, 288);
});

test('CONFIRMED the key of a refused call stays free, and call_tool is no way around', () => {
  const { w, rest, mcp } = sixVerbs();
  for (const [door, actor] of [[rest, 'studio'], [rest, 'agent'], [mcp, 'studio'], [mcp, 'agent']]) {
    const k = key();
    assert.deepEqual(told(door('create_document', { type: 'invoice', contactId: w.customer, lines: [line({ [FIELD]: '3400' })], idempotencyKey: k }, actor)), [false, 'unknown_field', `lines[0].${FIELD}`]);
    assert.equal(door('create_document', { type: 'invoice', contactId: w.customer, lines: [line()], idempotencyKey: k }, actor).ok, true, 'the corrected call writes under the same key');
  }
  for (const actor of ['studio', 'agent']) {
    const before = tables(w.store.db);
    const r = mcp('call_tool', { name: 'create_document', args: { workspaceId: w.workspaceId, type: 'invoice', contactId: w.customer, idempotencyKey: key(), lines: [line({ [FIELD]: '3400' })] } }, actor);
    assert.deepEqual(told(r), [false, 'unknown_field', `lines[0].${FIELD}`]);
    assert.deepEqual(changed(before, tables(w.store.db)), []);
  }
});

test('CONFIRMED a field of the wrong type beside it opens no way: the call is refused either way and nothing is written', () => {
  const { w, rest } = sixVerbs();
  const top = { notes: 5, dueDays: '30', currency: 5, title: 5, supplyDate: 20260517, contactId: 5, intro: 7, outro: 7 };
  const inLine = { quantityMilli: '1000', unitPriceMinor: '300000', taxCode: 81, optional: 'yes', supplyDate: 5, itemId: 5, discount: 5, id: 5, position: 'x', unitNum: 'a', filledAccountId: 5, description: 5 };
  const before = tables(w.store.db);
  for (const [f, v] of Object.entries(top)) {
    const r = rest('create_document', { type: 'invoice', contactId: w.customer, lines: [line({ [FIELD]: '3400' })], [f]: v });
    assert.equal(r.ok, false, `${f}: ${JSON.stringify(r).slice(0, 200)}`);
  }
  for (const [f, v] of Object.entries(inLine)) {
    const r = rest('create_document', { type: 'invoice', contactId: w.customer, lines: [line({ [FIELD]: '3400', [f]: v })] });
    assert.deepEqual(told(r), [false, 'unknown_field', `lines[0].${FIELD}`], f);
  }
  assert.deepEqual(changed(before, tables(w.store.db)), []);
});

test('CONFIRMED no read answers the field, and what a read answers is taken back whole: draft, copy of an issued invoice, quote, draft from an order, draft of a Serie', () => {
  const w = velowerk();
  const { rest } = doors(w);
  const seen = [];
  const read = (name, input) => {
    const r = rest(name, input);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r).slice(0, 200)}`);
    seen.push(...places(r).map((p) => `${name}${p}`));
    return r;
  };
  const back = (documentId) => {
    const r = rest('update_document', { documentId, patch: { lines: read('get_document', { documentId }).lines } });
    assert.equal(r.ok, true, `${documentId}: ${JSON.stringify(r).slice(0, 300)}`);
  };
  // A draft with an item line and a free line.
  const draft = w.draft([['3400', 300_000], [null, 100_000]]);
  back(draft);
  read('issue_preview', { documentId: draft });
  read('document_sheet', { documentId: draft });
  read('document_history', { documentId: draft });
  // An issued invoice: its copy, and its lines sent on by the caller as a new draft.
  const issued = w.invoice([['3400', 300_000], [null, 100_000]]);
  const issuedRead = read('get_document', { documentId: issued });
  assert.equal(rest('create_document', { type: 'invoice', contactId: w.customer, lines: issuedRead.lines }).ok, true, 'the lines of an issued invoice make a new draft');
  const copy = rest('duplicate_document', { documentId: issued });
  assert.equal(copy.ok, true);
  seen.push(...places(copy));
  back(copy.document.id);
  // A credit note draft: its lines are derived, as before.
  const credit = rest('create_credit_note', { fromInvoiceId: issued, mode: 'full', reason: 'Muster' });
  assert.equal(credit.ok, true);
  seen.push(...places(credit));
  // A quote, read by both reads.
  const quote = rest('quotes_create', { contactId: w.customer, lines: [line(), line({ itemId: w.item('3400') })] }).document.id;
  assert.equal(rest('quotes_update', { quoteId: quote, patch: { lines: read('quotes_get', { quoteId: quote }).lines } }).ok, true);
  assert.equal(rest('quotes_update', { quoteId: quote, patch: { lines: read('get_document', { documentId: quote }).lines } }).ok, true);
  // An order, its invoice draft.
  const order = rest('sales_order_create', { contactId: w.customer, lines: [line(), line({ itemId: w.item('3400') })] }).salesOrder.id;
  read('sales_order_get', { salesOrderId: order, includeMargin: true });
  assert.equal(rest('sales_order_confirm', { salesOrderId: order }).ok, true);
  const invoiced = rest('sales_order_invoice', { salesOrderId: order });
  assert.equal(invoiced.ok, true, JSON.stringify(invoiced).slice(0, 300));
  seen.push(...places(invoiced));
  // A Serie and the draft it makes.
  const serie = rest('create_recurring_schedule', { contactId: w.customer, name: 'Abo', interval: 'monthly', anchorDate: '2026-06-01', lines: [line(), line({ itemId: w.item('3400') })] });
  assert.equal(serie.ok, true, JSON.stringify(serie).slice(0, 300));
  read('get_recurring_schedule', { scheduleId: serie.schedule.id });
  read('preview_recurring_invoice', { scheduleId: serie.schedule.id });
  assert.equal(rest('run_due_recurring', { asOf: '2026-06-20', confirm: true }).ok, true);
  const all = read('list_documents', { type: 'invoice' });
  const drafts = all.documents.filter((d) => d.status === 'draft' && d.id !== draft && d.id !== copy.document.id);
  assert.equal(drafts.length >= 3, true, 'the caller\'s copy, the order\'s invoice and the Serie\'s draft');
  for (const d of drafts) back(d.id);
  read('quotes_list', {});
  read('sales_order_list', {});
  assert.deepEqual(seen, [], 'the key stands in no answer');
});

test('CONFIRMED billed hours: the read line is taken back whole and books on 3400; with the account named it is refused, on an update and on a create that carries the line id', () => {
  const w = w0World({ tag: 'cr2-h' });
  w.store.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '3400'").run(w.workspaceId);
  w.call('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow', idempotencyKey: 'cr2-h-pp' });
  const b = w.call('billing_generate_invoice', { contactId: w.contactId, timeEntryIds: [approvedEntry(w, 60)], idempotencyKey: 'cr2-h-bill' });
  assert.equal(b.ok, true, JSON.stringify(b));
  const rest = (name, input) => handleRest(name, { workspaceId: w.workspaceId, idempotencyKey: key(), ...input }, w.ctx).body;
  const read = rest('get_document', { documentId: b.invoiceId });
  assert.deepEqual(places(read), []);
  const before = tables(w.store.db);
  for (const account of ['3400', '3200']) {
    assert.deepEqual(told(rest('update_document', { documentId: b.invoiceId, patch: { lines: read.lines.map((l) => ({ ...l, [FIELD]: account })) } })), [false, 'unknown_field', `patch.lines[0].${FIELD}`]);
    // The second defect of the first check: the id of the hours line on a NEW draft.
    assert.deepEqual(told(rest('create_document', { type: 'invoice', contactId: w.contactId, lines: read.lines.map((l) => ({ ...l, [FIELD]: account })) })), [false, 'unknown_field', `lines[0].${FIELD}`]);
  }
  assert.deepEqual(changed(before, tables(w.store.db)), []);
  const u = rest('update_document', { documentId: b.invoiceId, patch: { lines: read.lines } });
  assert.equal(u.ok, true, JSON.stringify(u).slice(0, 300));
  assert.equal(rest('issue_invoice', { invoiceId: b.invoiceId }).ok, true);
  assert.deepEqual(revenueOf(w.store, b.invoiceId), ['3400:16000']);
});

test('CONFIRMED warn and ignore on the verbs that CREATE: the draft, the quote and the order are written, warn names the field, ignore says nothing', () => {
  for (const mode of ['warn', 'ignore']) {
    const { w, rest } = sixVerbs();
    w.do('settings_set', { key: 'mcp.unknown_nested_fields', value: mode });
    for (const [name, input] of [
      ['create_document', { type: 'invoice', contactId: w.customer, supplyDate: '2026-05-17', lines: [line({ [FIELD]: '3400' })] }],
      ['quotes_create', { contactId: w.customer, lines: [line({ [FIELD]: '3400' })] }],
      ['sales_order_create', { contactId: w.customer, lines: [line({ [FIELD]: '3400' })] }],
    ]) {
      const r = rest(name, input);
      assert.equal(r.ok, true, `${mode} ${name}: ${JSON.stringify(r).slice(0, 200)}`);
      assert.equal(JSON.stringify(r.warnings ?? []).includes(`lines[0].${FIELD}`), mode === 'warn', `${mode} ${name}`);
      if (name !== 'create_document') continue;
      assert.equal(rest('issue_invoice', { invoiceId: r.document.id }).ok, true);
      assert.deepEqual(revenueOf(w.store, r.document.id), ['3200:300000'], 'the free line books on the default, as before');
    }
  }
});

test('CONFIRMED an agent seat cannot buy its own silence at the default dial: its settings_set is a Vorschlag, and the next call is still refused', () => {
  const { w, mcp } = sixVerbs();
  for (const setting of ['mcp.unknown_nested_fields', 'mcp.unknown_fields_agent']) {
    const s = mcp('settings_set', { key: setting, value: 'ignore' });
    assert.deepEqual([s.drafted, s.status], [true, 'pending'], JSON.stringify(s).slice(0, 200));
  }
  assert.deepEqual(told(mcp('create_document', { type: 'invoice', contactId: w.customer, lines: [line({ [FIELD]: '3400' })] })), [false, 'unknown_field', `lines[0].${FIELD}`]);
});

test('CONFIRMED document_edit and a Serie refuse the field (they did on the parent too), and the same calls without the field book as before', () => {
  const { w, rest, draft } = sixVerbs();
  const lineId = w.store.db.prepare('SELECT id FROM document_line WHERE document_id = ?').get(draft).id;
  assert.deepEqual(told(rest('document_edit', { documentId: draft, ops: [{ op: 'line_add', line: line({ [FIELD]: '3400' }) }] })), [false, 'unknown_field', `ops[0].line.${FIELD}`]);
  assert.deepEqual(told(rest('document_edit', { documentId: draft, ops: [{ op: 'line_set', lineId, fields: { [FIELD]: '3400' } }] })), [false, 'unknown_field', `ops[0].fields.${FIELD}`]);
  assert.deepEqual(told(rest('create_recurring_schedule', { contactId: w.customer, name: 'Abo', interval: 'monthly', anchorDate: '2026-07-01', lines: [line({ [FIELD]: '3400' })] })), [false, 'unknown_field', `lines[0].${FIELD}`]);
  // The figures below are the ones the parent-equivalent build answered for the same calls (report, «Confirmed»).
  const id = rest('create_document', { type: 'invoice', contactId: w.customer, supplyDate: '2026-05-17', lines: [line(), line({ itemId: w.item('3400') }), line({ itemId: w.item('3200'), unitPriceMinor: 50_000 })] }).document.id;
  assert.equal(rest('issue_invoice', { invoiceId: id }).ok, true);
  assert.deepEqual(revenueOf(w.store, id), ['3200:300000', '3400:300000', '3200:50000']);
});

// --- defects -----------------------------------------------------------------------------------------------

/**
 * US-A11.39, «Setting»: «`mcp.unknown_nested_fields` (N01) carries it [...]: `refuse` (default), `warn` (the draft is
 * written, the field is named in `warnings`), `ignore` (as before)», for a line sent on `create_document`,
 * `update_document`, `quotes_create` or `quotes_update`. CHANGELOG: «The setting `mcp.unknown_nested_fields` can turn
 * the refusal into a warning.» The two update verbs judge their lines a second time inside the verb
 * (`lineFieldRefusal` with `LINE_READ_FIELDS`, `src/api/registry.ts:2867`, `src/api/quote-actions.ts:137`), and that
 * check reads no setting. Before the commit both took the field under every mode.
 */
// The author: the second check's DEFECT 1 and 1b asserted that an update under warn or ignore is written. After that
// check they were pinned the other way (the words were corrected, the refusal kept). The third check failed, the
// repair went to paper, and the driver ruled that all six verbs follow the setting: the two tests assert again what
// the second check wrote them for.
for (const mode of ['warn', 'ignore']) {
  test(`TABLE (DEFECT 1${mode === 'ignore' ? 'b' : ''} of the second check, cured): under ${mode}, update_document and quotes_update are written`, () => {
    const { w, rest, draft, quote } = sixVerbs();
    w.do('settings_set', { key: 'mcp.unknown_nested_fields', value: mode });
    for (const [name, input] of [
      ['update_document', { documentId: draft, patch: { lines: [line({ [FIELD]: '3400' })] } }],
      ['quotes_update', { quoteId: quote, patch: { lines: [line({ [FIELD]: '3400' })] } }],
    ]) {
      const r = rest(name, input);
      assert.equal(r.ok, true, `${name} under ${mode}: ${JSON.stringify(r).slice(0, 300)}`);
      assert.equal(JSON.stringify(r.warnings ?? []).includes(`patch.lines[0].${FIELD}`), mode === 'warn');
    }
  });
}
