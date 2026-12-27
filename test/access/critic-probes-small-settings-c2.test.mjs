/**
 * Non-author critic probes, round 2, for the small settings re-cut c (D291 / D304, rulings S6, S14, S15), 22.12.2026.
 * Each probe asserts the CORRECT behaviour, so a red probe is a finding (`docs/planning/critics/small-settings-c-code-critic-2.md`).
 *
 *  D-1  The copy keeps an owner who does not lapse (the `last_owner` rail), also when the first owner has a last day.
 *  D-2  The history row of `automation.scheduler` says why it is off, not that the source holds that value.
 *  D-3  A live value that does not fit the older books: the restore names the key (or the books still compute right).
 *  D-4  A live value that names a row the backup lacks: a clean refusal that names the key, nothing minted.
 *  D-5  The agent switches `automation.scheduler` on by no route, in the source and in the copy.
 *  D-6  The switch stops the bank download, the receipt folder and the rule miner; with the default each runs.
 *  D-7  The settings that live in a table of their own and follow the source.
 *  D-8  Each standing permission of round 1 lands off on its own, whatever the source says now.
 *  D-9  The owner switches the scheduler on in the copy and it works there again.
 *
 * Synthetic by construction: invented books in per-test temp directories (muster.example addresses).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { callTool } from '../../dist/api/mcp.js';
import { createScheduler } from '../../dist/api/scheduler.js';
import { getSetting } from '../../dist/core/settings/settings.js';
import { makeContext } from '../../dist/core/context.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { mintWorkspace, AT } from '../api/support.mjs';
import { createItem } from '../../dist/core/sales/index.js';
import { inventoryEnsureDefaultLocation, inventoryMove, inventoryValuationCreate } from '../../dist/core/inventory/index.js';
import { fixtureDb } from '../support/access-fixture.mjs';

const KEY = 'access.agent_restore';
let keys = 0;
const key = (p) => `c2-${p}-${++keys}`;
const run = (deps, actor, verb, input) => getAction(verb).run({ ...deps, actor }, input);
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 600)}`);
  return r;
}

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'till-c2-'));
  const mainDb = join(dir, 'main', 'till.db');
  mkdirSync(join(dir, 'main'), { recursive: true });
  const prevDb = process.env.TILL_DB_PATH;
  process.env.TILL_DB_PATH = mainDb;
  const store = new SqliteStore({ location: mainDb, clock: fixedClock(AT) });
  const deps = { store, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: /** @type {true} */ (true) };
  const b = mintWorkspace(deps, 'Beispiel GmbH', 'ws-b').workspaceId;
  must(run(deps, 'studio', 'invite_member', { workspaceId: b, email: 'k.b@muster.example', role: 'viewer', idempotencyKey: key('p') }), 'provision');
  const w = { dir, deps, store, b, backup: '' };
  w.call = (actor, verb, input, ws = b) => run(deps, actor, verb, { workspaceId: ws, ...input });
  w.takeBackup = () => (w.backup = must(w.call('studio', 'create_backup', { idempotencyKey: key('bk') }), 'backup').artifactRef);
  w.set = (k, value) => must(w.call('studio', 'settings_set', { key: k, value, idempotencyKey: key('set') }), `${k} = ${value}`);
  w.reset = (k) => must(w.call('studio', 'settings_reset', { key: k, idempotencyKey: key('rs') }), `${k} reset`);
  w.agentRestore = (more = {}) => run(deps, 'agent', 'restore_backup', { source: w.backup, newWorkspaceName: `Kopie ${++keys}`, confirmed: true, reason: 'Stand prüfen', ...more });
  w.get = (ws, k) => getSetting(makeContext(store, { workspaceId: ws, actor: 'studio', clock: deps.clock, ids: deps.ids }), k);
  w.one = (sql, ...params) => store.db.prepare(sql).get(...params);
  w.memberOf = (ws, actor) => w.one('SELECT m.id FROM workspace_member m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = ? AND u.actor_id = ?', ws, actor)?.id;
  w.done = () => {
    store.close();
    if (prevDb === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = prevDb;
    rmSync(dir, { recursive: true, force: true });
  };
  return w;
}
const vat = (w) => must(w.call('studio', 'vat_configure', { method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: key('vat') }), 'vat');
const within = (fn) => () => {
  const w = world();
  try {
    fn(w);
  } finally {
    w.done();
  }
};

