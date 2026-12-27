/**
 * C00 US-C00.40, the seams of the templates for new customers: the agent's seat (the template every new customer takes is
 * the setting by another door, so changing it is a Vorschlag; deleting one always is) and a restored book (its own rows,
 * and the setting naming the restored template). Synthetic by construction.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { callTool } from '../../dist/api/mcp.js';
import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { mintWorkspace, AT } from '../api/support.mjs';

const DEFAULT = 'contacts.default_template';

function world(t) {
  const dir = mkdtempSync(join(tmpdir(), 'till-ct-'));
  const store = new SqliteStore({ location: join(dir, 'till.db'), clock: fixedClock(AT) });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const deps = { store, clock: fixedClock(AT), ids: sequenceIdGen(), backupDir: join(dir, 'backups'), embedder: true, identitySource: 'local_client', localFiles: { home: dir } };
  const { workspaceId } = mintWorkspace(deps, 'Muster Velo AG', 'ws-a');
  let n = 0;
  const human = (verb, input, ws = workspaceId) => {
    const r = getAction(verb).run({ ...deps, actor: 'studio' }, { workspaceId: ws, idempotencyKey: `h-${++n}`, ...input });
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r).slice(0, 400)}`);
    return r;
  };
  const agent = (verb, input) => JSON.parse(callTool({ ...deps, actor: 'agent' }, verb, { workspaceId, idempotencyKey: `a-${++n}`, ...input }).content[0].text);
  return { deps, store, workspaceId, human, agent };
}

test('the agent keeps templates freely, but the one every new customer takes, the setting and a deletion wait for a person', (t) => {
  const w = world(t);
  const made = w.agent('contact_template_save', { name: 'Grosskunde', values: { paymentTermsDays: 30 } });
  assert.equal(made.ok, true, JSON.stringify(made));
  const id = made.template.id;
  assert.equal(w.agent('contact_template_save', { templateId: id, values: { paymentTermsDays: 20 } }).template.values.paymentTermsDays, 20);
  const asked = w.agent('settings_set', { key: DEFAULT, value: id, reason: 'Neue Kunden' });
  assert.deepEqual([asked.drafted, asked.dialCapability], [true, 'issue'], JSON.stringify(asked));

  w.human('settings_set', { key: DEFAULT, value: id, reason: 'Neue Kunden' });
  const drafted = w.agent('contact_template_save', { templateId: id, values: { paymentTermsDays: 90 } });
  assert.deepEqual([drafted.drafted, drafted.dialCapability], [true, 'issue'], JSON.stringify(drafted));
  const days = () => w.human('contact_templates', {}).templates[0].values.paymentTermsDays;
  assert.equal(days(), 20, 'the proposal changed nothing');
  assert.equal(w.human('approve_drafted_action', { actionId: drafted.actionId }).ok, true);
  assert.equal(days(), 90, 'the approval did');

  w.human('settings_reset', { key: DEFAULT, reason: 'Ohne' });
  const gone = w.agent('contact_template_delete', { templateId: id });
  assert.deepEqual([gone.drafted, gone.dialCapability], [true, 'erase'], JSON.stringify(gone));
  assert.equal(w.human('contact_templates', {}).templates.length, 1);
});

test('a proposal to change the default template does not run over a change made since', (t) => {
  const w = world(t);
  const id = w.human('contact_template_save', { name: 'Grosskunde', values: { paymentTermsDays: 30 } }).template.id;
  w.human('settings_set', { key: DEFAULT, value: id, reason: 'Neue Kunden' });
  const drafted = w.agent('contact_template_save', { templateId: id, values: { paymentTermsDays: 90 } });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  w.human('contact_template_save', { templateId: id, values: { paymentTermsDays: 10 } });
  const late = getAction('approve_drafted_action').run({ ...w.deps, actor: 'studio' }, { workspaceId: w.workspaceId, actionId: drafted.actionId });
  assert.equal(late.ok, false, JSON.stringify(late).slice(0, 300));
  assert.equal(w.human('contact_templates', {}).templates[0].values.paymentTermsDays, 10);
});

test('naming a template for every new customer approves what it held: changed since, the approval changes nothing', (t) => {
  const w = world(t);
  const id = w.agent('contact_template_save', { name: 'Grosskunde', values: { paymentTermsDays: 10 } }).template.id;
  const late = (actionId) => getAction('approve_drafted_action').run({ ...w.deps, actor: 'studio' }, { workspaceId: w.workspaceId, actionId });
  const now = () => w.human('contact_templates', {}).templates.filter((x) => x.isDefault).length;

  const asked = w.agent('settings_set', { key: DEFAULT, value: id, reason: 'Neue Kunden' });
  assert.equal(asked.drafted, true, JSON.stringify(asked));
  assert.equal(w.agent('contact_template_save', { templateId: id, values: { paymentTermsDays: 365, paymentTermsRule: 'month_end_days' } }).ok, true, 'free: nobody takes it yet');
  const refused = late(asked.actionId);
  assert.equal(refused.error, 'vorschlag_stale', JSON.stringify(refused).slice(0, 300));
  assert.equal(now(), 0);

  const again = w.agent('settings_set', { key: DEFAULT, value: id, reason: 'Neue Kunden' });
  assert.equal(late(again.actionId).ok, true, 'unchanged since, it runs');
  assert.equal(now(), 1);
});

test('the card of a proposed default names the template, of this book alone, and a deleted one has no name', (t) => {
  const w = world(t);
  const make = (name) => w.human('contact_template_save', { name, values: { paymentTermsDays: 10 } }).template.id;
  const [now, next] = [make('Laden'), make('Grosskunde')];
  w.human('settings_set', { key: DEFAULT, value: now, reason: 'Neue Kunden' });
  const { actionId } = w.agent('settings_set', { key: DEFAULT, value: next, reason: 'Neue Kunden' });
  const card = () => w.human('list_drafted_actions', {}).actions.find((a) => a.actionId === actionId).setting;
  const both = (name) => ({ en: name, 'de-CH': name });
  assert.deepEqual([card().valueLabel, card().currentLabel], [both('Grosskunde'), both('Laden')]);

  const other = w.human('create_workspace', { name: 'Andere AG' }).workspaceId;
  const theirs = w.human('contact_template_save', { name: 'Fremd', values: {} }, other).template.id;
  w.store.db.prepare('UPDATE agent_action SET payload_json = json_set(payload_json, ?, ?) WHERE id = ?').run('$.value', theirs, actionId);
  assert.equal(card().value, theirs, 'control');
  assert.equal(card().valueLabel, undefined);
  w.store.db.prepare('UPDATE agent_action SET payload_json = json_set(payload_json, ?, ?) WHERE id = ?').run('$.value', next, actionId);
  w.human('contact_template_delete', { templateId: next });
  assert.equal(card().valueLabel, undefined);
  assert.deepEqual(card().currentLabel, both('Laden'));
});

test('a restored book has its own templates, and its setting names the restored one', (t) => {
  const w = world(t);
  const values = { paymentTermsDays: 30, paymentTermsRule: 'days_month_end', segments: ['Grosshandel'] };
  const id = w.human('contact_template_save', { name: 'Grosskunde', values }).template.id;
  w.human('settings_set', { key: DEFAULT, value: id, reason: 'Neue Kunden' });
  const source = w.human('create_backup', {}).artifactRef;
  const copy = w.human('restore_backup', { source, newWorkspaceName: 'Kopie', confirmed: true }).workspaceId;
  assert.notEqual(copy, w.workspaceId);
  const [there] = w.human('contact_templates', {}, copy).templates;
  assert.notEqual(there.id, id);
  assert.deepEqual([there.name, there.values, there.isDefault], ['Grosskunde', values, true]);
  const contact = w.human('create_contact', { partyRole: 'customer', name: 'Neu AG' }, copy).contact;
  assert.deepEqual([contact.paymentTermsDays, contact.paymentTermsRule], [30, 'days_month_end']);
  w.human('contact_template_save', { templateId: there.id, values: {} }, copy);
  assert.deepEqual(w.human('contact_templates', {}).templates[0].values, values, 'the first book keeps its own');
});

test('a refusal under a template is no answer the key keeps: the same call runs once its reason is gone', (t) => {
  const w = world(t);
  const run = (verb, input) => getAction(verb).run({ ...w.deps, actor: 'studio' }, { workspaceId: w.workspaceId, ...input });
  const kept = (key) => w.store.db.prepare('SELECT COUNT(*) FROM idempotency WHERE workspace_id = ? AND key = ?').pluck().get(w.workspaceId, key);
  const id = w.human('contact_template_save', { name: 'Grosskunde', values: { paymentTermsDays: 10 } }).template.id;
  w.human('settings_set', { key: DEFAULT, value: id, reason: 'Neue Kunden' });

  const call = { partyRole: 'customer', name: 'Neu AG', requiresReference: true, idempotencyKey: 'k' };
  assert.equal(run('create_contact', call).error, 'setting_off');
  assert.equal(kept('k'), 0);
  w.human('settings_set', { key: 'invoices.reference_required', value: 'warn', reason: 'Bestellnummern' });
  const made = run('create_contact', call);
  assert.equal(made.ok, true, JSON.stringify(made));
  assert.equal(run('create_contact', call).contact.id, made.contact.id, 'an answer that ran is kept');

  assert.equal(run('create_contact', { partyRole: 'customer', name: 'Muster GmbH', vatNumber: 'falsch', idempotencyKey: 'v' }).ok, false);
  assert.equal(run('create_contact', { partyRole: 'customer', name: 'Muster GmbH', idempotencyKey: 'v' }).ok, true, 'corrected under the same key');

  assert.equal(run('contact_template_delete', { templateId: id, idempotencyKey: 'd' }).error, 'contact_template_is_default');
  w.human('settings_reset', { key: DEFAULT, reason: 'Keine mehr' });
  assert.equal(run('contact_template_delete', { templateId: id, idempotencyKey: 'd' }).ok, true);
  assert.equal(run('contact_template_save', { templateId: 'fehlt', name: 'Laden', idempotencyKey: 's' }).ok, false);
  assert.equal(run('contact_template_save', { name: 'Laden', values: {}, idempotencyKey: 's' }).ok, true);
});
