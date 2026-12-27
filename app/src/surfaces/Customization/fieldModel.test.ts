/** The rules of the page without a screen, held to the engine where the engine has the last word. */
import { describe, expect, it } from 'vitest';

import { ENTITY_KIND_IDS } from '../../../../src/core/customization/entities.js';
import de from './messages.de-CH.json';
import type { CountedField } from './fieldModel';
import { FIELD_TYPES, guessType, matches, mergePatch, nameIssue, patchSize, sameValue, valuesOf, valuesShort, withPatch } from './fieldModel';
import { tabsThatFit } from './tabsThatFit';
import { groupOf, KIND_GROUPS, USUAL_KINDS } from './kinds';

const field = (over: Partial<CountedField> = {}): CountedField => ({
  fieldDefId: 'f1',
  entityKind: 'contact',
  key: 'kundengruppe',
  labelI18n: { 'de-CH': 'Kundengruppe', en: 'Kundengruppe' },
  type: 'select',
  options: ['Gross', 'Mittel'],
  required: false,
  defaultValue: null,
  sort: 0,
  archived: false,
  draft: false,
  filled: 5,
  optionCounts: { Gross: 5, Mittel: 0 },
  ...over,
});

describe('the kinds of record', () => {
  it('puts every kind the engine knows under exactly one area, with a word', () => {
    const placed = Object.values(KIND_GROUPS).flat();
    expect([...placed].sort()).toEqual([...ENTITY_KIND_IDS].sort());
    expect(new Set(placed).size).toBe(placed.length);
    for (const kind of ENTITY_KIND_IDS) expect((de.customization.entity as Record<string, string>)[kind], kind).toBeTruthy();
    for (const kind of USUAL_KINDS) expect(placed).toContain(kind);
    expect(Object.keys(de.customization.group)).toEqual(Object.keys(KIND_GROUPS));
    expect(groupOf('a_kind_of_tomorrow')).toBe('office');
  });
});

describe('the type a name asks for', () => {
  it.each([
    ['Geburtstag', 'date'],
    ['Zahlungsziel bis', 'date'],
    ['Erstkontakt', 'date'],
    ['Kreditlimite', 'money'],
    ['Budget', 'money'],
    ['Newsletter', 'bool'],
    ['Gefahrgut?', 'bool'],
    ['Kundengruppe', 'select'],
    ['Branche', 'select'],
    ['Vertragsart', 'select'],
    ['Anzahl Mitarbeitende', 'number'],
    ['Rabatt %', 'number'],
    ['Betreuerin', 'contact_ref'],
    ['Customer group', 'select'],
    ['Lieferantennummer', 'text'],
    ['Kostenstelle Kunde', 'text'],
    ['Start', 'text'],
    ['', 'text'],
  ])('%s: %s', (name, type) => expect(guessType(name, FIELD_TYPES)).toBe(type));

  it('never proposes a type the kind of record does not take', () => {
    expect(guessType('Kundengruppe', ['text', 'date'])).toBe('text');
    expect(guessType('Geburtstag', ['number'])).toBe('number');
  });
});

describe('a name', () => {
  it('is taken by the same name in another case or spacing, and says by which field', () => {
    const own = field();
    expect(nameIssue(' kundenGRUPPE ', 'contact', [own])).toEqual({ kind: 'taken', field: own });
    expect(nameIssue('Kundengruppe', 'contact', [own], 'f1')).toBeNull();
    expect(nameIssue('Kundengruppe+', 'contact', [own])).toBeNull();
    const old = field({ fieldDefId: 'f0', archived: true });
    expect(nameIssue('KUNDENGRUPPE', 'contact', [old, own])).toEqual({ kind: 'taken', field: own });
  });
  it('is taken by a field TILL ships, with and without a form definition', () => {
    expect(nameIssue('Zahlungsfrist', 'contact', [])).toEqual({ kind: 'shipped' });
    expect(nameIssue('Bezeichnung', 'item', [])).toEqual({ kind: 'shipped' });
  });
  it('is stopped at 200 characters', () => expect(nameIssue('x'.repeat(201), 'contact', [])).toEqual({ kind: 'long' }));
});

