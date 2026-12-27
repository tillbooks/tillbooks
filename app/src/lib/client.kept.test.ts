import { afterEach, describe, expect, it, vi } from 'vitest';
import { TillClient, type RestResponse } from './client';
import { kept, type SaveEnd } from './keptEntry';

/**
 * Two readers of one answer: the pages read a 403 that is no missing right as a failure without a status (ui87, A5), the
 * kept entry asks whether its save was plainly refused. Only the engine's own word says so: behind anybody else's 403 the
 * engine may have booked, so the entry keeps its key.
 */
const refused = (status: number, error: string): RestResponse => ({ status, body: { ok: false, error } });

async function save(answer: RestResponse): Promise<{ status: number; ends: SaveEnd[] }> {
  const ends: SaveEnd[] = [];
  vi.spyOn(kept, 'sent').mockImplementation((key) => (key === 'k1' ? (end) => ends.push(end) : null));
  const response = await new TillClient(() => Promise.resolve(answer)).call('post_entry', { idempotencyKey: 'k1' });
  return { status: response.status, ends };
}

afterEach(() => vi.restoreAllMocks());

describe('what became of a save', () => {
  it.each([
    ['a 403 that is no missing right', refused(403, 'origin_not_allowed'), 0, 'lost'],
    ['a missing right', refused(403, 'permission_denied'), 403, 'refused'],
    ['no answer', refused(0, 'transport_error'), 0, 'lost'],
    ['a failure of the engine', refused(500, 'unexpected_error'), 500, 'lost'],
    ['stored', { status: 200, body: { ok: true } } as RestResponse, 200, 'stored'],
  ] as const)('%s', async (_name, answer, status, end) => {
    expect(await save(answer)).toEqual({ status, ends: [end] });
  });
});
