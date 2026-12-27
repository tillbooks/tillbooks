/** C2: what waits on the desk of one company is not sent once a screen of another company is shown. */
import { describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';

import { TillClient } from '../../lib/client';
import { deskOf, useDeskView } from './shareDeskStore';

describe('one desk per company', () => {
  it('a screen of another company ends what waits on this one, never its own', () => {
    const client = new TillClient(() => new Promise(() => undefined));
    const here = deskOf(client, 'ws_a');
    const there = deskOf(client, 'ws_b');
    expect(deskOf(client, 'ws_a')).toBe(here);
    here.open('v', 'editor', 'as_1', '2027-01-01', '2027-01-01');
    here.dispatch({ e: 'day', view: 'v', day: '2027-02-01' });
    here.dispatch({ e: 'day', view: 'v', day: '2027-03-01' });
    const waits = here.desk.queue.length;
    expect(waits).toBeGreaterThan(0);
    const own = vi.spyOn(there, 'dispatch');
    renderHook(() => useDeskView(there, 'w', 'editor', 'as_9', '2027-01-01', '2027-01-01'));
    expect(here.desk.queue).toHaveLength(0);
    expect(own).not.toHaveBeenCalledWith({ e: 'end' });
  });
});
