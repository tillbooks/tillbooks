/**
 * SA-S5: every call that takes a typed exchange rate stands in the table of spec G22, checked or open. A new door that nobody
 * decided on is how a far rate was stored unseen three times.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('../../', import.meta.url);
const file = JSON.parse(readFileSync(new URL('schemas/tools.json', root), 'utf8'));
const tools = Array.isArray(file) ? file : file.tools;

/** Every property name of an input schema, nested ones too. */
function* names(schema, depth = 0) {
  if (schema === null || typeof schema !== 'object') return;
  for (const [name, inner] of Object.entries(schema.properties ?? {})) {
    yield { name, depth };
    yield* names(inner, depth + 1);
  }
  for (const key of ['items', 'anyOf', 'oneOf', 'allOf']) for (const inner of [schema[key]].flat()) yield* names(inner, depth);
}
const takesRate = (tool) => [...names(tool.inputSchema)].some((p) => /^(fxRate|purchaseFxRate)$/.test(p.name) || (p.name === 'rate' && p.depth === 0));
/** `compose_entry` has the field and does not use it: its legs carry both amounts. */
const NOT_USED = ['compose_entry'];

test('the table of G22 names every call with a typed rate, and no other', () => {
  const doors = tools.filter(takesRate).map((t) => t.name).filter((n) => !NOT_USED.includes(n)).sort();
  assert.ok(doors.length > 15, 'the schemas were read');
  const spec = readFileSync(new URL('docs/specs/specs/G22-checklists.md', root), 'utf8');
  const table = spec.split('| Call that takes a typed rate | Checked |')[1].split('\n\n')[0];
  const listed = table.split('\n').flatMap((row) => [...(row.split('|')[1] ?? '').replace(/\(`bills-typo`[^)]*\)/, '').matchAll(/`([a-z_]+)`/g)].map((m) => m[1])).sort();
  assert.deepEqual(listed, doors);
});
