// A44 step 1 (S1), NON-AUTHOR CODE CRITIC PROBES (20.12.2026). Each probe names the finding of
// docs/planning/critics/a44-step1-code-critic.md it pins. A probe that asserts the CORRECT behaviour and fails on the
// head it was written against carries `todo` with its finding id: node:test reports it as a todo failure without
// failing the run, and the fix removes the `todo`. A probe without `todo` pins a property that HOLDS. Every name,
// amount, IBAN and address is invented (synthetic by construction).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { getAction } from '../../dist/api/registry.js';
import { callTool } from '../../dist/api/mcp.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { makeContext } from '../../dist/core/context.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { previewRoute } from '../../dist/core/approvals/preview.js';
import { reachesThreshold } from '../../dist/core/settings/thresholdRule.js';
import { convertMinor, parseRate } from '../../dist/core/fx/rateMath.js';
import { createVendorBill, postVendorBill, getVendorBill } from '../../dist/core/purchase/index.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { setup, addVendor, billInput, seedRate } from '../purchase/support.mjs';

const call = (deps, name, input) => getAction(name).run(deps, input);
const viaMcp = (deps, verb, input) => JSON.parse(callTool(deps, verb, input).content[0].text);
let n = 0;
const key = (p) => `crit-${p}-${(n += 1)}`;
const set = (ctx, k, value) => {
  const r = settingsSet(ctx, { key: k, value, idempotencyKey: key(k) });
  assert.equal(r.ok, true, JSON.stringify(r));
};
const preview = (ctx, input) => {
  const r = previewRoute(ctx, input);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.preview;
};

// --- H1: the bill's CHF amount ignores the book's rate table (spec US-A44.43: «its fx_rate, else the table rate of
// the bill date»), so a EUR bill that the posting chokepoint holds for a second person previews as «Kurs fehlt». ---

test('H1 probe: a EUR draft bill priced by the rate table previews exactly as the posting chokepoint decides', () => {
  const t = setup();
  seedRate(t.ctx, { currency: 'EUR', rate: '0.95', asOf: '2026-07-01' });
  set(t.ctx, 'bills.approval_threshold_minor', 50000);
  const vendor = addVendor(t.ctx, 'Holz Beispiel GmbH', key('v'));
  const created = createVendorBill(t.ctx, billInput(t, vendor, { currency: 'EUR', idempotencyKey: key('b') }));
  assert.equal(created.ok, true, JSON.stringify(created));
  const p = preview(t.ctx, { kind: 'vendor_bill', documentId: created.vendorBillId });
  const posted = postVendorBill(t.ctx, { vendorBillId: created.vendorBillId, idempotencyKey: key('p') });
  assert.equal(posted.error, 'needs_approval', 'the live site converts at the table rate and holds the bill');
  assert.equal(p.route.outcome, 'route', `preview ${p.route.outcome} (${p.route.reason}), the site holds it for a second person`);
});

// --- H2: the bill's compared amount is the gross, the site compares the payable LESS the Garantierückbehalt. ---

test('H2 probe: a bill with a retention previews on the amount the chokepoint compares (payable less retention)', () => {
  const t = setup();
  const vendor = addVendor(t.ctx, 'Baumeister Muster AG', key('v'));
  assert.equal(createAccount(t.ctx, { number: '2980', name: 'Garantierückbehalte Kreditoren', type: 'liability', idempotencyKey: key('acc') }).ok, true);
  set(t.ctx, 'bills.retention_account', '2980');
  set(t.ctx, 'bills.approval_threshold_minor', 100000);
  // Gross 1'081.00, retention 10 % = 108.10, payable 972.90: below the CHF 1'000.00 threshold.
  const created = createVendorBill(t.ctx, billInput(t, vendor, { retentionRateBp: 1000, idempotencyKey: key('b') }));
  assert.equal(created.ok, true, JSON.stringify(created));
  const p = preview(t.ctx, { kind: 'vendor_bill', documentId: created.vendorBillId });
  const posted = postVendorBill(t.ctx, { vendorBillId: created.vendorBillId, idempotencyKey: key('p') });
  assert.equal(posted.ok, true, `the site posts without a second person: ${JSON.stringify(posted.error)}`);
  assert.equal(p.route.outcome, 'auto', `preview ${p.route.outcome} on ${p.document.amountBaseMinor}, the site posted on 97290`);
});

