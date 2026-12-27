// @ts-nocheck
/**
 * A CUSTOMER SERIE ISSUES BY ITSELF ONLY WHILE A PERSON STANDS BEHIND IT (A12, A26), and an agent cannot change the VAT code a
 * recurring booking uses with nobody asked. Real seams: the MCP door, the dial, the scheduler. SYNTHETIC. Fixture clock 2026-07.
 *
 * HOW IT BITES: give the scheduler `issue: 'schedule'` again, or take the `vat_code_upsert` rule out of `INPUT_KEYED_DIAL_RULES`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { callTool } from '../../dist/api/mcp.js';
import { getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { createScheduler } from '../../dist/api/scheduler.js';
import { AT, freshDeps, mintWorkspace } from '../api/support.mjs';

function world(extra = {}) {
  const deps = { ...freshDeps(), ...extra };
  const { workspaceId, accId } = mintWorkspace(deps);
  let n = 0;
  const human = (name, input = {}) => {
    const r = getAction(name).run({ ...deps, actor: 'studio' }, { workspaceId, idempotencyKey: `k-${(n += 1)}`, ...input });
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r).slice(0, 600)}`);
    return r;
  };
  const agent = (name, input = {}) => JSON.parse(callTool({ ...deps, actor: 'agent' }, name, { workspaceId, idempotencyKey: `a-${(n += 1)}`, ...input }).content[0].text);
  const dial = (level) => human('set_agent_dial', { capability: 'issue', level });
  const customer = (name) => human('create_contact', { partyRole: 'customer', name, address: { street: 'Weg', houseNo: '1', zip: '8000', city: 'Zürich', country: 'CH' } }).contact.id;
  human('vat_seed_defaults');
  human('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  human('settings_set', { key: 'recurring.auto_generate', value: 'honour_auto_issue', reason: 'Beispiel' });
  const serie = { contactId: customer('Kundin Beispiel AG'), interval: 'monthly', anchorDate: '2026-07-01', autoIssue: true, lines: [{ description: 'Abo', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'none' }] };
  const scheduler = createScheduler(deps, { listWorkspaceIds: () => [workspaceId], runDue: () => undefined, bankAutoSync: false, ruleMiner: false, belegeingang: false });
  const all = (sql) => deps.store.db.prepare(sql).all(workspaceId).map((r) => ({ ...r }));
  return {
    deps, workspaceId, accId, human, agent, dial, customer, serie, all,
    /** What the scheduler made of the one due period: issued, or a draft that waits for a person. */
    made: () => {
      scheduler.autopilotTickOnce(workspaceId);
      return all('SELECT status FROM document WHERE workspace_id = ? ORDER BY rowid').map((d) => (d.status === 'draft' ? 'draft' : 'issued'));
    },
    approve: (r) => {
      assert.equal(r.drafted, true, JSON.stringify(r).slice(0, 400));
      return human('approve_drafted_action', { actionId: r.actionId });
    },
    /** The owner said yes to the agent in the conversation, and the agent passes the words on. */
    onWord: (r) => {
      human('settings_set', { key: 'agent.approve_on_owner_word', value: 'on', reason: 'Beispiel' });
      return agent('approve_drafted_action', { actionId: r.actionId, ownerWord: { quote: 'Ja, mach das so.', saidAt: AT } });
    },
    /** A write the agent does under an `auto` the person takes back right after. */
    alone: (name, input) => {
      dial('auto');
      const r = agent(name, input);
      assert.equal(r.ok, true, JSON.stringify(r).slice(0, 400));
      dial('ask');
      return r;
    },
    marks: () => all("SELECT action FROM audit_log WHERE workspace_id = ? AND action IN ('recurring_agent_alone', 'recurring_confirmed') ORDER BY rowid").map((r) => r.action.slice(10)),
  };
}
const ok = (r) => (assert.equal(r.ok, true, JSON.stringify(r).slice(0, 400)), r);

