// @ts-nocheck
/** G01 US-G01.8: a rule reads nothing the page it asks for does not show, part 3 of 4 (`rule-page-measure.mjs`). Synthetic by construction. */
import test from 'node:test';
import assert from 'node:assert/strict';

import { measurable, measure } from './rule-page-measure.mjs';

test('what a rule may read with the right of a page, that page or another of the same right shows (part 3 of 4)', async () => {
  const { unseen, measured } = await measure(2, 4);
  assert.deepEqual(unseen, [], `\n${unseen.join('\n')}\n`);
  // The verbs that no right shows are few; a page lost for many of them would leave nothing to compare. 20 since the join
  // with develop (26.12.2026): fourteen of its verbs ask every right until their page is named (`PAGE_BY_VERB`).
  assert.ok(measured >= measurable().length / 4 - 20, `only ${measured} verbs were compared`);
});