// --- M1: typed values round the SIGNED float product; the spec rounds the absolute value, and the order change (the
// one kind S1 previews ONLY by typed values) compares convertMinor(|delta|) exactly, half away from zero. ---

function siteAmendmentNeedsApproval(deltaMinor, rate, threshold) {
  // The exact expression of `poAmendment.ts:554`: reachesThresholdIn(convertMinor(Math.abs(delta), rateScaled), at).
  return reachesThreshold(convertMinor(Math.abs(deltaMinor), parseRate(rate)), threshold, 'from');
}

function amendmentBook(threshold) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Rundung Muster AG', key('ws'));
  const ctx = makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
  set(ctx, 'purchasing.amendment_approval_rappen', threshold);
  return ctx;
}

test('M1 probe: a credit change of EUR 0.01 at 1.5 reaches «ab CHF 0.02» as the site and the spec (round the absolute value) say', () => {
  const ctx = amendmentBook(2);
  assert.equal(siteAmendmentNeedsApproval(-1, '1.5', 2), true, 'the site: |−1| × 1.5 = 1.5, half away = 2, reaches 2');
  const p = preview(ctx, { kind: 'po_amendment', amountMinor: -1, currency: 'EUR', fxRate: '1.5' });
  assert.equal(p.route.amountBaseMinor === null ? null : Math.abs(p.route.amountBaseMinor), 2);
  assert.equal(p.route.outcome, 'route');
});

test('M1 probe: EUR 1.00 at 1.005 is CHF 1.005, which the site rounds to 1.01; the preview must not lose it to float error', () => {
  const ctx = amendmentBook(101);
  assert.equal(siteAmendmentNeedsApproval(100, '1.005', 101), true);
  const p = preview(ctx, { kind: 'po_amendment', amountMinor: 100, currency: 'EUR', fxRate: '1.005' });
  assert.equal(p.route.amountBaseMinor, 101);
  assert.equal(p.route.outcome, 'route');
});

// --- H3: the preview's capability is read_master_data, but it answers what list_members (read_members) and
// get_vendor_bill (read_books) refuse. Spec US-A44.57: «Permission: read right on the document.» ---

function seat(deps, workspaceId, email, role) {
  const inv = viaMcp({ ...deps, actor: 'studio' }, 'invite_member', { workspaceId, email, role, idempotencyKey: key('inv') });
  assert.equal(inv.ok, true, JSON.stringify(inv));
  const id = resolveServedActor(deps.store, email);
  const acc = viaMcp({ ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource }, 'accept_invite', { token: inv.token });
  assert.equal(acc.ok, true, JSON.stringify(acc));
  const after = resolveServedActor(deps.store, email);
  return { ...deps, actor: after.actor, subject: after.subject, identitySource: 'served_subject' };
}

function servedBook(name) {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, name, key('ws'));
  return { deps, workspaceId, accId, studio: { ...deps, actor: 'studio' } };
}

test('H3 probe (members): a viewer who may not read the member roster does not learn it through «Weg zeigen»', () => {
  const b = servedBook('Rollen Muster AG');
  seat(b.deps, b.workspaceId, 'kasse.beispiel@muster.example', 'bookkeeper');
  const viewer = seat(b.deps, b.workspaceId, 'leser.beispiel@muster.example', 'viewer');
  assert.equal(viaMcp(b.studio, 'settings_set', { workspaceId: b.workspaceId, key: 'purchasing.approval_threshold_rappen', value: 1, idempotencyKey: key('s') }).ok, true);
  const roster = viaMcp(viewer, 'list_members', { workspaceId: b.workspaceId });
  assert.equal(roster.ok, false, 'precondition: the viewer may not read the roster');
  const r = viaMcp(viewer, 'approval_route_preview', { workspaceId: b.workspaceId, kind: 'purchase_order', amountMinor: 100 });
  const leaked = JSON.stringify(r).includes('kasse.beispiel@muster.example');
  assert.equal(leaked, false, `the viewer read another member's e-mail: ${JSON.stringify(r.preview?.approvers ?? r)}`);
});

