import { describe, expect, it } from 'vitest';

import { allLots } from './lotPages';
import type { TillClient } from './client';

/** A client whose `lot_list` answers pages of `size` out of `total` lots, or the canned refusal at one offset. */
function pages(total: number, size: number, refuseAt?: number): { client: TillClient; asked: number[] } {
  const asked: number[] = [];
  const client = {
    call: async (_verb: string, input: Record<string, unknown>) => {
      const offset = typeof input.offset === 'number' ? input.offset : 0;
      asked.push(offset);
      if (offset === refuseAt) return { status: 200, body: { ok: false, error: 'not_read' } };
      const lots = Array.from({ length: Math.min(size, total - offset) }, (_, i) => ({ id: `lot_${offset + i}` }));
      return { status: 200, body: { ok: true, lots, total, ...(offset + lots.length < total ? { nextOffset: offset + lots.length } : {}) } };
    },
  } as unknown as TillClient;
  return { client, asked };
}

describe('allLots', () => {
  it('reads every page and answers one list in the shape of lot_list', async () => {
    const { client, asked } = pages(1203, 500);
    const res = await allLots(client, { workspaceId: 'ws', itemId: 'item_1' });
    const body = res.body as unknown as { ok: boolean; lots: { id: string }[]; total: number; nextOffset?: number };
    expect(asked).toEqual([0, 500, 1000]);
    expect(body.lots).toHaveLength(1203);
    expect(new Set(body.lots.map((l) => l.id)).size).toBe(1203);
    expect([body.ok, body.total, body.nextOffset]).toEqual([true, 1203, undefined]);
  });

  it('one page is one call', async () => {
    const { client, asked } = pages(3, 500);
    expect(((await allLots(client, {})).body as unknown as { lots: unknown[] }).lots).toHaveLength(3);
    expect(asked).toEqual([0]);
  });

  it('a page that fails is the answer: no half list', async () => {
    const { client } = pages(1203, 500, 500);
    expect((await allLots(client, {})).body).toMatchObject({ ok: false, error: 'not_read' });
  });

  it('stops at its bound and says that more follow', async () => {
    const { client, asked } = pages(100, 1);
    const body = (await allLots(client, {})).body as unknown as { lots: unknown[]; nextOffset?: number };
    expect(asked).toHaveLength(40);
    expect([body.lots.length, body.nextOffset]).toEqual([40, 40]);
  });
});
