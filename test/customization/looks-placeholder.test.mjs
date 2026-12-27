// The placeholder test of a package's looks (which fixed texts may leave a book) is a plain scan. It must mean
// exactly what the pattern before it meant, and it must stay linear on a text of nothing but opening braces.
import test from 'node:test';
import assert from 'node:assert/strict';
import { hasPlaceholder } from '../../dist/core/customization/package/looks.js';

// The meaning, as the pattern stated it. Used here only on short texts.
const BEFORE = /\{\{[^}]*\}\}/;

test('hasPlaceholder: named cases', () => {
  const yes = ['{{a}}', 'Rechnung {{payload.number}} offen', '{{}}', '{{{a}}', '{{a}}}', '{{ a b }}', 'x}{{a}}', '{{a} {{b}}', '{{{{a}}', '{{\n}}'];
  const no = ['', 'a', '{a}', '{{a}', '{{a} }', '{ {a}}', '}}{{', '{{', '}}', '{{a}b}', '{}{}', 'a}}'];
  for (const text of yes) assert.equal(hasPlaceholder(text), true, JSON.stringify(text));
  for (const text of no) assert.equal(hasPlaceholder(text), false, JSON.stringify(text));
});

test('hasPlaceholder: the same answer as the pattern before, on every text of up to seven signs over { } a', () => {
  const signs = ['{', '}', 'a'];
  let count = 0;
  const walk = (text, left) => {
    assert.equal(hasPlaceholder(text), BEFORE.test(text), JSON.stringify(text));
    count += 1;
    if (left === 0) return;
    for (const sign of signs) walk(text + sign, left - 1);
  };
  walk('', 7);
  assert.equal(count, (3 ** 8 - 1) / 2);
});

test('hasPlaceholder: linear on a long text of opening braces, with and without an end', () => {
  const long = '{{'.repeat(400_000);
  const started = process.hrtime.bigint();
  assert.equal(hasPlaceholder(long), false);
  assert.equal(hasPlaceholder(`${long}}`), false);
  assert.equal(hasPlaceholder(`${long}a}}`), true);
  assert.equal(hasPlaceholder('{{a} '.repeat(200_000)), false);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(ms < 1000, `took ${ms} ms`);
});
