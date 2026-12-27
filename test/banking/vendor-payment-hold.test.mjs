// @ts-nocheck
// A18 US-A18.13 (kr-pay-hold-vendor, owner 23.12.2026): a payment hold on a supplier. On in a new book, a book from
// before keeps `off` (generation 41). The hold keeps the bills out of a run, and out of the file of a run drafted, or
// already filed, before the hold was set. Every name is invented; the IBANs are published samples or constructed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { world, postedBill, must, MAIN_IBAN, SAVINGS_IBAN } from './bank-inbox-support.mjs';
import {
  setCreditorBankProfile, setCreditorPaymentOptions, getCreditorBankProfile, createPaymentBatch, generatePain001, getPaymentBatch,
  removePaymentBatchItem, discardPaymentBatch, markBatchPaid, listPayableOpenItems, importPain002,
} from '../../dist/core/banking/index.js';
import { mergeContacts } from '../../dist/core/sales/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { SETTING_DEFAULT_CHANGES, settingDef } from '../../dist/core/settings/index.js';
import { registerAccessGate } from '../../dist/core/access/accessGate.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';
import { err } from '../../dist/core/result.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';

const OTHER_IBAN = 'CH1204835123456789012';
const KEY = 'creditor_payments.vendor_hold';
const DAY = '2026-07-20';

/** Two suppliers, `a` with two bills and `b` with one, nothing in a run yet. */
function book() {
  const t = world();
  const a = postedBill(t, { grossMinor: 100000, seed: 'a', vendorName: 'Malerei Erfunden AG' });
  const b = postedBill(t, { grossMinor: 40000, seed: 'b', vendorName: 'Zweite Lieferantin GmbH' });
  must(setCreditorBankProfile(t.ctx, { vendorId: a.vendorId, iban: SAVINGS_IBAN, idempotencyKey: 'pa' }));
  must(setCreditorBankProfile(t.ctx, { vendorId: b.vendorId, iban: OTHER_IBAN, idempotencyKey: 'pb' }));
  let n = 0;
  const k = () => `k-${(n += 1)}`;
  return {
    t, a, b, k,
    set: (value) => must(settingsSet(t.ctx, { key: KEY, value, idempotencyKey: k() })),
    hold: (v, reason = 'Mangel am Bau', ctx = t.ctx) => must(setCreditorPaymentOptions(ctx, { vendorId: v.vendorId, paymentHold: reason, idempotencyKey: k() })),
    run: (...bills) => createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: bills.map((x) => x.vendorBillId), executionDate: DAY, idempotencyKey: k() }),
    file: (batchId, key = k()) => generatePain001(t.ctx, { batchId, idempotencyKey: key }),
    take: (batchId, v, confirmation) => removePaymentBatchItem(t.ctx, { batchId, vendorBillId: v.vendorBillId, ...(confirmation ? { confirmation } : {}), idempotencyKey: k() }),
    /** Every table's rows but the clock-free ones: a refusal leaves no trace. */
    dump: () => JSON.stringify(t.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
      .map(({ name }) => [name, t.store.db.prepare(`SELECT * FROM "${name}"`).all()])),
  };
}

test('a new book honours a hold on the supplier: not batchable, the run refuses it by name, the rest is payable', () => {
  const w = book();
  assert.equal(settingDef(KEY).default, 'honor');
  assert.equal(settingDef(KEY).owningCapability, 'manage_settings', 'who may pay does not switch the hold off');
  assert.equal(settingDef(KEY).dialCapability, 'pay', 'an agent stays on the pay dial');
  const held = w.hold(w.a);
  assert.equal(held.holdEffective, true);
  assert.deepEqual(held.inRuns, []);
  const row = must(listPayableOpenItems(w.t.ctx, {})).items.find((i) => i.billId === w.a.vendorBillId);
  assert.deepEqual([row.batchable, row.blockedBy], [false, 'vendor_on_hold']);
  const before = w.dump();
  const refused = w.run(w.a, w.b);
  assert.deepEqual([refused.error, refused.vendorName, refused.holdReason], ['vendor_on_hold', 'Malerei Erfunden AG', 'Mangel am Bau']);
  assert.equal(w.dump(), before, 'a refusal leaves no trace');
  must(w.run(w.b));
});