test('a person made it, or approved the proposal: it issues', () => {
  const own = world();
  own.human('create_recurring_schedule', own.serie);
  assert.deepEqual([own.made(), own.marks()], [['issued'], []]);
  const asked = world();
  asked.approve(asked.agent('create_recurring_schedule', asked.serie));
  assert.deepEqual([asked.made(), asked.marks()], [['issued'], ['confirmed']]);
  const said = world();
  said.onWord(said.agent('create_recurring_schedule', said.serie));
  assert.deepEqual([said.made(), said.marks()], [['issued'], ['confirmed']]);
});

test('the agent wrote it with nobody asked: it issues while the dial says auto, and drafts once it is taken back', () => {
  const w = world();
  const { schedule } = w.alone('create_recurring_schedule', w.serie);
  assert.deepEqual([w.made(), w.marks()], [['draft'], ['agent_alone']]);
  assert.equal(w.human('get_recurring_schedule', { scheduleId: schedule.id }).schedule.heldFor, 'nobody_asked');
  assert.deepEqual(w.all('SELECT outcome, note FROM recurring_run_log WHERE workspace_id = ?').map((r) => [r.outcome, JSON.parse(r.note).held]), [['drafted', 'nobody_asked']]);
  const live = world();
  live.alone('create_recurring_schedule', live.serie);
  live.dial('auto');
  assert.deepEqual(live.made(), ['issued']);
});

test('what the agent changed alone on a person\'s Serie waits too: the price, the switch, a dated change, the customer of a merge', () => {
  const change = (patch, more = {}) => (w, scheduleId) => w.alone('update_recurring_schedule', { scheduleId, patch, ...more });
  const lines = [{ description: 'Abo', quantityMilli: 1000, unitPriceMinor: 99000, taxCode: 'none' }];
  const switchOn = change({ autoIssue: true });
  for (const act of [
    change({ lines }),
    switchOn,
    change({ lines }, { effectiveFrom: '2026-08-01' }),
    (w) => {
      w.human('set_agent_dial', { capability: 'erase', level: 'auto' });
      w.alone('contacts_merge', { sourceId: w.serie.contactId, targetId: w.customer('Zweite Beispiel AG') });
    },
  ]) {
    const w = world();
    act(w, w.human('create_recurring_schedule', { ...w.serie, autoIssue: act !== switchOn }).schedule.id);
    assert.deepEqual([w.made(), w.marks()], [['draft'], ['agent_alone']]);
  }
});

test('a name or a payment term is free for the agent and stops nothing', () => {
  const w = world();
  const { schedule } = w.human('create_recurring_schedule', w.serie);
  ok(w.agent('update_recurring_schedule', { scheduleId: schedule.id, patch: { name: 'Abo Beispiel', dueDays: 20 } }));
  assert.deepEqual([w.made(), w.marks()], [['issued'], []]);
});

test('a person lets it issue again: by saving it with the switch on, by resuming it, or by approving the agent\'s next change', () => {
  const lines = [{ description: 'Abo', quantityMilli: 1000, unitPriceMinor: 12000, taxCode: 'none' }];
  for (const [yes, status] of [
    [(w, scheduleId) => w.human('update_recurring_schedule', { scheduleId, patch: { autoIssue: true } }), 'issued'],
    [(w, scheduleId) => (w.human('pause_recurring_schedule', { scheduleId }), w.human('resume_recurring_schedule', { scheduleId })), 'issued'],
    [(w, scheduleId) => w.approve(w.agent('update_recurring_schedule', { scheduleId, patch: { lines } })), 'issued'],
    [(w, scheduleId) => w.human('update_recurring_schedule', { scheduleId, patch: { name: 'Nur der Name' } }), 'draft'],
  ]) {
    const w = world();
    yes(w, w.alone('create_recurring_schedule', w.serie).schedule.id);
    assert.deepEqual(w.made(), [status], String(yes));
  }
});