/** The agent in a role of its own, so it is no owner seat (what `define_role` and `set_role` are for). */
function narrowAgent(w, capabilities = ['read_master_data', 'manage_data_export']) {
  const role = must(w.call('studio', 'define_role', { name: 'Sicherung', capabilities, idempotencyKey: key('role') }), 'role').roleId;
  must(w.call('studio', 'set_role', { memberId: w.memberOf(w.b, 'agent'), role }), 'agent narrowed');
}
function seatEva(w) {
  const inv = must(w.call('studio', 'invite_member', { email: 'eva@muster.example', role: 'owner', idempotencyKey: key('i') }), 'invite');
  must(run(w.deps, 'eva', 'accept_invite', { token: inv.token, idempotencyKey: key('a') }), 'eva accepts');
}
/** The founder hands the book over: eva is a lasting owner, studio has a last day. */
function handedOver(w) {
  w.set(KEY, 'on');
  narrowAgent(w);
  seatEva(w);
  must(w.call('eva', 'set_member_expiry', { memberId: w.memberOf(w.b, 'studio'), expiresOn: '2099-12-31' }), 'a last day for studio');
  assert.equal(w.call('eva', 'set_member_expiry', { memberId: w.memberOf(w.b, 'eva'), expiresOn: '2099-12-31' }).error, 'last_owner', 'control: the source always keeps a lasting owner');
  w.takeBackup();
  return must(w.agentRestore(), 'agent restore').workspaceId;
}

test('D-1: the copy keeps an owner who does not lapse, as every book does', within((w) => {
  const ws = handedOver(w);
  const lasting = w.one("SELECT COUNT(*) AS n FROM workspace_member WHERE workspace_id = ? AND role = 'owner' AND expires_on IS NULL", ws).n;
  assert.ok(lasting >= 1, 'every owner of the copy lapses');
}));

test('D-1b: after the last day somebody can still repair the copy', within((w) => {
  const ws = handedOver(w);
  // The last day passes (memberships are compared with the wall clock, so the day is moved instead).
  fixtureDb(w.store).prepare("UPDATE workspace_member SET expires_on = '2026-01-01' WHERE workspace_id = ? AND expires_on IS NOT NULL").run(ws);
  const deps = { ...w.deps, identitySource: 'local_client', localFiles: { home: w.dir } };
  const tries = ['studio', 'eva'].map((who) => run(deps, who, 'invite_member', { workspaceId: ws, email: 'neu@muster.example', role: 'owner', idempotencyKey: key('n') }));
  assert.ok(tries.some((r) => r.ok), tries.map((r) => `${r.error} ${r.memberState ?? ''}`).join(', '));
}));

test('D-2: the history of the scheduler switch does not claim the source holds off', within((w) => {
  w.set(KEY, 'on');
  w.takeBackup();
  const ws = must(w.agentRestore(), 'agent restore').workspaceId;
  assert.equal(w.get(w.b, 'automation.scheduler'), 'on', 'control: the source runs');
  const [row] = must(w.call('studio', 'settings_history', { key: 'automation.scheduler' }, ws), 'history').changes;
  assert.equal(row.newValue, 'off');
  assert.doesNotMatch(row.reason, /value in force in the source book/, row.reason);
}));

