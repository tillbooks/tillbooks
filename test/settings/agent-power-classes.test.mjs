// @ts-nocheck
/**
 * G04 item 18: every setting is judged once, by reading who reads it: can it widen what the agent does or sees without a person
 * (`AGENT_POWER_LANDING`), or not (`GIVES_AGENT_NOTHING`, with the reason)? The fixture holds the keys each reason covers, one by one,
 * so a new setting of a section that was judged long ago is red here too. Read its reader, then add it where it belongs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { AGENT_POWER_LANDING, GIVES_AGENT_NOTHING, agentPowerClass, landAgentPower } from '../../dist/core/settings/agentPowerSettings.js';
import { presentationOf } from '../../dist/core/settings/presentation.js';
import { SETTINGS, settingDef } from '../../dist/core/settings/registry.js';

const keys = SETTINGS.map((s) => s.key);
const judged = JSON.parse(readFileSync(new URL('./fixtures/agent-power-classes.json', import.meta.url), 'utf8'));

test('every setting is judged, key by key', () => {
  const now = { widens: [], computer: [], unjudged: [], nothing: {} };
  for (const k of [...keys].sort()) {
    const c = agentPowerClass(k);
    if (c.is === 'nothing') (now.nothing[c.by] ??= []).push(c.by.endsWith('.') ? k.slice(c.by.length) : k);
    else now[c.is].push(k);
  }
  assert.deepEqual(now, { widens: judged.widens, computer: judged.computer, unjudged: [], nothing: Object.fromEntries(Object.entries(judged.nothing).map(([by, list]) => [by, list.split(' ')])) });
});

test('no name in the tables is dead or stands twice, and each reason is said', () => {
  const names = GIVES_AGENT_NOTHING.flatMap((r) => r.keys);
  assert.equal(new Set(names).size, names.length);
  const used = new Set(keys.map(agentPowerClass).flatMap((c) => (c.is === 'nothing' ? [c.by] : [])));
  assert.deepEqual(names.filter((n) => !used.has(n)), []);
  assert.deepEqual(names.filter((n) => AGENT_POWER_LANDING[n] !== undefined), []);
  assert.deepEqual(Object.keys(AGENT_POWER_LANDING).filter((k) => !keys.includes(k)), []);
  for (const r of GIVES_AGENT_NOTHING) assert.ok(r.why.length > 20);
});

test('what is marked as widening the agent is judged so, or belongs to a computer', () => {
  const marked = keys.filter((k) => presentationOf(k)?.widensAgent === true);
  assert.ok(marked.length > 30);
  assert.deepEqual(marked.filter((k) => !['widens', 'computer'].includes(agentPowerClass(k).is)), []);
});

test('the default lands as it is, and what lands is no power itself', () => {
  for (const k of judged.widens) {
    const { schema, default: byDefault } = settingDef(k);
    assert.deepEqual(landAgentPower(k, JSON.stringify(byDefault)), { off: false }, k);
    const values = schema.type === 'enum' ? schema.values : schema.type === 'boolean' ? [true, false] : schema.type === 'integer' ? [schema.min, schema.max] : [''];
    for (const value of values) {
      const lands = landAgentPower(k, JSON.stringify(value));
      if (lands.off) assert.deepEqual(landAgentPower(k, JSON.stringify(lands.value ?? byDefault)), { off: false }, k);
    }
  }
});

test('what a person made stricter for the rules stays', () => {
  for (const [k, v] of [['automation.empty_placeholder', 'fail'], ['automation.failure_notice', false], ['automation.new_rule_time', '09:30']]) assert.deepEqual(landAgentPower(k, JSON.stringify(v)), { off: false }, k);
});

test('a setting nobody judged comes back on its default and is named', (t) => {
  const at = GIVES_AGENT_NOTHING.findIndex((r) => r.keys.includes('vendors.'));
  const [reason] = GIVES_AGENT_NOTHING.splice(at, 1);
  t.after(() => GIVES_AGENT_NOTHING.splice(at, 0, reason));
  const k = keys.find((x) => x.startsWith('vendors.') && settingDef(x).schema.type === 'enum');
  const other = settingDef(k).schema.values.find((v) => v !== settingDef(k).default);
  assert.deepEqual([agentPowerClass(k).is, landAgentPower(k, JSON.stringify(other)).off, landAgentPower(k, JSON.stringify(settingDef(k).default)).off], ['unjudged', true, false]);
});
