/** `useReadRows`: which answer is shown when several are on their way. SYNTHETIC BY CONSTRUCTION. */
import { act, renderHook } from '@testing-library/react';
import { expect, it } from 'vitest';

import type { Err } from '../../lib/client';
import { useReadRows } from './useReadRows';

const DOWN = { ok: false, error: 'transport_error' } as Err;

function world() {
  const waiting: ((answer: string[] | Err) => void)[] = [];
  const reader = () => () => new Promise<string[] | Err>((resolve) => { waiting.push(resolve); });
  const hook = renderHook(({ read }) => useReadRows<string>(read), { initialProps: { read: reader() } });
  const answer = (at: number, rows: string[] | Err) => act(async () => { waiting[at]?.(rows); });
  return { hook, answer, facet: () => hook.rerender({ read: reader() }), again: () => act(async () => { void hook.result.current.again(); }) };
}

it('a late answer to an older question never replaces a newer one', async () => {
  const w = world();
  w.facet();
  await w.answer(1, ['new']);
  await w.answer(0, ['old']);
  expect(w.hook.result.current).toMatchObject({ rows: ['new'], loading: false, error: null });
});

it('a late failure of an older question does not replace a good list', async () => {
  const w = world();
  w.facet();
  await w.answer(1, ['new']);
  await w.answer(0, DOWN);
  expect(w.hook.result.current).toMatchObject({ rows: ['new'], error: null });
});

it('a newer reading behind an act that failed does not throw the good answer before it away', async () => {
  const w = world();
  await w.again();
  await w.answer(1, DOWN);
  await w.answer(0, ['facet']);
  expect(w.hook.result.current).toMatchObject({ rows: ['facet'], loading: false, error: null });
});

it('reading behind an act leaves the rows standing, and so does its failure', async () => {
  const w = world();
  await w.answer(0, ['a']);
  await w.again();
  expect(w.hook.result.current.loading).toBe(false);
  await w.answer(1, DOWN);
  expect(w.hook.result.current).toMatchObject({ rows: ['a'], error: null });
});

it('a load that fails late, after a newer reading behind an act was shown, does not take the list away', async () => {
  const w = world();
  await w.again();
  await w.answer(1, ['newer']);
  await w.answer(0, DOWN);
  expect(w.hook.result.current).toMatchObject({ rows: ['newer'], loading: false, error: null });
});

it('an answer to what the page no longer asks is not shown, and hides no failure of what it asks now', async () => {
  const w = world();
  await w.answer(0, ['a']);
  await w.again();
  w.facet();
  await w.answer(2, DOWN);
  await w.answer(1, ['old facet']);
  expect(w.hook.result.current).toMatchObject({ rows: ['a'], error: DOWN });
});