const names = (r, k) => JSON.stringify(r).includes(k);
test('D-3: the stock account moved since the backup: a valuation in the copy does not count the stock twice', within((w) => {
  w.set(KEY, 'on');
  must(w.call('studio', 'create_account', { number: '1215', name: 'Vorräte neu', type: 'asset', idempotencyKey: key('ac') }), 'account');
  const ctxOf = (ws) => makeContext(w.store, { workspaceId: ws, actor: 'studio', clock: w.deps.clock, ids: w.deps.ids });
  const id = (n, ws = w.b) => w.one('SELECT id FROM account WHERE workspace_id = ? AND number = ?', ws, n).id;
  const post = (debit, credit) => must(w.call('studio', 'post_entry', { date: '2026-06-01', description: 'Lager', source: 'manual', idempotencyKey: key('pe'), lines: [{ account: id(debit), debit: 1000000 }, { account: id(credit), credit: 1000000 }] }), 'entry');
  // Stock worth CHF 10'000, held by the books on 1200 (an opening balance), no valuation posted yet.
  const itemId = must(createItem(ctxOf(w.b), { name: 'Ware', defaultUnitPriceMinor: 200000, trackStock: true, idempotencyKey: key('it') }), 'item').item.id;
  const locationId = must(inventoryEnsureDefaultLocation(ctxOf(w.b)), 'location').location.id;
  must(inventoryMove(ctxOf(w.b), { itemId, locationId, qty: 10, movementType: 'receipt', unitCostMinor: 100000, effectiveDate: '2026-06-01', idempotencyKey: key('mv') }), 'stock');
  post('1200', '2800');
  w.takeBackup();
  // Since then the person moved the stock to its new account and named that account in the setting.
  post('1215', '1200');
  assert.equal(w.call('studio', 'settings_set', { key: 'inventory.control_account', value: '1215', idempotencyKey: key('set') }).error, 'reason_required', 'what it costs is said first');
  must(w.call('studio', 'settings_set', { key: 'inventory.control_account', value: '1215', reason: 'Neues Konto', idempotencyKey: key('set') }), 'moved');
  const held = (ws) =>
    w.one(
      `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS v FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id IN (?, ?)`,
      ws, id('1200', ws), id('1215', ws),
    ).v;
  const draft = (ws) => inventoryValuationCreate(ctxOf(ws), { asOf: '2026-06-30', idempotencyKey: key('vc') });
  // The book whose stock account moved has two, and TILL books no valuation there (24.12.2026): what stands, stands.
  assert.equal(draft(w.b).error, 'several_stock_accounts');
  assert.equal(held(w.b), 1000000, 'control: the source holds the stock once');
  // The copy is the book before the move, and names the account of that day (J06 §12): it is valued, and counts nothing twice.
  const copy = must(w.agentRestore(), 'agent restore').workspaceId;
  assert.equal(w.get(copy, 'inventory.control_account'), '1200');
  const run = must(draft(copy), 'the copy can be valued').run;
  assert.deepEqual([run.totalValueRappen, held(copy)], [1000000, 1000000]);
}));

test('D-3b: a revenue account opened since: the copy can issue, or the answer names the setting; the owner repairs it', within((w) => {
  w.set(KEY, 'on');
  must(w.call('studio', 'vat_configure', { method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: key('vat') }), 'vat');
  w.takeBackup();
  must(w.call('studio', 'create_account', { number: '3450', name: 'Neue Erträge', type: 'income', idempotencyKey: key('ac') }), 'account');
  w.set('invoices.default_revenue_account', '3450');
  const r = must(w.agentRestore(), 'agent restore');
  const ws = r.workspaceId;
  const contact = must(w.call('studio', 'create_contact', { partyRole: 'customer', name: 'Muster AG', idempotencyKey: key('c') }, ws), 'contact').contact.id;
  const doc = must(w.call('studio', 'create_document', { type: 'invoice', contactId: contact, lines: [{ description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }], idempotencyKey: key('d') }, ws), 'draft').document.id;
  const issue = () => w.call('studio', 'transition_document', { documentId: doc, to: 'issued', idempotencyKey: key('t') }, ws);
  const first = issue();
  assert.equal(w.one("SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND status = 'posted'", ws).n, first.ok ? 1 : 0, 'never a guess: nothing is posted to another account');
  must(w.call('studio', 'settings_reset', { key: 'invoices.default_revenue_account', idempotencyKey: key('s') }, ws), 'the owner repairs it');
  must(issue(), 'issued after the repair');
  assert.ok(first.ok || names(r, 'invoices.default_revenue_account'), JSON.stringify(first));
}));

test('D-4: a setting that names a price list made since the backup: nothing half done, and a refusal names the setting', within((w) => {
  w.set(KEY, 'on');
  w.takeBackup();
  const made = must(w.call('studio', 'price_lists_upsert', { name: 'Shop', segment: 'shop', idempotencyKey: key('pl') }), 'price list');
  const list = w.one('SELECT id FROM price_list WHERE workspace_id = ? ORDER BY rowid DESC', w.b)?.id ?? made.priceListId;
  w.set('shop.price.source', `price_list:${list}`);
  const books = () => w.one('SELECT COUNT(*) AS n FROM workspace').n;
  const n = books();
  const r = w.agentRestore();
  assert.equal(books(), r.ok ? n + 1 : n, 'all or nothing');
  assert.ok(names(r, 'shop.price.source'), JSON.stringify(r));
}));

