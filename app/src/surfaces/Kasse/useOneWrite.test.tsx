/** The key of an act, and when it ends: a lost answer keeps it, an answered act or `forget` ends it. */
import { describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { useOneWrite } from './useOneWrite';

const OK = { status: 200, body: { ok: true } } as RestResponse;
const LOST = { status: 422, body: { ok: false, error: 'transport_error' } } as RestResponse;
const REFUSED = { status: 422, body: { ok: false, error: 'period_locked' } } as RestResponse;

/** Sends the acts in turn, each with its answer, and gives the keys back. */
function keysOf() {
  const keys: unknown[] = [];
  let answer: RestResponse = OK;
  const transport: Transport = async (_verb, input) => {
    keys.push(input['idempotencyKey']);
    return answer;
  };
  const { result } = renderHook(() => useOneWrite(), {
    wrapper: ({ children }: { children: ReactNode }) => <TillClientProvider client={new TillClient(transport)}>{children}</TillClientProvider>,
  });
  const send = async (amount: number, answered: RestResponse) => {
    answer = answered;
    await act(async () => void (await result.current.send('book_cash_entry', { amount })));
    return keys.at(-1);
  };
  return { send, result, keys };
}

describe('useOneWrite', () => {
  it('the same act after a lost answer keeps its key, also when another one was lost in between', async () => {
    const { send } = keysOf();
    const first = await send(5, LOST);
    await send(7, LOST);
    expect(await send(5, OK)).toBe(first);
  });

  it('an answered act ends what was open before it: an equal act later is a second one', async () => {
    const { send } = keysOf();
    const first = await send(5, LOST);
    await send(7, OK);
    expect(await send(5, OK)).not.toBe(first);
  });

  it('a booked act, a refused one and `forget` each end the key', async () => {
    const { send, result } = keysOf();
    const booked = await send(5, OK);
    const refused = await send(5, REFUSED);
    const lost = await send(5, LOST);
    act(() => result.current.forget());
    const anew = await send(5, OK);
    expect(new Set([booked, refused, lost, anew]).size).toBe(4);
  });

  it('a second click on the way sends nothing', async () => {
    const { result, keys } = keysOf();
    let answers: unknown[] = [];
    await act(async () => {
      answers = await Promise.all([result.current.send('book_cash_entry', { amount: 5 }), result.current.send('book_cash_entry', { amount: 5 })]);
    });
    expect(keys).toHaveLength(1);
    expect(answers[1]).toBeNull();
  });
});