test('a form left open does not undo a switch somebody else made since, and says no yes to it', () => {
  const read = (is) => (w, scheduleId, more = {}) => w.human('update_recurring_schedule', { scheduleId, patch: { name: 'Umbenannt', autoIssue: is }, autoIssueRead: is, ...more }).schedule;
  const issues = (w) => w.all('SELECT auto_issue FROM recurring_schedule WHERE workspace_id = ?')[0].auto_issue;

  // Read on, turned off by somebody else, saved: it stays off, today and from a planned day.
  for (const more of [{}, { effectiveFrom: '2026-12-01' }]) {
    const w = world();
    const { id } = w.human('create_recurring_schedule', w.serie).schedule;
    w.human('update_recurring_schedule', { scheduleId: id, patch: { autoIssue: false } });
    const after = read(true)(w, id, more);
    assert.equal(issues(w), 0);
    assert.equal(after.pendingChange?.autoIssue, undefined);
    assert.equal(more.effectiveFrom === undefined ? after.name : after.pendingChange.name, 'Umbenannt', 'the rest is saved');
    assert.deepEqual(w.made(), ['draft']);
  }
  // Read off, turned on since: it stays on. A day somebody planned to turn it off stays planned.
  const on = world();
  const { id } = on.human('create_recurring_schedule', { ...on.serie, autoIssue: false }).schedule;
  on.human('update_recurring_schedule', { scheduleId: id, patch: { autoIssue: true } });
  read(false)(on, id);
  assert.equal(issues(on), 1);
  on.human('update_recurring_schedule', { scheduleId: id, patch: { autoIssue: false }, effectiveFrom: '2026-12-01' });
  assert.equal(read(true)(on, id).pendingChange.autoIssue, false);

  // Turned off by the agent alone meanwhile: what the form repeats is no yes to it, nor in a planned change.
  for (const more of [{}, { effectiveFrom: '2026-12-01' }]) {
    const w = world();
    const mine = w.human('create_recurring_schedule', w.serie).schedule.id;
    w.alone('update_recurring_schedule', { scheduleId: mine, patch: { autoIssue: false } });
    const before = w.marks();
    read(true)(w, mine, more);
    assert.deepEqual([issues(w), w.marks()], [0, before]);
  }

  // Nothing switched since: the repeated switch is the yes it was. And a switch the form did change is one.
  const y = world();
  const theirs = y.alone('create_recurring_schedule', y.serie).schedule.id;
  read(true)(y, theirs);
  assert.deepEqual(y.made(), ['issued']);
  const z = world();
  const off = z.human('create_recurring_schedule', { ...z.serie, autoIssue: false }).schedule.id;
  z.human('update_recurring_schedule', { scheduleId: off, patch: { autoIssue: true }, autoIssueRead: false });
  assert.equal(issues(z), 1);
});

test('an approved proposal switches what its card says, whatever the agent claims to have read', () => {
  const lines = [{ description: 'Abo', quantityMilli: 1000, unitPriceMinor: 99000, taxCode: 'none' }];
  for (const [was, to] of [[true, false], [false, true]]) {
    for (const more of [{}, { effectiveFrom: '2026-08-01' }]) {
      const w = world();
      const { id } = w.human('create_recurring_schedule', { ...w.serie, autoIssue: was }).schedule;
      w.approve(w.agent('update_recurring_schedule', { scheduleId: id, patch: { autoIssue: to, lines }, autoIssueRead: to, ...more }));
      const s = w.human('get_recurring_schedule', { scheduleId: id }).schedule;
      assert.equal(more.effectiveFrom === undefined ? s.autoIssue : s.pendingChange.autoIssue, to);
    }
  }
  // A planned switch is on only when it says `true`, as today's is.
  const w = world();
  const { id } = w.human('create_recurring_schedule', w.serie).schedule;
  w.approve(w.agent('update_recurring_schedule', { scheduleId: id, patch: { autoIssue: 'false' }, effectiveFrom: '2026-08-01' }));
  assert.equal(w.human('get_recurring_schedule', { scheduleId: id }).schedule.pendingChange.autoIssue, false);
});

