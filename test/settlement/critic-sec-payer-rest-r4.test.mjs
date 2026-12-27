// @ts-nocheck
// Independent critic, round 4, of `claude/sec-payer-rest-2-c` at cacfe61b6 (the merge of develop b1cf08137): the new Journal
// reads and the agent's restore against the payer rule. Report: `docs/planning/critics/sec-payer-rest-critic-r3.md`, «r4».
// SYNTHETIC BY CONSTRUCTION: the invented platform of `support.mjs`; every person and file is invented here.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { importSettlement } from '../../dist/core/settlement/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { handleRest } from '../../dist/api/rest.js';
import { settlementWorld, setTemplate, julyFile, must } from './support.mjs';

const COPY = 'settlement.agent_whole_book_copy';
const EMAIL = 'settlement.agent_sees_email';
const TEXT = 'settlement.entry_text_payer';
const PAYER = { name: 'Zyxlena Quorbel', email: 'zyxlena@example.invalid' };
const OTHER = { name: 'Aaron Abel', email: 'aaron@example.invalid' };

/** A July of sales whose payer stands in every place a producer and a person can write one. */
function book(payer, t = settlementWorld()) {
  setTemplate(t);
  const set = (key, value, n = '') => must(settingsSet(t.ctx, { key, value, reason: 'Testfall (erfunden)', idempotencyKey: `set-${key}-${value}${n}` }));
  set(TEXT, 'name');
  const settlement = julyFile();
  settlement.events.forEach((e, i) => {
    if (i % 2 === 0) Object.assign(e, { counterparty: payer.name, description: `Kauf ${payer.name}`, refs: { ...e.refs, counterpartyName: payer.name, counterpartyEmail: payer.email } });
  });
  const entries = must(importSettlement(t.ctx, { settlement, idempotencyKey: 'imp' })).events.map((e) => e.entryId).filter(Boolean);
  const run = (actor, verb, input = {}, deps = {}) => handleRest(verb, { workspaceId: t.workspaceId, ...input }, { ...t.deps, ...deps, actor }).body;
  must(run('studio', 'reverse_entry', { entryId: entries[1], date: '2026-07-30', idempotencyKey: 'rev' }));
  must(run('studio', 'comment_entry', { entryId: entries[0], text: `${payer.name} rief an`, idempotencyKey: 'note' }));
  must(run('studio', 'flag_entry', { entryId: entries[0], reason: `${payer.name} fragen`, idempotencyKey: 'flag' }));
  const view = must(run('studio', 'create_saved_view', { entityKind: 'journal_entry', name: 'Sicht', shared: true, filters: { q: payer.name }, idempotencyKey: 'view' })).savedView.viewId;
  return { t, run, set, entries, view };
}

test('[oracle] two books equal but for who paid give the agent the same Journal, whatever it searches, filters, sorts, pages, folds or forges', () => {
  const [a, b] = [book(PAYER), book(OTHER)];
  let asked = 0;
  const same = (verb, input) => {
    asked += 1;
    const [x, y] = [a, b].map((w) => w.run('agent', verb, input));
    assert.deepEqual(x, y, `${verb} ${JSON.stringify(input)}`);
    return x;
  };
  const forged = (key) => Buffer.from(JSON.stringify([key, '2026-07-15', '2026-07-15T00:00:00.000Z', 'entry_5'])).toString('base64url');
  const terms = ['Zyxlena', 'zyxlena quorbel', 'Aaron', PAYER.email, 'Kauf', '!Zyxlena', '>M', '=Kauf Zyxlena Quorbel', 'rief', 'fragen', 'kind:settlement'];
  for (const [verb, page] of [['list_journal', { limit: 4 }], ['journal_summary', { foldFrom: 2, limit: 2 }]]) {
    for (const sort of [undefined, { by: 'text', dir: 'asc' }, { by: 'text', dir: 'desc' }, { by: 'receipt', dir: 'asc' }]) {
      const base = { ...page, ...(sort === undefined ? {} : { sort }) };
      let answer = must(same(verb, base));
      while (answer.nextCursor) answer = must(same(verb, { ...base, cursor: answer.nextCursor }));
      for (const q of terms) for (const input of [{ q }, { columns: { text: q } }]) same(verb, { ...base, ...input });
      for (const key of ['Kauf M', 'Kauf Zyxlena Quorbel', 'a', null]) same(verb, { ...base, cursor: forged(key) });
    }
    same(verb, { savedViewId: a.view });
  }
  for (const entryId of a.entries) same('get_entry', { entryId });
  for (const period of ['2026-07', '2026']) same('review_checks', { period });
  same('attention_list', {});
  assert.ok(asked > 200);
  // The probe bites: a person's answers differ, and shown lets the agent read what a person reads.
  const count = (w, actor) => w.run(actor, 'list_journal', { q: 'Zyxlena', limit: 50 }).count;
  assert.ok(count(a, 'studio') > 0);
  assert.deepEqual([count(b, 'studio'), count(a, 'agent')], [0, 0]);
  a.set(EMAIL, 'shown');
  assert.equal(count(a, 'agent'), count(a, 'studio'));
});