test('H3 probe (books): a role that may not read the bill does not learn its amount, status or drafter through «Weg zeigen»', () => {
  const b = servedBook('Lager Muster AG');
  const role = viaMcp(b.studio, 'define_role', { workspaceId: b.workspaceId, name: 'Stammdaten', capabilities: ['read_master_data'], idempotencyKey: key('role') });
  assert.equal(role.ok, true, JSON.stringify(role));
  const clerk = seat(b.deps, b.workspaceId, 'stamm.beispiel@muster.example', role.roleId);
  const vendor = viaMcp(b.studio, 'create_contact', { workspaceId: b.workspaceId, partyRole: 'vendor', name: 'Papier Muster GmbH', idempotencyKey: key('v') }).contact.id;
  const bill = viaMcp(b.studio, 'create_vendor_bill', { workspaceId: b.workspaceId, vendorId: vendor, billDate: '2026-07-01', dueDate: '2026-07-31', amountMinor: 734512, taxCode: 'none', expenseAccountId: b.accId('6500'), idempotencyKey: key('b') });
  assert.equal(bill.ok, true, JSON.stringify(bill));
  const direct = viaMcp(clerk, 'get_vendor_bill', { workspaceId: b.workspaceId, vendorBillId: bill.vendorBillId });
  assert.equal(direct.ok, false, 'precondition: the role may not read the bill');
  const r = viaMcp(clerk, 'approval_route_preview', { workspaceId: b.workspaceId, kind: 'vendor_bill', documentId: bill.vendorBillId });
  assert.equal(r.ok, false, `«Weg zeigen» answered the bill: amount ${r.preview?.document?.amountBaseMinor}, status ${r.preview?.document?.status}`);
});

// --- Read-only: no verb writes anything (every table byte-identical before and after). ---

function snapshot(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
  const out = {};
  for (const t of tables) out[t] = createHash('sha256').update(JSON.stringify(db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all())).digest('hex');
  return out;
}

test('read only: the three verbs, by document and by typed values, leave every table of the file byte-identical', () => {
  const t = setup();
  set(t.ctx, 'bills.approval_threshold_minor', 50000);
  const vendor = addVendor(t.ctx, 'Lese Muster AG', key('v'));
  const bill = createVendorBill(t.ctx, billInput(t, vendor, { idempotencyKey: key('b') }));
  assert.equal(bill.ok, true);
  const deps = { store: t.store, clock: t.clock, ids: t.ids, actor: t.ctx.actor, embedder: true };
  const before = snapshot(t.store.db);
  const inputs = [
    ['approval_rules_list', {}],
    ['approval_rules_check', {}],
    ['approval_route_preview', { kind: 'vendor_bill', documentId: bill.vendorBillId }],
    ['approval_route_preview', { kind: 'purchase_order', amountMinor: 999999, currency: 'EUR', fxRate: '0.93' }],
    ['approval_route_preview', { kind: 'manual_journal' }],
  ];
  for (const [verb, input] of inputs) {
    const r = call(deps, verb, { workspaceId: t.workspaceId, ...input });
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
  }
  const after = snapshot(t.store.db);
  const changed = Object.keys(before).filter((k) => before[k] !== after[k]);
  assert.deepEqual(changed, [], `tables written by a read: ${changed.join(', ')}`);
});

// --- §H-TENANT: a document of another workspace is not_found, for each of the four kinds read by id. ---

