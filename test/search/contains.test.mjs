// D361, piece 2: a text search in the engine takes time that grows with the two lengths added, never multiplied. The
// limit for search texts holds at the doors; a needle can also be stored (a report filter, an automation condition) or
// be data itself, so the comparison is linear, and the last test keeps new places from going around it.
import assert from 'node:assert/strict';
import { relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { containsText, placesOfText } from '../../dist/core/search/contains.js';

test('the same answer as `includes`, and every place, for texts of few letters', () => {
  let seed = 7;
  const next = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const word = (n) => Array.from({ length: n }, () => 'ab'[next(12) === 0 ? 1 : 0]).join('');
  let found = 0;
  for (let i = 0; i < 4000; i += 1) {
    const text = word(next(300));
    const needle = next(2) === 0 ? word(next(120)) : text.slice(next(40), 40 + next(200));
    assert.equal(containsText(text, needle), text.includes(needle));
    if (text.includes(needle)) found += 1;
    const places = [];
    if (needle !== '') for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) places.push(at);
    assert.deepEqual([...placesOfText(text, needle)], places);
  }
  assert.ok(found > 1000 && found < 3900, `both answers are tried: ${found}`);
  assert.equal(containsText('Müller 😀'.repeat(20), 'Müller 😀'.repeat(12)), true);
});

test('300 texts of 20,000 signs and a needle of 10,000 that nearly fits everywhere', () => {
  const text = 'a'.repeat(20_000);
  const needle = `${'a'.repeat(299)}b${'a'.repeat(9_700)}`;
  const from = performance.now();
  for (let i = 0; i < 300; i += 1) assert.equal(containsText(text, needle), false);
  assert.ok(performance.now() - from < 2_000, `${Math.round(performance.now() - from)} ms`);
});

/** `text.includes(x)` and `text.indexOf(x)` with an `x` that is not written out: file, how many, and why it may stay. */
const OTHERS = {
  'core/access/accessRules.ts': [1, 'in the ids of TILL\'s own commands, which are short'],
  'core/access/areaMap.ts': [1, 'TILL\'s own words'],
  'core/banking/camt.ts': [3, 'the closing tag of an element, found by name'],
  'core/banking/ebics/banks.ts': [2, 'in TILL\'s own list of banks, whose names are short'],
  'core/banking/mt940.ts': [1, 'one sign'],
  'core/banking/pain001.ts': [1, 'TILL\'s own words'],
  'core/banking/statementFacts.ts': [1, 'one sign'],
  'core/instance/match.ts': [1, 'an email address of a user, whose length has its own bound'],
  'core/payroll/wageFileReader.ts': [2, 'one sign'],
  'core/sales/contactMerge.ts': [2, 'an id'],
  'core/sales/typedWords.ts': [1, 'one sign'],
  'core/search/catalogSearch.ts': [1, 'in TILL\'s own command catalogue; the search limit holds the words'],
  'core/search/contains.ts': [1, 'the linear search itself, up to 64 signs'],
  'core/search/fold.ts': [4, 'the first letter of a word of at most 16'],
  'core/search/matcher.ts': [2, 'a word of at most SEARCH_WORD_MAX signs'],
  'core/tabular/xlsx.ts': [2, 'a tag TILL looks for'],
  'core/vat/reversalDay.ts': [1, 'TILL\'s own words'],
  'api/book-adopt.ts': [1, 'in TILL\'s own schema'],
  'api/input-boundary.ts': [2, 'names of fields, for "did you mean"'],
};

test('every other place that looks for a text that is not written out is known, with the reason', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const config = ts.parseJsonConfigFileContent(ts.readConfigFile(`${root}tsconfig.json`, ts.sys.readFile).config, ts.sys, root);
  const program = ts.createProgram(config.fileNames, { ...config.options, noEmit: true });
  const checker = program.getTypeChecker();
  const some = (type, want) => (type.isUnion() ? type.types.some(want) : want(type));
  const isText = (type) => some(type, (t) => (t.flags & ts.TypeFlags.StringLike) !== 0);
  const isWritten = (type) => (type.isUnion() ? type.types.every((t) => t.isStringLiteral()) : type.isStringLiteral());
  const seen = {};
  for (const file of program.getSourceFiles()) {
    if (file.isDeclarationFile || !file.fileName.startsWith(`${root}src/`)) continue;
    const visit = (node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.arguments.length > 0 && ['includes', 'indexOf', 'lastIndexOf'].includes(node.expression.name.text)) {
        const needle = checker.getTypeAtLocation(node.arguments[0]);
        if (isText(checker.getTypeAtLocation(node.expression.expression)) && isText(needle) && !isWritten(needle)) {
          const name = relative(`${root}src`, file.fileName);
          seen[name] = (seen[name] ?? 0) + 1;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  const known = Object.fromEntries(Object.entries(OTHERS).map(([name, [count]]) => [name, count]));
  assert.deepEqual(seen, known, 'Ask `containsText` (src/core/search/contains.ts), or add the place here with the reason why its needle or its text is short.');
});
