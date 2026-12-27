// A05 configureVat / seedTaxCodes / upsert / deactivate / setAccountTaxDefault / reads.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  seedTaxCodes,
  configureVat,
  getVatConfig,
  listTaxCodes,
  upsertTaxCode,
  deactivateTaxCode,
  reactivateTaxCode,
  setAccountTaxDefault,
} from '../../dist/core/vat/index.js';
import { createAccount, updateAccount } from '../../dist/core/accounts/index.js';
import { setup } from './support.mjs';

test('seedTaxCodes is idempotent: a second seed adds nothing, no duplicates', () => {
  const { ctx } = setup({ registered: true, seed: false });
  const first = seedTaxCodes(ctx);
  assert.equal(first.ok, true);
  assert.equal(first.seeded.length, 14, "13 codes plus AUSLAND0 (D232 S3a)");
  const second = seedTaxCodes(ctx);
  assert.equal(second.seeded.length, 0, 'nothing new on re-seed');
  assert.equal(listTaxCodes(ctx).taxCodes.length, 14);
});

test('configureVat writes method/timing/registration and reflects it in getVatConfig', () => {
  const { ctx } = setup({ registered: false });
  const res = configureVat(ctx, { method: 'effektiv', timing: 'soll', registered: true, vatNumber: 'CHE-123.456.788 MWST', idempotencyKey: 'c1' });
  assert.equal(res.ok, true);
  assert.equal(res.config.method, 'effektiv');
  assert.equal(res.config.timing, 'soll');
  assert.equal(res.config.registered, true);
  assert.equal(res.config.vatNumber, 'CHE-123.456.788 MWST');
  // Enabling MWST with no codes seeds the default set.
  assert.equal(getVatConfig(ctx).ok, true);
  assert.equal(listTaxCodes(ctx).taxCodes.length, 14);
});

test('configureVat rejects a malformed vatNumber', () => {
  const { ctx } = setup({ registered: false });
  const res = configureVat(ctx, { method: 'effektiv', timing: 'soll', registered: true, vatNumber: 'CHE-123456789', idempotencyKey: 'c1' });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'invalid_vat_number');
});

test('configureVat rejects an off-ladder rate and an out-of-bound rate (N-rate model, no two-rate cap)', () => {
  const { ctx } = setup({ registered: false });
  // 1.1.2025 law: more than two Saldosteuersätze are allowed, so three valid rates are accepted.
  const three = configureVat(ctx, {
    method: 'saldo', timing: 'soll', registered: true, idempotencyKey: 'c0',
    saldoRates: [{ rateBp: 620 }, { rateBp: 680 }, { rateBp: 300 }],
  });
  assert.equal(three.ok, true, 'the old "at most two" cap is gone');

  const offLadder = configureVat(ctx, {
    method: 'saldo', timing: 'soll', registered: true, idempotencyKey: 'c1',
    saldoRates: [{ rateBp: 650 }],
  });
  assert.equal(offLadder.error, 'invalid_saldo_rate', 'a rate not on the ESTV ladder is rejected');

  const tooHigh = configureVat(ctx, {
    method: 'saldo', timing: 'soll', registered: true, idempotencyKey: 'c2',
    saldoRates: [{ rateBp: 900 }],
  });
  assert.equal(tooHigh.error, 'invalid_saldo_rate', 'a rate above the 8.1% Normalsatz is rejected');
});

test('configureVat persists the saldo rates with their ESTV Ziffern (323/333 by position)', () => {
  const { ctx } = setup({ registered: false });
  configureVat(ctx, {
    method: 'saldo', timing: 'soll', registered: true, idempotencyKey: 'c1',
    saldoRates: [{ rateBp: 620 }, { rateBp: 680 }],
  });
  const cfg = getVatConfig(ctx).config;
  assert.equal(cfg.saldoRates.length, 2);
  assert.deepEqual(cfg.saldoRates[0], { position: 1, rateBp: 620, formLine: '323' });
  assert.deepEqual(cfg.saldoRates[1], { position: 2, rateBp: 680, formLine: '333' });
});

