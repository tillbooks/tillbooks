#!/usr/bin/env node
/**
 * Set the counts a merge leaves behind to the merged truth: run from the repository root after `npm run build`, before the
 * generators.
 *  - the FACT markers a merge moves (`registry_verbs`, `conformance_scenarios`, `decisions_recorded`, `next_free_decision`),
 *    in every tracked file that carries one;
 *  - the same registry count, and the count of tools listed by default, in the files that state them in plain text
 *    (`scripts/lib/plain-counts.mjs`).
 * It writes only a number that is wrong. `--check` writes nothing and exits 1 when something would change.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { gitEnv } from './lib/git-env.mjs';
import { PLAIN_COUNT_FILES, setPlainCounts } from './lib/plain-counts.mjs';

const root = process.cwd();
const check = process.argv.includes('--check');
const load = (/** @type {string} */ path) => import(pathToFileURL(join(root, path)).href);
const { ACTIONS } = await load('dist/api/registry.js');
const { actionsForProfile, DEFAULT_TOOL_PROFILE } = await load('dist/api/mcp.js');
const { SCENARIOS } = await load('test/api/conformance-contract.mjs');
// The same derivation as FACTS in `test/planning/planning-doc-drift.test.mjs`, which asserts every marker.
const decisions = [...readFileSync(join(root, 'docs/planning/DECISIONS.md'), 'utf8').matchAll(/^## D(\d+)\b/gm)].map((m) => Number(m[1]));
/** @type {Record<string, number | string>} */
const facts = {
  registry_verbs: ACTIONS.length,
  conformance_scenarios: Object.keys(SCENARIOS).length,
  decisions_recorded: decisions.length,
  next_free_decision: `D${Math.max(...decisions) + 1}`,
};
const listed = actionsForProfile(DEFAULT_TOOL_PROFILE).length;

/** @type {string[]} */
const changed = [];
/** @param {string} file @param {(text: string) => string} edit */
function rewrite(file, edit) {
  const before = readFileSync(join(root, file), 'utf8');
  const after = edit(before);
  if (after === before) return;
  changed.push(file);
  if (!check) writeFileSync(join(root, file), after);
}

const marked = execFileSync('git', ['grep', '-lE', `FACT:(${Object.keys(facts).join('|')})-->`], { cwd: root, env: gitEnv(), encoding: 'utf8' });
for (const file of marked.trim().split('\n').filter((f) => f !== '' && !/^(scripts|test)\//.test(f))) {
  rewrite(file, (text) => {
    let out = text;
    for (const [k, v] of Object.entries(facts)) out = out.replace(new RegExp(`(<!--FACT:${k}-->)[^<]*(<!--/FACT-->)`, 'g'), `$1${v}$2`);
    return out;
  });
}
for (const file of PLAIN_COUNT_FILES) rewrite(file, (text) => setPlainCounts(text, { verbs: ACTIONS.length, listed }));

console.log(`fix-facts: ${JSON.stringify({ ...facts, listed })}, ${check ? 'would change' : 'changed'} ${changed.length}${changed.length > 0 ? `: ${changed.join(', ')}` : ''}`);
if (check && changed.length > 0) process.exit(1);
