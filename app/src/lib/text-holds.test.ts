/** The lists that filter in the browser find a name as the search does: any case, every spelling of an umlaut. Invented names. */
import { describe, expect, it } from 'vitest';

import { matchesSearch as contactMatches } from '../surfaces/Contacts/model';
import { matchesSearch as itemMatches } from '../surfaces/Items/model';
import { textHolds } from '../../../src/core/search/fold.js';

describe('a name is found by every spelling', () => {
  const contact = { name: 'Müller Schreinerei AG', email: 'post@mueller.example' } as Parameters<typeof contactMatches>[0];
  const item = { name: 'Ölkännchen', sku: 'AE-100', unit: 'stk' } as Parameters<typeof itemMatches>[0];
  it.each(['Müller', 'MUELLER', 'muller', 'Mu\u0308ller', '', '  '])('contact «%s»', (q) => expect(contactMatches(contact, q)).toBe(true));
  it.each(['ölkännchen', 'oelkaennchen', 'Olkann', 'E-100', 'ae-1', 'stück'])('item «%s»', (q) => expect(itemMatches(item, q, () => 'Stück')).toBe(true));
  it('and not by another name', () => {
    expect(contactMatches(contact, 'Moller')).toBe(false);
    expect(itemMatches(item, 'Muller')).toBe(false);
  });
  it.each([
    ['Rüegg', 'Ruegg', true],
    ['Rüegg', 'Rueegg', true],
    ['Ruegg', 'Rüegg', true],
    ['Müesli', 'muesli', true],
    ['Kontoeröffnung', 'Eröffnung', true],
    ['Mauer Bauer AG', 'er Bauer', true],
    ['Bauer Straße', 'er Strasse', true],
    ['Kontoeroeffnung', 'Eröffnung', true],
    ['Kontoeröffnung', 'eroeffnung', true],
    ['a+b (1.5)', '+B (1.5)', true],
    ['a+b (1x5)', '(1.5)', false],
    ['Haus-Bau [neu]', 'haus-bau [neu]', true],
    ['Hans', 'ae', false],
    ['Baer', 'ae', true],
    ['Hans', '\u0308\u0308', false],
  ])('«%s» by «%s»: %s', (text, typed, found) => expect(textHolds(text, typed)).toBe(found));
});
