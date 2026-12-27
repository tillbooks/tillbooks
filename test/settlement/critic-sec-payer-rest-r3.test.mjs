// @ts-nocheck
// Independent critic, round 3, of `claude/sec-payer-rest-2-c` at 5ef4d3b43 (D319 point 3, A42 §4.7 point 4): the agent copies
// a book that names payers by default, `refuse` is the opt-in. Report: `docs/planning/critics/sec-payer-rest-critic-r3.md`.
// SYNTHETIC BY CONSTRUCTION: the invented platform of `support.mjs`; every person and file is invented here.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { importSettlement } from '../../dist/core/settlement/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { handleRest } from '../../dist/api/rest.js';
import { settlementWorld, setTemplate, julyFile, must } from './support.mjs';

const COPY = 'settlement.agent_whole_book_copy';
const PAYER = 'Zyxlena Quorbel';

/** A book with settlement events, an invoice Beleg on one of them, and no setting of the three changed. */
function book(mode = 'transfer_only') {
  const t = settlementWorld({ payoutBooking: mode });
  setTemplate(t);
  const settlement = julyFile();
  settlement.events[0].counterparty = PAYER;
  must(importSettlement(t.ctx, { settlement, idempotencyKey: 'imp', attachments: [{ fileName: 'r.pdf', contentBase64: Buffer.from('%PDF-1.4\n% r\n%%EOF').toString('base64'), documentNumber: 'KW-R-0001' }] }));
  const backupDir = mkdtempSync(join(tmpdir(), 'till-critic-r3-'));
  let now = '2026-07-20T06:00:00.000Z';
  let n = 0;
  const run = (actor, verb, input = {}) => handleRest(verb, { workspaceId: t.workspaceId, ...input }, { ...t.deps, backupDir, clock: { now: () => now }, actor }).body;
  return {
    t, run, backupDir,
    at: (day) => { now = `${day}T06:00:00.000Z`; },
    copy: (actor, verb, input = {}) => run(actor, verb, { ...input, idempotencyKey: `copy-${(n += 1)}` }),
    set: (key, value) => must(settingsSet(t.ctx, { key, value, reason: 'Testfall (erfunden)', idempotencyKey: `set-${(n += 1)}` })),
    value: () => run('studio', 'settings_get', { key: COPY }).setting.value,
    step: () => must(run('agent', 'setup_status', { show: 'all' })).steps.find((s) => s.id === 'S1').how.agent,
    waiting: () => run('studio', 'attention_list').items.filter((i) => i.queueId === 'copy_rule_refused').length,
  };
}

for (const mode of ['transfer_only', 'breakdown']) {
  test(`[default] ${mode}: on a book with settlement events the agent makes a backup, a whole export and a scoped export, and the setup step is its own`, () => {
    const b = book(mode);
    assert.equal(b.value(), 'allow');
    must(b.copy('agent', 'create_backup'));
    must(b.copy('agent', 'export_workspace'));
    must(b.copy('agent', 'export_workspace', { scope: ['settlement_event', 'journal_entry'] }));
    assert.equal(readdirSync(b.backupDir).length, 3);
    assert.equal(b.step(), 'may_do');
  });
}

test('[default] a daily backup rule the agent wrote keeps running; under refuse it stops and waits once in Pendenzen; allow brings it back', () => {
  const b = book();
  must(b.run('studio', 'set_agent_dial', { capability: 'customize', level: 'auto', idempotencyKey: 'dial' }));
  const { rule } = must(b.run('agent', 'create_automation_rule', { name: 'Sicherung', trigger: { event: 'schedule.daily' }, action: { tool: 'create_backup', inputTemplate: {} }, idempotencyKey: 'r' }));
  must(b.run('studio', 'enable_automation_rule', { ruleId: rule.ruleId }));
  const day = (d) => {
    b.at(d);
    must(b.run('studio', 'run_due_automations'));
    const last = b.t.store.db.prepare('SELECT status, error_code AS code, actor FROM automation_run WHERE rule_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1').get(rule.ruleId);
    return [last.actor, last.status, last.code, b.waiting()];
  };
  assert.deepEqual(day('2026-07-22'), ['agent', 'ok', null, 0]);
  b.set(COPY, 'refuse');
  assert.deepEqual(day('2026-07-23'), ['agent', 'failed', 'setting_locked', 1]);
  b.set(COPY, 'allow');
  assert.deepEqual(day('2026-07-24'), ['agent', 'ok', null, 0]);
});

