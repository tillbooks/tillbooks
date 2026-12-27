// @ts-nocheck
/**
 * Non-author probes of the merge `claude/merge-access-2-c` (22.12.2026): what develop brought new, against what the
 * branch demands of every new thing. One company uses each new develop surface (saved statements with their history, an
 * Insights board, a checklist started over, price lists per segment and quantity, a merged contact, a set of items, the
 * group check), is backed up and restored beside itself and into a fresh install, and every row is compared with the
 * source's, references read by position. Then an agent's restore, and the served people of an instance role against
 * each read develop added. Invented from scratch: muster.example.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ACTIONS, getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { PAGE_READS, pageCapabilities } from '../../dist/core/access/pageReads.js';
import { settingDef } from '../../dist/core/settings/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { mintWorkspace } from '../api/support.mjs';
import { assign, call as callAs, rolesWorld, role, seat, served } from '../instance/support.mjs';

const AT = '2026-12-22T09:00:00.000Z';
/** The verbs develop added since the branch last met it. */
const NEW_READS = ['billing_link_check', 'closing_get', 'closing_overview', 'insights_ask', 'insights_board_get', 'insights_chart_data', 'insights_drill', 'insights_refresh_status', 'insights_suggestions', 'reports_history', 'turnover_entries'];
const NEW_WRITES = ['insights_board_arrange', 'insights_board_reset', 'insights_chart_add', 'insights_chart_remove', 'insights_chart_update', 'insights_marks_clear', 'insights_refresh_mark', 'reports_restore'];

let n = 0;
const key = (p = 'k') => `cma2-${p}-${++n}`;

