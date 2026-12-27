/** The one rule every write of the page «Abschluss» leans on: which act carries the key of an earlier one. */
import { describe, expect, it } from 'vitest';
import { renderHook } from '@testing-library/react';

import { bookedState, useWriteKeys } from './writeKeys';

const lost = { ok: false, error: 'transport_error' } as never;
const refused = { ok: false, error: 'period_locked' } as never;
const done = { ok: true } as never;

describe('useWriteKeys', () => {
  it('an answer that says nothing about the write (the server fell over) keeps the key as well', () => {
    const { result } = renderHook(() => useWriteKeys());
    const first = result.current.keyFor('create');
    result.current.settle('create', { ok: false, error: 'unexpected_error' } as never);
    expect(result.current.keyFor('create')).toBe(first);
  });

  it('keeps the key of an act whose answer never came', () => {
    const { result } = renderHook(() => useWriteKeys());
    const first = result.current.keyFor(['release', 200]);
    result.current.settle(['release', 200], lost);
    expect(result.current.keyFor(['release', 200])).toBe(first);
    expect(result.current.keyFor(['release', 300])).not.toBe(first);
  });

  it('a written act and a refused act are over: the next one is a new question', () => {
    const { result } = renderHook(() => useWriteKeys());
    const post = result.current.keyFor('post');
    result.current.settle('post', lost);
    // The lost posting had arrived; it is reversed, and that answer ends every question held before it.
    result.current.keyFor('reverse');
    result.current.settle('reverse', done);
    const again = result.current.keyFor('post');
    expect(again).not.toBe(post);
    result.current.settle('post', refused);
    expect(result.current.keyFor('post')).not.toBe(again);
  });

  it('a sequence keeps what it wrote until it is through', () => {
    const { result } = renderHook(() => useWriteKeys());
    const create = result.current.keyFor('create');
    result.current.settle('create', done, 'part');
    result.current.keyFor('post');
    result.current.settle('post', refused, 'part');
    expect(result.current.keyFor('create')).toBe(create);
    result.current.through();
    expect(result.current.keyFor('create')).not.toBe(create);
  });

  it('a state that moved ends every held question', () => {
    const { result, rerender } = renderHook(({ state }) => useWriteKeys(state), { initialProps: { state: 'open' } });
    const close = result.current.keyFor('close');
    result.current.settle('close', lost);
    rerender({ state: 'locked' });
    rerender({ state: 'open' });
    expect(result.current.keyFor('close')).not.toBe(close);
  });

  it('the drafts and postings behind a checklist are part of the state', () => {
    const with_ = (draftIds: string[]) => bookedState([{ probeResult: { entryIds: [], detail: { draftIds, postedIds: [] } } }, { probeResult: null }]);
    expect(with_(['p1'])).not.toBe(with_([]));
    expect(with_(['p1'])).toBe(with_(['p1']));
  });
});