test('§H-TENANT: the four kinds read by id never answer another workspace\'s document', () => {
  const deps = freshDeps();
  deps.actor = 'studio';
  const a = mintWorkspace(deps, 'Mandant Muster AG', key('wa'));
  const b = mintWorkspace(deps, 'Mandant Beispiel GmbH', key('wb'));
  const vendor = call(deps, 'create_contact', { workspaceId: b.workspaceId, partyRole: 'vendor', name: 'Fremd Muster GmbH', idempotencyKey: key('v') }).contact.id;
  const item = call(deps, 'create_item', { workspaceId: b.workspaceId, name: 'Schraube', defaultUnitPriceMinor: 100, idempotencyKey: key('i') }).item.id;
  const bill = call(deps, 'create_vendor_bill', { workspaceId: b.workspaceId, vendorId: vendor, billDate: '2026-07-01', dueDate: '2026-07-31', amountMinor: 5000, taxCode: 'none', expenseAccountId: b.accId('6500'), idempotencyKey: key('b') });
  const po = call(deps, 'po_upsert', { workspaceId: b.workspaceId, supplierContactId: vendor, lines: [{ itemId: item, qty: 1, unitPriceRappen: 500 }], idempotencyKey: key('po') });
  const req = call(deps, 'requisition_upsert', { workspaceId: b.workspaceId, neededBy: '2026-12-15', urgency: 'normal', lines: [{ description: 'Leim', qtyMilli: 1000, uom: 'Stk', estimatedUnitCostRappen: 700 }], idempotencyKey: key('rq') });
  assert.ok(bill.ok && po.ok && req.ok, JSON.stringify([bill, po, req].map((r) => r.error ?? 'ok')));
  // The other workspace's run id: none exists there, so an id of B's id space stands in (the same query either way).
  for (const [kind, id] of [['vendor_bill', bill.vendorBillId], ['purchase_order', po.poId], ['requisition', req.requisition.id], ['payment_run', 'batch_of_b']]) {
    const own = call(deps, 'approval_route_preview', { workspaceId: b.workspaceId, kind, documentId: id });
    if (kind !== 'payment_run') assert.equal(own.ok, true, `${kind} in its own workspace: ${JSON.stringify(own)}`);
    const cross = call(deps, 'approval_route_preview', { workspaceId: a.workspaceId, kind, documentId: id });
    assert.equal(cross.ok, false, `${kind} of B answered in A`);
    assert.equal(cross.error, 'not_found');
    assert.ok(!JSON.stringify(cross).includes('"amountBaseMinor"'), `${kind}: the refusal carries no figure`);
  }
});

// --- Append-only and one-way: the triggers, the one-live index, identity frozen. ---

function engineDb() {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Protokoll Muster AG', key('ws'));
  const db = deps.store.db;
  const req = (id, state, doc = 'doc_1') =>
    db.prepare("INSERT INTO approval_request (id, workspace_id, kind, document_id, fingerprint, state, submitted_by, submitted_at) VALUES (?, ?, 'purchase_order', ?, 'a44f1:x', ?, 'studio', '2026-12-20T08:00:00Z')").run(id, workspaceId, doc, state);
  return { db, workspaceId, req };
}

test('append-only: approval_decision and approval_rule refuse UPDATE and DELETE; approval_request and approval_task refuse DELETE', () => {
  const { db, workspaceId, req } = engineDb();
  req('r1', 'open');
  db.prepare("INSERT INTO approval_decision (id, workspace_id, request_id, actor, via, outcome, fingerprint, at) VALUES ('d1', ?, 'r1', 'studio', 'studio', 'approve', 'a44f1:x', '2026-12-20T08:00:00Z')").run(workspaceId);
  db.prepare("INSERT INTO approval_rule (workspace_id, id, version, kind, position, created_by, created_at) VALUES (?, 'rule_1', 1, 'purchase_order', 1, 'studio', '2026-12-20T08:00:00Z')").run(workspaceId);
  db.prepare("INSERT INTO approval_task (id, workspace_id, request_id, step) VALUES ('t1', ?, 'r1', 1)").run(workspaceId);
  for (const sql of [
    "UPDATE approval_decision SET outcome = 'reject' WHERE id = 'd1'",
    "UPDATE approval_decision SET seq = seq WHERE id = 'd1'",
    "DELETE FROM approval_decision WHERE id = 'd1'",
    "UPDATE approval_rule SET active = 0 WHERE id = 'rule_1'",
    "DELETE FROM approval_rule WHERE id = 'rule_1'",
    "DELETE FROM approval_request WHERE id = 'r1'",
    "DELETE FROM approval_task WHERE id = 't1'",
  ]) assert.throws(() => db.prepare(sql).run(), /append_only/, sql);
});

