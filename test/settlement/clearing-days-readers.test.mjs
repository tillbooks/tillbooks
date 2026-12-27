// A42 section 18: which clearing account counts is asked for a day (`clearingDays.ts`). A reader that takes the one the
// template names books late events on the wrong account and loses payouts. Each place that still names it says why.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const ROOT = fileURLToPath(new URL('../../src/', import.meta.url));
const DIRECT = /template\??\.clearingAccountId|\$\.clearing(AccountId)?|JSON\.parse\([^)]*template_json[^)]*\)[^;]*clearingAccountId/;

const ALLOWED = {
  'core/settlement/clearingDays.ts': 'the one reader',
  'core/settlement/clearingChange.ts': 'the history of a template nobody gave days to',
  'core/settlement/clearingMoney.ts': 'the account an old booking was made on, by the template of that moment',
  'core/settlement/template.ts': 'the template itself: what is saved and shown',
  'core/settlement/bookings.ts': 'what an older booking stood on, before days were kept',
  'core/settlement/turnoverChart.ts': 'the same history, for whose payout an old one was',
  'core/settlement/importSettlement.ts': 'a file without a booked day checks and names the account of today',
  'core/settlement/salePair.ts': 'a source without a list has one account',
  'core/settlement/pairAnswer.ts': 'no waiting sale, so no day: the account of today is named',
  'core/settlement/saleAnswer.ts': 'no day known: the account of today is named',
};

test('nothing reads the clearing account of a template past the days it counts for', () => {
  const found = readdirSync(ROOT, { recursive: true }).map(String).filter((f) => f.endsWith('.ts') && DIRECT.test(readFileSync(join(ROOT, f), 'utf8')));
  assert.deepEqual(found.filter((f) => ALLOWED[f] === undefined), [], 'ask clearingOn(ctx, system, processor, day), or name the place here with its reason');
  assert.deepEqual(Object.keys(ALLOWED).filter((f) => !found.includes(f)), [], 'no longer reads it: take it off the list');
});