test('D-5: the agent switches the scheduler on by no route, in the source and in the copy', within((w) => {
  w.set(KEY, 'on');
  w.set('agent.settings_sections', 'agent,buchhaltung');
  w.set('agent.decide_proposals', 'decide');
  w.set('agent.decide_proposals_families', 'bank,settlement');
  w.set('agent.approve_on_owner_word', 'on');
  w.set('automation.scheduler', 'off');
  w.takeBackup();
  const ws = must(w.agentRestore(), 'agent restore').workspaceId;
  const mcp = (verb, input, book) => JSON.parse(callTool({ ...w.deps, actor: 'agent' }, verb, { workspaceId: book, ...input }).content[0].text);
  for (const book of [w.b, ws]) {
    for (const [verb, input] of [['settings_set', { key: 'automation.scheduler', value: 'on' }], ['settings_reset', { key: 'automation.scheduler' }]]) {
      assert.equal(w.call('agent', verb, { ...input, idempotencyKey: key('ag') }, book).error, 'human_only');
      const drafted = mcp(verb, { ...input, idempotencyKey: key('ag') }, book);
      const action = w.one("SELECT id FROM agent_action WHERE workspace_id = ? AND action_tool = ? AND status = 'pending' ORDER BY rowid DESC", book, verb)?.id;
      assert.ok(action !== undefined, `a Vorschlag waits: ${JSON.stringify(drafted).slice(0, 300)}`);
      for (const extra of [{}, { ownerWord: 'ja, mach das' }]) mcp('approve_drafted_action', { actionId: action, idempotencyKey: key('ap'), ...extra }, book);
      assert.equal(w.get(book, 'automation.scheduler'), 'off', verb);
    }
    const pack = must(w.call('studio', 'config_export', {}, book), 'export');
    const text = JSON.parse(JSON.stringify(pack.package ?? pack).replaceAll('"automation.scheduler":"off"', '"automation.scheduler":"on"'));
    mcp('config_apply', { package: text, confirm: true, idempotencyKey: key('ca') }, book);
    w.call('agent', 'config_apply', { package: text, confirm: true, idempotencyKey: key('ca') }, book);
    assert.equal(w.get(book, 'automation.scheduler'), 'off', 'config_apply');
  }
}));

for (const value of ['on', 'off']) {
  test(`D-6: automation.scheduler ${value}: the receipt folder, the bank step and the rule miner ${value === 'on' ? 'run' : 'rest'}`, async () => {
    const w = world();
    try {
      if (value === 'off') w.set('automation.scheduler', 'off');
      const folder = join(w.dir, 'TILL', 'Belegeingang');
      mkdirSync(folder, { recursive: true });
      const receipt = join(folder, 'beleg.pdf');
      writeFileSync(receipt, '%PDF-1.4\nsynthetic Beleg Bürobedarf CHF 84.50\n');
      w.set('files.belegeingang_scan', 'on');
      // An active connection whose fetch has nobody to run as: the attempt itself is the sign that the step ran.
      fixtureDb(w.store)
        .prepare("INSERT INTO ebics_connection (id, workspace_id, host_url, host_id, partner_id, user_id_ebics, state, created_at, updated_at) VALUES ('ebconn_x1', ?, 'https://ebics.example', 'SYNTH', 'PARTNER1', 'USER1', 'active', ?, ?)")
        .run(w.b, AT, AT);
      const mined = [];
      const db = w.store.db;
      const deps = { ...w.deps, localFiles: { home: w.dir } };
      const scheduler = createScheduler(deps, { runDue: () => mined.push('g01'), now: () => new Date('2026-07-16T12:00:00.000Z') });
      const folderReports = scheduler.belegeingangTickOnce();
      const bankReports = await scheduler.bankTickOnce();
      const captured = db.prepare('SELECT COUNT(*) AS n FROM stored_file WHERE workspace_id = ?').get(w.b).n;
      const attempts = db.prepare('SELECT COUNT(*) AS n FROM bank_auto_sync_run WHERE workspace_id = ?').get(w.b).n;
      // The miner has no row of its own on an empty book, so its read of the settings it needs is what tells.
      const seen = [];
      const prepare = db.prepare.bind(db);
      db.prepare = (sql) => (/bank_txn|journal_entry/.test(sql) && seen.push(sql), prepare(sql));
      try {
        createScheduler(deps, { runDue: () => {}, now: () => new Date('2026-07-16T12:00:00.000Z'), belegeingang: false, bankAutoSync: false, autobook: false, dauerbuchungen: false, recurringInvoices: false, retainerInvoices: false, assetAutoRun: false, settlementPull: false, procurement: false }).tickOnce();
      } finally {
        delete db.prepare;
      }
      if (value === 'on') {
        assert.deepEqual([folderReports.length, bankReports.length, captured, attempts], [1, 1, 1, 1], JSON.stringify({ folderReports, bankReports }));
        assert.ok(seen.length > 0, 'the miner looked');
      } else {
        assert.deepEqual([folderReports.length, bankReports.length, captured, attempts, seen.length], [0, 0, 0, 0, 0]);
        assert.ok(existsSync(receipt), 'the receipt stays where it is');
      }
    } finally {
      w.done();
    }
  });
}

