// @ts-nocheck
/**
 * An install and a company with one right of the agent of each kind, for the suites of G04 item 18 (option C).
 *
 * SYNTHETIC BY CONSTRUCTION: every company, person, rule and amount is invented.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';

export const AT = '2026-07-16T09:00:00.000Z';
export const RULE = 'access.restore_agent_powers';
let keys = 0;
export const key = () => `rps-${++keys}`;
export function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 900)}`);
  return r;
}

export function install(t) {
  const dir = mkdtempSync(join(tmpdir(), 'till-rpc-'));
  mkdirSync(join(dir, 'main'), { recursive: true });
  const file = join(dir, 'main', 'till.db');
  const clock = { now: () => AT };
  const store = new SqliteStore({ location: file, clock });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const deps = { store, clock, ids: systemIdGen, actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backups'), embedder: true };
  const person = { ...deps, identitySource: 'local_client' };
  const agent = { ...deps, actor: 'agent' };
  const within = (act) => {
    const before = process.env.TILL_DB_PATH;
    process.env.TILL_DB_PATH = file;
    try {
      return act();
    } finally {
      if (before === undefined) delete process.env.TILL_DB_PATH;
      else process.env.TILL_DB_PATH = before;
    }
  };
  const run = (verb, input, as = person) => within(() => getAction(verb).run(as, input));
  const at = (workspaceId) => ({
    workspaceId,
    run: (verb, input = {}, as) => run(verb, { workspaceId, idempotencyKey: key(), ...input }, as),
    w: (verb, input = {}, as) => must(run(verb, { workspaceId, idempotencyKey: key(), ...input }, as), verb),
    apply: (choices, idempotencyKey = key(), as) => run('apply_restored_agent_powers', { workspaceId, choices, idempotencyKey }, as),
    one: (sql, ...args) => store.db.prepare(sql).pluck().get(workspaceId, ...args),
    all: (sql, ...args) => store.db.prepare(sql).all(workspaceId, ...args),
    setting: (k) => store.db.prepare('SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = ?').pluck().get(workspaceId, k),
    list: (input = {}, as) => run('list_restored_agent_powers', { workspaceId, ...input }, as),
    powers: () => must(run('list_restored_agent_powers', { workspaceId }), 'list').powers,
  });
  const restore = (source, extra = {}, as) => run('restore_backup', { source, newWorkspaceName: 'Kopie Beispiel', confirmed: true, idempotencyKey: key(), ...extra }, as);
  return { store, deps, person, agent, within, run, at, restore, count: (table) => store.db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get() };
}

/** A company with one right of each kind. `ids` are the names the question before a restore uses. */
export function company(i) {
  const a = i.at(must(i.run('create_workspace', { name: 'Tannhof Beispiel GmbH', idempotencyKey: key() }), 'company').workspaceId);
  a.w('settings_set', { key: 'agent.decide_proposals', value: 'decide' });
  a.w('settings_set', { key: 'rules.autobook_amount_headroom', value: 300 });
  a.w('set_agent_dial', { capability: 'post', level: 'auto' });
  const contact = a.w('create_contact', { name: 'Kundin Beispiel AG', partyRole: 'customer', address: { street: 'Musterstrasse', houseNo: '5', zip: '3000', city: 'Bern', country: 'CH' } }).contact.id;
  a.w('update_contact', { contactId: contact, patch: { ledgerGroundingEnabled: true } });
  const quiet = a.w('create_contact', { name: 'Lieferant Beispiel GmbH', partyRole: 'vendor' }).contact.id;
  const acc = (number) => a.one('SELECT id FROM account WHERE workspace_id = ? AND number = ?', number);
  const bankRule = (label, iban, granted) => {
    const id = i.deps.ids.next('bstd');
    i.store.db
      .prepare('INSERT INTO bank_standard (id, workspace_id, counterparty_key, counterparty_label, direction, account_id, tax_code, set_by, set_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)')
      .run(id, a.workspaceId, `iban:${iban}`, label, 'out', acc('6570'), 'studio', AT);
    if (granted)
      i.store.db
        .prepare("INSERT INTO rule_autobook_grant (id, workspace_id, standard_id, granted_by, granted_at, amount_ceiling_minor, ceiling_currency, clean_uses) VALUES (?, ?, ?, 'studio', ?, 12500, 'CHF', 5)")
        .run(i.deps.ids.next('agrant'), a.workspaceId, id, AT);
    return id;
  };
  const autobook = bankRule('Fernmeldewerk Beispiel AG', 'CH0000000000000000001', true);
  const unearned = bankRule('Druckhaus Muster GmbH', 'CH0000000000000000002', false);
  const vorlage = (label) =>
    a.w('set_bank_standard', {
      scope: 'manual',
      label,
      legs: [
        { accountId: acc('6000'), taxCode: null, side: 'debit', amount: { kind: 'ask', label } },
        { accountId: acc('1000'), taxCode: null, side: 'credit', amount: { kind: 'rest' } },
      ],
    }).standard.id;
  const schedule = a.w('set_vorlage_schedule', { vorlageId: vorlage('Miete'), every: 'month', anchorDay: 5, start: '2026-08-01', mode: 'post', asks: { 0: 250000 } }).schedule.scheduleId;
  // As if nobody could say who wrote it: that is what makes a restore stop it.
  i.store.db.pragma('ignore_check_constraints = ON');
  const freeze = i.store.db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'vorlage_schedule'").all();
  for (const f of freeze) i.store.db.exec(`DROP TRIGGER ${f.name}`);
  i.store.db.prepare('UPDATE vorlage_schedule SET content_by = NULL WHERE workspace_id = ?').run(a.workspaceId);
  for (const f of freeze) i.store.db.exec(f.sql);
  i.store.db.pragma('ignore_check_constraints = OFF');
  const newVorlage = vorlage('Leasing');
  const series = a.w('create_recurring_schedule', { contactId: contact, name: 'Wartung', lines: [{ description: 'Wartung', unitPriceMinor: 10000 }], interval: 'monthly', anchorDate: '2026-08-01', autoIssue: true }, i.agent).schedule.id;
  const ruleOf = (name) => ({ name, trigger: { event: 'contact.created' }, action: { tool: 'tasks_create', inputTemplate: { title: name } } });
  const automation = a.w('create_automation_rule', ruleOf('Begrüssen'), i.agent).rule.ruleId;
  a.w('enable_automation_rule', { ruleId: automation });
  return { a, contact, quiet, autobook, unearned, schedule, newVorlage, series, automation };
}

export const backup = (a) => a.w('create_backup').artifactRef;
export const copyOf = (i, a, extra) => {
  const r = must(i.restore(backup(a), extra), 'restore');
  return { r, c: i.at(r.workspaceId) };
};
export const of = (c, kind) => c.powers().find((p) => p.kind === kind);

/** A person who joins `c` with these rights and nothing else. */
export const member = (i, c, name, capabilities) => {
  const { roleId } = c.w('define_role', { name: `Rolle ${name}`, capabilities });
  const { token } = c.w('invite_member', { email: `${name}@muster.example`, role: roleId });
  const who = { ...i.deps, actor: name };
  must(i.run('accept_invite', { token, idempotencyKey: key() }, who), 'accept');
  return who;
};