test('off: the hold is stored only, and the answer says so, names the setting and whether this person may change it', () => {
  const w = book();
  w.set('off');
  const held = w.hold(w.a);
  assert.equal(held.holdEffective, false);
  assert.deepEqual(held.switchOn, { setting: KEY, value: 'honor', needs: 'manage_settings', allowed: true });
  assert.equal(held.bankProfile.holdEffective, false);
  const payer = { ...w.t.ctx, capabilities: { assert: (c) => (c === 'manage_settings' ? err('permission_denied', { capability: c }) : { ok: true }) } };
  assert.equal(w.hold(w.a, 'Mangel am Bau', payer).switchOn.allowed, false);
  must(w.file(must(w.run(w.a)).batchId));
  // Lifting a hold says nothing about effect.
  const lifted = must(setCreditorPaymentOptions(w.t.ctx, { vendorId: w.a.vendorId, paymentHold: null, idempotencyKey: w.k() }));
  assert.equal('holdEffective' in lifted, false);
  assert.equal(must(getCreditorBankProfile(w.t.ctx, { vendorId: w.a.vendorId })).bankProfile.holdEffective, null);
});

test('a run drafted before the hold gives no file: the first file, a second download and a replay of the first are all refused', () => {
  const w = book();
  const draft = must(w.run(w.a, w.b)).batchId;
  const held = w.hold(w.a);
  assert.deepEqual(held.inRuns, [draft], 'the answer names the run that already holds a bill');
  const before = w.dump();
  const refused = w.file(draft);
  assert.equal(refused.error, 'vendor_on_hold');
  assert.deepEqual(refused.held.map((h) => [h.vendorBillId, h.vendorName, h.holdReason]), [[w.a.vendorBillId, 'Malerei Erfunden AG', 'Mangel am Bau']]);
  assert.equal(w.dump(), before);
  assert.equal(must(getPaymentBatch(w.t.ctx, { batchId: draft })).batch.items.find((i) => i.vendorId === w.a.vendorId).vendorHold, 'Mangel am Bau');

  must(setCreditorPaymentOptions(w.t.ctx, { vendorId: w.a.vendorId, paymentHold: null, idempotencyKey: w.k() }));
  const first = must(w.file(draft, 'same'));
  w.hold(w.a);
  assert.equal(w.file(draft, 'same').error, 'vendor_on_hold', 'the replay of the first file');
  assert.equal(w.file(draft).error, 'vendor_on_hold', 'a second download');
  w.set('off');
  assert.equal(must(w.file(draft)).xmlBase64, first.xmlBase64, 'the setting decides, and the bytes are the same');
});

/** The file in an answer, whether the verb's own or an approval's around it. */
const xmlOf = (res) => res.xmlBase64 ?? res.result?.xmlBase64;

/** An agent asks for the run's file, a person approves; `again` is the same call, `approve` the same approval. */
function agentFile(w, batchId) {
  const deps = { store: w.t.store, clock: w.t.ctx.clock, ids: w.t.ctx.ids, actor: 'user' };
  const workspaceId = w.t.ctx.workspaceId;
  const again = () => handleRest('generate_pain001', { workspaceId, batchId, idempotencyKey: 'AG1' }, { ...deps, actor: 'agent' }).body;
  const { actionId } = must(again());
  const approve = () => getAction('approve_drafted_action').run(deps, { workspaceId, actionId });
  const first = must(approve());
  return { again, approve, xml: xmlOf(first) };
}

test('the file an agent got approved before the hold does not come out again: not for its repeated call, not for a second approval', () => {
  const w = book();
  const run = must(w.run(w.a, w.b)).batchId;
  const agent = agentFile(w, run);
  assert.equal(typeof agent.xml, 'string');
  assert.equal(xmlOf(must(agent.again())), agent.xml, 'no hold: the stored file, as before');
  assert.equal(xmlOf(must(agent.approve())), agent.xml);
  assert.deepEqual(w.hold(w.a).inRuns, [run], 'a run whose file is out is named too');
  const before = w.dump();
  for (const call of [agent.again, agent.approve]) {
    const res = call();
    assert.deepEqual([res.error, res.held?.map((h) => h.vendorBillId)], ['vendor_on_hold', [w.a.vendorBillId]]);
    assert.equal(JSON.stringify(res).includes(agent.xml), false);
  }
  assert.equal(w.dump(), before);
  must(setCreditorPaymentOptions(w.t.ctx, { vendorId: w.a.vendorId, paymentHold: null, idempotencyKey: w.k() }));
  assert.equal(xmlOf(must(agent.again())), agent.xml, 'lifted: the same bytes');
});

