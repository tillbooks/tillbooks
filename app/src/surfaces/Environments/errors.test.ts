import { describe, expect, it } from 'vitest';

import type { Err } from '../../lib/client';
import { envErrorMessage } from './errors';
import de from './messages.de-CH.json';
import en from './messages.en.json';

const PROTECTED = ['environment_protected', 'data_root_is_main', 'data_root_collision'];
const refusal = (error: string, reason: string): Err => ({ ok: false, error, reason, name: 'leer', collidesWith: 'test' }) as unknown as Err;

describe('a storage place that cannot be read (critic r2, L4)', () => {
  it.each(PROTECTED)('%s says so, and neither names an environment nor claims whose books are there', (error) => {
    expect(envErrorMessage(refusal(error, 'ledger_unreadable'))).toEqual({ key: 'env.error.ledger_unreadable', params: {} });
    expect(envErrorMessage(refusal(error, 'another environment uses this ledger file')).key).toBe(`env.error.${error}`);
  });

  it('reads the same in both languages, with no placeholder left open', () => {
    expect(de.env.error.ledger_unreadable).toContain('kann einen Ablageort nicht lesen');
    expect(en.env.error.ledger_unreadable).toContain('cannot read one of the storage places');
    for (const text of [de.env.error.ledger_unreadable, en.env.error.ledger_unreadable]) expect(text).not.toMatch(/[{}ß]/);
  });
});