describe('values', () => {
  it('takes several in one go, split at the comma the input asks for, each once', () => {
    expect(valuesOf(' Gross, Klein, klein,, Mittel ')).toEqual(['Gross', 'Klein', 'Mittel']);
    expect(valuesOf('Tor; Rampe, m², m³')).toEqual(['Tor; Rampe', 'm²', 'm³']);
  });
  it('finds the one that is there already, and no other', () => {
    expect(sameValue(' a+ ', ['A-', 'A+'])).toBe('A+');
    expect(sameValue('A', ['A-', 'A+'])).toBeUndefined();
  });
  it('shows the first ones and how many more', () => {
    expect(valuesShort(['Grosskunde', 'Stammkunde', 'Neukunde', 'Partner'])).toBe('Grosskunde, Stammkunde +2');
    expect(valuesShort(['Handel', 'Gewerbe', 'Gastronomie', 'Bau', 'Pflege'])).toBe('Handel, Gewerbe, Gastronomie +2');
    expect(valuesShort(['Handel', 'Gewerbe', 'Gastronomie', 'Bau', 'Pflege'], 16)).toBe('Handel, Gewerbe +3');
    expect(valuesShort(['Grosskunde', 'Stammkunde', 'Neukunde'], 16)).toBe('Grosskunde +2');
    expect(valuesShort(['Ja', 'Nein'])).toBe('Ja, Nein');
    expect(valuesShort([])).toBe('');
  });
});

describe('changes collected for «Speichern»', () => {
  it('read as if they were stored: a used value is kept as retired, an unused one is gone', () => {
    const seen = withPatch(field(), { dropOptions: ['Gross', 'Mittel'], addOptions: ['Neu'] });
    expect(seen.options).toEqual(['Neu']);
    expect(seen.retiredOptions).toEqual(['Gross']);
  });
  it('add up, and what is back at the stored state is no change', () => {
    const one = mergePatch(field(), undefined, { required: true });
    const two = mergePatch(field(), one, { addOptions: ['Klein'], labelI18n: { 'de-CH': 'Gruppe' } });
    expect(two).toEqual({ required: true, addOptions: ['Klein'], labelI18n: { 'de-CH': 'Gruppe' } });
    expect(patchSize(two!)).toBe(3);
    const three = mergePatch(field(), two, { required: false, dropOptions: ['Klein'], labelI18n: { 'de-CH': 'Kundengruppe' } });
    expect(three).toBeUndefined();
  });
  it('a retired value offered again is a change by itself', () => {
    const f = field({ options: ['Mittel'], retiredOptions: ['Gross'] });
    const patch = mergePatch(f, undefined, { addOptions: ['Gross'] });
    expect(patch).toEqual({ addOptions: ['Gross'] });
    expect(withPatch(f, patch).retiredOptions).toBeUndefined();
  });
});

describe('the search', () => {
  it('needs every word, anywhere in the words of a field', () => {
    expect(matches('auswahl gross', ['Kundengruppe', 'Auswahl', 'Grosskunde'])).toBe(true);
    expect(matches('auswahl datum', ['Kundengruppe', 'Auswahl'])).toBe(false);
  });
});

describe('the tabs that fit', () => {
  const tabs = [{ id: 'contact', width: 100 }, { id: 'item', width: 90 }, { id: 'document', width: 90 }, { id: 'quote', width: 80 }, { id: 'views', width: 200 }];
  it('are all there while there is room, and before the row was measured', () => {
    expect(tabsThatFit(tabs, 'quote', 560)).toEqual(['contact', 'item', 'document', 'quote', 'views']);
    expect(tabsThatFit(tabs, 'quote', null)).toHaveLength(5);
  });
  it('lose the last ones first, never the open one, and the first one last', () => {
    expect(tabsThatFit(tabs, 'quote', 559)).toEqual(['contact', 'item', 'document', 'quote']);
    expect(tabsThatFit(tabs, 'quote', 200)).toEqual(['contact', 'quote']);
    expect(tabsThatFit(tabs, 'views', 250)).toEqual(['views']);
    expect(tabsThatFit(tabs, 'contact', 210)).toEqual(['contact', 'item']);
  });
});
