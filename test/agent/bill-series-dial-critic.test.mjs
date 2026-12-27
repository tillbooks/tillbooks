// @ts-nocheck
/**
 * Independent critic of `claude/bill-series-asks-c` (A17 US-A17.20, A26): probes through the real seams. A `todo` is an open
 * defect, named in docs/planning/critics/bill-series-asks-critic.md. SYNTHETIC BY CONSTRUCTION. Fixture clock 2026-07.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { callTool } from '../../dist/api/mcp.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { createScheduler } from '../../dist/api/scheduler.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { AT, freshDeps, mintWorkspace } from '../api/support.mjs';

const schedulerOf = (deps, workspaceId) => createScheduler(deps, { listWorkspaceIds: () => [workspaceId], runDue: () => undefined, bankAutoSync: false, ruleMiner: false, belegeingang: false });

function world(extra = {}) {
  const deps = { ...freshDeps(), ...extra };
  const { workspaceId, accId } = mintWorkspace(deps);
  let n = 0;
  const as = (actor) => (name, input = {}) => {
    const r = getAction(name).run({ ...deps, actor }, { workspaceId, idempotencyKey: `k-${(n += 1)}`, ...input });
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r).slice(0, 600)}`);
    return r;
  };
  const human = as('studio');
  human('vat_seed_defaults');
  human('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  const vendor = (name) => human('create_contact', { partyRole: 'vendor', name }).contact.id;
  const set = (key, value) => human('settings_set', { key, value, reason: 'Beispiel' });
  set('bills.recurring_mode', 'post');
  set('bills.recurring_auto', 'on');
  const scheduler = schedulerOf(deps, workspaceId);
  const all = (sql, ws = workspaceId) => deps.store.db.prepare(sql).all(ws).map((r) => ({ ...r }));
  return {
    deps, workspaceId, accId, as, human, set, vendor, all,
    mcp: (name, input = {}, d = { ...deps, actor: 'agent' }) => JSON.parse(callTool(d, name, { workspaceId, idempotencyKey: `a-${(n += 1)}`, ...input }).content[0].text),
    rest: (name, input = {}, d = { ...deps, actor: 'agent' }) => handleRest(name, { workspaceId, idempotencyKey: `r-${(n += 1)}`, ...input }, d).body,
    tick: () => scheduler.autopilotTickOnce(workspaceId),
    series: { vendorId: vendor('Vermieterin Beispiel AG'), title: 'Leasing', amountMinor: 250000, taxCode: 'none', expenseAccountId: accId('6000'), cadence: 'yearly', startDate: '2026-01-01' },
    bills: (ws) => all('SELECT status FROM vendor_bill WHERE workspace_id = ? ORDER BY rowid', ws).map((b) => b.status),
    rows: (ws) => all('SELECT * FROM bill_series WHERE workspace_id = ? ORDER BY rowid', ws),
  };
}

function botOf(w) {
  const { token } = w.human('invite_member', { email: 'bot@beispiel.example', role: 'owner', kind: 'agent' });
  const served = () => {
    const id = resolveServedActor(w.deps.store, 'bot@beispiel.example');
    return { ...w.deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
  };
  assert.equal(getAction('accept_invite').run(served(), { token }).ok, true);
  return served();
}

test('REST, MCP and a served agent member: each only proposes a series and its resume', () => {
  const w = world();
  const { billSeriesId } = w.human('create_bill_series', w.series);
  w.human('pause_bill_series', { billSeriesId, pause: true });
  const bot = botOf(w);
  for (const call of [w.mcp, w.rest]) {
    for (const deps of [undefined, bot]) {
      for (const [verb, input] of [['create_bill_series', w.series], ['pause_bill_series', { billSeriesId, pause: false }]]) {
        const r = call(verb, input, deps);
        assert.deepEqual([r.drafted, r.dialCapability], [true, 'post'], JSON.stringify(r));
      }
    }
  }
  assert.deepEqual(w.rows().map((s) => s.status), ['paused']);
});

test('a rule an agent writes cannot resume a series under `customize` alone, a placeholder included', () => {
  const w = world();
  const { billSeriesId } = w.human('create_bill_series', w.series);
  w.human('set_agent_dial', { capability: 'customize', level: 'auto' });
  for (const [pause, family] of [[false, 'post'], ['{{event.x}}', 'post'], [true, undefined]]) {
    const r = w.mcp('create_automation_rule', { name: `Regel ${pause}`, trigger: { event: 'contact.created' }, action: { tool: 'pause_bill_series', inputTemplate: { billSeriesId, pause, idempotencyKey: 'x' } } });
    assert.equal(r.dialCapability, family, JSON.stringify(r));
  }
});

test('a chain of merges asks under post at each link, whatever the other families say', () => {
  const w = world();
  const [b, c] = [w.vendor('Zweite Beispiel AG'), w.vendor('Dritte Beispiel AG')];
  w.human('create_bill_series', w.series);
  for (const capability of ['erase', 'issue', 'pay', 'catalog']) w.human('set_agent_dial', { capability, level: 'auto' });
  assert.equal(w.mcp('contacts_merge', { sourceId: w.series.vendorId, targetId: b }).dialCapability, 'post');
  w.human('contacts_merge', { sourceId: w.series.vendorId, targetId: b });
  assert.equal(w.mcp('contacts_merge', { sourceId: b, targetId: c }).dialCapability, 'post');
});

test('F1: a series approved on the owner\'s word books, as the same series approved by a click does', () => {
  const w = world();
  w.set('agent.approve_on_owner_word', 'on');
  const { actionId } = w.mcp('create_bill_series', w.series);
  const r = w.mcp('approve_drafted_action', { actionId, ownerWord: { quote: 'Ja, leg das Leasing so an.', saidAt: AT } });
  assert.equal(r.ok, true, JSON.stringify(r));
  w.tick();
  assert.deepEqual(w.bills(), ['posted']);
});

test('F2: a person who approves the resume of an earlier agent series stands behind it', () => {
  const w = world();
  const { billSeriesId } = w.as('agent')('create_bill_series', { ...w.series, startDate: '2026-07-16' });
  w.human('pause_bill_series', { billSeriesId, pause: true });
  const { actionId } = w.mcp('pause_bill_series', { billSeriesId, pause: false });
  w.human('approve_drafted_action', { actionId });
  w.tick();
  assert.deepEqual(w.bills(), ['posted']);
});

test('F3: a book moved to a computer without the agent member still makes drafts of its unasked series', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'till-bsc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const w = world({ backupDir: join(dir, 'backups') });
  const bot = botOf(w);
  assert.equal(getAction('create_bill_series').run(bot, { workspaceId: w.workspaceId, ...w.series, idempotencyKey: 'bot-1' }).ok, true);
  const source = w.human('create_backup').artifactRef;
  const there = { ...freshDeps(), ids: systemIdGen, actor: 'studio', backupDir: join(dir, 'backups') };
  const back = getAction('restore_backup').run(there, { source, newWorkspaceName: 'Kopie AG', confirmed: true, idempotencyKey: 'rs' });
  assert.equal(back.ok, true, JSON.stringify(back).slice(0, 600));
  const read = (sql) => there.store.db.prepare(sql).all(back.workspaceId).map((r) => ({ ...r }));
  assert.equal(read('SELECT * FROM bill_series WHERE workspace_id = ?')[0].status, 'active', 'a person\'s restore keeps it running');
  schedulerOf(there, back.workspaceId).autopilotTickOnce(back.workspaceId);
  const made = read('SELECT status FROM vendor_bill WHERE workspace_id = ?').map((b) => b.status);
  assert.equal(made.length, 1);
  assert.deepEqual(made, ['draft']);
});

test('F4: an agent cannot change the VAT rate an approved series books at with nobody asked', () => {
  const w = world();
  w.human('update_company_profile', { mwstNo: 'CHE-123.456.788 MWST' });
  w.deps.store.db.prepare('UPDATE workspace SET vat_registered = 1 WHERE id = ?').run(w.workspaceId);
  const code = w.all('SELECT * FROM tax_code WHERE workspace_id = ?').find((c) => c.code === 'VST-M26');
  w.human('create_bill_series', { ...w.series, taxCode: code.code });
  const r = w.mcp('vat_code_upsert', { ifExists: 'replace', code: code.code, kind: 'input', rateBp: 380, formLine: code.esa_form_line, label: code.label });
  w.tick();
  const tax = w.all('SELECT * FROM vendor_bill WHERE workspace_id = ?');
  assert.equal(r.drafted, true, `${JSON.stringify(r)} ${JSON.stringify(tax)}`);
});

test('S1: a customer Serie the agent made under `issue` auto stops issuing by itself once a person takes that back', () => {
  const w = world();
  const contactId = w.human('create_contact', { partyRole: 'customer', name: 'Kundin Beispiel AG', address: { street: 'Weg', houseNo: '1', zip: '8000', city: 'Zürich', country: 'CH' } }).contact.id;
  w.set('recurring.auto_generate', 'honour_auto_issue');
  w.human('set_agent_dial', { capability: 'issue', level: 'auto' });
  const made = w.mcp('create_recurring_schedule', { contactId, interval: 'monthly', anchorDate: '2026-07-01', autoIssue: true, lines: [{ description: 'Abo', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'none' }] });
  assert.equal(made.ok, true, JSON.stringify(made));
  w.human('set_agent_dial', { capability: 'issue', level: 'ask' });
  w.tick();
  assert.deepEqual(w.all('SELECT status FROM document WHERE workspace_id = ?').map((d) => d.status), ['draft']);
});

// --- Round 2: can a yes be forged, and does a real one last? --------------------------------------------------

const marks = (w) => w.all("SELECT action, actor FROM audit_log WHERE workspace_id = ? AND entity_kind = 'bill_series' ORDER BY rowid").map((r) => `${r.action} ${r.actor}`);
const word = { quote: 'Ja, mach das so.', saidAt: AT };
/** A series the agent wrote under an `auto` taken back since: nobody said yes to it. */
function unasked(w, over = {}) {
  w.human('set_agent_dial', { capability: 'post', level: 'auto' });
  const { billSeriesId } = w.mcp('create_bill_series', { ...w.series, ...over });
  w.human('set_agent_dial', { capability: 'post', level: 'ask' });
  return billSeriesId;
}

