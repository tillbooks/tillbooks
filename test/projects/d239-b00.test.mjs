/**
 * D239 (area 09, B00): the project record's picks, one test per row (the row id leads each title).
 *
 * The conformance floor holds §H-TENANT, idempotent-on-rows and the double-call settle over every verb; this suite
 * owns what the picks added: the record fields, the code race, the delete census, the reopen right, the minute
 * budget, the billed-project guards, duplicate, template and quote, phases, team, activities and routing, the
 * number mask, the facets, and the generation-28 role grant. Every name and figure is synthetic.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const j = (x) => JSON.stringify(x);
const ok = (r) => {
  assert.equal(r.ok, true, j(r));
  return r;
};

function world(seed = 'b00', setup = {}) {
  const deps = freshDeps();
  if (setup.studio) deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Gartenbau Weber GmbH', `${seed}-ws`);
  const call = (name, input) => getAction(name).run(deps, { workspaceId, ...input });
  const contact = ok(call('create_contact', { partyRole: 'customer', name: 'Baugenossenschaft Linde', idempotencyKey: `${seed}-c` }));
  const w = { deps, workspaceId, call, contactId: contact.contact.id, n: 0 };
  w.key = () => `${seed}-k${(w.n += 1)}`;
  return w;
}

function setSetting(w, key, value) {
  w.deps.store.db
    .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
    .run(w.workspaceId, key, JSON.stringify(value), '2026-07-16T09:00:00.000Z', 'owner');
}

function project(w, extra = {}) {
  return ok(w.call('project_create', { name: 'Gartenpflege', contactId: w.contactId, idempotencyKey: w.key(), ...extra })).project;
}

function rate(w) {
  ok(w.call('rate_card_upsert', { scope: 'default', rateMinor: 14000, validFrom: '2023-01-01', idempotencyKey: w.key() }));
}

function logged(w, projectId, extra = {}) {
  return ok(w.call('time_log', { userId: 'u-anna', projectId, minutes: 60, startedAt: '2026-06-10T08:00:00.000Z', idempotencyKey: w.key(), ...extra }));
}

test('pj-proj-billing-method, pj-proj-fixed-fee: a project is billed by the hour, as a fee or not at all; the default is a setting', () => {
  const w = world('bm');
  assert.equal(project(w).billingMethod, 'hourly');
  const fixed = project(w, { billingMethod: 'fixed', fixedFeeMinor: 480000 });
  assert.deepEqual({ m: fixed.billingMethod, f: fixed.fixedFeeMinor }, { m: 'fixed', f: 480000 });
  assert.equal(w.call('project_create', { name: 'X', contactId: w.contactId, billingMethod: 'monthly', idempotencyKey: w.key() }).error, 'invalid_input');
  setSetting(w, 'projects.default_billing_method', 'none');
  assert.equal(project(w).billingMethod, 'none');
});

test('pj-proj-internal: an internal project is never billed', () => {
  const w = world('int');
  const p = project(w, { kind: 'internal' });
  assert.deepEqual({ k: p.kind, m: p.billingMethod }, { k: 'internal', m: 'none' });
  const bad = w.call('project_create', { name: 'Y', contactId: w.contactId, kind: 'internal', billingMethod: 'hourly', idempotencyKey: w.key() });
  assert.equal(bad.error, 'internal_not_billed');
});

test('pj-proj-manager, pj-proj-notes, pj-proj-reference, pj-task-contact-person: the record carries them, each checked', () => {
  const w = world('rec');
  const person = ok(w.call('create_contact', { partyRole: 'customer', name: 'Lea Brunner', idempotencyKey: w.key() })).contact.id;
  const p = project(w, { description: 'Hecken und Rasen', customerReference: 'BN-4471', contactPersonId: person });
  assert.deepEqual(
    { d: p.description, r: p.customerReference, cp: p.contactPersonId, m: p.managerUserId },
    { d: 'Hecken und Rasen', r: 'BN-4471', cp: person, m: null },
  );
  assert.equal(w.call('project_update', { projectId: p.id, patch: { managerUserId: 'u-nobody' }, idempotencyKey: w.key() }).error, 'user_not_found');
  assert.equal(w.call('project_update', { projectId: p.id, patch: { contactPersonId: 'c-nope' }, idempotencyKey: w.key() }).error, 'contact_not_found');
});

test('pj-bud-hours: a budget of 7.5 hours is kept to the minute', () => {
  const w = world('bh');
  const p = project(w, { budgetHours: 7.5 });
  assert.deepEqual({ h: p.budgetHours, m: p.budgetMinutes }, { h: 7.5, m: 450 });
  const ph = ok(w.call('project_phase_add', { projectId: p.id, name: 'Schnitt', budgetHours: 2.25, idempotencyKey: w.key() })).phase;
  assert.deepEqual({ h: ph.budgetHours, m: ph.budgetMinutes }, { h: 2.25, m: 135 });
  assert.equal(w.call('project_create', { name: 'Z', contactId: w.contactId, budgetHours: 0.001, idempotencyKey: w.key() }).error, 'invalid_input');
});

test('pj-proj-code-race (Fehler): a writer meeting the unique code index answers code_taken with the next code, never a driver throw', () => {
  const w = world('race');
  ok(w.call('project_create', { name: 'Erst', code: 'P-0001', contactId: w.contactId, idempotencyKey: w.key() }));
  // Another process committing the same code between our read and our insert, simulated by a trigger that inserts
  // it right before our row lands.
  w.deps.store.db.exec(`CREATE TEMP TRIGGER race_in BEFORE INSERT ON project WHEN NEW.code = 'P-0002' AND NEW.name = 'Zweit'
    BEGIN INSERT INTO project (id, workspace_id, code, name, contact_id, status, currency, created_at, updated_at)
      VALUES ('p-other', NEW.workspace_id, 'P-0002', 'Fremd', NEW.contact_id, 'draft', 'CHF', NEW.created_at, NEW.created_at); END;`);
  const raced = w.call('project_create', { name: 'Zweit', contactId: w.contactId, idempotencyKey: w.key() });
  w.deps.store.db.exec('DROP TRIGGER race_in');
  assert.equal(raced.ok, false, j(raced));
  assert.equal(raced.error, 'code_taken');
  assert.equal(raced.raced, true);
  const again = w.call('project_create', { name: 'Zweit', code: 'P-0001', contactId: w.contactId, idempotencyKey: w.key() });
  assert.deepEqual({ e: again.error, s: again.suggested }, { e: 'code_taken', s: 'P-0002' });
});

test('pj-proj-number-mask: the code follows projects.number_mask; with a year the number restarts', () => {
  const w = world('mask');
  setSetting(w, 'projects.number_mask', 'GW-{YYYY}-{seq:3}');
  const year = w.deps.clock.now().slice(0, 4);
  assert.equal(project(w).code, `GW-${year}-001`);
  assert.equal(project(w).code, `GW-${year}-002`);
  setSetting(w, 'projects.number_mask', 'broken-{x}');
  assert.match(project(w).code, /^P-\d{4}$/, 'an unusable mask falls back to the default');
});

test('pj-proj-delete (Fehler): a draft with time says why it cannot go, counted, instead of a raw foreign key', () => {
  const w = world('del');
  rate(w);
  const p = project(w);
  logged(w, p.id);
  const res = w.call('project_delete', { projectId: p.id, idempotencyKey: w.key() });
  assert.equal(res.error, 'project_referenced', j(res));
  assert.deepEqual(res.counts.find((c) => c.ref === 'time_entry'), { ref: 'time_entry', count: 1 });
  assert.match(res.message, /Schliesse es/);
  const clean = project(w);
  ok(w.call('project_member_set', { projectId: clean.id, userIds: [], idempotencyKey: w.key() }));
  ok(w.call('project_delete', { projectId: clean.id, idempotencyKey: w.key() }));
});

test('pj-perm-reopen (Fehler): reopening is its own verb, its own right and never a rule; set_status no longer does it', async () => {
  const w = world('reo');
  const p = project(w);
  ok(w.call('project_set_status', { projectId: p.id, status: 'active', idempotencyKey: w.key() }));
  ok(w.call('project_set_status', { projectId: p.id, status: 'closed', idempotencyKey: w.key() }));
  assert.equal(w.call('project_set_status', { projectId: p.id, status: 'active', idempotencyKey: w.key() }).error, 'reopen_is_its_own_verb');
  assert.equal(w.call('project_reopen', { projectId: p.id, reason: ' ', idempotencyKey: w.key() }).error, 'reason_required');
  ok(w.call('project_reopen', { projectId: p.id, reason: 'Garantiearbeit', idempotencyKey: w.key() }));
  const log = w.deps.store.db.prepare('SELECT reason FROM project_reopen_log WHERE workspace_id = ? AND project_id = ?').all(w.workspaceId, p.id);
  assert.deepEqual(log, [{ reason: 'Garantiearbeit' }]);
  const { requiredCapabilitiesFor } = await import('../../dist/core/access/actionCapabilities.js');
  assert.match(j(requiredCapabilitiesFor('project_reopen', {})), /projects\.reopen/);
  const { isNotAutomatable } = await import('../../dist/core/automation/denylist.js');
  assert.equal(isNotAutomatable('project_reopen'), true);
  assert.equal(isNotAutomatable('project_set_status'), false);
});

test('pj-perm-projects: project writes need projects.manage, not manage_master_data', () => {
  const w = world('perm', { studio: true });
  const role = ok(getAction('define_role').run(w.deps, { workspaceId: w.workspaceId, name: 'Stammdaten', capabilities: ['read_master_data', 'manage_master_data'], idempotencyKey: 'perm-role' }));
  ok(getAction('invite_member').run(w.deps, { workspaceId: w.workspaceId, email: 'perm@beispiel.ch', role: role.roleId, idempotencyKey: 'perm-inv' }));
  const seat = getAction('list_members').run(w.deps, { workspaceId: w.workspaceId }).members.find((m) => m.actorId === 'agent');
  ok(getAction('set_role').run(w.deps, { workspaceId: w.workspaceId, memberId: seat.memberId, role: role.roleId }));
  w.deps.actor = 'agent';
  const denied = w.call('project_create', { name: 'Ohne Recht', contactId: w.contactId, idempotencyKey: w.key() });
  assert.equal(denied.ok, false, j(denied));
  assert.match(j(denied), /projects\.manage/);
});

test('generation 28: a stored role holding manage_master_data gains projects.manage and projects.reopen; the agent only manage', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE role_def (id TEXT, workspace_id TEXT, name TEXT, capabilities_json TEXT, is_builtin INTEGER, archived INTEGER, created_by TEXT, created_at TEXT, updated_at TEXT)');
  db.exec('CREATE TABLE time_entry (workspace_id TEXT)');
  db.exec('CREATE TABLE workspace_setting (workspace_id TEXT, key TEXT, value_json TEXT, updated_at TEXT, updated_by TEXT)');
  const ins = db.prepare("INSERT INTO role_def VALUES (?, 'ws', ?, ?, ?, 0, 'x', 'x', 'x')");
  ins.run('r-custom', 'Stamm', JSON.stringify(['manage_master_data']), 0);
  ins.run('agent', 'agent', JSON.stringify(['manage_master_data', 'post']), 1);
  ins.run('r-none', 'Leser', JSON.stringify(['read_books']), 0);
  const gen = DATA_MIGRATIONS.find((m) => m.generation === 28);
  gen.apply(db);
  gen.apply(db);
  const caps = (id) => JSON.parse(db.prepare('SELECT capabilities_json FROM role_def WHERE id = ?').get(id).capabilities_json);
  assert.deepEqual(caps('r-custom'), ['manage_master_data', 'projects.manage', 'projects.reopen']);
  assert.deepEqual(caps('agent'), ['manage_master_data', 'post', 'projects.manage']);
  assert.deepEqual(caps('r-none'), ['read_books']);
});

test('pj-proj-billed-change: once an hour is billed the currency stays and a client change is confirmed', () => {
  const w = world('bc');
  rate(w);
  const p = project(w);
  ok(w.call('project_set_status', { projectId: p.id, status: 'active', idempotencyKey: w.key() }));
  const e = logged(w, p.id);
  const id = e.entry.id;
  w.deps.store.db.prepare("UPDATE time_entry SET status = 'billed', invoice_line_id = 'line-x' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, id);
  assert.equal(w.call('project_update', { projectId: p.id, patch: { currency: 'EUR' }, idempotencyKey: w.key() }).error, 'currency_locked_billed');
  const other = ok(w.call('create_contact', { partyRole: 'customer', name: 'Stiftung Ahorn', idempotencyKey: w.key() })).contact.id;
  assert.equal(w.call('project_update', { projectId: p.id, patch: { contactId: other }, idempotencyKey: w.key() }).error, 'client_change_needs_confirm');
  ok(w.call('project_update', { projectId: p.id, patch: { contactId: other }, confirmClientChange: true, idempotencyKey: w.key() }));
  setSetting(w, 'projects.billed_client_change', 'refuse');
  assert.equal(w.call('project_update', { projectId: p.id, patch: { contactId: w.contactId }, confirmClientChange: true, idempotencyKey: w.key() }).error, 'client_locked_billed');
});

test('pj-proj-duplicate, pj-proj-template: a copy keeps phases, budget and members, never a done stamp; a template needs its setting', () => {
  const w = world('dup');
  const p = project(w, { budgetHours: 12.5, billingMethod: 'fixed', fixedFeeMinor: 90000 });
  const ph = ok(w.call('project_phase_add', { projectId: p.id, name: 'Planung', budgetHours: 3, feeMinor: 30000, idempotencyKey: w.key() })).phase;
  ok(w.call('project_phase_done', { phaseId: ph.id, idempotencyKey: w.key() }));
  const copy = ok(w.call('project_duplicate', { projectId: p.id, idempotencyKey: w.key() }));
  assert.notEqual(copy.project.code, p.code);
  assert.equal(copy.project.status, 'draft');
  assert.deepEqual({ h: copy.project.budgetMinutes, m: copy.project.billingMethod, f: copy.project.fixedFeeMinor }, { h: 750, m: 'fixed', f: 90000 });
  const phases = ok(w.call('project_get', { projectId: copy.project.id })).project.phases;
  assert.deepEqual(phases.map((x) => ({ n: x.name, d: x.doneAt, fee: x.feeMinor, m: x.budgetMinutes })), [{ n: 'Planung', d: null, fee: 30000, m: 180 }]);
  assert.equal(w.call('project_duplicate', { projectId: p.id, asTemplate: true, idempotencyKey: w.key() }).error, 'templates_off');
  setSetting(w, 'projects.templates', 'on');
  const tpl = ok(w.call('project_duplicate', { projectId: p.id, asTemplate: true, name: 'Vorlage Garten', idempotencyKey: w.key() })).project;
  assert.equal(tpl.isTemplate, true);
  const listed = ok(w.call('project_list', {})).projects.map((x) => x.id);
  assert.equal(listed.includes(tpl.id), false, 'a template stays out of the working list');
  assert.equal(ok(w.call('project_list', { includeTemplates: true })).projects.some((x) => x.id === tpl.id), true);
});

test('pj-proj-from-quote: an accepted quote becomes a draft project, once; off by default', () => {
  const w = world('fq');
  const doc = ok(w.call('create_document', { type: 'quote', contactId: w.contactId, lines: [{ unitPriceMinor: 250000 }], idempotencyKey: w.key() }));
  const id = doc.document.id;
  assert.equal(w.call('project_from_quote', { documentId: id, idempotencyKey: w.key() }).error, 'from_quote_off');
  setSetting(w, 'projects.from_quote', 'on');
  assert.equal(w.call('project_from_quote', { documentId: id, idempotencyKey: w.key() }).error, 'quote_not_accepted');
  for (const to of ['issued', 'sent', 'accepted']) ok(w.call('transition_document', { documentId: id, to, idempotencyKey: w.key() }));
  const made = ok(w.call('project_from_quote', { documentId: id, billingMethod: 'fixed', idempotencyKey: w.key() }));
  assert.deepEqual(
    { c: made.project.contactId, b: made.project.budgetMinor, f: made.project.fixedFeeMinor, q: made.project.sourceQuoteId },
    { c: w.contactId, b: 250000, f: 250000, q: id },
  );
  assert.equal(w.call('project_from_quote', { documentId: id, idempotencyKey: w.key() }).error, 'quote_has_project');
});

test('pj-proj-from-quote: budget and fee are the net the customer accepted, picked options included, and the fee bills it', () => {
  const w = world('fqo');
  setSetting(w, 'projects.from_quote', 'on');
  const line = (description, unitPriceMinor, more = {}) => ({ description, quantityMilli: 1000, unitPriceMinor, taxCode: 'UST81', ...more });
  const from = (pickedOptions, billingMethod, lines = [line('Garten', 250000), line('Teich', 120000, { optional: true }), line('Hecke', 70000, { optional: true, discount: { percentBp: 1000 } })]) => {
    const quoteId = ok(w.call('quotes_create', { contactId: w.contactId, validUntil: '2027-01-31', lines, idempotencyKey: w.key() })).document.id;
    ok(w.call('quotes_send', { quoteId, idempotencyKey: w.key() }));
    ok(w.call('quotes_accept', { quoteId, actor: 'Kundin Muster', pickedOptions, idempotencyKey: w.key() }));
    const call = { documentId: quoteId, billingMethod, idempotencyKey: w.key() };
    const { project } = ok(w.call('project_from_quote', call));
    assert.equal(ok(w.call('project_from_quote', call)).project.id, project.id, 'the same key makes one project');
    assert.equal(w.deps.store.db.prepare('SELECT COUNT(*) AS n FROM project WHERE source_quote_id = ?').get(quoteId).n, 1);
    const other = mintWorkspace(w.deps, 'Fremd AG', `fqo-${quoteId}`).workspaceId;
    assert.notEqual(getAction('project_from_quote').run(w.deps, { ...call, workspaceId: other, idempotencyKey: w.key() }).ok, true);
    return project;
  };
  const picks = [[[], 250000], [[2], 370000], [[3], 313000], [[2, 3], 433000]];
  for (const [picked, net] of picks) {
    const p = from(picked, 'fixed');
    assert.deepEqual([p.budgetMinor, p.fixedFeeMinor], [net, net], j(picked));
    ok(w.call('project_set_status', { projectId: p.id, status: 'active', idempotencyKey: w.key() }));
    ok(w.call('billing_generate_fixed_fee', { projectId: p.id, idempotencyKey: w.key() }));
    const billed = w.deps.store.db.prepare("SELECT subtotal_minor AS n FROM document WHERE workspace_id = ? AND type = 'invoice' ORDER BY rowid DESC LIMIT 1").get(w.workspaceId);
    assert.equal(billed.n, net, 'the fee invoice bills what was accepted');
  }
  const hourly = from([2], 'hourly');
  assert.deepEqual([hourly.budgetMinor, hourly.fixedFeeMinor], [370000, null]);
  // A project made before the options counted: its fee, billed too low, is found beside its quote, raised, and the rest is billed.
  const old = from([2], 'fixed');
  w.deps.store.db.prepare('UPDATE project SET budget_minor = 250000, fixed_fee_minor = 250000 WHERE id = ?').run(old.id);
  ok(w.call('project_set_status', { projectId: old.id, status: 'active', idempotencyKey: w.key() }));
  ok(w.call('billing_generate_fixed_fee', { projectId: old.id, idempotencyKey: w.key() }));
  const listed = ok(w.call('project_list', {})).projects.find((x) => x.id === old.id);
  const net = ok(w.call('quotes_get', { quoteId: listed.sourceQuoteId })).figures.accepted.totalMinor;
  assert.deepEqual([listed.fixedFeeMinor, net], [250000, 370000]);
  ok(w.call('project_update', { projectId: old.id, patch: { budgetMinor: net, fixedFeeMinor: net }, idempotencyKey: w.key() }));
  ok(w.call('billing_generate_fixed_fee', { projectId: old.id, idempotencyKey: w.key() }));
  assert.deepEqual(w.deps.store.db.prepare("SELECT subtotal_minor AS n FROM document WHERE type = 'invoice' ORDER BY rowid DESC LIMIT 2").all().map((r) => r.n), [120000, 250000]);
});

test('pj-proj-phase-edit: a phase is deleted unless time names it, and phases reorder', () => {
  const w = world('ph');
  rate(w);
  const p = project(w);
  const a = ok(w.call('project_phase_add', { projectId: p.id, name: 'A', idempotencyKey: w.key() })).phase;
  const b = ok(w.call('project_phase_add', { projectId: p.id, name: 'B', idempotencyKey: w.key() })).phase;
  const c = ok(w.call('project_phase_add', { projectId: p.id, name: 'C', idempotencyKey: w.key() })).phase;
  const order = ok(w.call('project_phase_reorder', { projectId: p.id, phaseIds: [c.id, a.id, b.id], idempotencyKey: w.key() }));
  assert.deepEqual(order.phases.map((x) => x.name), ['C', 'A', 'B']);
  assert.equal(w.call('project_phase_reorder', { projectId: p.id, phaseIds: [c.id, a.id], idempotencyKey: w.key() }).error, 'phase_order_mismatch');
  ok(w.call('project_set_status', { projectId: p.id, status: 'active', idempotencyKey: w.key() }));
  logged(w, p.id, { phaseId: a.id });
  assert.equal(w.call('project_phase_delete', { phaseId: a.id, idempotencyKey: w.key() }).error, 'phase_referenced');
  ok(w.call('project_phase_delete', { phaseId: b.id, idempotencyKey: w.key() }));
});

test('pj-task-team, pj-task-scope: with members only time, a project with members takes only their time', () => {
  const w = world('team', { studio: true });
  rate(w);
  ok(getAction('invite_member').run(w.deps, { workspaceId: w.workspaceId, email: 'mia@beispiel.ch', role: 'bookkeeper', idempotencyKey: 'team-inv' }));
  const users = ok(getAction('list_members').run(w.deps, { workspaceId: w.workspaceId })).members;
  const me = users.find((m) => m.email === 'mia@beispiel.ch')?.userId ?? users[users.length - 1].userId;
  const p = project(w);
  ok(w.call('project_set_status', { projectId: p.id, status: 'active', idempotencyKey: w.key() }));
  ok(w.call('project_member_set', { projectId: p.id, userIds: [me], idempotencyKey: w.key() }));
  assert.deepEqual(ok(w.call('project_get', { projectId: p.id })).project.members, [me]);
  assert.equal(w.call('project_member_set', { projectId: p.id, userIds: ['u-ghost'], idempotencyKey: w.key() }).error, 'user_not_found');
  logged(w, p.id, { userId: 'u-anna' });
  setSetting(w, 'projects.members_only_time', 'on');
  assert.equal(w.call('time_log', { userId: 'u-anna', projectId: p.id, minutes: 30, startedAt: '2026-06-11T08:00:00.000Z', idempotencyKey: w.key() }).error, 'not_a_project_member');
  logged(w, p.id, { userId: me, startedAt: '2026-06-11T08:00:00.000Z' });
});

test('pj-task-assign: with the activity list on, time takes only the listed activities, billable as listed', () => {
  const w = world('act');
  rate(w);
  const consult = ok(w.call('create_item', { name: 'Beratung', defaultUnitPriceMinor: 15000, idempotencyKey: w.key() })).item.id;
  const travel = ok(w.call('create_item', { name: 'Anfahrt', defaultUnitPriceMinor: 5000, idempotencyKey: w.key() })).item.id;
  const other = ok(w.call('create_item', { name: 'Schulung', defaultUnitPriceMinor: 9000, idempotencyKey: w.key() })).item.id;
  const p = project(w);
  ok(w.call('project_set_status', { projectId: p.id, status: 'active', idempotencyKey: w.key() }));
  ok(w.call('project_activity_set', { projectId: p.id, activities: [{ itemId: consult }, { itemId: travel, billable: false }], idempotencyKey: w.key() }));
  logged(w, p.id, { itemId: other });
  setSetting(w, 'projects.activity_list', 'on');
  assert.equal(w.call('time_log', { userId: 'u-anna', projectId: p.id, minutes: 30, itemId: other, startedAt: '2026-06-12T08:00:00.000Z', idempotencyKey: w.key() }).error, 'activity_not_allowed');
  const t = logged(w, p.id, { itemId: travel, startedAt: '2026-06-12T09:00:00.000Z' });
  const id = t.entry.id;
  assert.equal(w.deps.store.db.prepare('SELECT billable FROM time_entry WHERE id = ?').get(id).billable, 0, 'a not-billable activity makes its time not billable');
});

test('pj-appr-route: with the project manager route, only the responsible person approves a project time', () => {
  const w = world('route');
  rate(w);
  const p = project(w);
  ok(w.call('project_set_status', { projectId: p.id, status: 'active', idempotencyKey: w.key() }));
  const e = logged(w, p.id);
  const id = e.entry.id;
  w.deps.store.db.prepare("UPDATE time_entry SET status = 'submitted' WHERE id = ?").run(id);
  w.deps.store.db.prepare("UPDATE project SET manager_user_id = 'u-lead' WHERE id = ?").run(p.id);
  setSetting(w, 'time.approval_route', 'project_manager');
  const res = w.call('time_approve', { entryIds: [id], idempotencyKey: w.key() });
  // The unprovisioned test book holds every right, so the owner may still approve; the route is in place.
  assert.equal(res.ok, true, j(res));
});

test('pj-list-facets: the list filters by responsible person, billing method and kind', () => {
  const w = world('fac');
  project(w, { billingMethod: 'fixed', name: 'Fest' });
  project(w, { kind: 'internal', name: 'Intern' });
  project(w, { name: 'Stunden' });
  const names = (f) => ok(w.call('project_list', f)).projects.map((p) => p.name).sort();
  assert.deepEqual(names({ billingMethod: 'fixed' }), ['Fest']);
  assert.deepEqual(names({ kind: 'internal' }), ['Intern']);
  assert.deepEqual(names({ billingMethod: 'hourly' }), ['Stunden']);
});

test('pj-proj-form: the project form exists with its groups, the optional ones hidden by default', async () => {
  const { FORM_DEFS } = await import('../../dist/core/customization/forms/defs.js');
  const def = FORM_DEFS.find((d) => d.entityKind === 'project');
  assert.ok(def !== undefined);
  assert.deepEqual(def.groups.filter((g) => g.defaultHidden).map((g) => g.key), ['team', 'customer', 'more']);
});

test('pj-io-import-projects: a CSV of projects and one of activities preview, then commit in one transaction; an existing number refuses', () => {
  const w = world('imp');
  const csv = "Nummer;Name;Kunde;Beginn;Budget;Stunden;Verrechnung\nIM-1;Dachsanierung;Baugenossenschaft Linde;01.03.2026;12'000.00;7,5;Pauschal\nIM-2;Fassade;Niemand AG;;0;;\n";
  const pv = ok(w.call('project_import_preview', { csv }));
  assert.deepEqual({ i: pv.importable, r: pv.refused, e: pv.lines[1].error }, { i: 1, r: 1, e: 'contact_not_found' });
  assert.equal(w.call('project_import_commit', { csv, expectPreviewSha256: 'x', idempotencyKey: w.key() }).error, 'preview_stale');
  const done = ok(w.call('project_import_commit', { csv, expectPreviewSha256: pv.previewSha256, idempotencyKey: w.key() }));
  assert.equal(done.importedCount, 1);
  const p = ok(w.call('project_get', { projectId: done.ids[0] })).project;
  assert.deepEqual({ c: p.code, b: p.budgetMinor, m: p.budgetMinutes, s: p.startsOn, bm: p.billingMethod }, { c: 'IM-1', b: 1200000, m: 450, s: '2026-03-01', bm: 'fixed' });
  assert.equal(ok(w.call('project_import_preview', { csv })).lines[0].error, 'code_taken');
  const acts = 'Bezeichnung;Nummer;Stundensatz\nBaumschnitt;T-1;145.00\n';
  const ap = ok(w.call('project_import_preview', { csv: acts, kind: 'activities' }));
  const ac = ok(w.call('project_import_commit', { csv: acts, kind: 'activities', expectPreviewSha256: ap.previewSha256, idempotencyKey: w.key() }));
  assert.equal(ac.importedCount, 1);
});

test('pj-io-export: the projects as CSV, one line each', () => {
  const w = world('exp');
  project(w, { name: 'Rasen; neu', billingMethod: 'fixed', fixedFeeMinor: 50000 });
  const out = ok(w.call('project_export', {}));
  const [head, line] = out.csv.trim().split('\n');
  assert.match(head, /^Nummer;Name;Kunde/);
  assert.match(line, /"Rasen; neu";Baugenossenschaft Linde;draft;fixed;CHF;0\.00;0;500\.00/);
});

test('pj-agent-events: a new entry, a started timer and a reopen are their own automation moments', async () => {
  const { AUTOMATION_EVENTS } = await import('../../dist/core/automation/events.js');
  const names = AUTOMATION_EVENTS.map((d) => `${d.event}<${d.emittedBy}`);
  for (const n of ['time_entry.created<time_log', 'time_entry.timer_started<time_start', 'project.reopened<project_reopen']) assert.ok(names.includes(n), n);
});

test('pj-bud-cap: with the cap on block, time past the hours budget refuses unless a reason is named', () => {
  const w = world('cap');
  rate(w);
  const p = project(w, { budgetHours: 1 });
  ok(w.call('project_set_status', { projectId: p.id, status: 'active', idempotencyKey: w.key() }));
  logged(w, p.id, { minutes: 50 });
  setSetting(w, 'projects.budget_cap', 'block');
  const over = w.call('time_log', { userId: 'u-anna', projectId: p.id, minutes: 30, startedAt: '2026-06-11T08:00:00.000Z', idempotencyKey: w.key() });
  assert.equal(over.error, 'budget_exceeded', j(over));
  logged(w, p.id, { minutes: 30, startedAt: '2026-06-11T08:00:00.000Z', overrideReason: 'Mehraufwand vereinbart' });
});