test('one-way: every transition outside the §4.2c table aborts, and every one inside it passes', () => {
  const { db, req } = engineDb();
  const states = ['open', 'approved', 'rejected', 'sent_back', 'withdrawn', 'cancelled', 'superseded'];
  const allowed = new Set(['open>approved', 'open>rejected', 'open>sent_back', 'open>withdrawn', 'open>cancelled', 'open>superseded', 'approved>open', 'approved>superseded', 'open>open', 'approved>approved']);
  let i = 0;
  for (const from of states) {
    for (const to of states) {
      const id = `rq${(i += 1)}`;
      req(id, from, `doc_${id}`);
      const flip = () => db.prepare('UPDATE approval_request SET state = ? WHERE id = ?').run(to, id);
      if (allowed.has(`${from}>${to}`)) assert.doesNotThrow(flip, `${from} > ${to}`);
      else assert.throws(flip, /approval_request_state_one_way/, `${from} > ${to}`);
    }
  }
});

test('one live request per document: a second open or approved row for the same document is refused, a closed one is not', () => {
  const { db, req } = engineDb();
  req('a', 'open');
  assert.throws(() => req('b', 'open'), /UNIQUE/);
  assert.throws(() => req('c', 'approved'), /UNIQUE/);
  req('d', 'rejected');
  req('e', 'superseded');
  assert.doesNotThrow(() => req('f', 'open', 'doc_2'));
  // The move that would make two live rows: reopening an approved row while another is open is refused too.
  db.prepare("UPDATE approval_request SET state = 'approved' WHERE id = 'f'").run();
  req('g', 'superseded', 'doc_2');
  assert.throws(() => db.prepare("UPDATE approval_request SET state = 'open' WHERE id = 'g'").run(), /approval_request_state_one_way/);
});

test('identity frozen: what a request was opened on never changes', () => {
  const { db, req } = engineDb();
  req('r1', 'open');
  for (const col of ['workspace_id', 'kind', 'document_id', 'rule_id', 'rule_version', 'fingerprint', 'submitted_by', 'on_behalf_of', 'submitted_at']) {
    assert.throws(() => db.prepare(`UPDATE approval_request SET ${col} = ${col} WHERE id = 'r1'`).run(), /approval_request_frozen/, col);
  }
});

test('L3 probe: the request id is part of its identity and is frozen too', () => {
  const { db, req } = engineDb();
  req('r1', 'open');
  assert.throws(() => db.prepare("UPDATE approval_request SET id = 'r1_renamed' WHERE id = 'r1'").run(), /approval_request_frozen|append_only/);
});

// --- Fingerprint: declared fields only; the bill reuses vbf2 exactly. ---

test('fingerprint: the bill answers the bill\'s own vbf2 fingerprint, byte for byte', () => {
  const t = setup();
  const vendor = addVendor(t.ctx, 'Finger Muster AG', key('v'));
  const created = createVendorBill(t.ctx, billInput(t, vendor, { idempotencyKey: key('b') }));
  const p = preview(t.ctx, { kind: 'vendor_bill', documentId: created.vendorBillId });
  const own = getVendorBill(t.ctx, { vendorBillId: created.vendorBillId }).vendorBill;
  assert.match(p.document.fingerprint, /^vbf2:/);
  assert.equal(p.document.fingerprint, own.approvalFingerprint);
});

