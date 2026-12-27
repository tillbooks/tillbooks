// @ts-nocheck
/**
 * Critic of the join 86a49d2b90 (payments and develop, with the customer guard of D343): what neither side could test alone.
 * Invented data only.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { handleRest } from '../../dist/api/rest.js';
import { world } from './customer-standing-support.mjs';

/** Archived and blocked at once, under the setting of develop that asks for a reason. */
function both() {
  const w = world();
  w.set('sales_orders.archived_contact', 'ask');
  const contactId = w.customer();
  w.block(contactId, 'all', 'Betreibung läuft');
  w.must('archive_contact', { contactId, idempotencyKey: w.key('arch') });
  return { w, contactId };
}
/** The refusal names every reason that holds (C00 §2d): one reason never passes a question nobody was shown. */
const namesBoth = (r, what) => {
  assert.equal(r.ok, false, `${what}: ${JSON.stringify(r).slice(0, 300)}`);
  assert.match(JSON.stringify(r), /contact_archived/, `${what} names the archived contact`);
  assert.match(JSON.stringify(r), /customer_blocked/, `${what} names the block: ${JSON.stringify(r)}`);
};

test('an archived and blocked customer: the refusal of a document names both', () => {
  const { w, contactId } = both();
  namesBoth(w.run('create_document', w.doc('invoice', contactId)), 'create_document');
});

test('an archived and blocked customer: the refusal of an order names both, or the reason for one passes the other unseen', () => {
  const { w, contactId } = both();
  const make = (more = {}) => w.run('sales_order_create', { contactId, lines: [w.line()], idempotencyKey: 'o', ...more });
  namesBoth(make(), 'sales_order_create');
});

test('an archived and blocked customer: moving a draft order to them names both', () => {
  const { w, contactId } = both();
  const o = w.must('sales_order_create', { contactId: w.customer('Pension Seeblick'), lines: [w.line()], idempotencyKey: 'o' }).salesOrder.id;
  namesBoth(w.run('sales_order_update', { salesOrderId: o, contactId, idempotencyKey: 'u' }), 'sales_order_update');
});

test('an archived and blocked customer: an order from a quote, a copy and a call-off name both', () => {
  const w = world();
  w.set('sales_orders.archived_contact', 'ask');
  w.set('sales_orders.call_off', 'on');
  const contactId = w.customer();
  const itemId = w.must('create_item', { name: 'Gartentisch', defaultUnitPriceMinor: 4000, defaultTaxCode: 'UST81', idempotencyKey: 'item' }).item.id;
  const a = w.must('sales_agreement_save', { contactId, lines: [{ itemId, quantityMilli: 9000, unitPriceMinor: 4000 }], idempotencyKey: 'ag' });
  const o = w.must('sales_order_create', { contactId, lines: [w.line()], idempotencyKey: 'o' }).salesOrder.id;
  w.block(contactId, 'all', 'Betreibung läuft');
  w.must('archive_contact', { contactId, idempotencyKey: 'arch' });
  const said = [
    ['sales_order_duplicate', { salesOrderId: o, idempotencyKey: 'd' }],
    ['sales_agreement_call_off', { agreementId: a.agreement.id, lines: [{ agreementLineId: a.lines[0].id, quantityMilli: 1000 }], idempotencyKey: 'c' }],
  ].map(([verb, input]) => [verb, JSON.stringify(w.run(verb, input))]);
  assert.deepEqual(said.filter(([, r]) => !(r.includes('contact_archived') && r.includes('customer_blocked'))), []);
});

// --- erasure -------------------------------------------------------------------------------------

const S = 'Lebt seither allein mit Kindern';
const recorded = (w, verb, args) => {
  const id = w.key('call');
  const at = '2026-07-16T08:00:00.000Z';
  w.store.db
    .prepare("INSERT INTO agent_call (id, workspace_id, turn_id, seq, verb, kind, args_json, mode, decision_reason, ok, duration_ms, at) VALUES (?, ?, 'turn', 0, ?, 'write', ?, 'x', 'x', 0, 1, ?)")
    .run(id, w.workspaceId, verb, JSON.stringify(args), at);
  return () => w.store.db.prepare('SELECT args_json AS j FROM agent_call WHERE id = ?').get(id).j;
};

test('erasure: a reason typed in a call-off that was refused goes, as the one of a refused order does', () => {
  const w = world();
  w.set('sales_orders.call_off', 'on');
  const contactId = w.customer('Zita Baumgartner');
  const a = w.must('sales_agreement_save', { contactId, lines: [{ description: 'Tisch', quantityMilli: 9000, unitPriceMinor: 4000, taxCode: 'UST81' }], idempotencyKey: 'ag' });
  const order = w.must('sales_order_create', { contactId, lines: [w.line()], idempotencyKey: 'o' }).salesOrder.id;
  const ofOrder = recorded(w, 'sales_order_confirm', { salesOrderId: order, overrideCustomer: true, overrideReason: 'Zieht im Herbst zur Tante' });
  const ofCallOff = recorded(w, 'sales_agreement_call_off', { agreementId: a.agreement.id, lines: [], overrideReason: S });
  w.store.db.prepare("UPDATE sales_order SET status = 'cancelled' WHERE contact_id = ?").run(contactId);
  const answer = w.run('contacts_anonymise', { contactId, idempotencyKey: 'e' });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.doesNotMatch(ofOrder(), /Tante/, 'the control: an order is known');
  assert.doesNotMatch(ofCallOff(), /seither/, `the call-off keeps it, and the answer says nothing: ${JSON.stringify(answer.typedWordsLeft ?? null)}`);
});

