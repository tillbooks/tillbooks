/**
 * A11 US-A11.15 (D232, slice S3a): `invoices.default_revenue_account` replaces the constant 3200 as the
 * account a line without an item books, in the invoice poster, in time billing and in the retainer draw,
 * and the two generators take the tax code from THAT account's `vat_code_default`. The default equals
 * today's constant, so a book that never touches the key posts exactly as before. Fixtures are synthetic.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { seedTaxCodes } from '../../dist/core/vat/index.js';
import { getAction } from '../../dist/api/registry.js';
import { settingsSet, getSetting } from '../../dist/core/settings/settings.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

const AT = '2026-07-16T00:00:00.000Z';

/** Store the key the way a person's settings_set leaves it (the generators' worlds run as the agent seat). */
function storeKey(store, workspaceId, value) {
  store.db
    .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
    .run(workspaceId, 'invoices.default_revenue_account', JSON.stringify(value), AT, 'user_1');
}

function invoiceWorld() {
  const clock = fixedClock(AT);
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  const workspaceId = createWorkspace({ store, clock, ids }, { name: 'Atelier Feldmann GmbH' }).workspaceId;
  pinLegacyIssue(store.db, workspaceId); // Verkauf S1a (D232): an existing book (U3), this suite is not about the preflight
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids });
  seedTaxCodes(ctx);
  store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll' WHERE id = ?").run(workspaceId);
  store.db
    .prepare(
      `INSERT INTO contact (id, workspace_id, party_role, name, default_currency, payment_terms_days, created_at)
       VALUES ('ct_af', ?, 'customer', 'Atelier Feldmann GmbH', 'CHF', 30, ?)`,
    )
    .run(workspaceId, AT);
  const run = (verb, input) => getAction(verb).run(ctx, { workspaceId, ...input });
  return { ctx, store, workspaceId, run };
}

/** The account numbers the revenue (credit) legs of an invoice's entry booked. */
function revenueAccounts(store, documentId) {
  return store.db
    .prepare(
      `SELECT a.number AS number FROM document d JOIN journal_line l ON l.entry_id = d.posted_entry_id
         JOIN account a ON a.id = l.account_id
        WHERE d.id = ? AND l.credit_minor > 0 AND a.number LIKE '3%' ORDER BY a.number`,
    )
    .all(documentId)
    .map((r) => r.number);
}

function issueFree(w, key) {
  const draft = w.run('create_document', { type: 'invoice', contactId: 'ct_af', lines: [{ description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }] });
  assert.equal(draft.ok, true, JSON.stringify(draft));
  const issued = w.run('issue_invoice', { invoiceId: draft.document.id, idempotencyKey: key });
  assert.equal(issued.ok, true, JSON.stringify(issued));
  return draft.document.id;
}

test('the default is the old constant: an untouched book books a free line to 3200, with no stored row', () => {
  const w = invoiceWorld();
  assert.equal(getSetting(w.ctx, 'invoices.default_revenue_account'), '3200');
  assert.deepEqual(revenueAccounts(w.store, issueFree(w, 'd-1')), ['3200']);
  // S1a's own U3 rows (the legacy issue pin) are another key's; this key writes none.
  assert.equal(
    w.store.db.prepare("SELECT COUNT(*) AS n FROM workspace_setting WHERE workspace_id = ? AND key = 'invoices.default_revenue_account'").get(w.workspaceId).n,
    0,
    'no U3 row',
  );
});

test('settings_set takes an active class-3 income account and refuses anything else with invalid_account', () => {
  const w = invoiceWorld();
  const refuse = (value, key) => settingsSet(w.ctx, { key: 'invoices.default_revenue_account', value, idempotencyKey: key });
  assert.equal(refuse('9999', 'k1').error, 'invalid_account', 'no such account');
  assert.equal(refuse('1100', 'k2').error, 'invalid_account', 'an asset is not revenue');
  w.store.db.prepare("UPDATE account SET archived = 1 WHERE workspace_id = ? AND number = '3600'").run(w.workspaceId);
  assert.equal(refuse('3600', 'k3').error, 'invalid_account', 'an archived account');
  const set = refuse('3400', 'k4');
  assert.equal(set.ok, true, JSON.stringify(set));
  assert.deepEqual(revenueAccounts(w.store, issueFree(w, 'd-2')), ['3400'], 'a free line now books 3400');
});

test('an invoice issued under 3200 keeps its stamp when the key moves to 3400 (use-snap-account)', () => {
  const w = invoiceWorld();
  const first = issueFree(w, 'd-3');
  storeKey(w.store, w.workspaceId, '3400');
  const stamped = w.store.db
    .prepare('SELECT a.number AS number FROM document_line l JOIN account a ON a.id = l.revenue_account_id WHERE l.document_id = ?')
    .get(first);
  assert.equal(stamped.number, '3200', 'the issued line keeps the account it booked');
});

