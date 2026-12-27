/**
 * G24 US-G24.37 (gap anpassun-5): a second company starts with the views and the rules of the first. The config package
 * carries both; rules arrive switched off; what names a record of the first book, or what the exporter may not read, stays.
 * Every company, name and amount here is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, count, workspace, workspaceWhereActorHolds } from '../automation/support.mjs';

const TASK = { tool: 'create_contact', inputTemplate: { name: 'Muster AG', partyRole: 'customer' } };

function world(seed, make = () => workspace(seed)) {
  const w = make();
  let n = 0;
  const run = (verb, input = {}, workspaceId = w.workspaceId, deps = w.deps) => call(deps, verb, { workspaceId, ...input });
  const good = (verb, input = {}, workspaceId = w.workspaceId) => {
    const res = run(verb, { ...input, idempotencyKey: `${seed}-${(n += 1)}` }, workspaceId);
    assert.equal(res.ok, true, `${verb}: ${JSON.stringify(res)}`);
    return res;
  };
  return {
    ...w,
    run,
    good,
    second: () => {
      const { workspaceId } = good('create_workspace', { name: 'Zweite Muster GmbH' });
      return workspaceId;
    },
    parcel: (input = {}) => run('config_export', input),
    copy: (pkg, to, deps = w.deps) => {
      const diff = run('config_diff', { package: pkg }, to, deps);
      assert.equal(diff.ok, true, JSON.stringify(diff));
      return { diff, applied: run('config_apply', { package: pkg, expectPreviewSha256: diff.previewSha256, idempotencyKey: `${seed}-apply-${(n += 1)}` }, to, deps) };
    },
    rules: (ws) => run('list_automation_rules', {}, ws).rules.filter((r) => !r.ruleId.startsWith('builtin:')),
    views: (kind, ws, tableId) => run('list_saved_views', { entityKind: kind, ...(tableId ? { tableId } : {}) }, ws).savedViews,
  };
}

function filled(seed) {
  const w = world(seed);
  w.good('create_saved_view', { entityKind: 'contact', name: 'Kundschaft', filters: { partyRole: 'customer' }, sort: [], columns: ['name'], shared: true, isDefault: true });
  w.good('create_saved_view', { entityKind: 'contact', name: 'Meine', filters: {}, columns: ['name'] });
  w.good('create_saved_view', { entityKind: 'contact', name: 'Breit', tableId: 'contacts', columns: ['name'], widths: { name: 240 }, sort: [{ key: 'name', dir: 'asc' }], shared: true });
  w.good('create_automation_rule', { name: 'Montag', trigger: { event: 'schedule.weekly', weekdays: [1], time: '07:00' }, action: TASK });
  return w;
}

test('a second company gets the views and the rules, the rules switched off and owned by who applied', () => {
  const w = filled('pl-a');
  const to = w.second();
  const { package: pkg, skipped } = w.parcel({ ownViews: true });
  assert.deepEqual(skipped, []);
  assert.equal(pkg.formatVersion, 2);
  const { diff, applied } = w.copy(pkg, to);
  assert.deepEqual(diff.refusals, []);
  assert.equal(diff.targets, undefined, 'the ids of this book are no part of the answer');
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.deepEqual(w.views('contact', to).map((v) => [v.name, v.shared, v.isDefault]).sort(), [['Kundschaft', true, true], ['Meine', false, false]]);
  assert.deepEqual(w.views('contact', to, 'contacts').map((v) => [v.name, v.widths]), [['Breit', { name: 240 }]]);
  const [rule, ...more] = w.rules(to);
  assert.equal(more.length, 0);
  assert.deepEqual([rule.name, rule.enabled, rule.createdBy, rule.trigger.weekdays, rule.trigger.time], ['Montag', false, 'studio', [1], '07:00']);
  assert.equal(w.rules(w.workspaceId)[0].enabled, true, 'the first company is not touched');

  // Again: nothing to do, also after a person switched the rule on.
  w.good('enable_automation_rule', { ruleId: rule.ruleId }, to);
  const again = w.copy(pkg, to);
  assert.deepEqual(again.diff.items, []);
  assert.equal(w.rules(to)[0].enabled, true);
  assert.equal(w.rules(to).length, 1);
});

test('personal views stay with their person unless they ask, and nobody exports somebody else\'s', () => {
  const w = world('pl-b', () => workspaceWhereActorHolds('owner', 'pl-b'));
  w.good('create_saved_view', { entityKind: 'contact', name: 'Meine', filters: {} });
  assert.equal(w.parcel().package.layers.views, undefined);
  assert.equal(w.parcel().package.formatVersion, 1, 'an older build still reads a package without them');
  assert.equal(w.parcel({ ownViews: true }).package.layers.views.length, 1);
  assert.equal(w.run('config_export', { ownViews: true }, undefined, { ...w.deps, actor: 'agent' }).package.layers.views, undefined);
});

test('what names a record or a secret of this book stays, and the export says why', () => {
  const w = world('pl-c');
  const contact = w.good('create_contact', { name: 'Muster AG', partyRole: 'customer' }).contact.id;
  w.good('create_saved_view', { entityKind: 'contact', name: 'Eine Kundin', filters: { query: contact }, shared: true });
  const rule = (name, inputTemplate, tool = 'create_contact') => w.good('create_automation_rule', { name, trigger: { event: 'schedule.daily' }, action: { tool, inputTemplate } });
  rule('Konto', { date: '2026-03-01', source: 'manual', lines: [{ account: w.accId('6500'), debit: 100 }, { account: w.accId('1000'), credit: 100 }] }, 'post_entry');
  rule('Geheimnis', { ...TASK.inputTemplate, apiToken: 'erfunden-123' });
  rule('Platzhalter', { ...TASK.inputTemplate, name: 'Neu', parentId: '{{result.contact.id}}' });
  const { package: pkg, skipped } = w.parcel();
  assert.deepEqual(skipped.map((s) => [s.path, s.why]).sort(), [['automations.Geheimnis', 'names_a_secret'], ['automations.Konto', 'names_a_record'], ['views.contact.list.Eine Kundin', 'names_a_record']]);
  assert.deepEqual(pkg.layers.automations.map((r) => r.name), ['Platzhalter']);
  const text = JSON.stringify(pkg);
  for (const secret of [contact, w.accId('6500'), 'erfunden-123']) assert.ok(!text.includes(secret));
});

test('an export and a preview tell a seat no more than the lists do', () => {
  const w = world('pl-d', () => workspaceWhereActorHolds('owner', 'pl-d'));
  w.good('create_automation_rule', { name: 'Geheime Regel', trigger: { event: 'schedule.daily' }, action: TASK });
  w.good('create_saved_view', { entityKind: 'contact', name: 'Kundschaft', filters: {}, shared: true });
  w.good('create_saved_view', { entityKind: 'employee', name: 'Personal ohne AHV', filters: {}, shared: true });
  const whole = w.parcel().package;
  assert.equal(whole.layers.views.length, 2);
  const { roleId } = w.good('define_role', { name: 'Stammdaten', capabilities: ['read_master_data'] });
  assert.equal(w.run('set_role', { memberId: w.memberId, role: roleId }).ok, true);
  const seat = { ...w.deps, actor: 'agent' };
  const out = w.run('config_export', {}, undefined, seat);
  assert.equal(out.ok, true);
  assert.deepEqual(out.package.layers.views.map((v) => v.name), ['Kundschaft']);
  assert.ok(!JSON.stringify(out).includes('Geheime Regel') && !JSON.stringify(out).includes('Personal ohne AHV'));
  // «same» would confirm a guess: to this seat the rule reads as new.
  const diff = w.run('config_diff', { package: whole }, undefined, seat);
  assert.equal(diff.items.find((i) => i.layer === 'automations').change, 'add');
  assert.equal(diff.items.find((i) => i.path === 'views.employee.list.Personal ohne AHV').change, 'add');
  // Nor does a name: a view of a table by a taken name reads like one by a free name.
  w.deps.store.db.prepare("UPDATE saved_view SET table_id = 'employees' WHERE entity_kind = 'employee'").run();
  const codes = (name) => w.run('config_diff', { package: { format: 'till.config', formatVersion: 2, layers: { views: [{ entityKind: 'employee', tableId: 'employees', name }] } } }, undefined, seat).refusals.map((r) => r.code);
  assert.deepEqual(codes('Personal ohne  AHV'), codes('Frei erfunden'));
});

test('a changed rule of the same name is switched off, a view of the same name is changed, the rest stays', () => {
  const w = filled('pl-e');
  const to = w.second();
  const { package: pkg } = w.parcel();
  w.copy(pkg, to);
  const [rule] = w.rules(to);
  w.good('enable_automation_rule', { ruleId: rule.ruleId }, to);
  w.good('create_automation_rule', { name: 'Eigene', trigger: { event: 'schedule.daily' }, action: TASK }, to);
  const next = structuredClone(pkg);
  next.layers.automations[0].trigger = { event: 'schedule.weekly', weekdays: [5] };
  next.layers.views.find((v) => v.name === 'Kundschaft').columns = ['name', 'city'];
  const { diff, applied } = w.copy(next, to);
  assert.deepEqual(diff.items.map((i) => [i.layer, i.change]), [['views', 'change'], ['automations', 'change']]);
  assert.match(diff.items[1].words['de-CH'], /ausgeschaltet/);
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const after = Object.fromEntries(w.rules(to).map((r) => [r.name, r]));
  assert.deepEqual([after.Montag.enabled, after.Montag.trigger.weekdays, after.Montag.trigger.time], [false, [5], undefined]);
  assert.equal(after.Eigene.enabled, true);
  assert.deepEqual(w.views('contact', to).map((v) => v.columns), [['name', 'city']]);
});

test('a rule no hand could save refuses the package, and nothing is written', () => {
  const w = world('pl-f');
  const to = w.second();
  const pkg = (rule, views = []) => ({ format: 'till.config', formatVersion: 2, layers: { automations: [rule], views } });
  const good = { name: 'Gut', trigger: { event: 'schedule.daily' }, condition: null, action: TASK };
  const before = count(w.deps, 'SELECT COUNT(*) AS n FROM saved_view WHERE workspace_id = ?', to);
  for (const [bad, code] of [
    [{ ...good, action: { tool: 'close_year', inputTemplate: {} } }, 'action_not_automatable'],
    [{ ...good, trigger: { event: 'gibt.es.nicht' } }, 'unknown_event'],
    [{ ...good, trigger: { event: 'schedule.daily', weekdays: [1] } }, 'invalid_rule_time'],
  ]) {
    const { diff, applied } = w.copy(pkg(bad, [{ entityKind: 'contact', name: 'Mit' }]), to);
    assert.deepEqual(diff.refusals.map((r) => r.code), [code]);
    assert.equal(applied.error, 'package_refused');
  }
  assert.equal(count(w.deps, 'SELECT COUNT(*) AS n FROM saved_view WHERE workspace_id = ?', to), before);
  assert.equal(w.rules(to).length, 0);
  assert.equal(w.run('config_diff', { package: { format: 'till.config', formatVersion: 2, layers: { automations: {} } } }, to).error, 'invalid_package');
  const on = w.copy(pkg({ ...good, enabled: true }), to);
  assert.equal(on.applied.ok, true);
  assert.equal(w.rules(to)[0].enabled, false, 'a file cannot switch a rule on');
});

test('the calls an agent makes instead leave the same views and a rule that is off', () => {
  const w = filled('pl-g');
  const to = w.second();
  const agent = { ...w.deps, actor: 'agent' };
  const { calls } = w.run('config_diff', { package: w.parcel().package }, to, agent);
  for (const { tool, args } of calls.filter((c) => /^(views|automations)\./.test(c.path))) assert.equal(w.run(tool, args, to, agent).ok, true, tool);
  assert.deepEqual(w.rules(to).map((r) => [r.name, r.enabled]), [['Montag', false]]);
  assert.deepEqual(w.views('contact', to).map((v) => v.name), ['Kundschaft']);
});

test('a rule whose action the exporter could not make themselves stays, without its text', () => {
  const w = world('pl-h', () => workspaceWhereActorHolds('owner', 'pl-h'));
  w.good('create_automation_rule', { name: 'Einladung', trigger: { event: 'schedule.daily' }, action: { tool: 'post_entry', inputTemplate: { date: '2026-03-01', source: 'manual', memo: 'nur für die Buchhaltung', lines: [{ account: w.accId('6500'), debit: 100 }, { account: w.accId('1000'), credit: 100 }] } } });
  const { roleId } = w.good('define_role', { name: 'Liest Regeln', capabilities: ['read_master_data', 'read_automations'] });
  assert.equal(w.run('set_role', { memberId: w.memberId, role: roleId }).ok, true);
  const seat = { ...w.deps, actor: 'agent' };
  assert.notEqual(w.run('list_automation_rules', {}, undefined, seat).rules.find((r) => r.name === 'Einladung').withheld, null, 'the list withholds it');
  const out = w.run('config_export', {}, undefined, seat);
  assert.deepEqual(out.skipped, [{ path: 'automations.Einladung', why: 'no_right_to_read' }]);
  assert.ok(!JSON.stringify(out).includes('nur für die Buchhaltung'));
});

test('an own and a shared view by one name: the shared one goes along, and the second company starts', () => {
  const w = world('pl-i');
  const view = { entityKind: 'contact', name: 'Offene', tableId: 'contacts', columns: ['name'] };
  w.good('create_saved_view', { ...view, shared: true });
  w.good('create_saved_view', { ...view, name: 'Andere' });
  // Two people can come to this today: mine first, then somebody shares one by the same name.
  w.deps.store.db.prepare("UPDATE saved_view SET name = 'offene' WHERE name = 'Andere'").run();
  const { package: pkg, skipped } = w.parcel({ ownViews: true });
  assert.deepEqual(skipped.map((s) => s.why), ['name_taken']);
  const to = w.second();
  assert.equal(w.copy(pkg, to).applied.ok, true);
  assert.equal(w.views('contact', to, 'contacts').length, 1);
  // A file that holds both is refused in the preview already.
  const both = structuredClone(pkg);
  both.layers.views.push({ ...both.layers.views[0], name: 'OFFENE', personal: true });
  assert.ok(w.copy(both, w.second()).diff.refusals.some((r) => r.code === 'view_name_taken'));
});

test('a rule changed by a package belongs to who applies it, also where an edit keeps the author', () => {
  const w = world('pl-j', () => workspaceWhereActorHolds('owner', 'pl-j'));
  w.good('settings_set', { key: 'automation.edit_keeps_author', value: true });
  const made = w.run('create_automation_rule', { name: 'R', trigger: { event: 'schedule.daily' }, action: TASK, idempotencyKey: 'pl-j-agent' }, undefined, { ...w.deps, actor: 'agent' });
  assert.equal(made.rule.createdBy, 'agent');
  const pkg = { format: 'till.config', formatVersion: 2, layers: { automations: [{ name: 'R', trigger: { event: 'schedule.weekly' }, condition: null, action: TASK }] } };
  assert.equal(w.copy(pkg, w.workspaceId).applied.ok, true);
  assert.deepEqual(w.rules(w.workspaceId).map((r) => [r.name, r.createdBy, r.enabled]), [['R', 'studio', false]]);
});

test('a package written by hand comes to rest, and an id inside a text or a key stays', () => {
  const w = world('pl-k');
  w.good('create_saved_view', { entityKind: 'contact', name: 'Breit', tableId: 'contacts', columns: ['name'], widths: { name: 240 }, shared: true });
  const pkg = {
    format: 'till.config',
    formatVersion: 2,
    layers: {
      views: [{ entityKind: 'contact', name: 'Breit', tableId: 'contacts', columns: ['name'] }],
      automations: [{ name: 'Zwei Tage', trigger: { event: 'schedule.weekly', weekdays: [3, 1], time: null }, action: TASK }],
    },
  };
  assert.equal(w.copy(pkg, w.workspaceId).diff.items.length, 2);
  assert.deepEqual(w.copy(pkg, w.workspaceId).diff.items, []);

  const id = w.good('create_contact', { name: 'Muster AG', partyRole: 'customer' }).contact.id;
  w.good('create_automation_rule', { name: 'Im Text', trigger: { event: 'contact.created' }, action: { tool: 'tasks_create', inputTemplate: { title: `siehe ${id}, {{result.contact.name}}` } } });
  // A list refuses a filter it does not read, so a key of a view cannot hold an id any more: the id stands in its text.
  w.good('create_saved_view', { entityKind: 'contact', name: 'Im Suchtext', filters: { query: `siehe ${id}` }, shared: true });
  const out = w.parcel();
  assert.deepEqual(out.skipped.map((s) => s.why), ['names_a_record', 'names_a_record']);
  assert.ok(!JSON.stringify(out.package).includes(id));
});

test('an id beside a colon or a hyphen and one in a name stay; an ordinary word does not hold a rule back', () => {
  const w = world('pl-l');
  const id = w.good('create_contact', { name: 'Muster AG', partyRole: 'customer' }).contact.id;
  const rule = (name, title) => w.good('create_automation_rule', { name, trigger: { event: 'contact.created' }, action: { tool: 'tasks_create', inputTemplate: { title } } });
  rule('Doppelpunkt', `Kontakt ${id}: anrufen`);
  rule('Davor', `ref:${id}`);
  rule('Strich', `${id}-Muster`);
  rule(`Für ${id}`, 'Anrufen');
  // `meals` is the id of an expense category every company is born with.
  assert.notEqual(w.deps.store.db.prepare("SELECT 1 FROM expense_category WHERE id = 'meals'").get(), undefined);
  rule('Alltag', 'Team meals planen');
  rule('Nur ein Wort', 'meals');
  const out = w.parcel();
  assert.deepEqual(out.skipped.map((s) => s.why), Array(4).fill('names_a_record'));
  assert.deepEqual(out.package.layers.automations.map((r) => r.name), ['Alltag', 'Nur ein Wort']);
  assert.ok(!JSON.stringify(out.package).includes(id));
});

test('an export does not answer for the rows of another company, also where a table names none', () => {
  const w = world('pl-m');
  const other = w.second();
  const line = w.deps.store.db.prepare("SELECT id FROM saved_view WHERE workspace_id = ? LIMIT 1").get(other)?.id;
  for (const [name, title] of [['Andere', `siehe ${other}`], ...(line === undefined ? [] : [['Ansicht', `siehe ${line}`]])]) {
    w.good('create_automation_rule', { name, trigger: { event: 'contact.created' }, action: { tool: 'tasks_create', inputTemplate: { title } } });
  }
  w.good('create_automation_rule', { name: 'Eigene', trigger: { event: 'contact.created' }, action: { tool: 'tasks_create', inputTemplate: { title: `siehe ${w.workspaceId}` } } });
  assert.deepEqual(w.parcel().skipped, [{ path: 'automations.Eigene', why: 'names_a_record' }]);
});

test('the preview refuses what the apply would: a rule the company holds already, under any name', () => {
  const w = world('pl-n');
  w.good('create_automation_rule', { name: 'Da', trigger: { event: 'contact.created' }, action: { tool: 'tasks_create', inputTemplate: { title: 'x' } } });
  const pkg = { format: 'till.config', formatVersion: 2, layers: { automations: [{ name: 'Neu', trigger: { event: 'contact.created' }, condition: null, action: { tool: 'tasks_create', inputTemplate: { title: 'x', idempotencyKey: 'k' } } }] } };
  const diff = w.run('config_diff', { package: pkg });
  assert.deepEqual([diff.items, diff.refusals], [[], []], 'the same rule is nothing to do');
  // One TILL ships is held too, and a package does not change it.
  const seed = w.deps.store.db.prepare("SELECT * FROM automation_rule WHERE workspace_id = ? AND id LIKE 'builtin:%' AND archived = 0 LIMIT 1").get(w.workspaceId);
  assert.notEqual(seed, undefined);
  const spec = { name: seed.name, trigger: { event: seed.trigger_event }, condition: JSON.parse(seed.condition), action: { tool: seed.action_tool, inputTemplate: JSON.parse(seed.action_input) } };
  const said = (automations) => w.run('config_diff', { package: { ...pkg, layers: { automations } } });
  assert.deepEqual([said([spec]).items, said([spec]).refusals], [[], []]);
  assert.equal(said([{ ...spec, condition: { field: 'x', op: 'eq', value: 'y' } }]).items[0]?.change, 'add', 'never a change of the shipped one');
});

test('somebody who may not read the rules cannot try out in the preview what one books', () => {
  const w = world('pl-o', () => workspaceWhereActorHolds('owner', 'pl-o'));
  const rule = (memo) => ({ name: 'Raten', trigger: { event: 'schedule.monthly', monthDay: 25 }, condition: null, action: { tool: 'tasks_create', inputTemplate: { title: memo } } });
  w.good('create_automation_rule', { ...rule('Miete 2500'), name: 'Miete' });
  const { roleId } = w.good('define_role', { name: 'Ohne Regeln', capabilities: ['read_master_data', 'tasks.write'] });
  assert.equal(w.run('set_role', { memberId: w.memberId, role: roleId }).ok, true);
  const seat = { ...w.deps, actor: 'agent' };
  const codes = (memo) => {
    const res = w.run('config_diff', { package: { format: 'till.config', formatVersion: 2, layers: { automations: [rule(memo)] } } }, undefined, seat);
    return [res.same, res.items.length, res.refusals.map((r) => r.code)];
  };
  assert.deepEqual(codes('Miete 2500'), codes('Miete 2600'));
});

test('an id field holds a rule back, but not for a seat every company has or a category TILL ships', () => {
  const w = world('pl-p');
  const rule = (name, input) => w.good('create_automation_rule', { name, trigger: { event: 'contact.created' }, action: { tool: 'tasks_create', inputTemplate: { title: name, ...input } } });
  rule('An mich', { assigneeUserId: 'studio' });
  rule('An jemand', { assigneeUserId: 'user_77' });
  const out = w.parcel();
  assert.deepEqual(out.package.layers.automations.map((r) => r.name), ['An mich']);
  assert.deepEqual(out.skipped, [{ path: 'automations.An jemand', why: 'names_a_record' }]);
  // A title of fifteen thousand signs is read in a moment.
  rule('Lang', { title: Array.from({ length: 3000 }, (_, i) => i).join('-') });
  const from = performance.now();
  w.parcel();
  assert.ok(performance.now() - from < 2000, `${performance.now() - from} ms`);
});
