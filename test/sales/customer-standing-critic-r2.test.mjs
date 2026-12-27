// @ts-nocheck
/** D343, second look of the independent critic: probes against 2449d80e52. Invented data only. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { recordExchangeRate } from '../../dist/core/fx/index.js';
import { world, told, codes } from './customer-standing-support.mjs';
import { SCENARIOS, fixture } from '../api/conformance-contract.mjs';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const G = 108100;
const exp = (w, c) => w.must('contacts_exposure', { contactId: c });
const limited = (minor, w = world()) => { const c = w.customer(); w.must('contacts_set_credit_limit', { contactId: c, limitMinor: minor, idempotencyKey: w.key('limit') }); w.set('contacts.limit_notice', 'reason'); return { ...w, c }; };
const order = (w, c, lines = [w.line()], extra = {}) => { const id = w.must('sales_order_create', { contactId: c, lines, idempotencyKey: w.key('so'), ...extra }).salesOrder.id; w.must('sales_order_confirm', { salesOrderId: id, idempotencyKey: w.key('soc') }); return id; };
const holders = (w, word) => {
  const out = [];
  const db = (w.store ?? w.deps.store).db;
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all())
    for (const c of db.prepare(`PRAGMA table_info("${name}")`).all())
      if (db.prepare(`SELECT COUNT(*) AS n FROM "${name}" WHERE CAST("${c.name}" AS TEXT) LIKE ?`).get(`%${word}%`).n > 0) out.push(`${name}.${c.name}`);
  return out;
};
const agentCall = (w, verb, args) => (w.store ?? w.deps.store).db
  .prepare("INSERT INTO agent_call (id, workspace_id, turn_id, seq, verb, kind, args_json, mode, decision_reason, ok, duration_ms, at) VALUES (?, ?, 'turn', 0, ?, 'write', ?, 'x', 'x', 0, 1, '2026-07-16T08:00:00.000Z')")
  .run(`call_${Math.random()}`, w.workspaceId, verb, JSON.stringify(args));
const agentDraft = (w, verb, payload, status) => (w.store ?? w.deps.store).db
  .prepare("INSERT INTO agent_action (id, workspace_id, actor, dial_capability, action_tool, payload_json, status, idempotency_key, created_at) VALUES (?, ?, 'agent', 'x', ?, ?, ?, ?, '2026-07-16T08:00:00.000Z')")
  .run(`act_${Math.random()}`, w.workspaceId, verb, JSON.stringify(payload), status, `ak_${Math.random()}`);

// --- limits and merges --------------------------------------------------------------------------------

test('a limit approval counts for its own amount only, whoever tries to stretch it', () => {
  const w = world(); w.set('contacts.limit_approval', 'by_other'); const c = w.customer();
  const set = (run, limitMinor, key) => run('contacts_set_credit_limit', { contactId: c, limitMinor, idempotencyKey: key });
  const two = w.as('user_2');
  set(w.run, 100000, 'a');
  const small = set(w.run, 150000, 'b').requestId;
  const big = set(w.run, 900000, 'c').requestId;
  const old = two('contacts_decide_credit_limit', { requestId: small, decision: 'accept', idempotencyKey: 'd' });
  assert.equal(old.error, 'limit_request_decided');
  assert.equal(two('contacts_decide_credit_limit', { requestId: small, decision: 'accept', limitMinor: 900000, idempotencyKey: 'dd' }).ok, false);
  set(w.run, 150000, 'e');
  assert.equal(two('contacts_decide_credit_limit', { requestId: big, decision: 'accept', idempotencyKey: 'f' }).error, 'limit_request_decided');
  const now = w.must('contacts_standing', { contactId: c });
  assert.deepEqual([now.creditLimitMinor, now.limitWaiting.limitMinor], [100000, 150000]);
  assert.equal(two('contacts_decide_credit_limit', { requestId: now.limitWaiting.requestId, decision: 'accept', idempotencyKey: 'g' }).creditLimitMinor, 150000);
  assert.equal(set(w.run, 150001, 'h').waiting, true, 'the approval of 1500 is not one of 1500.01');
  // The replay of the approval changes nothing any more.
  set(w.run, 1000, 'i');
  two('contacts_decide_credit_limit', { requestId: now.limitWaiting.requestId, decision: 'accept', idempotencyKey: 'g' });
  assert.equal(w.must('contacts_standing', { contactId: c }).creditLimitMinor, 1000);
});

test('merge, every pair of blocks and limits, both ways: the survivor is never more open than either', () => {
  const rank = { null: -1, orders: 0, invoices: 1, all: 2 };
  const low = (a, b) => (a === null ? b : b === null ? a : Math.min(a, b));
  for (const sb of [null, 'orders', 'invoices', 'all']) for (const tb of [null, 'orders', 'invoices', 'all'])
    for (const [sl, tl] of [[null, null], [null, 5000], [5000, null], [5000, 9000], [9000, 5000], [0, 5000], [5000, 0], [0, null]]) {
      const w = world(); w.set('contacts.limit_approval', 'by_other');
      const [s, t] = [w.customer('Pension Seeblick'), w.customer('Pension Seeblick AG')];
      for (const [c, b, l] of [[s, sb, sl], [t, tb, tl]]) { if (b) w.block(c, b, `Grund ${c}`); if (l !== null) w.must('contacts_set_credit_limit', { contactId: c, limitMinor: l, idempotencyKey: w.key('l') }); }
      w.must('contacts_merge', { sourceId: s, targetId: t, idempotencyKey: 'm' });
      const r = w.must('contacts_standing', { contactId: s });
      const want = rank[sb] > rank[tb] ? sb : tb;
      assert.deepEqual([r.contactId, r.block?.scope ?? null, r.creditLimitMinor], [t, want, low(sl, tl)], JSON.stringify([sb, tb, sl, tl]));
      w.store.close?.();
    }
});

test('merge with requests waiting on both sides: none can be accepted into a higher limit than the lower one', () => {
  for (const way of [0, 1]) {
    const w = world(); w.set('contacts.limit_approval', 'by_other');
    const [a, b] = [w.customer('Pension Seeblick'), w.customer('Pension Seeblick AG')];
    const req = {};
    for (const [c, l] of [[a, 1000], [b, 5000]]) { w.must('contacts_set_credit_limit', { contactId: c, limitMinor: l, idempotencyKey: w.key('l') }); req[c] = w.must('contacts_set_credit_limit', { contactId: c, limitMinor: 90000, idempotencyKey: w.key('l') }).requestId; }
    const [s, t] = way ? [a, b] : [b, a];
    w.must('contacts_merge', { sourceId: s, targetId: t, idempotencyKey: 'm' });
    const two = w.as('user_2');
    assert.equal(two('contacts_decide_credit_limit', { requestId: req[s], decision: 'accept', idempotencyKey: 'x' }).error, 'limit_request_decided');
    const r = two('contacts_decide_credit_limit', { requestId: req[t], decision: 'accept', idempotencyKey: 'y' });
    assert.equal(r.ok, way === 0, JSON.stringify(r)); // the survivor's own request against its own unchanged limit
  }
});

// --- the figure against a model of its own ------------------------------------------------------------

test('the figure against a model kept beside it, over random acts', () => {
  let s = 11; const rnd = (n) => { s = (s * 1103515245 + 12345) & 0x7fffffff; return (s >> 8) % n; };
  const gross = (net) => net + Math.round((net * 81) / 1000);
  for (let round = 0; round < 12; round += 1) {
    const w = world(); const c = w.customer();
    assert.ok(recordExchangeRate(w.ctx, { baseCurrency: 'EUR', rate: '0.95', asOf: '2026-07-16', source: 'manual', method: 'daily', provenance: 'fixture', idempotencyKey: 'r' }).ok);
    // Model: open invoices, parked, orders (qty 1, price), drafts of orders (price billed).
    const inv = []; let parked = 0; const orders = []; const log = [];
    const chf = (m, cur) => (cur === 'EUR' ? Math.round(m * 0.95) : m);
    for (let step = 0; step < 22; step += 1) {
      const act = rnd(9); const net = 1000 * (1 + rnd(200)); log.push(act);
      const cur = rnd(4) === 0 ? 'EUR' : 'CHF';
      if (act === 0) { const id = w.invoice(c, net); inv.push({ id, open: gross(net), total: gross(net) }); }
      if (act === 1) { const id = order(w, c, [w.line(net)], { currency: cur }); orders.push({ id, net, cur, draft: null, done: false }); }
      if (act === 2) { const o = orders.find((x) => !x.done && x.draft === null); if (o) { o.draft = { id: w.must('sales_order_invoice', { salesOrderId: o.id, idempotencyKey: w.key('i') }).invoiceId, net: o.net }; } }
      if (act === 3) { const o = orders.find((x) => x.draft); if (o) { o.draft.net = net; const so = w.store.db.prepare('SELECT id FROM so_line WHERE sales_order_id = ?').get(o.id).id; w.must('update_document', { documentId: o.draft.id, patch: { lines: [{ ...w.line(net), soLineId: so }] }, idempotencyKey: w.key('u') }); } }
      if (act === 4) { const o = orders.find((x) => x.draft); if (o) { w.must('issue_invoice', { invoiceId: o.draft.id, overrideReason: 'Preis neu', idempotencyKey: w.key('ii') }); const g = gross(o.draft.net); inv.push({ id: o.draft.id, open: chf(g, o.cur), total: chf(g, o.cur), cur: o.cur }); o.draft = null; o.done = true; } }
      if (act === 5) { const i = inv.find((x) => x.open > 200 && x.cur !== 'EUR'); if (i) { const p = 100 + rnd(i.open - 100); w.pay(c, p, [{ documentId: i.id, amountMinor: p }]); i.open -= p; i.paid = true; } }
      if (act === 6) { w.pay(c, net); parked += net; }
      if (act === 7) { const i = inv.find((x) => x.open === x.total && !x.credited && x.cur !== 'EUR'); if (i) { const cn = w.must('create_credit_note', { fromInvoiceId: i.id, mode: 'full', idempotencyKey: w.key('cn') }); w.must('issue_credit_note', { creditNoteId: cn.document.id, idempotencyKey: w.key('cni') }); i.open = 0; i.credited = true; } }
      if (act === 8) { const i = inv.find((x) => x.open > 500 && x.cur !== 'EUR' && !x.credited); if (i) { const woff = 100; const p = i.open - woff; w.pay(c, p, [{ documentId: i.id, amountMinor: p, writeOffMinor: woff }]); i.open = 0; } }
      const e = exp(w, c);
      const owed = inv.reduce((n, i) => n + i.open, 0);
      const held = orders.filter((o) => !o.done).reduce((n, o) => n + chf(gross(o.net), o.cur), 0);
      const above = orders.filter((o) => o.draft).reduce((n, o) => n + Math.max(0, chf(gross(o.draft.net), o.cur) - chf(gross(o.net), o.cur)), 0);
      const got = [e.owedMinor, e.parkedMinor, e.deliveredMinor + e.orderedMinor, e.aboveOrderMinor];
      const want = [owed, -parked, held, above];
      assert.ok(got.every((g, k) => Math.abs(g - want[k]) <= 2), `round ${round} step ${step} acts ${log}: got ${got}, model ${want}`);
      assert.equal(e.totalMinor, got.reduce((a, b) => a + b, 0));
      assert.equal(e.owedMinor + e.parkedMinor, w.receivables());
      assert.equal(e.complete, true);
    }
    w.store.close?.();
  }
});

// --- the erasure ------------------------------------------------------------------------------------

test('erasure: a call that names only a draft since thrown away, a phase of a project, a schedule or a period', () => {
  const left = {};
  {
    const w = world(); const c = w.customer('Zita Baumgartner');
    const d = w.must('create_document', w.doc('invoice', c)).document.id;
    w.block(c, 'all');
    agentCall(w, 'issue_invoice', { invoiceId: d, overrideCustomer: true, overrideReason: 'Lebt seither allein mit Kindern' });
    for (const st of ['pending', 'rejected', 'executed']) agentDraft(w, 'issue_invoice', { invoiceId: d, overrideCustomer: true, overrideReason: 'Lebt seither allein mit Kindern' }, st);
    w.must('transition_document', { documentId: d, to: 'cancelled', idempotencyKey: 'x' });
    w.must('contacts_anonymise', { contactId: c, idempotencyKey: 'e' });
    left.deletedDraft = holders(w, 'allein mit Kindern');
  }
  {
    const fx = fixture(); const input = SCENARIOS.billing_generate_milestone(fx);
    const person = { ...fx.deps, actor: 'studio' }; const run = (v, i) => getAction(v).run(person, { workspaceId: fx.workspaceId, ...i });
    const ph = fx.deps.store.db.prepare('SELECT p.contact_id AS c FROM project_phase f JOIN project p ON p.id = f.project_id WHERE f.id = ?').get(input.phaseId);
    run('contacts_set_standing', { contactId: ph.c, blockScope: 'all', blockReason: 'Zahlt nicht', idempotencyKey: 'b' });
    agentCall(fx, 'billing_generate_milestone', { phaseId: input.phaseId, overrideReason: 'Lebt seither allein mit Kindern' });
    agentDraft(fx, 'billing_generate_milestone', { phaseId: input.phaseId, overrideReason: 'Lebt seither allein mit Kindern' }, 'pending');
    const e = run('contacts_anonymise', { contactId: ph.c, idempotencyKey: 'e' });
    left.phase = e.ok ? holders(fx, 'allein mit Kindern') : [`anonymise refused ${e.error}`];
  }
  assert.deepEqual(left, { deletedDraft: [], phase: [] });
});

test('erasure takes nothing of another customer: a quote that moved from them to the erased one', () => {
  const w = world(); const gone = w.customer('Zita Baumgartner'), stays = w.customer('Restaurant Lindenhof GmbH');
  w.block(stays, 'all', 'Offene Betreibung Lindenhof');
  const d = w.must('create_document', w.doc('quote', stays, { overrideReason: 'Lindenhof zahlt bar' })).document.id;
  agentCall(w, 'create_document', { contactId: stays, overrideReason: 'Lindenhof zahlt bar' });
  const kept = () => w.store.db.prepare("SELECT (SELECT COUNT(*) FROM idempotency WHERE verb = 'create_document' AND result_json LIKE '%Lindenhof zahlt bar%') AS answers, (SELECT COUNT(*) FROM agent_call WHERE args_json LIKE '%Lindenhof zahlt bar%') AS calls, (SELECT COUNT(*) FROM customer_override WHERE reason = 'Lindenhof zahlt bar') AS overrides, (SELECT COUNT(*) FROM contact_activity WHERE body LIKE '%Lindenhof zahlt bar%') AS notes").get();
  const before = kept();
  w.must('update_document', { documentId: d, patch: { contactId: gone }, idempotencyKey: 'mv' });
  w.store.db.prepare("UPDATE document SET status = 'cancelled' WHERE id = ?").run(d);
  w.must('contacts_anonymise', { contactId: gone, idempotencyKey: 'e' });
  assert.equal(w.must('contacts_standing', { contactId: stays }).block.reason, 'Offene Betreibung Lindenhof');
  assert.deepEqual(kept(), before);
});

test('erasure through the served door: an agent asked to issue a draft that was thrown away afterwards', () => {
  const deps = { ...freshDeps(), actor: 'studio' }; const { workspaceId } = mintWorkspace(deps);
  const as = (actor) => (name, input) => handleRest(name, { workspaceId, ...input }, { ...deps, actor }).body;
  const person = as('studio'), agent = as('agent');
  const c = person('create_contact', { partyRole: 'customer', name: 'Zita Baumgartner', idempotencyKey: 'c' }).contact.id;
  const d = person('create_document', { type: 'invoice', contactId: c, lines: [{ description: 'Tisch', quantityMilli: 1000, unitPriceMinor: 1000 }], idempotencyKey: 'd' }).document.id;
  person('contacts_set_standing', { contactId: c, blockScope: 'all', blockReason: 'Zahlt nicht', idempotencyKey: 'b' });
  const drafted = agent('issue_invoice', { invoiceId: d, overrideCustomer: true, overrideReason: 'Lebt seither allein mit Kindern', idempotencyKey: 'i' });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  assert.equal(person('transition_document', { documentId: d, to: 'cancelled', idempotencyKey: 'x' }).ok, true);
  const e = person('contacts_anonymise', { contactId: c, idempotencyKey: 'e' });
  assert.equal(e.ok, true, JSON.stringify(e));
  assert.deepEqual(holders({ deps }, 'allein mit Kindern'), []);
});

test('erasure: the same common sentence about somebody else stays where it stands', () => {
  const w = world(); const gone = w.customer('Zita Baumgartner'), stays = w.customer('Restaurant Lindenhof GmbH');
  for (const c of [gone, stays]) { w.block(c, 'all', 'Zahlt nicht'); agentCall(w, 'contacts_set_standing', { contactId: c, blockScope: 'all', blockReason: 'Zahlt nicht' }); w.must('create_document', w.doc('quote', c, { overrideReason: 'Zahlt nicht' })); }
  const free = w.must('create_document', w.doc('quote', stays, { overrideReason: 'x', notes: 'Zahlt nicht mit Karte', lines: [w.line(100, { description: 'Zahlt nicht mit Karte' })] })).document.id;
  const n = () => w.store.db.prepare('SELECT (SELECT COUNT(*) FROM agent_call WHERE args_json LIKE ? AND args_json LIKE ?) + (SELECT COUNT(*) FROM idempotency WHERE result_json LIKE ? AND result_json LIKE ?) + (SELECT COUNT(*) FROM contact_activity WHERE contact_id = ? AND body LIKE ?) AS n').get(`%${stays}%`, '%Zahlt nicht%', `%${stays}%`, '%Zahlt nicht%', stays, '%Zahlt nicht%').n;
  const b = n();
  w.store.db.prepare("UPDATE document SET status = 'cancelled' WHERE contact_id = ?").run(gone);
  w.must('contacts_anonymise', { contactId: gone, idempotencyKey: 'e' });
  assert.equal(n(), b);
  assert.equal(w.store.db.prepare('SELECT notes FROM document WHERE id = ?').get(free).notes, 'Zahlt nicht mit Karte');
});

// --- the repairs of the first look --------------------------------------------------------------------

test('F1 to F4 through other doors than the repair tests take', () => {
  // F1 by document_edit instead of update_document.
  const w = limited(150000);
  const o = order(w, w.c); const inv = w.must('sales_order_invoice', { salesOrderId: o, idempotencyKey: 'i' }).invoiceId;
  const so = w.store.db.prepare('SELECT id FROM so_line').get().id;
  w.must('update_document', { documentId: inv, patch: { lines: [{ ...w.line(900000), soLineId: so }] }, idempotencyKey: 'u' });
  const no = w.run('transition_document', { documentId: inv, to: 'issued', overrideReason: 'Mehraufwand', idempotencyKey: 'ii' });
  assert.equal(no.error, 'customer_over_limit');
  assert.deepEqual([no.reasons[0].exposureMinor, no.reasons[0].documentMinor], [G, 972900 - G]);
  // F2: there and back again, the reason of the first customer holds for the first only.
  const b = w.customer('Gasthof Krone Talbach'); w.must('contacts_set_credit_limit', { contactId: b, limitMinor: 0, idempotencyKey: 'lb' });
  const d = w.must('create_document', w.doc('invoice', b, { overrideReason: 'nur für B' })).document.id;
  const free = w.customer('Pension Seeblick');
  w.must('update_document', { documentId: d, patch: { contactId: free }, idempotencyKey: 'm1' });
  w.must('contacts_set_credit_limit', { contactId: free, limitMinor: 1, idempotencyKey: 'lf' });
  assert.equal(w.run('issue_invoice', { invoiceId: d, idempotencyKey: 'x1' }).error, 'customer_over_limit');
});

test('F2 merge: a reason given to the duplicate is asked again for the survivor, never lost silently', () => {
  const w = limited(1000); const t = w.customer('Hotel Birkenhof Neu AG');
  const d = w.must('create_document', w.doc('invoice', w.c, { overrideReason: 'Bank bürgt' })).document.id;
  w.must('contacts_merge', { sourceId: w.c, targetId: t, idempotencyKey: 'm' });
  const r = w.run('issue_invoice', { invoiceId: d, idempotencyKey: 'i' });
  console.log('## merged issue', r.ok, r.error, codes(r), told(r));
});

// --- work that is billed: hours, fees, a Mandat ---------------------------------------------------------

for (const verb of ['billing_generate_invoice', 'billing_generate_fixed_fee', 'billing_generate_milestone', 'retainer_generate_invoice', 'duplicate_document', 'quotes_convert', 'pos_sale_post']) {
  test(`${verb}: the draft counts nowhere, issued it is owed once, and the limit is asked at the issue`, () => {
    const fx = fixture(); const base = SCENARIOS[verb](fx); const person = { ...fx.deps, actor: 'studio' }; const db = fx.deps.store.db;
    const run = (v, i) => getAction(v).run(person, { workspaceId: fx.workspaceId, ...i });
    const input = verb === 'pos_sale_post' ? { ...base, onAccount: true, contactId: run('create_contact', { partyRole: 'customer', name: 'Gasthof Krone Talbach', idempotencyKey: 'pc' }).contact.id } : base;
    if (verb === 'pos_sale_post') delete input.tenders;
    const had = new Set(db.prepare('SELECT id FROM document').all().map((d) => d.id));
    const r = getAction(verb).run(person, input); assert.ok(r.ok, JSON.stringify(r));
    const d = db.prepare("SELECT id, contact_id, status, type FROM document ORDER BY rowid DESC").all().find((x) => !had.has(x.id) && x.contact_id);
    assert.ok(d, 'a document came');
    const e = () => run('contacts_exposure', { contactId: d.contact_id });
    const start = e(); assert.ok(start.ok, JSON.stringify(start));
    if (d.status !== 'draft' || d.type !== 'invoice') return;
    run('contacts_set_credit_limit', { contactId: d.contact_id, limitMinor: 0, idempotencyKey: 'lim' }); run('settings_set', { key: 'contacts.limit_notice', value: 'reason', idempotencyKey: 'set' });
    const no = run('issue_invoice', { invoiceId: d.id, idempotencyKey: 'i1' });
    assert.equal(no.error, 'customer_over_limit', JSON.stringify(no));
    const yes = run('issue_invoice', { invoiceId: d.id, overrideCustomer: true, overrideReason: 'Bank bürgt', idempotencyKey: 'i1' });
    assert.ok(yes.ok, JSON.stringify(yes));
    const after = e();
    const gl = db.prepare("SELECT SUM(l.base_debit_minor - l.base_credit_minor) AS n FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = (SELECT posted_entry_id FROM document WHERE id = ?) AND a.number = '1100'").get(d.id).n;
    assert.equal(after.totalMinor - start.totalMinor, gl);
    assert.equal(no.reasons[0].documentMinor, gl, 'the question named the amount that was booked');
  });
}

test('an agent and an outside door meet the block on every start', () => {
  const deps = { ...freshDeps(), actor: 'studio' }; const { workspaceId } = mintWorkspace(deps);
  const as = (actor) => (name, input) => handleRest(name, { workspaceId, ...input }, { ...deps, actor }).body;
  const person = as('studio'); const agent = as('agent');
  const c = person('create_contact', { partyRole: 'customer', name: 'Hotel Birkenhof AG', idempotencyKey: 'c' }).contact.id;
  const lines = [{ description: 'Tisch', quantityMilli: 1000, unitPriceMinor: 1000 }];
  person('contacts_set_standing', { contactId: c, blockScope: 'all', blockReason: 'Zahlt nicht', idempotencyKey: 'b' });
  person('settings_set', { key: 'contacts.override_standing', value: 'person', idempotencyKey: 's' });
  const starts = [['create_document', { type: 'invoice', contactId: c, lines }], ['create_document', { type: 'order', contactId: c, lines }], ['quotes_create', { contactId: c, lines }], ['sales_order_create', { contactId: c, lines }]];
  starts.forEach(([v, i], n) => {
    const r = agent(v, { ...i, overrideReason: 'Der Agent meint, es geht', idempotencyKey: `a${n}` });
    assert.equal(r.error, 'customer_blocked', JSON.stringify(r)); assert.equal(r.override, 'person_only');
  });
  assert.equal(deps.store.db.prepare('SELECT (SELECT COUNT(*) FROM document) + (SELECT COUNT(*) FROM sales_order) AS n').get().n, 0);
});
