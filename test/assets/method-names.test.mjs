/**
 * No code words for a depreciation method (ui-audit assets-1). MEASURED before the fix: the page «Abschreibung» showed
 * «assets.depreciation.method.immediate», because the Sofortabschreibung (D241) was registered without its names. Every
 * method the engine knows, and every reason and explanation it answers with, has a name in both languages.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { DEPRECIATION_METHODS } from '../../dist/core/assets/category.js';
import { registeredMethods } from '../../dist/core/assets/index.js';

const read = (/** @type {string} */ path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const at = (/** @type {any} */ messages, /** @type {string} */ key) => key.split('.').reduce((o, k) => o?.[k], messages);

for (const locale of ['de-CH', 'en']) {
  const messages = JSON.parse(read(`app/src/surfaces/FixedAssets/messages.${locale}.json`));
  const named = (/** @type {string} */ key) => assert.match(String(at(messages, key) ?? ''), /\S/, `${locale}: ${key} has no name`);

  test(`every depreciation method has its names (${locale})`, () => {
    assert.deepEqual([...registeredMethods()].sort(), [...DEPRECIATION_METHODS].sort());
    for (const m of DEPRECIATION_METHODS) for (const at of ['method', 'depreciation.method', 'depreciation.methodDesc', 'depreciation.explain']) named(`assets.${at}.${m}`);
  });

  test(`every reason the engine answers with has its words (${locale})`, () => {
    const engine = read('src/core/assets/depreciation/engine.ts');
    const keys = new Set([...engine.matchAll(/'(assets\.depreciation\.(?:reason|explain)\.[a-z_]+)'/g)].map((m) => /** @type {string} */ (m[1])));
    assert.ok(keys.size > 8);
    for (const key of keys) {
      named(key);
      // The run page names the same reasons in its list of assets left out; an explanation is no reason.
      if (key.includes('.reason.')) named(key.replace('.depreciation.reason.', '.depreciationRun.skipped.reason.'));
    }
    const run = read('src/core/assets/runCharge.ts') + read('src/core/assets/depreciationSpan.ts');
    for (const r of ['not_yet_in_service', 'asset_posting_reversed', 'asset_draft', 'asset_terminal', 'filtered_out', 'missing_units_estimate', 'zero_amount']) {
      assert.ok(run.includes(`'${r}'`), `${r} is a reason of the run`);
      named(`assets.depreciationRun.skipped.reason.${r}`);
      // The preview answers with the run's reasons; it takes no filter, so nothing is filtered out of it.
      if (r !== 'filtered_out') named(`assets.depreciation.reason.${r}`);
    }
    named('assets.depreciation.reason.period_gap');
  });
}