test('round 2: the agent cannot approve its own proposal without the owner\'s setting, and no attempt leaves a yes', () => {
  const w = world();
  const bot = botOf(w);
  const { actionId } = w.mcp('create_bill_series', w.series);
  for (const level of ['ask', 'auto']) {
    w.human('set_agent_dial', { capability: 'post', level });
    for (const over of [{}, { ownerWord: word }]) assert.equal(w.mcp('approve_drafted_action', { actionId, ...over }).ok, false);
    assert.equal(w.mcp('approve_drafted_action', { actionId, ownerWord: word }, bot).ok, false);
  }
  assert.deepEqual([w.rows(), marks(w)], [[], []]);
});

test('round 2: the owner\'s word on another act (the run, a merge) is no yes to the series', () => {
  const w = world();
  w.set('agent.approve_on_owner_word', 'on');
  unasked(w);
  const target = w.vendor('Zweite Beispiel AG');
  for (const [verb, input] of [['contacts_merge', { sourceId: w.series.vendorId, targetId: target }], ['run_due_bill_series', {}]]) {
    const asked = w.mcp(verb, input);
    assert.equal(asked.drafted, true, JSON.stringify(asked));
    const said = w.mcp('approve_drafted_action', { actionId: asked.actionId, ownerWord: word });
    if (!said.ok) w.human('approve_drafted_action', { actionId: asked.actionId });
  }
  w.tick();
  assert.deepEqual([w.bills(), marks(w)], [['draft'], ['create agent']]);
});

