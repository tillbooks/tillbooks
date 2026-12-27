import { isErr, type TillClient } from './client';

/** `lot_list` answers at most 500 lots a call. More pages than this are not read; the answer then keeps its `nextOffset`. */
const PAGES_MAX = 40;

/**
 * Every lot a `lot_list` filter matches, as one answer of the same shape: the pages are read one after the other and their
 * `lots` joined. A list that is cut after the first page loses the lots with the highest numbers, usually the newest, and
 * a form that offers lots by number could then never name them. A page that fails is the answer: no half list.
 */
export async function allLots(client: TillClient, input: Record<string, unknown>): ReturnType<TillClient['call']> {
  const first = await client.call('lot_list', input);
  if (isErr(first.body)) return first;
  const body = first.body as { lots?: unknown; nextOffset?: unknown };
  const lots = Array.isArray(body.lots) ? [...(body.lots as unknown[])] : [];
  let next = body.nextOffset;
  for (let page = 1; typeof next === 'number' && page < PAGES_MAX; page += 1) {
    const more = await client.call('lot_list', { ...input, offset: next });
    if (isErr(more.body)) return more;
    const b = more.body as { lots?: unknown; nextOffset?: unknown };
    if (!Array.isArray(b.lots) || b.lots.length === 0) break;
    lots.push(...(b.lots as unknown[]));
    next = b.nextOffset;
  }
  const whole: Record<string, unknown> = { ...(body as Record<string, unknown>), lots };
  if (typeof next === 'number') whole.nextOffset = next;
  else delete whole.nextOffset;
  return { ...first, body: whole as unknown as typeof first.body };
}