test('D-7: a setting in a table of its own follows the source: matching window, negative stock, write-off ceiling', within((w) => {
  w.set(KEY, 'on');
  const say = (days, minus, ceiling) => {
    must(w.call('studio', 'set_camt_matching', { valueDateWindowDays: days, reviewThreshold: 'any', idempotencyKey: key('m') }), 'matching');
    must(w.call('studio', 'inventory_set_config', { allowNegativeStock: minus, idempotencyKey: key('n') }), 'negative stock');
    must(w.call('studio', 'set_write_off_threshold', { thresholdMinor: ceiling, idempotencyKey: key('w') }), 'ceiling');
  };
  say(30, true, 50000);
  w.takeBackup();
  say(2, false, 100);
  const ws = must(w.agentRestore(), 'agent restore').workspaceId;
  assert.deepEqual(
    [
      w.one('SELECT value_date_window_days AS v FROM camt_match_config WHERE workspace_id = ?', ws)?.v,
      w.one('SELECT allow_negative_stock AS v FROM inventory_config WHERE workspace_id = ?', ws)?.v,
      w.one('SELECT write_off_threshold_minor AS v FROM payment_config WHERE workspace_id = ?', ws)?.v,
    ],
    [2, 0, 100],
  );
}));

test('D-7b: the overdue buckets, one row per book as the five tables are, follow the source too', within((w) => {
  w.set(KEY, 'on');
  const buckets = (days) => must(w.call('studio', 'set_aging_bucket_config', { boundariesDays: days, idempotencyKey: key('ab') }), 'buckets');
  buckets([10, 20, 30]);
  w.takeBackup();
  buckets([30, 60, 90]);
  const ws = must(w.agentRestore(), 'agent restore').workspaceId;
  const of = (id) => w.one('SELECT boundaries_days_json AS v FROM aging_bucket_config WHERE workspace_id = ?', id)?.v;
  assert.equal(of(ws), of(w.b));
}));

test('D-8: a dial that is on in the source and was off in the backup lands off and is counted', within((w) => {
  w.set(KEY, 'on');
  w.takeBackup();
  must(w.call('studio', 'set_qr_auto_apply', { autoApply: true, idempotencyKey: key('qr') }), 'on since');
  const r = must(w.agentRestore(), 'agent restore');
  assert.equal(w.one('SELECT auto_apply AS v FROM qr_match_config WHERE workspace_id = ?', r.workspaceId)?.v ?? 0, 0);
  assert.equal(r.switchedOff.qr_match_config, 1, JSON.stringify(r.switchedOff));
}));

test('D-9: the owner switches the scheduler on in the copy and it works there; a source already off is not counted', within((w) => {
  w.set(KEY, 'on');
  w.set('automation.scheduler', 'off');
  w.takeBackup();
  const r = must(w.agentRestore(), 'agent restore');
  assert.equal(r.switchedOff['automation.scheduler'], undefined, 'it was off already');
  const driven = [];
  const scheduler = createScheduler(w.deps, { runDue: (ws) => driven.push(ws), bankAutoSync: false });
  scheduler.tickOnce();
  assert.deepEqual(driven, []);
  must(w.call('studio', 'settings_set', { key: 'automation.scheduler', value: 'on', idempotencyKey: key('s') }, r.workspaceId), 'the owner switches it on');
  scheduler.tickOnce();
  assert.deepEqual(driven, [r.workspaceId]);
}));