test('fingerprint: an order keeps its fingerprint over a no-op re-save and a header text, and changes with a declared field', () => {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Finger Holz AG', key('ws'));
  const vendor = call(deps, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Leim Muster GmbH', idempotencyKey: key('v') }).contact.id;
  const item = call(deps, 'create_item', { workspaceId, name: 'Leimholz', defaultUnitPriceMinor: 100, idempotencyKey: key('i') }).item.id;
  const lines = [{ itemId: item, qty: 2, unitPriceRappen: 1250 }];
  const po = call(deps, 'po_upsert', { workspaceId, supplierContactId: vendor, lines, idempotencyKey: key('po') });
  assert.equal(po.ok, true, JSON.stringify(po));
  const fp = () => call(deps, 'approval_route_preview', { workspaceId, kind: 'purchase_order', documentId: po.poId }).preview.document.fingerprint;
  const first = fp();
  assert.match(first, /^a44f1:/);
  assert.equal(call(deps, 'po_upsert', { workspaceId, poId: po.poId, supplierContactId: vendor, lines, idempotencyKey: key('po2') }).ok, true);
  assert.equal(fp(), first, 'a re-save of the same values');
  const text = call(deps, 'po_upsert', { workspaceId, poId: po.poId, headerText: 'Bitte an Rampe 2 liefern', idempotencyKey: key('po3') });
  if (text.ok) assert.equal(fp(), first, 'a header text is not a declared field');
  assert.equal(call(deps, 'po_upsert', { workspaceId, poId: po.poId, supplierContactId: vendor, lines: [{ itemId: item, qty: 2, unitPriceRappen: 1251 }], idempotencyKey: key('po4') }).ok, true);
  assert.notEqual(fp(), first, 'a unit price is declared');
});

// --- M2: a named requisition approver given by USER id: the site compares the actor only (`requisition.ts:315`,
// `named.has(actor)`), the preview and the check accept the user id too, so «Regeln prüfen» stays silent on an
// approver the site refuses and «Weg zeigen» names a person who cannot decide. ---

test('M2 probe: an approver the requisition site refuses is never shown as one, and «Regeln prüfen» names it', () => {
  const b = servedBook('Einkauf Muster AG');
  const buyer = seat(b.deps, b.workspaceId, 'einkauf.beispiel@muster.example', 'bookkeeper');
  const userId = b.deps.store.db.prepare('SELECT id FROM user WHERE actor_id = ?').get(buyer.actor).id;
  assert.notEqual(userId, buyer.actor, 'precondition: a user id is not the actor');
  assert.equal(viaMcp(b.studio, 'settings_set', { workspaceId: b.workspaceId, key: 'requisitions.approvers', value: userId, idempotencyKey: key('s') }).ok, true);
  const p = viaMcp(b.studio, 'approval_route_preview', { workspaceId: b.workspaceId, kind: 'requisition', amountMinor: 5000 });
  assert.equal(p.ok, true, JSON.stringify(p));
  const shownActors = p.preview.approvers.flatMap((s) => s.persons.map((x) => x.actor));
  const findings = viaMcp(b.studio, 'approval_rules_check', { workspaceId: b.workspaceId }).findings.map((f) => f.code);
  // The site, driven: a requisition waits, and that person's requisition_approve is refused not_an_approver.
  const up = viaMcp(b.studio, 'requisition_upsert', { workspaceId: b.workspaceId, neededBy: '2026-12-15', urgency: 'normal', lines: [{ description: 'Leim', qtyMilli: 1000, uom: 'Stk', estimatedUnitCostRappen: 5000 }], idempotencyKey: key('rq') });
  assert.equal(up.ok, true, JSON.stringify(up));
  assert.equal(viaMcp(b.studio, 'requisition_submit', { workspaceId: b.workspaceId, requisitionId: up.requisition.id, idempotencyKey: key('sub') }).ok, true);
  const live = viaMcp(buyer, 'requisition_approve', { workspaceId: b.workspaceId, requisitionId: up.requisition.id, idempotencyKey: key('ap') });
  assert.equal(live.error, 'not_an_approver', `precondition, the site refuses the named user id: ${JSON.stringify(live)}`);
  assert.ok(!shownActors.includes(buyer.actor) || findings.includes('approver_not_member'), `preview shows ${shownActors}, check ${findings}`);
  assert.ok(findings.includes('approver_not_member'), `check is silent: ${findings}`);
});

// --- REPLACE: SQLite fires a DELETE trigger on a REPLACE conflict only under `PRAGMA recursive_triggers`. The store
// sets it ON, so `INSERT OR REPLACE` cannot rewrite a log row or a rule version past `append_only`. HOLDS. ---

test('append-only under REPLACE: INSERT OR REPLACE cannot rewrite a decision or a rule version', () => {
  const { db, workspaceId, req } = engineDb();
  req('r1', 'open');
  db.prepare("INSERT INTO approval_decision (id, workspace_id, request_id, actor, via, outcome, fingerprint, at) VALUES ('d1', ?, 'r1', 'studio', 'studio', 'approve', 'a44f1:x', '2026-12-20T08:00:00Z')").run(workspaceId);
  db.prepare("INSERT INTO approval_rule (workspace_id, id, version, kind, position, created_by, created_at) VALUES (?, 'rule_1', 1, 'purchase_order', 1, 'studio', '2026-12-20T08:00:00Z')").run(workspaceId);
  const seq = db.prepare("SELECT seq FROM approval_decision WHERE id = 'd1'").get().seq;
  let rewritten = 0;
  try {
    db.prepare("INSERT OR REPLACE INTO approval_decision (seq, id, workspace_id, request_id, actor, via, outcome, fingerprint, at) VALUES (?, 'd1', ?, 'r1', 'studio', 'studio', 'reject', 'a44f1:x', '2026-12-20T08:00:00Z')").run(seq, workspaceId);
  } catch {
    /* refused: what the probe wants */
  }
  rewritten += db.prepare("SELECT COUNT(*) AS n FROM approval_decision WHERE id = 'd1' AND outcome = 'reject'").get().n;
  try {
    db.prepare("INSERT OR REPLACE INTO approval_rule (workspace_id, id, version, kind, position, active, created_by, created_at) VALUES (?, 'rule_1', 1, 'purchase_order', 1, 0, 'studio', '2026-12-20T08:00:00Z')").run(workspaceId);
  } catch {
    /* refused */
  }
  rewritten += db.prepare("SELECT COUNT(*) AS n FROM approval_rule WHERE id = 'rule_1' AND active = 0").get().n;
  assert.equal(rewritten, 0, 'a REPLACE rewrote an append-only row');
});

// --- L4 (coverage, mutant m7 survived the author's suites): a real payment run of one workspace is not_found from
// another. HOLDS on this head; the probe kills the mutant that drops the run query's workspace filter. ---

test('§H-TENANT, the run: a payment run of one workspace answers not_found in another, with no figure', async () => {
  const { world, secondWorkspace, SAVINGS_IBAN, must } = await import('../banking/bank-inbox-support.mjs');
  const { setCreditorBankProfile, createPaymentBatch } = await import('../../dist/core/banking/index.js');
  const t = world();
  const vendor = addVendor(t.ctx, 'Lauf Muster AG', key('v'));
  const bill = must(createVendorBill(t.ctx, billInput(t, vendor, { idempotencyKey: key('b') })), 'bill');
  must(postVendorBill(t.ctx, { vendorBillId: bill.vendorBillId, idempotencyKey: key('p') }), 'post');
  must(setCreditorBankProfile(t.ctx, { vendorId: vendor, iban: SAVINGS_IBAN, idempotencyKey: key('cbp') }), 'iban');
  const run = must(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [bill.vendorBillId], executionDate: '2026-07-20', idempotencyKey: key('run') }), 'run');
  assert.equal(previewRoute(t.ctx, { kind: 'payment_run', documentId: run.batchId }).ok, true);
  const other = secondWorkspace(t);
  const cross = previewRoute(other.ctx, { kind: 'payment_run', documentId: run.batchId });
  assert.equal(cross.ok, false, JSON.stringify(cross));
  assert.equal(cross.error, 'not_found');
});