test('[refuse] backup, whole export and a scope with payers refuse with the setting, a scope without payers is made, a person makes all, and the step is a person\'s', () => {
  const b = book();
  b.set(COPY, 'refuse');
  for (const [verb, input] of [['create_backup', {}], ['export_workspace', {}], ['export_workspace', { scope: ['settlement_event'] }], ['export_workspace', { scope: ['stored_file_blob'] }], ['export_workspace', { scope: [] }]]) {
    const r = b.copy('agent', verb, input);
    assert.deepEqual([r.ok, r.error, r.key, r.value], [false, 'setting_locked', COPY, 'refuse'], `${verb} ${JSON.stringify(input)}`);
  }
  assert.deepEqual(readdirSync(b.backupDir), [], 'nothing was written');
  must(b.copy('agent', 'export_workspace', { scope: ['account'] }));
  must(b.copy('studio', 'create_backup'));
  must(b.copy('studio', 'export_workspace'));
  assert.equal(b.step(), 'person_only');
});

test('[human only] in both directions: whatever the agent tries, the value stays, and a person switches it', () => {
  for (const [from, to] of [['allow', 'refuse'], ['refuse', 'allow']]) {
    const b = book();
    must(b.run('studio', 'set_agent_dial', { capability: 'post', level: 'auto', idempotencyKey: 'd1' }));
    must(b.run('studio', 'set_agent_dial', { capability: 'customize', level: 'auto', idempotencyKey: 'd2' }));
    b.set(COPY, from);
    const pack = { format: 'till.config', formatVersion: 1, layers: { settings: { [COPY]: to } } };
    const tries = {
      settings_set: { key: COPY, value: to, reason: 'x', idempotencyKey: 'a1' },
      settings_reset: { key: COPY, reason: 'x', idempotencyKey: 'a2' },
      config_apply: { package: pack, expectPreviewSha256: b.run('agent', 'config_diff', { package: pack }).previewSha256, reason: 'x', idempotencyKey: 'a3' },
      create_automation_rule: { name: 'x', trigger: { event: 'schedule.daily' }, action: { tool: 'settings_set', inputTemplate: { key: COPY, value: to, reason: 'x' } }, enabled: true, idempotencyKey: 'a4' },
    };
    for (const [verb, input] of Object.entries(tries)) {
      const r = b.run('agent', verb, input);
      if (r.unchanged === true) assert.deepEqual([verb, from], ['settings_reset', 'allow'], 'only a reset of the default itself is a no-op');
      else if (r.drafted === true) assert.equal(b.run('agent', 'approve_drafted_action', { actionId: r.actionId }).ok, false, `${verb}: the agent approves nothing`);
      else assert.equal(r.ok, false, `${verb} ${JSON.stringify(r)}`);
      assert.equal(b.value(), from, verb);
    }
    must(b.run('studio', 'settings_set', { key: COPY, value: to, reason: 'Testfall', idempotencyKey: 'p' }));
    assert.equal(b.value(), to);
  }
});

test('[known limit] withheld alone keeps the Beleg from the agent\'s reads, not from the copy it makes: that takes refuse too', () => {
  const b = book();
  b.set('settlement.agent_sees_belege', 'withheld');
  const fileId = b.t.store.db.prepare("SELECT id FROM stored_file WHERE entity_kind = 'journal_entry'").get().id;
  assert.equal(b.run('agent', 'files_get_content', { fileId }).key, 'settlement.agent_sees_belege');
  const documents = () => readdirSync(b.backupDir, { recursive: true }).filter((p) => /documents.+\.\w+$/.test(String(p))).length;
  must(b.copy('agent', 'export_workspace'));
  assert.equal(documents(), 1, 'the export carries the file');
  b.set(COPY, 'refuse');
  assert.equal(b.copy('agent', 'export_workspace').key, COPY);
  assert.equal(documents(), 1);
});