test('configureVat is idempotent on its key', () => {
  const { ctx } = setup({ registered: false });
  const a = configureVat(ctx, { method: 'effektiv', timing: 'ist', registered: true, idempotencyKey: 'same' });
  const b = configureVat(ctx, { method: 'effektiv', timing: 'ist', registered: true, idempotencyKey: 'same' });
  assert.deepEqual(a.config, b.config);
});

test('upsertTaxCode adds a new code and edits an existing one', () => {
  const { ctx } = setup({ registered: true });
  const add = upsertTaxCode(ctx, { code: 'UST77', kind: 'output', rateBp: 770, formLine: '303', label: 'Legacy 7.7%', idempotencyKey: 'u1' });
  assert.equal(add.ok, true);
  const codes = listTaxCodes(ctx, { includeArchived: true }).taxCodes;
  assert.ok(codes.find((c) => c.code === 'UST77' && c.rateBp === 770));

  const edit = upsertTaxCode(ctx, { code: 'UST77', kind: 'output', rateBp: 770, formLine: '302', label: 'Legacy 7.7% (edited)', idempotencyKey: 'u2', ifExists: 'replace' });
  assert.equal(edit.ok, true);
  assert.equal(listTaxCodes(ctx, { includeArchived: true }).taxCodes.find((c) => c.code === 'UST77').formLine, '302');
});

test('deactivateTaxCode archives (never deletes); the code drops from the active list but is kept', () => {
  const { ctx, store, workspaceId } = setup({ registered: true });
  const res = deactivateTaxCode(ctx, { code: 'UST38' });
  assert.equal(res.ok, true);
  assert.ok(!listTaxCodes(ctx).taxCodes.find((c) => c.code === 'UST38'), 'archived code is gone from the active list');
  assert.ok(listTaxCodes(ctx, { includeArchived: true }).taxCodes.find((c) => c.code === 'UST38'), 'but the row is preserved');
  const stillThere = store.db.prepare('SELECT active FROM tax_code WHERE workspace_id = ? AND code = ?').get(workspaceId, 'UST38');
  assert.equal(stillThere.active, 0);
});

test('reactivateTaxCode brings an archived code back onto the active list (the mirror of deactivate)', () => {
  const { ctx, store, workspaceId } = setup({ registered: true });
  deactivateTaxCode(ctx, { code: 'UST38' });
  assert.ok(!listTaxCodes(ctx).taxCodes.find((c) => c.code === 'UST38'), 'precondition: archived');

  const res = reactivateTaxCode(ctx, { code: 'UST38' });
  assert.equal(res.ok, true);
  assert.ok(listTaxCodes(ctx).taxCodes.find((c) => c.code === 'UST38'), 'the code is back on the active list');
  const flag = store.db.prepare('SELECT active FROM tax_code WHERE workspace_id = ? AND code = ?').get(workspaceId, 'UST38');
  assert.equal(flag.active, 1);
});

test('reactivateTaxCode is idempotent (already-active stays active) and not_found on an absent code', () => {
  const { ctx } = setup({ registered: true });
  // UST38 is seeded active; reactivating it again is a no-op that still returns ok.
  const again = reactivateTaxCode(ctx, { code: 'UST38' });
  assert.equal(again.ok, true);
  assert.equal(listTaxCodes(ctx).taxCodes.filter((c) => c.code === 'UST38').length, 1, 'no duplicate row');

  const missing = reactivateTaxCode(ctx, { code: 'NOPE' });
  assert.equal(missing.ok, false);
  assert.equal(missing.error, 'not_found');
});