// --- L1: the route ignores the document's state. An order already approved needs nothing (`poNeedsApproval` is
// false, `po_send` sends it), and «Weg zeigen» still answers «Wartet auf Freigabe». ---

test('L1 probe: an order that is already approved does not preview as waiting for an approval', async () => {
  const { poNeedsApproval } = await import('../../dist/core/purchase/purchaseOrders.js');
  const { readPo } = await import('../../dist/core/purchase/poShared.js');
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Zustand Muster AG', key('ws'));
  const ctx = makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
  set(ctx, 'purchasing.approval_threshold_rappen', 1000);
  const vendor = call(deps, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Zustand Lieferant GmbH', idempotencyKey: key('v') }).contact.id;
  const item = call(deps, 'create_item', { workspaceId, name: 'Brett', defaultUnitPriceMinor: 100, idempotencyKey: key('i') }).item.id;
  const po = call(deps, 'po_upsert', { workspaceId, supplierContactId: vendor, lines: [{ itemId: item, qty: 1, unitPriceRappen: 5000 }], idempotencyKey: key('po') });
  assert.equal(call(deps, 'po_submit', { workspaceId, poId: po.poId, idempotencyKey: key('sub') }).ok, true);
  assert.equal(call(deps, 'po_approve', { workspaceId, poId: po.poId, decision: 'approve', idempotencyKey: key('ap') }).ok, true);
  assert.equal(poNeedsApproval(ctx, readPo(ctx, po.poId)), false, 'precondition: the site needs nothing more');
  const p = call(deps, 'approval_route_preview', { workspaceId, kind: 'purchase_order', documentId: po.poId }).preview;
  assert.notEqual(p.route.outcome, 'route', `preview ${p.route.outcome} (${p.route.reason}) on an approved order`);
});

// --- Re-check (21.12.2026): the shared bill amount runs the whole posting plan (`planBillPosting`) inside a READ.
// A EUR bill on the table rate and a bill with a retention, previewed by id, still leave every table byte-identical. ---

test('read only, re-check: previewing a EUR bill on the table rate and a bill with a retention writes nothing', () => {
  const t = setup();
  seedRate(t.ctx, { currency: 'EUR', rate: '0.95', asOf: '2026-07-01' });
  assert.equal(createAccount(t.ctx, { number: '2980', name: 'Garantierückbehalte Kreditoren', type: 'liability', idempotencyKey: key('acc') }).ok, true);
  set(t.ctx, 'bills.retention_account', '2980');
  set(t.ctx, 'bills.approval_threshold_minor', 50000);
  const vendor = addVendor(t.ctx, 'Lese Beispiel GmbH', key('v'));
  const eur = createVendorBill(t.ctx, billInput(t, vendor, { currency: 'EUR', idempotencyKey: key('be') }));
  const ret = createVendorBill(t.ctx, billInput(t, vendor, { retentionRateBp: 1000, idempotencyKey: key('br') }));
  assert.ok(eur.ok && ret.ok, JSON.stringify([eur.error, ret.error]));
  const before = snapshot(t.store.db);
  for (const id of [eur.vendorBillId, ret.vendorBillId]) assert.equal(previewRoute(t.ctx, { kind: 'vendor_bill', documentId: id }).ok, true);
  const after = snapshot(t.store.db);
  const changed = Object.keys(before).filter((k) => before[k] !== after[k]);
  assert.deepEqual(changed, [], `tables written by a read: ${changed.join(', ')}`);
});

// --- Re-check 21.12.2026, mutant n15 (`const named = mayReadMembers(ctx)` forced true in check.js) survived every
// suite: the author's check test names an UNKNOWN user, whose name is null whether masked or not. Here the named
// approver is a real member (by user id, so the site refuses them and the check reports them): a viewer who may not
// read the roster gets no name, the owner does (the probe is live). ---

test('re-check, H2 on «Regeln prüfen»: a real member reported by the check is named only to a roster reader', () => {
  const b = servedBook('Prüf Muster AG');
  const buyer = seat(b.deps, b.workspaceId, 'einkauf.probe@muster.example', 'bookkeeper');
  const viewer = seat(b.deps, b.workspaceId, 'leser.probe@muster.example', 'viewer');
  const userId = b.deps.store.db.prepare('SELECT id FROM user WHERE actor_id = ?').get(buyer.actor).id;
  assert.equal(viaMcp(b.studio, 'settings_set', { workspaceId: b.workspaceId, key: 'requisitions.approvers', value: userId, idempotencyKey: key('s') }).ok, true);
  assert.equal(viaMcp(viewer, 'list_members', { workspaceId: b.workspaceId }).ok, false, 'precondition: the viewer may not read the roster');
  const of = (deps) => {
    const r = viaMcp(deps, 'approval_rules_check', { workspaceId: b.workspaceId });
    assert.equal(r.ok, true, JSON.stringify(r));
    const f = r.findings.find((x) => x.code === 'approver_not_member' && x.person === userId);
    assert.ok(f !== undefined, `the check reports the user id: ${JSON.stringify(r.findings)}`);
    return { f, text: JSON.stringify(r) };
  };
  const owner = of(b.studio);
  assert.notEqual(owner.f.personName, null, 'liveness: the owner reads the name');
  const seen = of(viewer);
  assert.equal(seen.f.personName, null, `the viewer read a member's name: ${seen.f.personName}`);
  assert.equal(seen.text.includes('einkauf.probe@muster.example'), false, 'nor the e-mail');
});