test('erasure, the whole way: an agent proposes a call-off with a reason, the person turns it down, the customer is erased', () => {
  const w = world();
  w.set('sales_orders.call_off', 'on');
  const contactId = w.customer('Zita Baumgartner');
  const a = w.must('sales_agreement_save', { contactId, lines: [{ description: 'Tisch', quantityMilli: 1000, unitPriceMinor: 4000, taxCode: 'UST81' }], idempotencyKey: 'ag' });
  w.block(contactId, 'all', 'Zahlt nicht');
  const body = { workspaceId: w.workspaceId, agreementId: a.agreement.id, lines: [{ agreementLineId: a.lines[0].id, quantityMilli: 2000 }], allowMoreThanAgreed: true, overrideCustomer: true, overrideReason: S, idempotencyKey: 'agent-1' };
  const drafted = handleRest('sales_agreement_call_off', body, { ...w.ctx, origin: undefined, actor: 'agent' }).body;
  assert.equal(drafted.drafted, true, JSON.stringify(drafted).slice(0, 400));
  w.must('reject_drafted_action', { actionId: drafted.actionId, reason: 'Nein', idempotencyKey: 'rej' });
  const answer = w.must('contacts_anonymise', { contactId, idempotencyKey: 'e' });
  const payload = w.store.db.prepare('SELECT payload_json AS j FROM agent_action WHERE id = ?').get(drafted.actionId).j;
  assert.doesNotMatch(payload, /seither/, `kept in the turned down proposal; the answer says ${JSON.stringify(answer.typedWordsLeft ?? null)}`);
});

// --- the preview and the issue --------------------------------------------------------------------

const rng = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const dump = (w) =>
  w.store.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map(({ name }) => `${name} ${JSON.stringify(w.store.db.prepare(`SELECT * FROM "${name}"`).all())}`);

test('issue_preview answers what issue_invoice then does, whatever is asked about the customer and the invoice, and leaves nothing', (t) => {
  const seen = {};
  for (let seed = 1; seed <= 60; seed += 1) {
    const r = rng(seed);
    const pick = (a) => a[Math.floor(r() * a.length)];
    const w = world();
    const contactId = w.customer();
    const mode = () => pick(['off', 'warn', 'reason']);
    w.set('contacts.limit_notice', mode());
    w.set('contacts.late_notice', mode());
    w.set('invoices.date_check', pick(['off', 'warn']));
    w.set('invoices.duplicate_check', pick(['off', 'warn']));
    w.set('contacts.override_standing', pick(['with_reason', 'with_reason', 'never']));
    if (r() < 0.4) w.late(contactId);
    const more = { reference: 'PO 7', ...(r() < 0.4 ? { supplyDate: '2020-01-01' } : {}) };
    if (r() < 0.5) w.must('issue_invoice', { invoiceId: w.must('create_document', w.doc('invoice', contactId, { reference: 'PO 7', overrideReason: 'Prüfung' })).document.id, overrideReason: 'Prüfung', idempotencyKey: w.key('i') });
    const { document } = w.must('create_document', w.doc('invoice', contactId, { ...more, overrideReason: 'Prüfung' }));
    if (r() < 0.6) w.must('contacts_set_credit_limit', { contactId, limitMinor: pick([0, 50000, 200000, 900000]), reason: 'Prüfung', idempotencyKey: w.key('l') });
    if (r() < 0.5) w.block(contactId, pick(['invoices', 'all']));
    // After the earlier invoices are out.
    w.set('invoices.cost_centre_required', pick(['off', 'warn', 'reason', 'refuse']));
    const word = pick([{}, { overrideReason: 'Bar bei Abholung' }, { overrideReason: 'Bar bei Abholung', overrideCustomer: true }, { overrideCustomer: true }]);
    const before = dump(w);
    const p = w.must('issue_preview', { documentId: document.id, ...word });
    assert.deepEqual(dump(w), before, `seed ${seed}: the preview left something`);
    const i = w.run('issue_invoice', { invoiceId: document.id, ...word, idempotencyKey: 'go' });
    const what = `seed ${seed} ${JSON.stringify(word)} ${JSON.stringify(p.refusals)} ${JSON.stringify(i).slice(0, 300)}`;
    assert.equal(p.issuable, i.ok, what);
    const key = i.ok ? 'issued' : i.error;
    seen[key] = (seen[key] ?? 0) + 1;
    if (!i.ok) {
      const { ok: _ok, ...refusal } = i;
      assert.deepEqual(p.refusals[0], refusal, what);
      continue;
    }
    assert.equal(p.number, i.document.number, what);
    assert.deepEqual(p.warnings, i.warnings ?? [], what);
    const lines = w.store.db.prepare('SELECT a.number AS n, l.debit_minor AS d, l.credit_minor AS c FROM journal_line l JOIN account a ON a.id = l.account_id JOIN document x ON x.posted_entry_id = l.entry_id WHERE x.id = ? ORDER BY l.rowid').all(document.id);
    assert.deepEqual(p.entry.lines.map((l) => [l.accountNumber, l.debit ?? 0, l.credit ?? 0]), lines.map((l) => [l.n, l.d, l.c]), what);
  }
  t.diagnostic(JSON.stringify(seen));
  assert.ok(seen.issued > 5 && seen.customer_blocked > 3, JSON.stringify(seen));
});

