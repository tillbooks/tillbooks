/**
 * A rule is refused as one that can never work only when that is true (`src/core/automation/neverWorks.ts`). So the registry
 * has to say what an event's payload can have: every verb that emits it, and the part the engine itself puts beside `input` and
 * `result`. Here the registry is held to the producers, and a rule on each such part really runs.
 *
 * Invented people in invented towns.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { AUTOMATION_EVENTS } from '../../dist/core/automation/events.js';
import { neverWorks } from '../../dist/core/automation/neverWorks.js';
import { makeContext } from '../../dist/core/context.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';

function book() {
  let instant = '2026-07-16T00:00:00.000Z';
  const clock = { now: () => instant };
  const deps = { store: new SqliteStore({ clock }), clock, ids: sequenceIdGen(), actor: 'studio', embedder: true };
  const { workspaceId } = getAction('create_workspace').run(deps, { name: 'Probe GmbH', idempotencyKey: 'ws' });
  const call = (verb, input = {}) => getAction(verb).run(deps, { workspaceId, ...input });
  const must = (verb, input) => {
    const body = call(verb, input);
    assert.equal(body.ok, true, `${verb}: ${JSON.stringify(body)}`);
    return body;
  };
  const ctx = makeContext(deps.store, workspaceId, { clock, ids: deps.ids, actor: 'studio' });
  const refused = (event, field) => neverWorks(ctx, { event, condition: { all: [{ field, op: 'exists' }] }, tool: 'none', template: {} });
  const runs = (ruleId) => deps.store.db.prepare('SELECT status FROM automation_run WHERE rule_id = ?').pluck().all(ruleId);
  return { call, must, refused, runs, at: (then) => (instant = then) };
}

const rowsOf = (event) => AUTOMATION_EVENTS.filter((row) => row.event === event);

test('every input a verb declares can stand in a condition on each event it emits, whichever other verbs emit it too', () => {
  const { refused } = book();
  let several = 0;
  for (const row of AUTOMATION_EVENTS) {
    if (row.emittedBy === '') continue;
    if (rowsOf(row.event).length > 1) several += 1;
    for (const name of Object.keys(getAction(row.emittedBy).inputSchema.properties)) assert.equal(refused(row.event, `input.${name}`), undefined, `${row.event} from ${row.emittedBy}: input.${name}`);
  }
  assert.ok(several >= 10, `only ${several} rows of events with several verbs`);
  // One act on several records carries each record as its input.
  assert.equal(refused('review.entry_approved', 'input.reviewId'), undefined);
  // What none of them declares stays refused.
  assert.equal(refused('po.received', 'input.nichtda')?.reason, 'no_such_field');
});

/** Every place in the engine that builds an event itself, by what its payload has beside `input` and `result`. */
function producers() {
  const found = [];
  for (const file of readdirSync('src', { recursive: true })) {
    if (!file.endsWith('.ts')) continue;
    const text = readFileSync(join('src', file), 'utf8');
    if (!/^\s*eventRef[:,]/m.test(text)) continue;
    // The payload is one object literal; its own names are those at its first level.
    for (const at of text.matchAll(/^\s*payload: \{/gm)) {
      const names = [];
      let depth = 0;
      const rest = text.slice(at.index + at[0].length - 1).replace(/\/\/.*$/gm, '');
      for (let i = 0; i < rest.length; i += 1) {
        if ('{(['.includes(rest[i])) depth += 1;
        else if ('})]'.includes(rest[i])) depth -= 1;
        if (depth === 0) break;
        const name = depth === 1 && /[{,\s]/.test(rest[i]) ? /^\s*([A-Za-z]+)\s*(?=[:,}])/.exec(rest.slice(i + 1)) : null;
        if (name !== null && /[{,]\s*$/.test(rest.slice(0, i + 1))) names.push(name[1]);
      }
      const part = [...new Set(names)].filter((name) => name !== 'input' && name !== 'result').join();
      // The shared dispatch hands on the verb's own input and answer.
      if (part !== '') found.push({ file, part });
    }
  }
  return found;
}

test('the registry names the part of every event the engine builds itself, and no other', () => {
  const built = producers();
  const parts = AUTOMATION_EVENTS.filter((row) => row.part !== undefined);
  assert.deepEqual([...new Set(built.map(({ part }) => part))].sort(), [...new Set(parts.map(({ part }) => part))].sort(), JSON.stringify(built));
  // Which event has which: by hand, because a producer names its event in more than one way.
  assert.deepEqual(Object.fromEntries(parts.map(({ event, part }) => [event, part])), {
    'task.due': 'task',
    'project.budget_reached': 'budget',
    'stock.low_stock_reached': 'lowStock',
    'recurring.renewal_soon': 'renewal',
    'asset.warranty_due': 'asset',
    'schedule.daily': 'schedule',
    'schedule.weekly': 'schedule',
    'schedule.monthly': 'schedule',
    'document.status_changed': 'change',
  });
  for (const row of parts) assert.equal(row.emittedBy, '', row.event);
  // A row without a verb and without a part is one core never raises.
  assert.deepEqual(AUTOMATION_EVENTS.filter((row) => row.emittedBy === '' && row.part === undefined).map(({ event }) => event), ['cash.drawer_opened']);
  const { refused } = book();
  for (const { event, part } of parts) assert.equal(refused(event, part === 'schedule' ? 'schedule.dueAt' : `${part}.x`), undefined, event);
  assert.equal(refused('cash.drawer_opened', 'irgendwas'), undefined);
  assert.equal(refused('task.due', 'budget.usedBp')?.reason, 'no_such_field');
});

test('a rule on a due task reads the task: it is saved, it fires, and it can be switched on again', () => {
  const { must, runs, at } = book();
  const { contact } = must('create_contact', { name: 'Erfunden AG', partyRole: 'customer', idempotencyKey: 'c' });
  const { rule } = must('create_automation_rule', {
    name: 'Nachfassen',
    trigger: { event: 'task.due' },
    condition: { all: [{ field: 'task.title', op: 'contains', value: 'Offerte' }] },
    action: { tool: 'contacts_tag', inputTemplate: { contactId: '{{task.entityId}}', segments: ['mahnen'] } },
  });
  must('tasks_create', { title: 'Offerte nachfassen', assigneeUserId: 'studio', dueAt: '2026-07-25', reminderAt: '2026-07-20T08:00:00.000Z', entityKind: 'contact', entityId: contact.id, idempotencyKey: 't' });
  at('2026-07-20T09:00:00.000Z');
  must('run_due_automations');
  assert.deepEqual(runs(rule.ruleId), ['ok']);
  must('disable_automation_rule', { ruleId: rule.ruleId });
  must('enable_automation_rule', { ruleId: rule.ruleId });
});

test('a status change reads the own fields of the record that moved, whatever its kind', () => {
  const { call, must, runs } = book();
  const rule = (name, key) => call('create_automation_rule', {
    name,
    trigger: { event: 'document.status_changed' },
    condition: { all: [{ field: `custom.${key}`, op: 'eq', value: 'hoch' }] },
    action: { tool: 'tasks_create', inputTemplate: { title: `Eilt ${name}`, assigneeUserId: 'studio' } },
  });
  assert.equal(rule('ohne Feld', 'prio').reason, 'no_own_field');
  must('define_field', { entityKind: 'document', key: 'prio', labelI18n: { 'de-CH': 'Priorität', en: 'Priority' }, type: 'text' });
  const saved = rule('mit Feld', 'prio');
  assert.equal(saved.ok, true, JSON.stringify(saved));
  const { contact } = must('create_contact', { partyRole: 'customer', name: 'Kundin AG', idempotencyKey: 'c' });
  for (const [id, value] of [['a', 'hoch'], ['b', 'tief']]) {
    const { document } = must('create_document', { type: 'quote', contactId: contact.id, currency: 'CHF', lines: [{ description: 'Beratung', unitPriceMinor: 10000 }], idempotencyKey: id });
    must('set_field_value', { entityKind: 'document', entityId: document.id, fieldKey: 'prio', value, idempotencyKey: `f${id}` });
    must('quotes_send', { quoteId: document.id, idempotencyKey: `s${id}` });
  }
  // The offer with the value acts on every one of its moves, the other one on none.
  const did = runs(saved.rule.ruleId).sort();
  assert.deepEqual([...new Set(did)], ['ok', 'skipped_condition']);
  assert.equal(did.filter((one) => one === 'ok').length, did.length / 2);
});
