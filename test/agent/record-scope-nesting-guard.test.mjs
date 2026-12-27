// Security audit 12.2026, critic r2 F1/F2 (US-A24.15): a verb that carries another verb's arguments must be scoped as the
// verb it names (NESTED_ARG_VERBS in src/core/agent/recordScope.ts), or a bookkeeper reads payroll arguments through it.
// This guard walks every verb's input schema: a property named for another verb (`name` beside `args`, `verb`, `tool`,
// `toolName`) must belong to a verb in the table, so the next nesting verb cannot ship unscoped.
import test from 'node:test';
import assert from 'node:assert/strict';

import { ACTIONS } from '../../dist/api/registry.js';
import { NESTED_ARG_VERBS } from '../../dist/core/agent/recordScope.js';

function namesAVerb(node) {
  const p = node?.properties;
  if (p === undefined) return false;
  if (['verb', 'tool', 'toolName'].some((k) => p[k]?.type === 'string')) return true;
  return p.name?.type === 'string' && p.args !== undefined;
}

function walk(node, hit) {
  if (node === null || typeof node !== 'object') return;
  if (namesAVerb(node)) hit();
  for (const v of Object.values(node.properties ?? {})) walk(v, hit);
  if (node.items) walk(node.items, hit);
}

test('every verb whose input names another verb is scoped as that verb', () => {
  const nesting = new Set();
  for (const a of ACTIONS) walk(a.inputSchema, () => nesting.add(a.name));
  assert.ok(nesting.has('call_tool') && nesting.has('explain_permission'), `the walk finds the known ones: ${[...nesting]}`);
  for (const verb of nesting) assert.ok(verb in NESTED_ARG_VERBS, `${verb} names another verb in its input but is not in NESTED_ARG_VERBS`);
});

test('every NESTED_ARG_VERBS entry is a registered verb, the automation rule verbs included (their action is an opaque object)', () => {
  const names = new Set(ACTIONS.map((a) => a.name));
  for (const verb of Object.keys(NESTED_ARG_VERBS)) assert.ok(names.has(verb), verb);
  for (const verb of ['create_automation_rule', 'update_automation_rule']) assert.ok(verb in NESTED_ARG_VERBS, verb);
});