function install(dir, name, ids = sequenceIdGen()) {
  const store = new SqliteStore({ location: join(dir, `${name}.db`), clock: fixedClock(AT) });
  return {
    store,
    clock: fixedClock(AT),
    ids,
    actor: 'studio',
    embedder: true,
    identitySource: 'local_client',
    localFiles: { home: dir },
    supportDir: join(dir, 'support'),
    backupDir: join(dir, 'backups'),
  };
}
const run = (deps, verb, input = {}) => getAction(verb).run(deps, input);
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 700)}`);
  return r;
}

/** One company that uses each new thing of develop. */
function company(deps, name = 'Muster Garten GmbH') {
  const { workspaceId: ws, accId } = mintWorkspace(deps, name, key('ws'));
  const c = (verb, input = {}, as = deps) => must(run(as, verb, { workspaceId: ws, ...input }), verb);
  const w = (verb, input = {}, as = deps) => c(verb, { ...input, idempotencyKey: key(verb) }, as);
  w('post_entry', { date: '2026-03-01', description: 'Barverkauf', source: 'manual', lines: [{ account: accId('1000'), debit: 50000 }, { account: accId('3200'), credit: 50000 }] });

  // F01: a saved Kontoblatt that names an account, changed twice, once put back; a list report with recipients in its history.
  const sheet = w('reports_save', { name: 'Kasse', source: 'general_ledger', statement: { period: { mode: 'moving', span: 'year', which: 'current' }, accountId: accId('1000') } }).report.id;
  w('reports_update', { reportId: sheet, patch: { name: 'Ertrag', statement: { period: { mode: 'fixed', from: '2026-01-01', to: '2026-12-31' }, accountId: accId('3200') } } });
  w('reports_restore', { reportId: sheet, version: 1, ifVersion: 2 });
  const list = w('reports_save', { name: 'Kontakte', source: 'contacts', columns: ['name'] }).report.id;
  w('reports_schedule', { reportId: list, schedule: { freq: 'monthly', at: '08:00', dayOfMonth: 1 }, recipients: ['buch@muster.example'] });

  // D303: the person's board, one chart from the agent (marked new).
  c('insights_chart_add', { chart: { measure: 'revenue', groupBy: 'account', title: 'Ertrag nach Konto' } });
  run({ ...deps, actor: 'agent' }, 'insights_chart_add', { workspaceId: ws, forPerson: 'studio', chart: { measure: 'liquidity' } });

  // G22: a month given up and started over: two runs of one period.
  const first = w('checklist_start', { templateId: 'month_close', period: '2026-10' }).runId;
  w('checklist_abandon', { runId: first, reason: 'Falscher Monat.' });
  const second = w('checklist_start', { templateId: 'month_close', period: '2026-10', restart: true }).runId;
  assert.notEqual(first, second);

  // D00: a segment list with a quantity step, a set of items, two contacts merged.
  const item = (label, minor) => w('create_item', { name: label, defaultUnitPriceMinor: minor }).item.id;
  const [set, a, b] = [item('Gartenpaket', 30000), item('Planung', 20000), item('Pflanzen', 10000)];
  w('item_components_set', { itemId: set, components: [{ itemId: a, quantityMilli: 1000 }, { itemId: b, quantityMilli: 2000 }] });
  for (const [segment, price] of [['Gastro', 9000], ['Handel', 8000]]) {
    const pl = w('price_lists_upsert', { name: `Liste ${segment}`, segment }).priceList.id;
    w('price_lists_set_price', { priceListId: pl, itemId: b, priceMinor: price, validFrom: '2026-01-01' });
    w('price_lists_set_price', { priceListId: pl, itemId: b, priceMinor: price - 1000, minQuantityMilli: 10000, validFrom: '2026-01-01' });
  }
  const contact = (label) => w('create_contact', { partyRole: 'customer', name: label }).contact.id;
  const [dup, kept] = [contact('Doppelt AG'), contact('Original AG')];
  c('update_contact', { contactId: kept, patch: { segments: ['Gastro', 'Handel'] } });
  w('contacts_merge', { sourceId: dup, targetId: kept });

  // The new settings, each off its default.
  const settings = { 'closing.due_days': 20, 'closing.step_review': 'off', 'files.personnel_relink': 'holder_only', 'migration.passiven_accounts': 'refuse', 'items.price.segment_order': 'lowest_price', 'reports.layout': 'tabs', 'reports.start_default': 'income', 'reports.zero_lines_default': 'hide', 'reports.closing_total': 'page', 'reports.negative_figures': 'sign' };
  for (const [k, value] of Object.entries(settings)) w('settings_set', { key: k, value });
  return { ws, accId, sheet, list, item: b, contact: kept, settings };
}

/** Tables that are not the company's to compare: who may, what ran, and the trail (its own suites). */
const APART = /^(idempotency|idempotency_args|backups|audit_log|audit_head|agent_dial|user|workspace_member|invite|api_token|member_owner_bound|member_revocation|sqlite_.*)$/;

/** Every row of the company, each id replaced by `table#position`, so two books compare whatever their ids are. */
function picture(db, ws) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((t) => t.name)
    .filter((t) => !APART.test(t) && db.pragma(`table_info("${t}")`).some((c) => c.name === 'workspace_id'));
  const rows = new Map(tables.map((t) => [t, db.prepare(`SELECT * FROM "${t}" WHERE workspace_id = ? ORDER BY rowid`).all(ws)]));
  const names = new Map([[ws, 'BOOK']]);
  for (const [t, all] of rows) all.forEach((r, i) => typeof r.id === 'string' && names.set(r.id, `${t}#${i}`));
  const read = (v) => (typeof v === 'string' ? v.replace(/[A-Za-z0-9_-]+/g, (tok) => names.get(tok) ?? tok) : v);
  return Object.fromEntries([...rows].filter(([, all]) => all.length > 0).map(([t, all]) => [t, all.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, read(v)])))]));
}