test('a Serie from before the marks: an executed proposal counts as the yes, an agent\'s own does not', () => {
  for (const [approved, status] of [[true, 'issued'], [false, 'draft']]) {
    const w = world();
    if (approved) w.onWord(w.agent('create_recurring_schedule', w.serie));
    else w.alone('create_recurring_schedule', w.serie);
    for (const t of w.deps.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'audit_log'").pluck().all()) w.deps.store.db.exec(`DROP TRIGGER ${t}`);
    w.deps.store.db.prepare("DELETE FROM audit_log WHERE action IN ('recurring_agent_alone', 'recurring_confirmed')").run();
    assert.deepEqual([w.marks(), w.made()], [[], [status]]);
  }
});

test('a person who runs the due invoices issues what is due, whoever wrote the Serie', () => {
  const w = world();
  w.alone('create_recurring_schedule', w.serie);
  w.human('run_due_recurring', {});
  assert.deepEqual(w.all('SELECT status FROM document WHERE workspace_id = ?').map((d) => d.status === 'draft'), [false]);
});

test('a yes to merging two customers is no yes to the Serie the agent wrote alone', () => {
  const w = world();
  w.alone('create_recurring_schedule', w.serie);
  w.approve(w.agent('contacts_merge', { sourceId: w.serie.contactId, targetId: w.customer('Zweite Beispiel AG') }));
  assert.deepEqual([w.made(), w.marks()], [['draft'], ['agent_alone']]);
});

test('a rule that resumes the Serie is no yes to it, not even a person\'s rule', () => {
  const w = world();
  const { schedule } = w.alone('create_recurring_schedule', w.serie);
  w.human('create_automation_rule', { name: 'Weiter', trigger: { event: 'vendor_bill.posted' }, action: { tool: 'resume_recurring_schedule', inputTemplate: { scheduleId: schedule.id } } });
  w.human('pause_recurring_schedule', { scheduleId: schedule.id });
  const vendorId = w.human('create_contact', { partyRole: 'vendor', name: 'Lieferantin Beispiel AG' }).contact.id;
  const { vendorBillId } = w.human('create_vendor_bill', { vendorId, billDate: '2026-07-10', dueDate: '2026-08-10', amountMinor: 10000, amountIsGross: true, taxCode: 'none', expenseAccountId: w.accId('6000') });
  w.human('post_vendor_bill', { vendorBillId });
  assert.equal(w.human('get_recurring_schedule', { scheduleId: schedule.id }).schedule.status, 'active', 'the rule ran');
  assert.deepEqual([w.made(), w.marks()], [['draft'], ['agent_alone']]);
});

test('the later word counts, also within one moment of the clock', () => {
  const w = world();
  const { schedule } = w.alone('create_recurring_schedule', w.serie);
  const lines = (unitPriceMinor) => ({ scheduleId: schedule.id, patch: { lines: [{ ...w.serie.lines[0], unitPriceMinor }] } });
  w.human('update_recurring_schedule', { scheduleId: schedule.id, patch: { autoIssue: true } });
  w.alone('update_recurring_schedule', lines(11000));
  w.alone('update_recurring_schedule', lines(12000));
  assert.deepEqual([w.made(), w.marks()], [['draft'], ['agent_alone', 'confirmed', 'agent_alone']]);
});

test('a call that changes nothing of what is billed holds nothing back, and billing ahead asks', () => {
  const w = world();
  w.human('settings_set', { key: 'recurring.prebill', value: 'on', reason: 'Beispiel' });
  const { schedule } = w.human('create_recurring_schedule', w.serie);
  w.alone('update_recurring_schedule', { scheduleId: schedule.id, patch: { interval: 'monthly' } });
  const ahead = w.agent('update_recurring_schedule', { scheduleId: schedule.id, patch: { prebillPeriods: 12 } });
  assert.deepEqual([ahead.drafted, ahead.dialCapability], [true, 'issue']);
  assert.deepEqual([w.made(), w.marks()], [['issued'], []]);
});

test('another company\'s yes does not count (§H-TENANT)', () => {
  const w = world();
  const { schedule } = w.alone('create_recurring_schedule', w.serie);
  w.deps.store.db.pragma('foreign_keys = OFF');
  w.deps.store.db.prepare("INSERT INTO audit_log (id, workspace_id, entity_kind, entity_id, action, actor, at, prev_hash, hash) VALUES ('x', 'ws_other', 'recurring_schedule', ?, 'recurring_confirmed', 'studio', ?, NULL, 'x')").run(schedule.id, AT);
  assert.deepEqual(w.made(), ['draft']);
});

test('on another computer, where nobody knows the agent member, its Serie still waits', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'till-rpb-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const w = world({ backupDir: join(dir, 'backups') });
  const { token } = w.human('invite_member', { email: 'bot@beispiel.example', role: 'owner', kind: 'agent' });
  const served = () => {
    const id = resolveServedActor(w.deps.store, 'bot@beispiel.example');
    return { ...w.deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
  };
  ok(getAction('accept_invite').run(served(), { token }));
  w.dial('auto');
  ok(JSON.parse(callTool(served(), 'create_recurring_schedule', { workspaceId: w.workspaceId, idempotencyKey: 'bot-1', ...w.serie }).content[0].text));
  w.dial('ask');
  const source = w.human('create_backup').artifactRef;
  const there = { ...freshDeps(), ids: systemIdGen, actor: 'studio', backupDir: join(dir, 'backups') };
  for (const forget of [false, true]) {
    const back = ok(getAction('restore_backup').run(there, { source, newWorkspaceName: `Kopie ${forget} AG`, confirmed: true, agentPowers: 'as_backup', idempotencyKey: `rs-${forget}` }));
    // A book from before the marks says it through its author alone.
    if (forget) {
      for (const name of there.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'audit_log'").pluck().all()) there.store.db.exec(`DROP TRIGGER ${name}`);
      there.store.db.prepare("DELETE FROM audit_log WHERE action = 'recurring_agent_alone'").run();
    }
    assert.equal(there.store.db.prepare('SELECT auto_issue FROM recurring_schedule WHERE workspace_id = ?').pluck().get(back.workspaceId), 1);
    createScheduler(there, { listWorkspaceIds: () => [back.workspaceId], runDue: () => undefined, bankAutoSync: false, ruleMiner: false, belegeingang: false }).autopilotTickOnce(back.workspaceId);
    assert.deepEqual(there.store.db.prepare('SELECT status FROM document WHERE workspace_id = ?').pluck().all(back.workspaceId), ['draft']);
  }
});

test('on another computer a person\'s yes still counts: their own Serie, one the agent changed with a yes, one they saved again', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'till-rpb-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const w = world({ backupDir: join(dir, 'backups') });
  const { token } = w.human('invite_member', { email: 'anna@beispiel.example', role: 'owner' });
  const anna = (name, input) => {
    const id = resolveServedActor(w.deps.store, 'anna@beispiel.example');
    return ok(getAction(name).run({ ...w.deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource }, { ...(name === 'accept_invite' ? {} : { workspaceId: w.workspaceId }), ...input }));
  };
  anna('accept_invite', { token });
  const made = (key) => anna('create_recurring_schedule', { ...w.serie, idempotencyKey: `anna-${key}` }).schedule.id;
  const patch = (price) => ({ lines: [{ description: 'Abo', quantityMilli: 1000, unitPriceMinor: price, taxCode: 'none' }] });
  anna('update_recurring_schedule', { scheduleId: made(1), patch: { autoIssue: true } });
  const approved = made(2);
  anna('approve_drafted_action', { actionId: w.agent('update_recurring_schedule', { scheduleId: approved, patch: patch(51000) }).actionId });
  const saved = made(3);
  w.alone('update_recurring_schedule', { scheduleId: saved, patch: patch(52000) });
  anna('update_recurring_schedule', { scheduleId: saved, patch: { autoIssue: true } });
  const waits = made(4);
  w.alone('update_recurring_schedule', { scheduleId: waits, patch: patch(53000) });
  assert.deepEqual(w.marks(), ['confirmed', 'agent_alone', 'confirmed', 'agent_alone'], 'their own Serie needs no mark');

  const source = w.human('create_backup').artifactRef;
  const there = { ...freshDeps(), ids: systemIdGen, actor: 'studio', backupDir: join(dir, 'backups') };
  const back = ok(getAction('restore_backup').run(there, { source, newWorkspaceName: 'Kopie AG', confirmed: true, agentPowers: 'as_backup', idempotencyKey: 'rs-1' }));
  createScheduler(there, { listWorkspaceIds: () => [back.workspaceId], runDue: () => undefined, bankAutoSync: false, ruleMiner: false, belegeingang: false }).autopilotTickOnce(back.workspaceId);
  const status = there.store.db
    .prepare('SELECT s.rowid AS nr, d.status AS status FROM recurring_schedule s JOIN recurring_run_log l ON l.schedule_id = s.id JOIN document d ON d.id = l.document_id WHERE s.workspace_id = ? ORDER BY s.rowid')
    .all(back.workspaceId);
  assert.deepEqual(status.map((r) => (r.status === 'draft' ? 'draft' : 'issued')), ['issued', 'issued', 'issued', 'draft']);
});

const codeOf = (w) => w.all('SELECT * FROM tax_code WHERE workspace_id = ?').find((c) => c.kind === 'output' && c.rate_bp > 0);
const upsert = (c, over = {}) => ({ code: c.code, kind: c.kind, rateBp: c.rate_bp, formLine: c.esa_form_line, label: c.label, ...over });

test('a VAT code: free with nothing recurring in the book, asked once there is, and a label or a new code stays free', () => {
  const w = world();
  w.human('update_company_profile', { mwstNo: 'CHE-123.456.788 MWST' });
  w.deps.store.db.prepare('UPDATE workspace SET vat_registered = 1 WHERE id = ?').run(w.workspaceId);
  const c = codeOf(w);
  const free = w.agent('vat_code_upsert', upsert(c, { validFrom: '2024-01-01' }));
  assert.equal(free.drafted, undefined, JSON.stringify(free));
  w.human('create_recurring_schedule', { ...w.serie, lines: [{ ...w.serie.lines[0], taxCode: c.code }] });
  const now = codeOf(w);
  for (const over of [{ rateBp: 380 }, { formLine: '999' }, { kind: 'exempt' }, { validFrom: '2026-12-01' }, { validFrom: '' }]) {
    const r = w.agent('vat_code_upsert', upsert(now, over));
    assert.deepEqual([r.drafted, r.dialCapability], [true, 'post'], JSON.stringify([over, r]));
  }
  for (const over of [{ label: 'Anderer Name' }, { code: 'NEU-1' }]) {
    const r = w.agent('vat_code_upsert', upsert(now, over));
    assert.equal(r.drafted, undefined, JSON.stringify([over, r]));
  }
  assert.equal(codeOf(w).rate_bp, now.rate_bp);
});

function registered() {
  const w = world();
  w.human('update_company_profile', { mwstNo: 'CHE-123.456.788 MWST' });
  w.deps.store.db.prepare('UPDATE workspace SET vat_registered = 1 WHERE id = ?').run(w.workspaceId);
  const c = codeOf(w);
  return { w, c, book: () => w.human('create_recurring_schedule', { ...w.serie, lines: [{ ...w.serie.lines[0], taxCode: c.code }] }) };
}

test('what the engine refuses anyway is refused at once, not proposed', () => {
  const { w, c, book } = registered();
  book();
  assert.equal(w.agent('vat_code_upsert', upsert(c, { rateBp: 99999 })).error, 'invalid_rate');
  assert.deepEqual(w.made(), ['issued']);
  assert.equal(w.agent('vat_code_upsert', upsert(c, { rateBp: 380 })).error, 'referenced_code_immutable');
});

test('an archived code comes back only with a yes while something recurring is set up; archiving it stays free', () => {
  const { w, c, book } = registered();
  ok(w.agent('vat_code_deactivate', { code: c.code }));
  assert.equal(w.agent('vat_code_reactivate', { code: c.code }).drafted, undefined);
  book();
  ok(w.agent('vat_code_deactivate', { code: c.code }));
  const r = w.agent('vat_code_reactivate', { code: c.code });
  assert.deepEqual([r.drafted, r.dialCapability], [true, 'post'], JSON.stringify(r));
});

test('a proposal to change a code goes stale when the code changed meanwhile', () => {
  const { w, c, book } = registered();
  book();
  const r = w.agent('vat_code_upsert', upsert(c, { validFrom: '2026-12-01' }));
  assert.equal(r.drafted, true);
  w.human('vat_code_upsert', upsert(c, { validFrom: '2025-01-01' }));
  const said = getAction('approve_drafted_action').run({ ...w.deps, actor: 'studio' }, { workspaceId: w.workspaceId, actionId: r.actionId, idempotencyKey: 'late' });
  assert.deepEqual([said.ok, codeOf(w).valid_from], [false, '2025-01-01'], JSON.stringify(said).slice(0, 300));
});
