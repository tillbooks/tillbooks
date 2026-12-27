/** What a typed text means for an own field: an amount is whole Rappen, and what reads two ways is refused. */
import { describe, expect, it } from 'vitest';

import type { I18n } from '../../i18n';
import type { FieldDefDto } from './CustomFieldRow';
import { isEmptyValue, readTyped } from './ownFieldValue';

const t = ((key: string) => key) as I18n['t'];
const field = (type: string) => ({ type }) as FieldDefDto;
const read = (type: string, text: string) => readTyped(t, field(type), text, 'dd.mm.yyyy' as Parameters<typeof readTyped>[3]);

describe('a typed value', () => {
  it('an amount is whole Rappen', () => {
    for (const [text, value] of [['0.1', 10], ['1,5', 150], ["1'250.50", 125050], ['-0', 0], ['−3', -300]] as const) expect(read('money', text)).toEqual({ value });
  });
  it('what reads two ways or not at all is refused', () => {
    for (const text of ['1,000', '1.005', '1e3', 'abc', '99999999999999999']) expect(read('money', text)).toEqual({ error: 'customization.record.notAmount' });
    for (const text of ['1,000', '-12,500', '1e3', 'NaN']) expect(read('number', text)).toEqual({ error: 'customization.record.notNumber' });
    expect(read('number', '1,25')).toEqual({ value: 1.25 });
  });
  it('blanks are nothing', () => {
    expect(read('text', '  ')).toEqual({ value: null });
    expect(isEmptyValue('  ')).toBe(true);
  });
});
