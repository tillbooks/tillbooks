/**
 * The proof of the page: persons at random (`walk.tsx`), because a table holds only what somebody thought of. A few in
 * every run; `WALKS=400 npx vitest run src/surfaces/Documents/page/walk.test.tsx` for many, `WALK=17` for one again.
 */
import { describe, expect, it } from 'vitest';

import { Walk, type Start } from './walk';

const STARTS: readonly Start[] = [
  { from: 'new', kind: 'invoice' },
  { from: 'draft', kind: 'invoice' },
  { from: 'new', kind: 'quote' },
  { from: 'draft', kind: 'quote' },
  { from: 'new', kind: 'order' },
  { from: 'draft', kind: 'order' },
  { from: 'new', kind: 'credit_note' },
  { from: 'draft', kind: 'credit_note' },
];
const STEPS = Number(process.env.WALK_STEPS ?? 16);
const FIRST = Number(process.env.WALK_FROM ?? 1);
/** 8: always the same beginning. */
const EVERY = Number(process.env.WALK_EVERY ?? 1);
const one = process.env.WALK;
const seeds = one !== undefined ? [Number(one)] : Array.from({ length: Number(process.env.WALKS ?? 16) }, (_, i) => FIRST + i * EVERY);

describe('a person at random', () => {
  it.each(seeds)('walk %i: what differs from the database is in the list, and every entry has a way out', async (seed) => {
    const walk = new Walk(seed, STARTS[(seed - 1) % STARTS.length] as Start);
    await walk.run(STEPS);
    if (one !== undefined) console.log(walk.log.join('\n'));
    expect(walk.log.length).toBeGreaterThan(0);
  }, 60_000);
});
