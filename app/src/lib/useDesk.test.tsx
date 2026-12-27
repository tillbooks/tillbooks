/** What a page reads over its desk: always for the newest version, never an answer to something older. */
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import type { Err } from './client';
import { deskOf } from './desk';
import { useDeskRead } from './useDesk';

const app = { call: async () => ({ body: { ok: true } }) };
let n = 0;
const desk = () => deskOf(app, { book: 'b', kind: 'thing', id: String((n += 1)) });
const tick = () => act(async () => void (await Promise.resolve()));

/** Every question is held until the test answers it. */
function show(first = desk(), question: string | null = 'q1') {
  const asked: { question: string | null; answer: (a: string | Err) => Promise<void> }[] = [];
  const view = renderHook(
    ({ d, q }) =>
      useDeskRead<string>(d, q, () => new Promise((resolve) => asked.push({ question: q, answer: (a) => act(async () => resolve(a as string)) })), true, (part) => part === 'mine'),
    { initialProps: { d: first, q: question } },
  );
  return { asked, view, at: () => view.result.current, d: first };
}

describe('a figure read over the desk', () => {
  it('an older answer that comes last is dropped', async () => {
    const { asked, at, d } = show();
    act(() => void d.raise());
    await tick();
    expect(asked).toHaveLength(2);
    await asked[1]!.answer('new');
    await asked[0]!.answer('old');
    expect(at()).toMatchObject({ value: 'new', reading: false, error: null });
  });
  it('an older answer that comes first is dropped too, and the end waits for the newer one', async () => {
    const { asked, at, d } = show();
    let settled = false;
    act(() => void d.raise().then(() => (settled = true)));
    await asked[0]!.answer('old');
    expect(at()).toMatchObject({ value: null, reading: true });
    expect(settled).toBe(false);
    await asked[1]!.answer('new');
    await tick();
    expect(at().value).toBe('new');
    expect(settled).toBe(true);
  });
  it('the answer to another question, or of another record, is never shown', async () => {
    const { asked, view, at, d } = show();
    await asked[0]!.answer('one');
    view.rerender({ d, q: 'q2' });
    expect(at().value).toBeNull();
    const other = desk();
    view.rerender({ d: other, q: 'q2' });
    await asked[1]!.answer('two, of the first record');
    expect(at()).toMatchObject({ value: null, reading: true });
    await asked[2]!.answer('two');
    expect(at().value).toBe('two');
  });
  it('what stood stays when no answer comes, and goes when the engine refuses', async () => {
    const { asked, at, d } = show();
    await asked[0]!.answer('one');
    act(() => void d.raise());
    await asked[1]!.answer({ ok: false, error: 'store_busy', retryable: true });
    expect(at()).toMatchObject({ value: 'one', error: { error: 'store_busy' } });
    act(() => at().again());
    await asked[2]!.answer({ ok: false, error: 'permission_denied' });
    expect(at()).toMatchObject({ value: null, error: { error: 'permission_denied' } });
  });
  it('whoever waits for it goes on only when it is drawn, and at once when it is left', async () => {
    const { asked, at, d, view } = show();
    await asked[0]!.answer('old');
    let seen: string | null | undefined;
    let waited: Promise<unknown> = Promise.resolve();
    act(() => void (waited = d.raise().then(() => (seen = at().value))));
    await asked[1]!.answer('new');
    await act(async () => void (await waited));
    expect(seen).toBe('new');
    let left: Promise<boolean> = Promise.resolve(false);
    act(() => void (left = d.raise()));
    view.unmount();
    expect(await left).toBe(true);
  });
  it('asks nothing without a question', async () => {
    const { asked, at, d } = show(desk(), null);
    act(() => void d.raise());
    await tick();
    expect(asked).toHaveLength(0);
    expect(at()).toMatchObject({ value: null, reading: false });
  });

  describe('what was stored here is let go of', () => {
    const store = (d: ReturnType<typeof desk>, part: string, value: number) => d.typed.end(d.typed.enter(part, { value }), null);
    const kept = (d: ReturnType<typeof desk>) => d.typed.stored().map((w) => [w.part, w.values.value]);
    it('with the answer that was asked for after it, and only of the parts it carries', async () => {
      const d = desk();
      store(d, 'mine', 1);
      store(d, 'other', 2);
      const { asked } = show(d);
      store(d, 'mine', 3);
      await asked[0]!.answer('one');
      expect(kept(d)).toEqual([['other', 2], ['mine', 3]]);
    });
    it('not with an answer that is dropped, nor with one that was lost', async () => {
      const d = desk();
      store(d, 'mine', 1);
      const { asked, at } = show(d);
      act(() => at().again());
      await asked[0]!.answer('late');
      expect(kept(d)).toEqual([['mine', 1]]);
      await asked[1]!.answer({ ok: false, error: 'store_busy', retryable: true });
      expect(kept(d)).toEqual([['mine', 1]]);
    });
  });
});