test('reactivateTaxCode is H-TENANT isolated: a co-tenant cannot un-archive another workspace code', () => {
  // Two workspaces in the SAME database (shared store + ids), per the support docstring: a fresh
  // setup() would be two independent DBs, a trap that passes even with the workspace filter deleted.
  const a = setup({ registered: true });
  const b = setup({ registered: true, store: a.store, ids: a.ids });
  a.store.db.prepare('UPDATE tax_code SET active = 0 WHERE workspace_id = ? AND code = ?').run(a.workspaceId, 'UST38');

  // Workspace b reactivating UST38 must touch only its own row.
  const res = reactivateTaxCode(b.ctx, { code: 'UST38' });
  assert.equal(res.ok, true);
  const aFlag = a.store.db.prepare('SELECT active FROM tax_code WHERE workspace_id = ? AND code = ?').get(a.workspaceId, 'UST38');
  assert.equal(aFlag.active, 0, "another workspace's archived code stays archived");
});

test('setAccountTaxDefault writes and clears an account default, validating the code', () => {
  const { ctx, store, workspaceId } = setup({ registered: true });
  const acc = store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, '3200');
  const set = setAccountTaxDefault(ctx, { accountId: acc.id, taxCode: 'UST81' });
  assert.equal(set.ok, true);
  assert.equal(store.db.prepare('SELECT vat_code_default AS d FROM account WHERE id = ?').get(acc.id).d, 'UST81');

  const bad = setAccountTaxDefault(ctx, { accountId: acc.id, taxCode: 'NOPE' });
  assert.equal(bad.error, 'unknown_tax_code');

  const clear = setAccountTaxDefault(ctx, { accountId: acc.id, taxCode: null });
  assert.equal(clear.ok, true);
  assert.equal(store.db.prepare('SELECT vat_code_default AS d FROM account WHERE id = ?').get(acc.id).d, null);
});

test('tax-code write verbs are gated by needs_vat_registration before MWST is enabled', () => {
  const { ctx, store, workspaceId } = setup({ registered: false });
  const acc = store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, '3200');
  assert.equal(upsertTaxCode(ctx, { code: 'X', kind: 'output', rateBp: 100, formLine: '301', idempotencyKey: 'u' }).error, 'needs_vat_registration');
  assert.equal(deactivateTaxCode(ctx, { code: 'UST81' }).error, 'needs_vat_registration');
  assert.equal(setAccountTaxDefault(ctx, { accountId: acc.id, taxCode: null }).error, 'needs_vat_registration');
});

test('A05 tripwire: the vat surface exposes no delete verb (codes archive, never delete)', async () => {
  const vat = await import('../../dist/core/vat/index.js');
  for (const name of Object.keys(vat).filter((k) => typeof vat[k] === 'function')) {
    assert.ok(!/delete|remove|drop/i.test(name), `vat surface must expose no delete verb, found: ${name}`);
  }
});

test('erf-V8: an archived code is no new proposal of an account, and archiving names the accounts that still propose it', () => {
  const { ctx } = setup({ registered: true });
  const id = (number) => ctx.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, number).id;
  const proposal = (number) => ctx.store.db.prepare('SELECT vat_code_default AS c FROM account WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, number).c;
  assert.equal(setAccountTaxDefault(ctx, { accountId: id('3400'), taxCode: 'UST26' }).ok, true);
  const gone = deactivateTaxCode(ctx, { code: 'UST26' });
  assert.equal(gone.ok, true);
  assert.ok(gone.stillProposedBy.some((a) => a.number === '3400' && a.accountId === id('3400')), JSON.stringify(gone));
  assert.equal(proposal('3400'), 'UST26', 'never taken away in silence: a booking without the tax would be worse');
  const before = proposal('3200');
  for (const r of [
    setAccountTaxDefault(ctx, { accountId: id('3200'), taxCode: 'UST26' }),
    updateAccount(ctx, { accountId: id('3200'), vatCodeDefault: 'UST26' }),
    createAccount(ctx, { number: '3499', name: 'Probe', type: 'income', vatCodeDefault: 'UST26' }),
  ]) {
    assert.deepEqual([r.ok, r.error, r.taxCode], [false, 'archived_tax_code', 'UST26']);
  }
  assert.equal(proposal('3200'), before);
  assert.equal(updateAccount(ctx, { accountId: id('3400'), name: 'Dienstleistungen', vatCodeDefault: 'UST26' }).ok, true, 'a form that sends back what stands can still rename');
  assert.equal(reactivateTaxCode(ctx, { code: 'UST26' }).ok, true);
  assert.equal(setAccountTaxDefault(ctx, { accountId: id('3200'), taxCode: 'UST26' }).ok, true);
});

