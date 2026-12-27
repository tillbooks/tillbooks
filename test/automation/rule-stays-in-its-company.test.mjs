/**
 * A rule acts in its own company (restore re-cut, `docs/planning/restore-recut-2212.md`, 22.12.2026).
 *
 * The fire path pins `workspaceId`, and that holds only for a verb that has the field. A rule brought in by a crafted backup
 * founded a group over another company with `group_set`, saved a mapping template every company was then offered, and moved
 * which template comes first by applying one. What a rule may name is therefore read from the registry here, never from a
 * list somebody remembers to extend.
 *
 * Synthetic data only: invented names.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { ACTIONS, getAction } from '../../dist/api/registry.js';
import { CAPABILITY_FOR_ACTION, isUngated } from '../../dist/core/access/actionCapabilities.js';
import { denylistVerbsOnLeg, isNotAutomatable } from '../../dist/core/automation/denylist.js';
import { freshDeps } from '../api/support.mjs';

const writes = ACTIONS.filter((a) => a.kind === 'write');
let n = 0;
const key = () => `rsc-${++n}`;

function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 300)}`);
  return r;
}

test('a write without a `workspaceId` is no rule action: the fire path has nothing to pin', () => {
  const loose = writes.filter((a) => a.inputSchema?.properties?.workspaceId === undefined);
  assert.ok(loose.length >= 20, `control: ${loose.length} such writes`);
  assert.deepEqual(
    loose.filter((a) => !isNotAutomatable(a.name)).map((a) => a.name),
    [],
    'Name it in NOT_AUTOMATABLE (leg d): a rule may not act where its company cannot be pinned.',
  );
  assert.ok(denylistVerbsOnLeg('d').includes('group_set'));
});

test('a write on the files of this computer is no rule action, although it names a company', () => {
  const machine = Object.entries(CAPABILITY_FOR_ACTION).filter(([, rule]) => isUngated(rule) && rule.shape === 'machine_scope').map(([name]) => name);
  const open = writes.map((a) => a.name).filter((name) => machine.includes(name));
  assert.deepEqual(open.sort(), ['clear_diagnostics', 'prepare_feedback', 'set_diagnostics'], 'control: the mark still names them');
  assert.deepEqual(open.filter((name) => !isNotAutomatable(name) || !denylistVerbsOnLeg('d').includes(name)), []);
});

test('a rule action that names a further company is one somebody looked at', () => {
  const names = (schema) =>
    Object.entries(schema?.properties ?? {}).flatMap(([k, v]) => [k, ...names(v), ...names(v?.items)]);
  const further = writes
    .filter((a) => !isNotAutomatable(a.name))
    .map((a) => [a.name, [...new Set(names(a.inputSchema))].filter((k) => k !== 'workspaceId' && /workspace|compan(y|ies)/i.test(k))])
    .filter(([, keys]) => keys.length > 0);
  // Each writes at home: the first two name a partner company, `update_account` answers `group_read_denied` for another
  // company, and `companyContactId` is a contact of the same book (the employer of a person, read by its workspace).
  assert.deepEqual(Object.fromEntries(further), {
    contacts_import: ['companyContactId'],
    create_contact: ['companyContactId'],
    ic_vat_map_set: ['partnerCompanyId'],
    item_copy_to_sites: ['companyIds'],
    update_account: ['icPartnerCompany'],
    update_contact: ['companyContactId'],
  });
});

test('the template table has two writing statements, both in maps.ts', () => {
  const root = join(import.meta.dirname, '..', '..', 'src');
  const found = [];
  for (const file of readdirSync(root, { recursive: true })) {
    if (!String(file).endsWith('.ts')) continue;
    const text = readFileSync(join(root, String(file)), 'utf8');
    for (const m of text.matchAll(/(INSERT(?: OR \w+)? INTO|REPLACE INTO|UPDATE|DELETE FROM)\s+"?migration_map_template\b/gi)) {
      found.push(`${relative(root, join(root, String(file)))}: ${m[1].toUpperCase()}`);
    }
  }
  assert.deepEqual(found, ['core/migration/maps.ts: INSERT INTO', 'core/migration/maps.ts: UPDATE']);
});

function office() {
  const deps = { ...freshDeps(), actor: 'studio' };
  const call = (verb, input) => getAction(verb).run(deps, input);
  const company = (name) => must(call('create_workspace', { name, idempotencyKey: key() }), name).workspaceId;
  const [home, other] = [company('Muster Garten GmbH'), company('Beispiel Velo AG')];
  const plan = (ws) => must(call('migration_create_plan', { workspaceId: ws, sourceSystem: 'csv', cutoverDate: '2020-01-01', localePack: 'ch', idempotencyKey: key() }), 'plan').planId;
  const template = (ws, target) => {
    const planId = plan(ws);
    must(call('migration_set_map', { workspaceId: ws, planId, kind: 'account', entries: [{ source: 'Kontokorrent Muster', target }], idempotencyKey: key() }), 'map');
    return must(call('migration_save_map_template', { workspaceId: ws, planId, name: `Vorlage ${target}`, sourceSystem: 'csv', kinds: ['account'], idempotencyKey: key() }), 'save').templateId;
  };
  const proposed = (ws) =>
    must(call('migration_suggest_map', { workspaceId: ws, planId: plan(ws), kind: 'account', headers: ['Kontokorrent Muster'] }), 'suggest').entries[0]?.target ?? null;
  const rows = () => JSON.stringify(deps.store.db.prepare('SELECT * FROM migration_map_template ORDER BY id').all());
  return { deps, call, home, other, plan, template, proposed, rows };
}

test('a rule applies a template and moves nothing outside its company, on the first run and on the retry', () => {
  const { deps, call, home, other, plan, template, proposed, rows } = office();
  const old = template(home, '2000');
  const current = template(other, '1020');
  must(call('migration_apply_map_template', { workspaceId: other, planId: plan(other), templateId: current, idempotencyKey: key() }), 'a person applies one');
  assert.equal(proposed(other), '1020', 'control: the one a person used last is offered');
  const before = rows();
  const planId = plan(home);
  must(call('create_automation_rule', { workspaceId: home, name: 'Vorlage anwenden', trigger: { event: 'contact.created' }, condition: null, action: { tool: 'migration_apply_map_template', inputTemplate: { planId, templateId: old } }, idempotencyKey: key() }), 'rule');
  must(call('create_contact', { workspaceId: home, partyRole: 'customer', name: 'Kundin Muster', idempotencyKey: key() }), 'contact');
  const run = deps.store.db.prepare('SELECT id, status, error_code FROM automation_run WHERE workspace_id = ?').get(home);
  assert.equal(run?.status, 'ok', `the rule did its work at home: ${JSON.stringify(run)}`);
  assert.equal(rows(), before, 'no row of the template table moved');
  assert.equal(proposed(other), '1020');
  // The retry is the second door of the fire path.
  deps.store.db.prepare("UPDATE automation_run SET status = 'running', error_code = NULL WHERE id = ?").run(run.id);
  deps.store.db.prepare("DELETE FROM idempotency WHERE workspace_id = ? AND verb = 'migration_apply_map_template'").run(home);
  must(call('retry_automation_run', { workspaceId: home, runId: run.id, idempotencyKey: key() }), 'retry');
  assert.equal(rows(), before, 'nor on the retry');
  // A person who applies it moves it, as before.
  must(call('migration_apply_map_template', { workspaceId: home, planId: plan(home), templateId: old, idempotencyKey: key() }), 'by hand');
  assert.equal(proposed(other), '2000');
});

test('a stored rule that names such a verb fires nothing and says why', () => {
  const { deps, call, home, other } = office();
  must(call('create_automation_rule', { workspaceId: home, name: 'alt', trigger: { event: 'contact.created' }, condition: null, action: { tool: 'contacts_tag', inputTemplate: { contactId: 'x', segments: ['a'] } }, idempotencyKey: key() }), 'rule');
  for (const [tool, input] of [['group_set', { name: 'Fremd', parentCompanyId: other }], ['migration_save_map_template', { name: 'x' }]]) {
    assert.equal(call('create_automation_rule', { workspaceId: home, name: 'neu', trigger: { event: 'contact.created' }, condition: null, action: { tool, inputTemplate: input }, idempotencyKey: key() }).error, 'action_not_automatable', tool);
    deps.store.db.prepare('UPDATE automation_rule SET action_tool = ?, action_input = ? WHERE workspace_id = ?').run(tool, JSON.stringify(input), home);
    must(call('create_contact', { workspaceId: home, partyRole: 'customer', name: `Kundin ${tool}`, idempotencyKey: key() }), 'contact');
    const run = deps.store.db.prepare('SELECT status, error_code FROM automation_run WHERE workspace_id = ? ORDER BY rowid DESC').get(home);
    assert.deepEqual(run, { status: 'failed', error_code: 'action_not_automatable' }, tool);
  }
  assert.equal(deps.store.db.prepare('SELECT COUNT(*) AS c FROM group_def').get().c, 0);
});