test('a key naming an account that is gone refuses missing_account naming the value and the key; nothing posts', () => {
  const w = invoiceWorld();
  storeKey(w.store, w.workspaceId, '3999');
  const draft = w.run('create_document', { type: 'invoice', contactId: 'ct_af', lines: [{ description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }] });
  const issued = w.run('issue_invoice', { invoiceId: draft.document.id, idempotencyKey: 'd-4' });
  assert.equal(issued.error, 'missing_account');
  assert.equal(issued.account, '3999');
  assert.equal(issued.setting, 'invoices.default_revenue_account');
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(w.workspaceId).n, 0);
});

test('critic MAJOR 1: the key set to 3400, then 3400 archived: issue refuses account_archived, zero journal rows', () => {
  const w = invoiceWorld();
  assert.equal(settingsSet(w.ctx, { key: 'invoices.default_revenue_account', value: '3400', idempotencyKey: 'a-1' }).ok, true);
  w.store.db.prepare("UPDATE account SET archived = 1 WHERE workspace_id = ? AND number = '3400'").run(w.workspaceId);
  const draft = w.run('create_document', { type: 'invoice', contactId: 'ct_af', lines: [{ description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }] });
  const issued = w.run('issue_invoice', { invoiceId: draft.document.id, idempotencyKey: 'a-2' });
  assert.equal(issued.ok, false);
  assert.equal(issued.error, 'account_archived');
  assert.equal(issued.account, '3400');
  assert.equal(issued.setting, 'invoices.default_revenue_account');
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(w.workspaceId).n, 0);
  assert.equal(w.store.db.prepare('SELECT number FROM document WHERE id = ?').get(draft.document.id).number, null, 'no number consumed');
});

// --- The generators -------------------------------------------------------------------------------

function genWorld(seed) {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, 'Atelier Feldmann GmbH', `${seed}-ws`);
  const call = (name, input) => getAction(name).run(deps, { workspaceId, ...input });
  assert.equal(call('vat_seed_defaults', {}).ok, true);
  const contact = call('create_contact', { partyRole: 'customer', name: 'Atelier Feldmann GmbH', idempotencyKey: `${seed}-c` });
  const project = call('project_create', { name: `Projekt ${seed}`, contactId: contact.contact.id, idempotencyKey: `${seed}-p` });
  assert.equal(call('rate_card_upsert', { scope: 'default', rateMinor: 15000, validFrom: '2026-01-01', idempotencyKey: `${seed}-r` }).ok, true);
  // Two distinct default codes, so the test can tell which account the code was read from.
  const setCode = (number, code) =>
    deps.store.db.prepare('UPDATE account SET vat_code_default = ? WHERE workspace_id = ? AND number = ?').run(code, workspaceId, number);
  setCode('3200', 'UST81');
  setCode('3400', 'UST26');
  storeKey(deps.store, workspaceId, '3400');
  return { deps, workspaceId, call, contactId: contact.contact.id, projectId: project.project.id };
}

const lineCodes = (w, invoiceId) =>
  w.deps.store.db.prepare('SELECT tax_code FROM document_line WHERE workspace_id = ? AND document_id = ?').all(w.workspaceId, invoiceId).map((r) => r.tax_code);

test('time billing takes the tax code from the key account (3400 -> UST26), not from 3200', () => {
  const w = genWorld('tb');
  const logged = w.call('time_log', { userId: 'user-f', projectId: w.projectId, startedAt: '2026-07-10T09:00:00.000Z', minutes: 60, idempotencyKey: 'tb-log' });
  assert.equal(logged.ok, true, JSON.stringify(logged));
  assert.equal(w.call('time_submit', { period: '2026-07', idempotencyKey: 'tb-sub' }).ok, true);
  assert.equal(w.call('time_approve', { entryIds: [logged.entry.id], idempotencyKey: 'tb-app' }).ok, true);
  const gen = w.call('billing_generate_invoice', { contactId: w.contactId, timeEntryIds: [logged.entry.id], idempotencyKey: 'tb-g' });
  assert.equal(gen.ok, true, JSON.stringify(gen));
  assert.deepEqual(lineCodes(w, gen.invoiceId ?? gen.document?.id), ['UST26']);
});

test('the retainer draw takes the tax code from the key account too', () => {
  const w = genWorld('rt');
  const ret = w.call('retainer_create', {
    contactId: w.contactId, projectId: w.projectId, period: 'monthly', feeRappen: 250000, includedHours: 1, rollover: false, startsOn: '2026-06-01', idempotencyKey: 'rt-c',
  });
  assert.equal(ret.ok, true, JSON.stringify(ret));
  const gen = w.call('retainer_generate_invoice', { retainerId: ret.retainer.id, periodKey: '2026-06', idempotencyKey: 'rt-g' });
  assert.equal(gen.ok, true, JSON.stringify(gen));
  assert.deepEqual(lineCodes(w, gen.invoiceId ?? gen.documentId ?? gen.document?.id), ['UST26']);
});