/** A rule of `author` that resumes the series when a bill is posted. */
const resumeRule = (w, call, billSeriesId) => {
  const r = call('create_automation_rule', { name: 'Weiter', trigger: { event: 'vendor_bill.posted' }, action: { tool: 'pause_bill_series', inputTemplate: { billSeriesId, pause: false } } });
  assert.equal(r.ok, true, JSON.stringify(r));
  return w.all("SELECT id FROM automation_rule WHERE workspace_id = ? AND name = 'Weiter'")[0].id;
};
/** The agent proposes to post a bill and approves it on the owner's word: whatever a rule does then runs inside that approval. */
function approvedBill(w) {
  const { vendorBillId } = w.human('create_vendor_bill', { vendorId: w.series.vendorId, billDate: '2026-07-10', dueDate: '2026-08-10', amountMinor: 10000, amountIsGross: true, taxCode: 'none', expenseAccountId: w.accId('6000') });
  const asked = w.mcp('post_vendor_bill', { vendorBillId });
  assert.equal(asked.drafted, true, JSON.stringify(asked));
  const said = w.mcp('approve_drafted_action', { actionId: asked.actionId, ownerWord: word });
  assert.equal(said.ok, true, JSON.stringify(said));
}

test('round 2: an agent\'s rule that resumes a series while an approved act runs leaves no yes', () => {
  const w = world();
  w.set('agent.approve_on_owner_word', 'on');
  const billSeriesId = unasked(w, { startDate: '2026-07-16' });
  for (const capability of ['post', 'customize']) w.human('set_agent_dial', { capability, level: 'auto' });
  const ruleId = resumeRule(w, w.mcp, billSeriesId);
  w.human('enable_automation_rule', { ruleId });
  w.mcp('pause_bill_series', { billSeriesId, pause: true });
  w.human('set_agent_dial', { capability: 'post', level: 'ask' });
  approvedBill(w);
  const runs = w.all('SELECT * FROM automation_run WHERE workspace_id = ?');
  assert.equal(runs.length, 1, 'the rule fired inside the approval');
  assert.equal(marks(w).some((m) => m.startsWith('approve')), false, marks(w).join());
  w.tick();
  assert.deepEqual(w.bills(), ['posted', 'draft'], 'the bill of the approval, and the series');
});

