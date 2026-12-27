/** The company's own numbers and its postcode have shared words, so a page or a proposal without words of its own says what is wrong. */
import { describe, expect, it } from 'vitest';
import { CATALOG } from '../../i18n';
import { refusalText } from './refusalText';

const german = (key: string) => String(key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], CATALOG['de-CH']) ?? key);
const say = (error: string, reason?: string) => refusalText(german, { ok: false, error, ...(reason === undefined ? {} : { reason }) });

describe('refusalText: the numbers of the company', () => {
  it.each(['invalid_uid', 'invalid_mwst_no', 'invalid_vat_number'])('%s: the form, or the one digit', (code) => {
    expect(say(code)).toContain('hat die Form CHE-000.000.000');
    expect(say(code, 'check_digit')).toContain('Die letzte Ziffer der Nummer passt nicht');
  });
  it('a check digit of something else keeps its own words', () => {
    expect(say('invalid_iban', 'check_digit')).not.toContain('Ziffer der Nummer');
    expect(say('invalid_postcode')).toContain('vier Ziffern');
  });
});