/** A book on disk whose agent may restore: `access.agent_restore` is on, everybody seated. */
function restorable(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'till-critic-r4-'));
  const before = process.env.TILL_DB_PATH;
  mkdirSync(join(dir, 'main'));
  process.env.TILL_DB_PATH = join(dir, 'main', 'till.db');
  const t = settlementWorld();
  try {
    const w = book(PAYER, t);
    const deps = { backupDir: join(dir, 'backups'), supportDir: join(dir, 'support'), embedder: true };
    let n = 0;
    const run = (actor, verb, input = {}) => w.run(actor, verb, input, deps);
    const keyed = (actor, verb, input = {}) => run(actor, verb, { ...input, idempotencyKey: `r4-${(n += 1)}` });
    must(keyed('studio', 'invite_member', { email: 'k@muster.example', role: 'viewer' }));
    fn({ ...w, run, keyed, set: (key, value) => must(keyed('studio', 'settings_set', { key, value, reason: 'Testfall (erfunden)' })) });
  } finally {
    t.store.close?.();
    if (before === undefined) delete process.env.TILL_DB_PATH;
    else process.env.TILL_DB_PATH = before;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('[restore] an agent restores a backup from when the payer was shown and copies allowed: the copy masks and refuses as the book does today', () => {
  restorable(({ t, keyed, set, entries }) => {
    // The day of the backup: payers shown, copies allowed, and a Kontoblatt a person filed names the payer.
    set(EMAIL, 'shown');
    const report = must(keyed('studio', 'reports_save', { name: 'Kontoblatt', source: 'general_ledger', format: 'csv', statement: { period: { mode: 'fixed', from: '2026-01-01', to: '2026-12-31' }, compare: 'none', accountId: t.acc('1095') } })).report.id;
    must(keyed('studio', 'reports_run', { reportId: report, retain: true }));
    const source = must(keyed('studio', 'create_backup')).artifactRef;
    // Today.
    set(EMAIL, 'masked');
    set(COPY, 'refuse');
    assert.equal(keyed('agent', 'restore_backup', { source, newWorkspaceName: 'Kopie', confirmed: true, reason: 'x' }).error, 'person_only', 'off by default');
    set('access.agent_restore', 'on');
    const made = must(keyed('agent', 'restore_backup', { source, newWorkspaceName: 'Kopie', confirmed: true, reason: 'Probe' }));
    const copy = { workspaceId: made.workspaceId };
    assert.ok(t.store.db.prepare('SELECT COUNT(*) AS n FROM settlement_event WHERE workspace_id = ? AND entry_id IS NOT NULL').get(made.workspaceId).n >= entries.length, 'the copy holds the events, linked');
    assert.deepEqual([EMAIL, COPY].map((key) => must(keyed('studio', 'settings_get', { ...copy, key })).setting.value), ['masked', 'refuse']);
    for (const verb of ['create_backup', 'export_workspace']) assert.equal(keyed('agent', verb, copy).key, COPY, verb);
    for (const [key, value] of [[COPY, 'allow'], [EMAIL, 'shown']]) {
      const r = keyed('agent', 'settings_set', { ...copy, key, value, reason: 'x' });
      assert.ok(r.ok === false || r.drafted === true, JSON.stringify(r));
      assert.notEqual(must(keyed('studio', 'settings_get', { ...copy, key })).setting.value, value);
    }
    const journal = must(keyed('agent', 'list_journal', { ...copy, facts: true, limit: 200 }));
    assert.ok(journal.count >= entries.length);
    const file = t.store.db.prepare("SELECT id FROM stored_file WHERE workspace_id = ? AND entity_kind = 'report_run'").get(made.workspaceId).id;
    const read = keyed('agent', 'files_get_content', { ...copy, fileId: file });
    assert.equal(read.reason, 'names_payers', JSON.stringify(read).slice(0, 200));
    assert.doesNotMatch(JSON.stringify([made, journal, read, keyed('agent', 'journal_summary', { ...copy, foldFrom: 0 })]), /zyxlena|quorbel/i);
    assert.match(JSON.stringify(keyed('studio', 'list_journal', { ...copy, limit: 200 })), /Zyxlena/, 'the copy does hold the payer');
  });
});

test('[instance] no default of the instance switches the copy setting for the agent', () => {
  const w = book(PAYER);
  w.set(COPY, 'refuse');
  for (const [verb, input] of [['instance_settings_set', { key: COPY, value: 'allow' }], ['instance_settings_reset', { key: COPY }], ['instance_role_define', { roleId: 'x', name: 'x', rights: ['manage_settings'] }]]) {
    assert.equal(w.run('agent', verb, { ...input, reason: 'x', idempotencyKey: verb }).ok, false, verb);
  }
  assert.equal(w.run('studio', 'settings_get', { key: COPY }).setting.value, 'refuse');
});
