/**
 * THE DOOR INTO THE AGENT PANEL (lane file `docs/planning/lane-rulings/agent-every-page.md`, second cut, 26.12.2026).
 *
 * Only a fixed guidance entry, looked up by key, moves from a page into the agent panel: the help of a page (`SurfaceHelp`)
 * a marked term (`ConceptTerm`) and a fixed sentence of the closed list (`PageExplain`, `pageExplains.ts`). Every (i) and (?) a page
 * writes itself stays on the page. Three independent checks found
 * texts that state a fact (why a button is off, a warning on an amount) and had left the page while any mark could move.
 *
 * So the words through which a text is handed over, or a mark hidden, may stand in five files only. This reads the RAW text,
 * comments included: a word in a comment elsewhere fails too, which is the safe side.
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const APP = join(ROOT, 'app/src');

export const DOOR_WORDS = ['useExplain', 'useMarkMoves', 'useMarksInAgent', 'marksInAgent', 'handedTexts', 'help.marks'];
export const DOOR_FILES = ['app/agent/store.tsx', 'app/agent/AgentDock.tsx', 'components/SurfaceHelp.tsx', 'components/ConceptTerm.tsx', 'components/PageExplain.tsx'];

/** Every place a door word stands in a text: `[{ word, line }]`. */
export function doorWordsIn(text) {
  const found = [];
  text.split('\n').forEach((line, at) => {
    for (const word of DOOR_WORDS) if (line.includes(word)) found.push({ word, line: at + 1 });
  });
  return found;
}

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return files(path);
    return /\.(ts|tsx)$/.test(e.name) && !/\.test\.(ts|tsx)$/.test(e.name) ? [path] : [];
  });
}

test('the words that hand a text to the agent panel, or hide a mark, stand in the four door files only', () => {
  const outside = [];
  for (const path of files(APP)) {
    const name = relative(APP, path).split('\\').join('/');
    if (DOOR_FILES.includes(name)) continue;
    for (const { word, line } of doorWordsIn(readFileSync(path, 'utf8'))) outside.push(`app/src/${name}:${line} ${word}`);
  }
  assert.deepEqual(outside, [], 'only SurfaceHelp, ConceptTerm and PageExplain hand a text to the agent panel, and only an entry by key. A page keeps its own (i) and (?) on the page. To move a sentence, write it into the guidance corpus.');
});

test('the door files exist and use the door (a rename must not empty the guard)', () => {
  for (const name of DOOR_FILES) assert.ok(doorWordsIn(readFileSync(join(APP, name), 'utf8')).length > 0, name);
});

test('the scan bites: each word is found, also in a comment, a destructuring and a bracket access', () => {
  assert.deepEqual(doorWordsIn("const { handedTexts } = useAgentStore()!;").map((x) => x.word), ['handedTexts']);
  assert.deepEqual(doorWordsIn("store['handedTexts'].set(id, text);").map((x) => x.word), ['handedTexts']);
  assert.deepEqual(doorWordsIn('// useExplain would do').map((x) => x.word), ['useExplain']);
  assert.deepEqual(doorWordsIn("usePref('help.marks')").map((x) => x.word), ['help.marks']);
  assert.deepEqual(doorWordsIn('import * as agent from "./store";\nagent.useMarkMoves(true);').map((x) => x.line), [2]);
  assert.deepEqual(doorWordsIn('const ctx = useAgentContext();\nif (ctx?.marksInAgent) hide();').map((x) => x.word), ['marksInAgent']);
  assert.deepEqual(doorWordsIn('useMarksInAgent()').map((x) => x.word), ['useMarksInAgent']);
  assert.deepEqual(doorWordsIn('const t = useT();'), []);
});

test('the rule that folds the slot of a moved help stands once in the head styles, before the title line, and nowhere inside another selector', () => {
  const css = readFileSync(join(APP, 'components/SurfaceHeader.css'), 'utf8');
  assert.equal(css.split('.surface-header-help:not(').length - 1, 1);
});