function inside(fn) {
  return () => {
    const dir = mkdtempSync(join(tmpdir(), 'till-cma2-'));
    const open = [];
    try {
      fn({ dir, open: (name) => (open.push(install(dir, name, sequenceIdGen())), open.at(-1)) });
    } finally {
      for (const d of open) d.store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

/** What a reader of the copy sees, by verb. */
function seen(deps, ws, sheetName, itemName) {
  const db = deps.store.db;
  const reports = must(run(deps, 'reports_list', { workspaceId: ws }), 'reports_list').reports;
  const sheet = reports.find((r) => r.name === sheetName);
  const number = (id) => db.prepare('SELECT number FROM account WHERE workspace_id = ? AND id = ?').get(ws, id)?.number;
  const history = must(run(deps, 'reports_history', { workspaceId: ws, reportId: sheet.id }), 'reports_history');
  const ran = must(run(deps, 'reports_run', { workspaceId: ws, reportId: sheet.id, idempotencyKey: key('run') }), 'reports_run');
  const stored = db.prepare('SELECT state FROM saved_report_versions WHERE workspace_id = ? AND report_id = ? ORDER BY version').all(ws, sheet.id).map((r) => number(JSON.parse(r.state).statement.accountId));
  const itemId = db.prepare('SELECT id FROM item WHERE workspace_id = ? AND name = ?').get(ws, itemName).id;
  const contactId = db.prepare("SELECT id FROM contact WHERE workspace_id = ? AND name = 'Original AG'").get(ws).id;
  const price = (quantityMilli) => must(run(deps, 'price_resolve', { workspaceId: ws, itemId, contactId, at: '2026-07-01', quantityMilli }), 'price_resolve').priceMinor;
  const board = must(run(deps, 'insights_board_get', { workspaceId: ws }), 'board');
  const month = must(run(deps, 'checklist_start', { workspaceId: ws, templateId: 'month_close', period: '2026-10', idempotencyKey: key('again') }), 'month');
  return {
    versions: history.versions?.length ?? history.history?.length,
    stored,
    statement: number(sheet.statement.accountId),
    ran: ran.ok,
    prices: [price(1000), price(10000)],
    charts: (board.charts ?? board.board).map((c) => [c.title ?? c.measure, c.mark ?? null]),
    monthCreated: month.created,
    overview: must(run(deps, 'closing_overview', { workspaceId: ws }), 'closing_overview').ok,
  };
}

test('each new thing of develop comes back whole, beside its book and in a fresh install', inside(({ open }) => {
  const home = open('home');
  const src = company(home);
  const before = picture(home.store.db, src.ws);
  for (const t of ['saved_reports', 'saved_report_versions', 'person_workspace_pref', 'checklist_run', 'price_list', 'item_component']) {
    assert.ok((before[t] ?? []).length > 0, `the company uses ${t}: ${Object.keys(before).join(' ')}`);
  }
  assert.equal(before.saved_report_versions.length, 5);
  const bundle = must(run(home, 'create_backup', { workspaceId: src.ws, idempotencyKey: key('bk') }), 'backup').artifactRef;
  const want = seen(home, src.ws, 'Kasse', 'Pflanzen');
  assert.deepEqual(want.stored, ['1000', '3200', '1000']);
  const fresh = open('fresh');
  mintWorkspace(fresh, 'Beispiel Velo AG', key('other')); // the fresh install has a company of its own, with ids that look alike
  for (const [where, deps] of [['beside', home], ['fresh', fresh]]) {
    const back = must(run(deps, 'restore_backup', { source: bundle, newWorkspaceName: `Kopie ${where}`, confirmed: true, idempotencyKey: key('rs') }), `restore ${where}`);
    const after = picture(deps.store.db, back.workspaceId);
    // G04 item 18: the one setting of this company that widens what an agent may do lands off and is listed; nothing else moves.
    const RELINK = 'files.personnel_relink';
    assert.deepEqual(after.restored_agent_power.map((r) => [r.kind, r.ref, r.was_json]), [['setting', RELINK, '"holder_only"']], where);
    assert.ok(!after.workspace_setting.some((r) => r.key === RELINK), where);
    delete after.restored_agent_power;
    const [was, now] = [before, after].map((p) => p.workspace_setting_change.map(({ id: _id, ...r }) => JSON.stringify(r)));
    assert.deepEqual(was.filter((r) => !now.includes(r)), [], `${where}: the history of the settings is whole`);
    assert.deepEqual(now.filter((r) => !was.includes(r)).map((r) => JSON.parse(r).key), [RELINK], `${where}: and says that this one was switched off`);
    const wanted = { ...before, workspace_setting: before.workspace_setting.filter((r) => r.key !== RELINK), workspace_setting_change: after.workspace_setting_change };
    const differs = Object.keys({ ...wanted, ...after }).filter((t) => JSON.stringify(wanted[t]) !== JSON.stringify(after[t]));
    const detail = differs.map((t) => `${t}: ${JSON.stringify(wanted[t])?.slice(0, 900)}\n   -> ${JSON.stringify(after[t])?.slice(0, 900)}`).join('\n');
    assert.deepEqual(differs, [], `${where}\n${detail}`);
    assert.deepEqual(seen(deps, back.workspaceId, 'Kasse', 'Pflanzen'), want, where);
  }
}));

/** Every row of the install outside the company `ws`, by table: what a restore may never move. */
function rest(db, ws) {
  const out = {};
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
    const cols = db.pragma(`table_info("${name}")`).map((c) => c.name);
    const own = name === 'workspace' ? 'id' : cols.includes('workspace_id') ? 'workspace_id' : null;
    const rows = own === null ? db.prepare(`SELECT * FROM "${name}"`).all() : db.prepare(`SELECT * FROM "${name}" WHERE "${own}" IS NOT ?`).all(ws);
    out[name] = new Set(rows.map((r) => JSON.stringify(r)));
  }
  return out;
}

test('a restore moves nothing outside its copy: the group and its check, the instance roles, every other company', inside(({ open }) => {
  const home = open('home');
  const src = company(home);
  const second = company(home, 'Muster Tochter AG');
  const groupId = must(run(home, 'group_set', { name: 'Muster Gruppe', parentCompanyId: src.ws, members: [second.ws], idempotencyKey: key('g') }), 'group').groupId;
  must(run(home, 'instance_role_define', { name: 'Betrieb', rights: ['operations_read'], idempotencyKey: key('ir') }), 'role');
  const check = (deps) => JSON.stringify(run(deps, 'group_check', { groupId }));
  const checked = check(home);
  assert.match(checked, /"ok":true/, checked.slice(0, 300));
  const bundle = must(run(home, 'create_backup', { workspaceId: src.ws, idempotencyKey: key('bk') }), 'backup').artifactRef;
  const before = rest(home.store.db, '');
  const back = must(run(home, 'restore_backup', { source: bundle, newWorkspaceName: 'Kopie', confirmed: true }), 'restore').workspaceId;
  const after = rest(home.store.db, back);
  // The company the backup was made from gets one line in its audit, so the head of that one chain moves on.
  const gone = Object.keys(before).flatMap((t) => [...before[t]].filter((r) => !after[t].has(r)).map((r) => [t, JSON.parse(r).workspace_id]));
  assert.deepEqual(gone, [['audit_head', src.ws]], 'a row changed or went');
  const lines = [...after.audit_log].filter((r) => !before.audit_log.has(r)).map((r) => JSON.parse(r)).map((r) => [r.workspace_id, r.action]);
  assert.deepEqual(lines, [[src.ws, 'restore_tried']]);
  const grew = Object.keys(before).filter((t) => after[t].size > before[t].size);
  // Tables without a company column grow by the copy's own children only.
  const fkOnly = grew.filter((t) => home.store.db.pragma(`foreign_key_list("${t}")`).length === 0);
  assert.deepEqual(fkOnly, [], `grew: ${grew.join(' ')}`);
  assert.equal(check(home), checked);
}));

test('no new setting of develop belongs to a computer or slips past the restore', () => {
  for (const k of ['closing.due_days', 'closing.step_review', 'files.personnel_relink', 'migration.passiven_accounts', 'items.price.segment_order', 'reports.layout', 'reports.start_default', 'reports.zero_lines_default', 'reports.closing_total', 'reports.negative_figures']) {
    const def = settingDef(k);
    assert.ok(def !== undefined, k);
    assert.notEqual(def.portable, 'computer', k);
    assert.notEqual(def.runtime, true, k);
  }
});

test('an agent restore: the new things come along, the new settings are the source book of today', inside(({ open }) => {
  const home = open('home');
  const src = company(home);
  must(run(home, 'invite_member', { workspaceId: src.ws, email: 'k.b@muster.example', role: 'viewer', idempotencyKey: key('p') }), 'provision');
  must(run(home, 'settings_set', { workspaceId: src.ws, key: 'access.agent_restore', value: 'on', idempotencyKey: key('g') }), 'grant');
  const bundle = must(run(home, 'create_backup', { workspaceId: src.ws, idempotencyKey: key('bk') }), 'backup').artifactRef;
  for (const k of ['files.personnel_relink', 'items.price.segment_order']) must(run(home, 'settings_reset', { workspaceId: src.ws, key: k, idempotencyKey: key('r') }), k);
  const { identitySource: _i, localFiles: _l, ...face } = home;
  const back = must(run({ ...face, actor: 'agent' }, 'restore_backup', { source: bundle, newWorkspaceName: 'Kopie Agent', confirmed: true, reason: 'Stand prüfen', idempotencyKey: key('ar') }), 'agent restore');
  const value = (k) => must(run(home, 'settings_get', { workspaceId: back.workspaceId, key: k }), k).setting?.value;
  assert.equal(value('files.personnel_relink'), 'refuse', 'withdrawn since the backup');
  assert.equal(value('items.price.segment_order'), 'contact_order');
  assert.equal(value('closing.due_days'), 20, 'the same in both');
  assert.deepEqual(['files.personnel_relink', 'items.price.segment_order'].filter((k) => !back.settingsFromSource.includes(k)), []);
  const [a, b] = [picture(home.store.db, src.ws), picture(home.store.db, back.workspaceId)];
  for (const t of ['saved_reports', 'saved_report_versions', 'checklist_run', 'price_list', 'item_component', 'person_workspace_pref']) assert.deepEqual(b[t], a[t], t);
}));

test('an instance role reads none of a company through a read develop added, whatever rights it holds', () => {
  const { host, ws, anna, bot } = rolesWorld();
  const outside = must(run(host, 'create_workspace', { name: 'Fremde Beispiel AG', idempotencyKey: key('o') }), 'other').workspaceId;
  must(run(host, 'invite_member', { workspaceId: outside, email: 'chef@fremd.example', role: 'owner', idempotencyKey: key('oi') }), 'its own people');
  const narrow = role(anna, 'Betrieb', ['operations_read']);
  const wide = role(anna, 'Alles', ['people_read', 'companies_read', 'signin_read', 'operations_read', 'roles_read']);
  assert.equal(assign(anna, narrow, 'support@muster.example').ok, true);
  const entry = must(assign(anna, wide, 'ivo@muster.example'), 'assign');
  const faces = Object.fromEntries(['support', 'ivo'].map((who) => [who, rolesFace(host, `${who}@muster.example`)]));
  const args = { closing_get: { period: '2026-10' }, reports_history: { reportId: 'report_1' }, insights_ask: { text: 'Umsatz' }, insights_chart_data: { chart: { measure: 'revenue' } }, insights_drill: { chart: { measure: 'revenue' }, key: 'x' }, turnover_entries: { from: '2026-01-01', to: '2026-12-31' } };
  must(callAs(faces.ivo, 'instance_role_list', {}), 'control: the entry works');
  assert.equal(callAs(faces.support, 'instance_role_list', {}).ok, false, 'control: the narrow one does not reach the roles');
  const leaks = [];
  for (const [who, deps] of [...Object.entries(faces), ['anna', anna], ['bot', bot]]) {
    for (const verb of NEW_READS) {
      const r = callAs(deps, verb, { workspaceId: outside, ...(args[verb] ?? {}) });
      if (r.ok !== false || r.error !== 'permission_denied') leaks.push(`${who} ${verb}: ${JSON.stringify(r).slice(0, 200)}`);
    }
  }
  assert.deepEqual(leaks, []);
  // At home the entry adds nothing either: ivo reads as a viewer with it exactly what the same face reads without it.
  const reads = () => JSON.stringify(NEW_READS.map((verb) => callAs(faces.ivo, verb, { workspaceId: ws, ...(args[verb] ?? {}) })));
  const withRole = reads();
  must(callAs(anna, 'instance_role_unassign', { assignmentId: entry.assignmentId, idempotencyKey: key('un') }), 'unassign');
  assert.equal(callAs(faces.ivo, 'instance_role_list', {}).ok, false, 'control: the entry is gone');
  assert.equal(reads(), withRole);
});

/** The served face of `email`, without the host's grant. */
function rolesFace(host, email) {
  const row = host.store.db.prepare('SELECT id FROM user WHERE email = ?').get(email);
  return { ...Object.fromEntries(Object.entries(host).filter(([k]) => k !== 'localFiles' && k !== 'identitySource')), actor: `member:${row.id}`, subject: email, identitySource: 'served_subject' };
}

test('each new write names its company, so a rule cannot reach past it', () => {
  for (const verb of NEW_WRITES) {
    const a = ACTIONS.find((x) => x.name === verb);
    assert.ok(a.inputSchema.properties.workspaceId !== undefined, verb);
  }
});

// --- second look (23.12.2026): `claude/merge-access-menu-c` at ab98a0ccd ---------------------------------------------

/** A restored company whose mail account waits for its folder, three folders, and an agent's card. */
function mailWorld(home) {
  const dir = home.supportDir.replace(/support$/, 'mail');
  const letter = (id) => `From: b@muster.example\r\nTo: a@muster.example\r\nSubject: Brief ${id}\r\nMessage-ID: <${id}@muster.example>\r\nDate: Mon, 20 Jul 2026 08:00:00 +0000\r\n\r\nText ${id}\r\n`;
  const folder = (name, ids) => {
    const box = join(dir, name, 'INBOX');
    for (const d of ['cur', 'new']) mkdirSync(join(box, d), { recursive: true });
    ids.forEach((id, i) => writeFileSync(join(box, 'cur', `${i}.eml`), letter(id)));
    return join(dir, name);
  };
  const src = mintWorkspace(home, 'Muster Post AG', key('m')).workspaceId;
  must(run(home, 'invite_member', { workspaceId: src, email: 'k.b@muster.example', role: 'viewer', idempotencyKey: key('p') }), 'provision');
  const connect = (deps, ws, storePath, more = {}) => run(deps, 'mail_connect', { workspaceId: ws, adapter: 'thunderbird', address: 'a@muster.example', storePath, idempotencyKey: key('c'), ...more });
  const [one, two] = ['alt-1', 'alt-2'].map((name, i) => must(connect(home, src, folder(name, [`l${i}a`, `l${i}b`])), name).accountId);
  for (const accountId of [one, two]) must(run(home, 'mail_reindex', { workspaceId: src, accountId, idempotencyKey: key('x') }), 'reindex');
  const bundle = must(run(home, 'create_backup', { workspaceId: src, idempotencyKey: key('bk') }), 'backup').artifactRef;
  const ws = must(run(home, 'restore_backup', { source: bundle, newWorkspaceName: 'Kopie Post', confirmed: true, idempotencyKey: key('r') }), 'restore').workspaceId;
  must(run(home, 'invite_member', { workspaceId: ws, email: 'k.b@muster.example', role: 'viewer', idempotencyKey: key('p') }), 'provision');
  const rows = () => home.store.db.prepare('SELECT id, store_path, enabled FROM mail_account WHERE workspace_id = ? ORDER BY created_at, id').all(ws);
  const [a, b] = rows().map((r) => r.id);
  const { identitySource: _i, localFiles: _l, ...face } = home;
  const propose = (storePath, more) => {
    const r = handleRest('mail_connect', { workspaceId: ws, adapter: 'thunderbird', address: 'a@muster.example', storePath, idempotencyKey: key('c'), ...more }, { ...face, actor: 'agent' }).body;
    assert.equal(r.drafted, true, JSON.stringify(r));
    return r.actionId;
  };
  const approve = (actionId) => run(home, 'approve_drafted_action', { workspaceId: ws, actionId });
  const letters = () => home.store.db.prepare('SELECT account_id, message_id FROM mail_message WHERE workspace_id = ? ORDER BY 1, 2').all(ws);
  return { folder, connect: (path, more) => connect(home, ws, path, more), rows, a, b, propose, approve, letters };
}

/** The card is pinned on the account it names (`vorschlagPin.ts`): once that account changed, it is refused whole. */
const MAIL_CHANGES = {
  'nothing changed': { change: () => {}, a: 'neu', b: '' },
  'the account got another folder': { change: (w) => must(w.connect(w.folder('dritt', ['x1']), { accountId: w.a }), 'by hand'), a: 'dritt', b: '', refused: 'vorschlag_stale' },
  'the account got the same folder': { change: (w, path) => must(w.connect(path, { accountId: w.a }), 'by hand'), a: 'neu', b: '', refused: 'vorschlag_stale' },
  'the other account got the folder': { change: (w, path) => must(w.connect(path, { accountId: w.b }), 'by hand'), a: '', b: 'neu', refused: 'invalid_input' },
  'the folder now holds the letters of the other account': { change: (w) => w.folder('neu', ['l1a', 'l1b']), a: 'neu', b: '' },
  'the folder went': { change: (_w, path) => rmSync(path, { recursive: true }), a: '', b: '', refused: 'needs_mailstore' },
};
for (const [what, c] of Object.entries(MAIL_CHANGES)) {
  test(`an approved mail_connect card that names an account does what it said or nothing: ${what}`, inside(({ open }) => {
    const w = mailWorld(open('home'));
    const path = w.folder('neu', ['n1']);
    const card = w.propose(path, { accountId: w.a });
    c.change(w, path);
    const before = w.letters();
    const r = w.approve(card);
    if (c.refused !== undefined) assert.match(JSON.stringify(r), new RegExp(c.refused), JSON.stringify(r));
    else assert.equal(r.ok, true, JSON.stringify(r));
    const at = (id) => (w.rows().find((x) => x.id === id).store_path.split('/').pop());
    assert.equal(w.rows().length, 2, 'no account beside the two');
    assert.deepEqual([at(w.a), at(w.b)], [c.a, c.b]);
    assert.deepEqual(w.letters(), before, 'no letter changes hands or goes');
  }));
}

test('a mail_connect card for an account of its own adds one, whatever waits by then', inside(({ open }) => {
  const w = mailWorld(open('home'));
  const path = w.folder('neu', ['n1']);
  const card = w.propose(path, { accountId: 'new' });
  w.folder('neu', ['l0a', 'l0b']);
  must(w.approve(card), 'approve');
  assert.deepEqual(w.rows().map((r) => r.store_path.split('/').pop()), ['', '', 'neu']);
}));

/** A company with its people, one without, a person with a role and no seat any more, a full admin, an agent, a stranger. */
function menuWorld() {
  const w = rolesWorld();
  const outside = must(run(w.host, 'create_workspace', { name: 'Fremde Beispiel AG', idempotencyKey: key('o') }), 'other').workspaceId;
  must(run(w.host, 'invite_member', { workspaceId: outside, email: 'chef@fremd.example', role: 'owner', idempotencyKey: key('oi') }), 'its own people');
  for (const [k, value] of [['access.menu_by_role', 'padlock'], ['areas.projekte', true]]) must(run(w.host, 'settings_set', { workspaceId: outside, key: k, value, idempotencyKey: key('s') }), k);
  const lea = seat(w.host, w.host, w.ws, 'lea@muster.example');
  must(run(w.host, 'revoke_member', { workspaceId: w.ws, memberId: must(callAs(lea, 'whoami', { workspaceId: w.ws }), 'who').memberId, idempotencyKey: key('rv') }), 'revoke');
  const wide = role(w.anna, 'Alles', ['people_read', 'companies_read', 'signin_read', 'operations_read', 'roles_read']);
  must(assign(w.anna, wide, 'lea@muster.example'), 'lea');
  const ivo = must(assign(w.anna, wide, 'ivo@muster.example'), 'ivo');
  return { ...w, outside, lea, ivoEntry: ivo.assignmentId, stranger: served(w.host, 'niemand@muster.example') };
}

test('menu and instance roles: who has no seat in a company learns nothing of its menu, role or full admin alike', () => {
  const w = menuWorld();
  must(callAs(w.lea, 'instance_role_list', {}), 'control: the role without any seat works');
  assert.deepEqual(callAs(w.lea, 'list_workspaces', {}).workspaces, [], 'no company to choose');
  assert.deepEqual(callAs(w.anna, 'list_workspaces', {}).workspaces.map((x) => x.workspaceId), [w.ws]);
  const reads = Object.entries(PAGE_READS).filter(([, o]) => o !== 'everyone').flatMap(([nav, ways]) => ways.flat().map((r) => [nav, r]));
  assert.ok(reads.length > 60);
  // The two acts among the reads get a whole input: the engine checks its shape before the right.
  const whole = { approve_entry: { entryId: 'entry_1' }, pos_sale_post: { registerId: 'reg_1', lines: [{ description: 'Kaffee', quantity: 1, unitPriceMinor: 450 }] } };
  const learned = [];
  for (const [who, ws] of [['lea', w.ws], ['lea', w.outside], ['ivo', w.outside], ['anna', w.outside], ['bot', w.outside], ['stranger', w.outside]]) {
    const { actor: _a, subject: _s, ...answer } = must(callAs(w[who], 'whoami', { workspaceId: ws }), who);
    assert.deepEqual(answer, { ok: true, identitySource: 'served_subject', provisioned: true, isMember: false, memberId: null, userId: null, role: null, capabilities: [] }, `${who}: no areas, no padlock switch, no notice`);
    assert.deepEqual(handleRest('whoami', { workspaceId: ws }, w[who]).body, callAs(w[who], 'whoami', { workspaceId: ws }));
    for (const [nav, r] of reads) {
      const got = callAs(w[who], r.verb, { workspaceId: ws, ...(r.verb in whole ? { ...whole[r.verb], idempotencyKey: key('n') } : {}), ...(r.input ?? {}) });
      if (got.error !== 'permission_denied') learned.push(`${who} ${nav} ${r.verb}: ${JSON.stringify(got).slice(0, 120)}`);
    }
  }
  assert.deepEqual([...new Set(learned)], []);
  for (const nav of Object.keys(PAGE_READS)) assert.equal(pageCapabilities(nav) === null, PAGE_READS[nav] === 'everyone', `${nav}: without a right only the pages for everyone open`);
});

test('menu and instance roles: a role changes nothing in the menu of a seat, and one answer carries menu and notice', () => {
  const w = menuWorld();
  const who = (deps) => must(callAs(deps, 'whoami', { workspaceId: w.ws }), 'whoami');
  const withRole = who(w.ivo);
  must(callAs(w.anna, 'instance_role_unassign', { assignmentId: w.ivoEntry, idempotencyKey: key('un') }), 'unassign');
  assert.deepEqual(who(w.ivo), withRole);
  assert.ok(withRole.areas.length > 0 && withRole.capabilities.length > 0 && !('profileHint' in withRole));
  const set = (k, value) => must(callAs(w.anna, 'settings_set', { workspaceId: w.ws, key: k, value, idempotencyKey: key('s') }), k);
  assert.deepEqual([who(w.anna).profileHint, 'lockedPages' in who(w.anna), who(w.anna).areas], [true, false, withRole.areas]);
  set('access.menu_by_role', 'padlock');
  const both = who(w.anna);
  assert.deepEqual([both.profileHint, both.lockedPages], [true, 'show']);
  assert.deepEqual(handleRest('whoami', { workspaceId: w.ws }, w.anna).body, both);
  assert.deepEqual([who(w.bot).profileHint, who(w.bot).lockedPages], [true, 'show'], 'the agent reads both too');
  set('access.profile_hint', 'off');
  assert.deepEqual(['profileHint' in who(w.anna), who(w.anna).lockedPages], [false, 'show'], 'each switch moves its own field');
});

test('the menu switch in a restored company: a person gets the backup, an agent the source of today', inside(({ open }) => {
  const home = open('home');
  const { workspaceId: ws } = mintWorkspace(home, 'Muster Menu AG', key('w'));
  must(run(home, 'invite_member', { workspaceId: ws, email: 'k.b@muster.example', role: 'viewer', idempotencyKey: key('p') }), 'provision');
  for (const [k, value] of [['access.agent_restore', 'on'], ['access.menu_by_role', 'padlock']]) must(run(home, 'settings_set', { workspaceId: ws, key: k, value, idempotencyKey: key('s') }), k);
  const bundle = must(run(home, 'create_backup', { workspaceId: ws, idempotencyKey: key('bk') }), 'backup').artifactRef;
  must(run(home, 'settings_reset', { workspaceId: ws, key: 'access.menu_by_role', idempotencyKey: key('s') }), 'reset');
  const { identitySource: _i, localFiles: _l, ...face } = home;
  const value = (id) => must(run(home, 'settings_get', { workspaceId: id, key: 'access.menu_by_role' }), 'get').setting.value;
  const person = must(run(home, 'restore_backup', { source: bundle, newWorkspaceName: 'Kopie P', confirmed: true }), 'person');
  const agent = must(run({ ...face, actor: 'agent' }, 'restore_backup', { source: bundle, newWorkspaceName: 'Kopie A', confirmed: true, reason: 'Stand prüfen', idempotencyKey: key('ar') }), 'agent');
  assert.deepEqual([value(person.workspaceId), value(agent.workspaceId)], ['padlock', 'hide']);
  assert.ok(agent.settingsFromSource.includes('access.menu_by_role'));
}));