test('the stored file of a run paid or discarded since does not come out again either', () => {
  for (const [end, error] of [
    [(w, batchId) => must(discardPaymentBatch(w.t.ctx, { batchId, confirmation: true, idempotencyKey: w.k() })), 'batch_discarded'],
    [(w, batchId) => must(markBatchPaid(w.t.ctx, { batchId, confirmation: true, valueDate: DAY, idempotencyKey: w.k() })), 'already_paid'],
  ]) {
    const w = book();
    const run = must(w.run(w.a)).batchId;
    const agent = agentFile(w, run);
    end(w, run);
    assert.deepEqual([agent.again().error, agent.approve().error], [error, error]);
  }
});

test('taking the held bill out leaves the rest payable, also when two suppliers are on hold: no dead end', () => {
  const w = book();
  const c = postedBill(w.t, { grossMinor: 7000, seed: 'c', vendorName: 'Dritte Werkstatt AG' });
  must(setCreditorBankProfile(w.t.ctx, { vendorId: c.vendorId, iban: MAIN_IBAN, idempotencyKey: 'pc' }));
  const draft = must(w.run(w.a, w.b, c)).batchId;
  w.hold(w.a);
  w.hold(w.b, 'Rechnung bestritten');
  assert.equal(w.file(draft).held.length, 2);
  const second = must(w.take(draft, w.a));
  assert.equal(w.file(second.batchId).error, 'vendor_on_hold', 'the second hold still counts');
  const third = must(w.take(second.batchId, w.b));
  const xml = Buffer.from(must(w.file(third.batchId)).xmlBase64, 'base64').toString('utf8');
  assert.match(xml, /Dritte Werkstatt AG/);
  assert.doesNotMatch(xml, /Malerei|Zweite/);
  assert.match(xml, /<CtrlSum>70\.00<\/CtrlSum>/);
  // Nobody gets a held bill into a NEW run through this door.
  assert.equal(w.run(w.a).error, 'vendor_on_hold');
});

test('money that already left is booked: a hold set after the file never stops «paid» or a bank status report', () => {
  const w = book();
  const run = must(w.run(w.a, w.b)).batchId;
  must(w.file(run));
  w.hold(w.a);
  must(markBatchPaid(w.t.ctx, { batchId: run, confirmation: true, valueDate: DAY, idempotencyKey: w.k() }));

  const v = book();
  const other = must(v.run(v.a, v.b)).batchId;
  must(v.file(other));
  v.hold(v.a);
  const batch = must(getPaymentBatch(v.t.ctx, { batchId: other })).batch;
  const e2e = batch.items.find((i) => i.vendorId === v.b.vendorId).endToEndId;
  const xml = `<?xml version="1.0" encoding="UTF-8"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.002.001.10"><CstmrPmtStsRpt><GrpHdr><MsgId>ERF-1</MsgId><CreDtTm>2026-07-20T08:00:00</CreDtTm></GrpHdr><OrgnlGrpInfAndSts><OrgnlMsgId>${batch.msgId}</OrgnlMsgId><OrgnlMsgNmId>pain.001.001.09</OrgnlMsgNmId><GrpSts>PART</GrpSts></OrgnlGrpInfAndSts><OrgnlPmtInfAndSts><OrgnlPmtInfId>${batch.pmtInfId}</OrgnlPmtInfId><TxInfAndSts><OrgnlEndToEndId>${e2e}</OrgnlEndToEndId><TxSts>RJCT</TxSts><StsRsnInf><Rsn><Cd>AC01</Cd></Rsn></StsRsnInf></TxInfAndSts></OrgnlPmtInfAndSts></CstmrPmtStsRpt></Document>`;
  const report = must(importPain002(v.t.ctx, { xml, idempotencyKey: v.k() }));
  assert.equal(report.actions[0].action, 'taken_out_of_run');
  const rest = must(getPaymentBatch(v.t.ctx, { batchId: report.actions[0].newBatchId })).batch;
  assert.deepEqual(rest.items.map((i) => i.vendorBillId), [v.a.vendorBillId], 'the accepted transfer stays in the run');
});

