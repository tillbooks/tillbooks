/** A read sentence becomes one question of the engine's closed list, with exactly what the sentence names. Invented data. */
import { describe, expect, it } from 'vitest';

import { ITEM_QUESTIONS, ITEM_QUESTION_INPUTS } from '../../../../../../src/core/agent/itemQuestions.js';
import type { Unit } from '../einheiten/model';
import { unitAsk } from './unitAsk';
import { readQuestion } from './unitQuestion';

const unit = (name: string, num: number): Unit => ({ unit: name, num, den: 1, gtin: null, version: 'v', first: { num, den: 1 }, changes: [] }) as Unit;
const [karton, palette] = [unit('Karton', 12), unit('Palette', 480)];
const known = { units: [karton, palette], word: (u: string) => (u === 'piece' ? 'Stück' : u), stock: 'piece', today: '2026-12-24', format: 'ch' as const };
const ask = (text: string) => unitAsk(readQuestion(text, known, ['Muster Licht AG']));

describe('a typed question about the units, as the engine is asked', () => {
  it('names what the sentence names and nothing else', () => {
    expect(ask('Wie viele Stück sind 5 Paletten?')).toEqual({ id: 'unit_convert', input: { unit: 'Palette', quantityMilli: 5000 } });
    expect(ask('Wie viele Stück enthält ein Karton im März?')).toEqual({ id: 'unit_convert', input: { unit: 'Karton', on: '2027-03-01' } });
    expect(ask('Wie viele Kartons sind eine Palette?')).toEqual({ id: 'unit_convert', input: { unit: 'Palette', toUnit: 'Karton' } });
    expect(ask('Wie viel sind 2,5 Kartons?')).toEqual({ id: 'unit_convert', input: { unit: 'Karton', quantityMilli: 2500 } });
    expect(ask('Wie gross ist die Palette?')).toEqual({ id: 'unit_convert', input: { unit: 'Palette' } });
    expect(ask('Was kostet ein Stück ab 1. Februar?')).toEqual({ id: 'unit_price', input: { on: '2027-02-01' } });
    expect(ask('Was kosten 3 Kartons?')).toEqual({ id: 'unit_price', input: { unit: 'Karton', quantityMilli: 3000 } });
    expect(ask('Was ändert sich am 1. Februar?')).toEqual({ id: 'unit_moves', input: { on: '2027-02-01' }, only: { none: 'moves_on', on: '2027-02-01' } });
    expect(ask('Was ändert sich?')).toEqual({ id: 'unit_moves', only: { none: 'moves' } });
    expect(ask('Welchen Strichcode hat die Palette?')).toEqual({ id: 'unit_codes', input: { unit: 'Palette' } });
    expect(ask('Wie viel ist an Lager, in Kartons?')).toEqual({ id: 'unit_stock', input: { unit: 'Karton' } });
    expect(ask('Wie packt Muster Licht AG?')).toEqual({ id: 'unit_packs', only: { none: 'pack', supplier: 'Muster Licht AG' } });
    expect(ask('Wer liefert?')).toEqual({ id: 'unit_packs', only: { none: 'packs' } });
    expect(ask('Welche Aufträge behalten die alte Grösse?')).toEqual({ id: 'unit_kept', input: { records: 'orders' }, only: { none: 'kept_orders' } });
    expect(ask('Welche Serien behalten den Karton?')).toEqual({ id: 'unit_kept', input: { unit: 'Karton', records: 'series' }, only: { none: 'kept_series', of: 'Karton' } });
    expect(ask('Welche Haupteinheit?')).toEqual({ id: 'unit_sizes', only: { none: null, says: ['main_unit'] } });
    expect(ask('Ab wann enthält der Karton 10 Stück?')).toEqual({ id: 'unit_sizes', only: { none: 'day', says: ['holds', 'holds_since', 'holds_from'], unit: 'Karton', size: 10 } });
    expect(ask('Seit wann enthält der Karton das?')).toBeNull();
    expect(ask('Wann ändert sich der Karton?')).toEqual({ id: 'unit_moves', only: { none: 'moves' } });
  });
  it('a day the calendar has not is said plainly, and what is not understood is the agent’s', () => {
    expect(ask('Was ändert sich am 31.02.2027?')).toEqual({ say: 'no_day' });
    expect(ask('Wie wird das Wetter?')).toBeNull();
    expect(ask('Karton ab 1. März 2027 neu 8 Stück')).toBeNull();
  });
  it('asks no price of a new day that is not said, and no count that is not said', () => {
    for (const text of ['Wie ist der neue Preis heute?', 'Was kostet der Karton jetzt neu?', 'Was kostet der Karton neu?', 'Stück in Karton?', 'Was ist Stück in Karton?']) expect([text, ask(text)]).toEqual([text, null]);
    expect(ask('Was kostet der Karton ab 1. Februar neu?')).toEqual({ id: 'unit_price', input: { unit: 'Karton', on: '2027-02-01' } });
    expect(ask('5 Paletten in Kartons?')).toEqual({ id: 'unit_convert', input: { unit: 'Palette', quantityMilli: 5000, toUnit: 'Karton' } });
    for (const text of ['Eine Palette in Kartons?', '1 Palette in Kartons?']) expect([text, ask(text)]).toEqual([text, { id: 'unit_convert', input: { unit: 'Palette', toUnit: 'Karton' } }]);
  });
  it('drops nothing of a sentence: what it cannot pass on whole is the agent’s', () => {
    // The costs are not the price of a sale.
    expect(ask('Was sind die Kosten pro Karton?')).toBeNull();
    expect(ask('Was kosten 3 Kartons?')).toEqual({ id: 'unit_price', input: { unit: 'Karton', quantityMilli: 3000 } });
    // Finer than a thousandth.
    expect(ask('Wie viele Stück sind 0.0005 Kartons?')).toBeNull();
    expect(ask('Wie viele Stück sind 2.0004 Kartons?')).toBeNull();
    expect(ask('Wie viele Stück sind 2.25 Kartons?')).toEqual({ id: 'unit_convert', input: { unit: 'Karton', quantityMilli: 2250 } });
    // One or a thousand, by who types it.
    expect(ask('Wie viele Kartons sind 1.000 Stück?')).toBeNull();
    expect(ask("Wie viele Kartons sind 1'000 Stück?")).toEqual({ id: 'unit_convert', input: { quantityMilli: 1000000, toUnit: 'Karton' } });
    // The costs in small letters, a second day, a day or the main unit where the answer has none, a unit beside a change.
    for (const text of ['Was sind die kosten pro Karton?', 'Was kostet ein Karton am 1. Februar oder am 1. März?', 'Welche Aufträge behalten Karton am 1. März?', 'Welchen Strichcode hat das Stück?', 'Welche Aufträge behalten Stück?', 'Was ändert sich beim Karton?']) expect([text, ask(text)]).toEqual([text, null]);
    expect(ask('Was ändert sich heute?')).toEqual({ id: 'unit_moves', input: { on: expect.stringMatching(/^2026-/) }, only: expect.anything() });
    // A year alone, a quantity the question has no use for, two units where one is taken.
    expect(ask('Was ändert sich 2027?')).toBeNull();
    expect(ask('Wer liefert 500 Kartons?')).toBeNull();
    expect(ask('Welche Aufträge behalten Karton und Palette?')).toBeNull();
    expect(ask('Welchen Strichcode haben Karton und Palette?')).toBeNull();
  });
  it('asks only questions of the closed list, with fields each of them takes', () => {
    for (const text of ['Wie viele Stück sind 5 Paletten?', 'Was kosten 3 Kartons?', 'Was ändert sich am 1. Februar?', 'Welchen Strichcode hat die Palette?', 'Wie viel ist an Lager, in Kartons?', 'Wie packt Muster Licht AG?', 'Welche Serien behalten den Karton?', 'Welche Haupteinheit?']) {
      const a = ask(text);
      if (a === null || 'say' in a) throw new Error(text);
      const def = ITEM_QUESTIONS[a.id as keyof typeof ITEM_QUESTIONS] as { needs?: readonly string[]; takes?: readonly string[] };
      expect(def, text).toBeDefined();
      for (const field of Object.keys(a.input ?? {})) {
        expect(ITEM_QUESTION_INPUTS as readonly string[]).toContain(field);
        expect([...(def.needs ?? []), ...(def.takes ?? [])], `${text}: ${field}`).toContain(field);
      }
    }
  });
});