test('a retry with the same key answers the first call-off and the first order, also after a block; the figure counts an order once', () => {
  const w = world();
  w.set('sales_orders.call_off', 'on');
  const contactId = w.customer();
  const a = w.must('sales_agreement_save', { contactId, lines: [{ description: 'Tisch', quantityMilli: 9000, unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: 'ag' });
  const exposure = () => w.must('contacts_exposure', { contactId }).totalMinor;
  assert.equal(exposure(), 0, 'an agreement is no debt');
  const call = ['sales_agreement_call_off', { agreementId: a.agreement.id, lines: [{ agreementLineId: a.lines[0].id, quantityMilli: 2000 }], idempotencyKey: 'c' }];
  const create = ['sales_order_create', { contactId, lines: [w.line(50000)], idempotencyKey: 'o' }];
  const first = [w.must(...call), w.must(...create)];
  w.block(contactId, 'all');
  assert.deepEqual([w.must(...call), w.must(...create)], first);
  assert.equal(w.rows.orders(), 2);
  const id = first[0].salesOrder.id;
  const no = w.run('sales_order_confirm', { salesOrderId: id, idempotencyKey: 'k' });
  assert.equal(no.error, 'customer_blocked');
  w.must('sales_order_confirm', { salesOrderId: id, overrideCustomer: true, overrideReason: 'Bar bei Abholung', idempotencyKey: 'k' });
  assert.equal(exposure(), 21620);
  const grow = ['sales_order_update', { salesOrderId: id, lines: [{ soLineId: first[0].lines[0].id, quantityMilli: 9500 }], idempotencyKey: 'g' }];
  w.set('sales_orders.edit_after_confirm', 'remainder');
  const orders = dump(w).filter((l) => /^(sales_order|so_line|customer_override|audit_log|contact_activity) /.test(l));
  for (const word of [{}, { allowMoreThanAgreed: true, overrideReason: 'Nachbestellung' }, { overrideCustomer: true, overrideReason: 'Bar' }]) {
    const r = w.run(grow[0], { ...grow[1], ...word });
    assert.equal(r.ok, false, JSON.stringify([word, r]).slice(0, 400));
    assert.deepEqual(dump(w).filter((l) => /^(sales_order|so_line|customer_override|audit_log|contact_activity) /.test(l)), orders, JSON.stringify(word));
  }
  w.must(grow[0], { ...grow[1], allowMoreThanAgreed: true, overrideCustomer: true, overrideReason: 'Bar und nachbestellt' });
  assert.equal(exposure(), 102695);
});

test('document_edit: the price reason and the customer reason land in their own places', () => {
  const w = world();
  w.set('documents.price_change_reason', 'reason');
  const from = w.customer('Pension Seeblick'), to = w.customer();
  const { document } = w.must('create_document', w.doc('invoice', from));
  w.block(to, 'all');
  const lineId = w.must('get_document', { documentId: document.id }).lines[0].id;
  const ops = [{ op: 'set', fields: { contactId: to } }, { op: 'line_set', lineId, fields: { unitPriceMinor: 90000 } }];
  const run = (more) => w.run('document_edit', { documentId: document.id, ops, idempotencyKey: w.key('e'), ...more });
  const no = run({ priceReason: 'Rabatt am Telefon zugesagt' });
  assert.equal(no.error, 'customer_blocked', JSON.stringify(no));
  const yes = run({ priceReason: 'Rabatt am Telefon zugesagt', overrideReason: 'Bar bei Abholung' });
  assert.equal(yes.ok, true, JSON.stringify(yes));
  assert.deepEqual(w.rows.overrides().map((o) => o.reason), ['Bar bei Abholung']);
  const changes = w.store.db.prepare('SELECT changes_json AS c FROM document_revision WHERE document_id = ? ORDER BY seq DESC LIMIT 1').get(document.id).c;
  assert.match(changes, /Rabatt am Telefon/);
  assert.doesNotMatch(changes, /Bar bei Abholung/);
});