test('a hold survives a merge of two suppliers that both have an IBAN, and the survivor lifts it', () => {
  const w = book();
  const merge = () => mergeContacts(w.t.ctx, { sourceId: w.a.vendorId, targetId: w.b.vendorId, idempotencyKey: w.k() });
  const draft = must(w.run(w.a)).batchId;
  w.hold(w.a);
  assert.equal(merge().error, 'contact_in_open_payment_batch', 'an open run keeps its supplier');
  must(discardPaymentBatch(w.t.ctx, { batchId: draft, idempotencyKey: w.k() }));
  must(merge());
  assert.equal(must(getCreditorBankProfile(w.t.ctx, { vendorId: w.b.vendorId })).bankProfile.paymentHold, 'Mangel am Bau');
  assert.equal(w.run(w.a).error, 'vendor_on_hold');
  assert.equal(w.run(w.b).error, 'vendor_on_hold');
  must(setCreditorPaymentOptions(w.t.ctx, { vendorId: w.b.vendorId, paymentHold: null, idempotencyKey: w.k() }));
  must(w.file(must(w.run(w.a, w.b)).batchId));
});

test('a merge keeps the survivor\'s own reason when both suppliers are on hold', () => {
  const w = book();
  w.hold(w.a, 'Mangel am Bau');
  w.hold(w.b, 'Rechnung bestritten');
  must(mergeContacts(w.t.ctx, { sourceId: w.a.vendorId, targetId: w.b.vendorId, idempotencyKey: w.k() }));
  assert.equal(must(getCreditorBankProfile(w.t.ctx, { vendorId: w.b.vendorId })).bankProfile.paymentHold, 'Rechnung bestritten');
});

test('a hold is one book\'s own: the same supplier name in another book is paid', () => {
  const w = book();
  const other = book();
  w.hold(w.a);
  must(other.file(must(other.run(other.a)).batchId));
  assert.equal(generatePain001(w.t.ctx, { batchId: 'unknown', idempotencyKey: w.k() }).error, 'not_found');
});

test('generation 41: an existing book keeps paying a held supplier (off), a stored choice stays, a replay changes nothing', () => {
  const change = SETTING_DEFAULT_CHANGES.find((c) => c.key === KEY);
  assert.deepEqual([change.from, change.to], ['off', 'honor']);
  const step = DATA_MIGRATIONS.find((m) => m.generation === change.generation);
  assert.ok(step.name.startsWith(`u3-default-pin-${KEY}`));
  assert.ok(SCHEMA_GENERATION >= change.generation);
  const dir = mkdtempSync(join(tmpdir(), 'till-hold-'));
  const file = join(dir, 'till.db');
  try {
    new SqliteStore({ location: file }).close();
    const raw = new Database(file);
    registerAccessGate(raw);
    const ws = raw.prepare("INSERT INTO workspace (id, name, base_currency, fiscal_year_start, created_at) VALUES (?, ?, 'CHF', '01-01', '2026-07-19T00:00:00.000Z')");
    ws.run('ws_follow', 'Schreinerei Lindenhalde GmbH');
    ws.run('ws_chosen', 'Atelier Rebberg');
    raw.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES ('ws_chosen', ?, '\"honor\"', '2026-07-19T00:00:00.000Z', 'owner')").run(KEY);
    raw.pragma(`user_version = ${change.generation - 1}`);
    raw.close();
    const store = new SqliteStore({ location: file });
    try {
      const rows = () => JSON.stringify(store.db.prepare('SELECT workspace_id, value_json FROM workspace_setting WHERE key = ? ORDER BY workspace_id').all(KEY));
      const once = rows();
      assert.equal(once, JSON.stringify([{ workspace_id: 'ws_chosen', value_json: '"honor"' }, { workspace_id: 'ws_follow', value_json: '"off"' }]));
      step.apply(store.db);
      assert.equal(rows(), once);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
