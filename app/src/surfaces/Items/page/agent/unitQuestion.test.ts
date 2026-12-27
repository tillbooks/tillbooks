/** The sentences the owner's picked page answers, read into their kind; and what is no question, or none it knows. Invented data. */
import { describe, expect, it } from 'vitest';

import type { Unit } from '../einheiten/model';
import { readQuestion } from './unitQuestion';

const unit = (name: string, num: number, changes: [string, number][] = []): Unit => ({ unit: name, num, den: 1, gtin: null, version: 'v', first: { num, den: 1 }, changes: changes.map(([validFrom, n]) => ({ validFrom, num: n, den: 1 })) }) as unknown as Unit;
const [karton, halb, palette] = [unit('Karton', 12, [['2027-02-01', 10]]), unit('Halbpalette', 240), unit('Palette', 480)];
const known = { units: [karton, halb, palette], word: (u: string) => (u === 'piece' ? 'Stück' : u), stock: 'piece', today: '2026-12-24', format: 'ch' as const };
const read = (text: string) => readQuestion(text, known, ['Muster Licht AG']);
const q = (text: string) => {
  const r = read(text);
  return r?.at === 'question' ? r.question : r;
};

describe('a question about the units, typed', () => {
  it('the five the page offers', () => {
    expect(q('Wie viele Stück sind 5 Paletten?')).toEqual({ kind: 'convert', from: palette, count: 5, to: null, day: '2026-12-24', dated: false });
    // Two units named: the page reads it as one counted in the other, «1 Karton am 01.03.2027 = 10 Stück».
    expect(q('Wie viele Stück enthält ein Karton im März?')).toEqual({ kind: 'convert', from: karton, count: 1, to: null, day: '2027-03-01', dated: true });
    expect(q('Was kostet ein Stück ab 1. Februar?')).toEqual({ kind: 'price', unit: null, count: 1, day: '2027-02-01', dated: true });
    expect(q('Was ändert sich am 1. Februar?')).toEqual({ kind: 'moves', day: '2027-02-01' });
    // The fifth is an order, no question: `readOrder` takes it.
    expect(read('Karton ab 1. März 2027 neu 8 Stück')).toBeNull();
  });
  it('each kind', () => {
    expect(q('Welche Haupteinheit?')).toEqual({ kind: 'main' });
    expect(q('Welchen Strichcode hat die Palette?')).toEqual({ kind: 'codes', units: [palette] });
    expect(q('Wie viel ist an Lager, in Kartons?')).toEqual({ kind: 'stock', units: [karton] });
    expect(q('Wie packt Muster Licht AG?')).toMatchObject({ kind: 'packs', supplier: 'Muster Licht AG', units: [] });
    expect(q('Welche Aufträge behalten die alte Grösse?')).toEqual({ kind: 'kept', units: [], which: 'orders' });
    expect(q('Was kosten 3 Kartons?')).toMatchObject({ kind: 'price', unit: karton, count: 3, dated: false });
    expect(q('Was ändert sich?')).toEqual({ kind: 'moves', day: null });
    expect(q('Ab wann enthält der Karton 10 Stück?')).toEqual({ kind: 'when', unit: karton, size: 10, since: false });
    expect(q('Wie viele Kartons sind eine Palette?')).toMatchObject({ kind: 'convert', from: palette, count: 1, to: karton });
    expect(q('Wie viel sind 3 Kartons?')).toMatchObject({ kind: 'pieces', unit: karton, count: 3 });
    expect(q('Wie gross ist die Halbpalette?')).toMatchObject({ kind: 'holds', unit: halb });
  });
  it('a day the calendar has not, and what it does not know', () => {
    expect(read('Was ändert sich am 31.02.2027?')).toEqual({ at: 'no_day' });
    expect(read('Wie wird das Wetter?')).toEqual({ at: 'unknown' });
    expect(read('Wie viel ist an Lager im März?')).toEqual({ at: 'unknown' });
    expect(read('Was kostet der Karton bei Muster Licht AG?')).toEqual({ at: 'unknown' });
    expect(read('')).toBeNull();
  });
  it('other ways to say the same', () => {
    for (const text of ['Wie viel ist ein Karton in Stück?', 'Wie viele Stück sind in einem Karton?', 'Wie viele Stück hat ein Karton?', 'Wie viele Stück pro Karton?', 'How many Stück are in a Karton?', 'Wie viele Stück sind heute im Karton drin?']) expect([text, q(text)]).toEqual([text, { kind: 'convert', from: karton, count: 1, to: null, day: '2026-12-24', dated: false }]);
    for (const text of ['Wann ändert sich der Karton?', 'Wann ändert sich die Grösse vom Karton?', 'When does the Karton change?']) expect([text, q(text)]).toEqual([text, { kind: 'moves', day: null }]);
    for (const text of ['Was kostet ein Karton?', 'Wie teuer ist ein Karton?', 'Preis pro Karton?', 'What does a Karton cost?']) expect([text, q(text)]).toMatchObject([text, { kind: 'price', unit: karton, count: 1, dated: false }]);
    for (const text of ['Wie viele Kartons sind an Lager?', 'Lagerbestand in Kartons?', 'How many Kartons are in stock?']) expect([text, q(text)]).toEqual([text, { kind: 'stock', units: [karton] }]);
    for (const text of ['Wer liefert in Kartons?', 'Welche Lieferanten liefern Kartons?']) expect([text, q(text)]).toMatchObject([text, { kind: 'packs', supplier: null, units: [karton] }]);
    expect(q('Was passiert am 1. Februar?')).toEqual({ kind: 'moves', day: '2027-02-01' });
    expect(q('Was ändert sich im Februar?')).toEqual({ kind: 'moves', day: '2027-02-01' });
    expect(q('Welche Aufträge behalten die alte Palette?')).toMatchObject({ kind: 'kept', units: [{ unit: 'Palette' }], which: 'orders' });
    expect(q('Was passiert mit offenen Aufträgen?')).toEqual({ kind: 'kept', units: [], which: 'orders' });
  });
  it('«in» with an article is what is in one, a bare «in» counts in that unit', () => {
    expect(q('Stück in einem Karton?')).toMatchObject({ kind: 'convert', from: karton, count: 1, to: null });
    expect(q('Kartons in einer Palette?')).toMatchObject({ kind: 'convert', from: palette, count: 1, to: karton });
    expect(q('5 Paletten in Kartons?')).toMatchObject({ kind: 'convert', from: palette, count: 5, to: karton });
  });
  it('a short name that fits two suppliers names none', () => {
    const two = (text: string) => readQuestion(text, known, ['Muster AG', 'Muster GmbH']);
    expect(two('Wie packt Muster?')).toEqual({ at: 'unknown' });
    expect(two('Wie packt Muster GmbH?')).toMatchObject({ question: { kind: 'packs', supplier: 'Muster GmbH' } });
  });
  it('is the agent’s when the sentence as a whole is none of them, whatever words occur in it', () => {
    for (const text of [
      'Wie viele Kartons haben wir?', 'Wie gross sind Karton und Palette?', 'Wie viele Stück sind 3 Kartons und eine Palette?', 'Was kostet ein Karton bis 15. Februar?', 'Was kostet uns ein Karton?', 'What is the cost of a Karton?',
      'Wann sind Kartons an Lager?', 'Wann liefert der Lieferant?', 'Was kostet ein Karton heute und am 1. März?', 'Ab wann neue Preise?', 'Welche Kunden haben Preise?', 'Wie gross war der Karton?', 'Was kostete ein Karton?', 'Wann ist der Auftrag?',
      'Wie viele offene Aufträge haben wir?', 'Ist ein Karton 12 Stück?', 'Kosten für einen Karton?', 'Wie viele Aufträge behalten die alte Grösse?', 'Was ändert sich ausser am 1. Februar?', 'Which orders may keep the old size?', 'Was ändert sich seit 1. Februar?', 'Was passiert?',
      'Welcher Lieferant ist der günstigste?', 'Wie viele Kartons liefert Muster Licht AG?', 'Wie viele Kartons sind Kartons?', 'Was kostet ein Karton nicht?',
      'Wie viele Paletten in Kartons?', 'Was kostet der Karton neu?', 'Wie hoch ist der neue Preis?', 'What is the new price of a Karton?', 'Wer liefert morgen?', 'Was liefert Muster Licht AG am 1. März?', 'Who supplies tomorrow?', 'Wie viele Stück sind 0 Kartons?', 'Was kosten 0 Kartons?', 'Was kostet ein Karton für alle Kunden?',
    ]) expect([text, read(text)]).toEqual([text, { at: 'unknown' }]);
  });
  it('a day without its year, and a month in which something changes', () => {
    const on = (text: string, changes: [string, number][] = [], today = '2026-12-26') => {
      const r = readQuestion(text, { ...known, today, units: [unit('Karton', 12, changes), palette] });
      return r?.at === 'question' && 'day' in r.question ? r.question.day : (r?.at ?? null);
    };
    // Today is today and not a year from now, and so is the month that runs.
    expect(on('Was kostet ein Karton am 26.12.?')).toBe('2026-12-26');
    expect(on('Was kostet ein Karton im Dezember?')).toBe('2026-12-26');
    expect(on('Was kostet ein Karton am 25.12.?')).toBe('2027-12-25');
    // The first of the month would answer for all of it.
    expect(on('Was ändert sich im Februar?', [['2027-02-15', 10]])).toBe('unknown');
    expect(on('Wie gross ist der Karton im Februar?', [['2027-02-15', 10]])).toBe('unknown');
    expect(on('Was ändert sich im Februar?', [['2027-02-01', 10]])).toBe('2027-02-01');
    // From a day on, with more to come after it.
    expect(on('Was ändert sich ab 1. Februar?', [['2027-02-01', 10], ['2027-07-01', 8]])).toBe('unknown');
    expect(on('Was ändert sich ab 1. Februar?', [['2027-02-01', 10]])).toBe('2027-02-01');
  });
  it('two units that differ in capitals alone: which one is meant is not known', () => {
    expect(readQuestion('Wie gross ist der Karton?', { ...known, units: [karton, unit('karton', 6)] })).toEqual({ at: 'unknown' });
    expect(readQuestion('Wie gross ist die Palette?', { ...known, units: [karton, unit('karton', 6), palette] })).toMatchObject({ question: { kind: 'holds' } });
  });
  it('reads nothing longer than a sentence, and the worst one quickly', () => {
    expect(q(`Was kostet ein Karton${' '.repeat(400)}?`)).toBeNull();
    const began = performance.now();
    for (const bit of ["1'", '1.', '1 ', 'im ', 'am 1. ', 'karton ', '1.1', 'stück in ', 'wie viele ', '0', 'der die ']) q(`Was ${bit.repeat(Math.floor(280 / bit.length))}?`);
    expect(performance.now() - began).toBeLessThan(1000);
  });
});