test('round 2: a person\'s own rule that names the series lets it run on, as their own resume does', () => {
  const w = world();
  w.set('agent.approve_on_owner_word', 'on');
  const billSeriesId = unasked(w, { startDate: '2026-07-16' });
  resumeRule(w, w.human, billSeriesId);
  w.mcp('pause_bill_series', { billSeriesId, pause: true });
  approvedBill(w);
  w.tick();
  assert.deepEqual([marks(w).at(-1), w.bills()], ['resume studio', ['posted', 'posted']]);
});

test('round 2: a person\'s rule the agent rewrote and switched on under an `auto` taken back since is no yes', () => {
  const w = world();
  w.set('agent.approve_on_owner_word', 'on');
  const billSeriesId = unasked(w, { startDate: '2026-07-16' });
  w.human('create_automation_rule', { name: 'Harmlos', trigger: { event: 'vendor_bill.posted' }, action: { tool: 'pause_bill_series', inputTemplate: { billSeriesId: 'x', pause: true } } });
  const ruleId = w.all("SELECT id FROM automation_rule WHERE workspace_id = ? AND name = 'Harmlos'")[0].id;
  for (const capability of ['post', 'customize']) w.human('set_agent_dial', { capability, level: 'auto' });
  const rewritten = w.mcp('update_automation_rule', { ruleId, patch: { action: { tool: 'pause_bill_series', inputTemplate: { billSeriesId, pause: false } } } });
  assert.deepEqual([rewritten.ok, rewritten.rule.enabled, w.mcp('enable_automation_rule', { ruleId }).ok], [true, false, true]);
  w.mcp('pause_bill_series', { billSeriesId, pause: true });
  w.human('set_agent_dial', { capability: 'post', level: 'ask' });
  approvedBill(w);
  w.tick();
  assert.deepEqual([marks(w).at(-1), w.bills()], ['resume agent', ['posted', 'draft']]);
});

test('round 2: odd inputs of the resume never run it ungoverned', () => {
  const w = world();
  const { billSeriesId } = w.human('create_bill_series', w.series);
  w.human('pause_bill_series', { billSeriesId, pause: true });
  for (const call of [w.mcp, w.rest]) {
    for (const input of [{}, { pause: false }, { billSeriesId: null, pause: false }, { billSeriesId: [billSeriesId], pause: false }, { billSeriesId }, ...[null, 0, '', 'false', 'true', [], {}].map((pause) => ({ billSeriesId, pause })), { billSeriesId: `${billSeriesId} `, pause: false }]) {
      const r = call('pause_bill_series', input);
      assert.equal(r.ok === true && r.drafted !== true, false, `${JSON.stringify(input)} ${JSON.stringify(r)}`);
      assert.equal(w.rows()[0].status, 'paused');
    }
  }
});

test('round 2: a yes on the owner\'s word lasts through a backup, on this computer and on another', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'till-bsc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const w = world({ backupDir: join(dir, 'backups') });
  w.set('agent.approve_on_owner_word', 'on');
  const { actionId } = w.mcp('create_bill_series', w.series);
  assert.equal(w.mcp('approve_drafted_action', { actionId, ownerWord: word }).ok, true);
  assert.deepEqual(marks(w), ['create agent', 'approve agent']);
  const source = w.human('create_backup').artifactRef;
  for (const there of [{ ...w.deps, actor: 'studio' }, { ...freshDeps(), ids: systemIdGen, actor: 'studio', backupDir: join(dir, 'backups') }]) {
    const back = getAction('restore_backup').run(there, { source, newWorkspaceName: 'Kopie AG', confirmed: true, idempotencyKey: 'rs' });
    assert.equal(back.ok, true, JSON.stringify(back).slice(0, 600));
    // A restored book books nothing by itself until a person says so again (G04 item 18); then the yes to the series still counts.
    const again = getAction('settings_set').run(there, { workspaceId: back.workspaceId, key: 'bills.recurring_mode', value: 'post', reason: 'Beispiel', idempotencyKey: 'rs-mode' });
    assert.equal(again.ok, true, JSON.stringify(again));
    schedulerOf(there, back.workspaceId).autopilotTickOnce(back.workspaceId);
    assert.deepEqual(there.store.db.prepare('SELECT status FROM vendor_bill WHERE workspace_id = ?').all(back.workspaceId).map((b) => b.status), ['posted']);
  }
  assert.deepEqual(w.bills(), [], 'the original is untouched');
});

test('round 2: another company\'s yes does not count (§H-TENANT)', () => {
  const w = world();
  unasked(w);
  const id = w.rows()[0].id;
  w.deps.store.db.pragma('foreign_keys = OFF');
  w.deps.store.db.prepare("INSERT INTO audit_log (id, workspace_id, entity_kind, entity_id, action, actor, at, prev_hash, hash) VALUES ('x', ?, 'bill_series', ?, 'approve', 'studio', ?, NULL, 'x')").run('ws_other', id, AT);
  w.tick();
  assert.deepEqual(w.bills(), ['draft']);
});