test('erf-V8: a second company keeps its own codes: its archived code refuses nothing here, its accounts are not named', () => {
  const mine = setup({ registered: true });
  const theirs = setup({ registered: true });
  const db = mine.ctx.store.db;
  // The other book's rows, in this store: UST26 archived there, and an account that proposes it.
  const other = 'ws-other';
  db.exec('PRAGMA foreign_keys = OFF');
  const put = (table, row) => {
    const cols = Object.keys(row);
    db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => row[c]));
  };
  const from = theirs.ctx.store.db;
  const code = from.prepare("SELECT * FROM tax_code WHERE workspace_id = ? AND code = 'UST26'").get(theirs.ctx.workspaceId);
  const account = from.prepare("SELECT * FROM account WHERE workspace_id = ? AND number = '3400'").get(theirs.ctx.workspaceId);
  // First in the table, so a read that forgot the company would meet it before our own.
  put('tax_code', { rowid: -1, ...code, id: 'a-code', workspace_id: other, code: 'UST26', active: 0 });
  put('account', { ...account, id: 'x-account', workspace_id: other, number: '9977', vat_code_default: 'UST26' });
  const id = db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '3200'").get(mine.ctx.workspaceId).id;
  assert.equal(setAccountTaxDefault(mine.ctx, { accountId: id, taxCode: 'UST26' }).ok, true);
  const gone = deactivateTaxCode(mine.ctx, { code: 'UST26' });
  assert.equal(gone.stillProposedBy.some((a) => a.number === '9977'), false);
  assert.ok(gone.stillProposedBy.some((a) => a.number === '3200'));
});

test('erf-V10: the start day is a real day, a change without it keeps it, null clears it', () => {
  const { ctx } = setup({ registered: true });
  const base = { code: 'NEU81', kind: 'output', rateBp: 810, formLine: '303', label: 'Neu' };
  const stands = () => ctx.store.db.prepare("SELECT valid_from AS d FROM tax_code WHERE workspace_id = ? AND code = 'NEU81'").get(ctx.workspaceId)?.d;
  for (const validFrom of ['31.12.2027', '2027-02-30', '2027-01-01T00:00:00Z', 2027]) {
    const no = upsertTaxCode(ctx, { ...base, validFrom });
    assert.deepEqual([no.ok, no.error, no.field], [false, 'invalid_input', 'validFrom'], String(validFrom));
  }
  assert.equal(stands(), undefined);
  assert.equal(upsertTaxCode(ctx, { ...base, validFrom: '2027-01-01' }).ok, true);
  assert.equal(upsertTaxCode(ctx, { ...base, label: 'Normalsatz neu' }).ok, true);
  assert.equal(stands(), '2027-01-01');
  assert.equal(upsertTaxCode(ctx, { ...base, validFrom: null }).ok, true);
  assert.equal(stands(), null);
  // A stored oddity of an old import does not block the row it stands on.
  ctx.store.db.prepare("UPDATE tax_code SET valid_from = '01.01.2027' WHERE workspace_id = ? AND code = 'NEU81'").run(ctx.workspaceId);
  assert.equal(upsertTaxCode(ctx, { ...base, label: 'x', validFrom: '01.01.2027' }).ok, true);
});
