/**
 * D00 G1 design v4.4 section 6, the one Studio contract: every editor builds an item line's unit keys through
 * `lineUnitTriple` (a stored line: shape 1 and 2) and `typedUnitTriple` (a typed unit: shape 3 and 4), and no editor
 * writes a factor anywhere else. Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { itemUnitsOf, lineUnitTriple, typedUnitTriple, type ItemUnitsAnswer } from './lineUnitTriple';

const ON: ItemUnitsAnswer = { enabled: true, stockUnit: 'piece', units: [{ unit: 'box', num: 12, den: 1 }] };
const OFF: ItemUnitsAnswer = { ...ON, enabled: false };

describe('lineUnitTriple: a stored line goes back as read', () => {
  it('sends the stamp, else (v4.3 R1) the label with no factor, else the stock unit at 1/1', () => {
    expect(lineUnitTriple({ unit: 'box', unitNum: 12, unitDen: 1 }, 'piece', 'Kiste')).toEqual({ unit: 'box', unitNum: 12, unitDen: 1 });
    expect(lineUnitTriple(undefined, 'piece', 'box')).toEqual({ unit: 'box' });
    expect(lineUnitTriple(undefined, 'piece', '')).toEqual({ unit: 'piece', unitNum: 1, unitDen: 1 });
    expect(lineUnitTriple(undefined, undefined)).toEqual({});
  });
});

describe('typedUnitTriple: a typed unit travels with its live factor only while items.units is on', () => {
  it('a known unit with its factor, the stock unit at 1/1, an unknown name as text (A10)', () => {
    expect(typedUnitTriple(ON, ' box ')).toEqual({ unit: 'box', unitNum: 12, unitDen: 1 });
    expect(typedUnitTriple(ON, 'piece')).toEqual({ unit: 'piece', unitNum: 1, unitDen: 1 });
    expect(typedUnitTriple(ON, 'Monat')).toEqual({ unit: 'Monat' });
    expect(typedUnitTriple(ON, '')).toEqual({});
  });
  it('units off (the list still answers the units): the typed text alone, never a factor (D278, A5)', () => {
    expect(typedUnitTriple(OFF, 'box')).toEqual({ unit: 'box' });
    expect(typedUnitTriple(null, 'box')).toEqual({ unit: 'box' });
  });
  it('reads the item_unit_list answer, and nothing from a refusal', () => {
    expect(itemUnitsOf({ ok: true, enabled: true, stockUnit: 'piece', units: [{ unit: 'box', num: 12, den: 1, gtin: null }] })).toEqual(ON);
    expect(itemUnitsOf({ ok: false, error: 'not_found' })).toBeNull();
  });
});

describe('the source walk: no editor writes a factor outside lineUnitTriple.ts', () => {
  const EDITORS = [
    'src/surfaces/Recurring/Recurring.tsx',
    'src/surfaces/Quotes/QuoteEditor.tsx',
    'src/surfaces/Documents/DocumentEditor.tsx',
    'src/surfaces/SalesOrders/SalesOrders.tsx',
  ];
  // A factor key may appear as a type, or copied from what a read answered into the editor's own state (the stamp).
  const READ_COPY = /unitNum(\?)?:\s*(number\b|(l|line|re|a)\.unitNum\b)|typeof (l|line|a)\.unitNum|unitNum\?: number/;
  it('every unitNum in the four editors is a type or a copy of a read', () => {
    const found: string[] = [];
    for (const rel of EDITORS) {
      const lines = readFileSync(resolve(process.cwd(), rel), 'utf8').split('\n');
      lines.forEach((text, i) => {
        if (!/unitNum/.test(text) || /^\s*(\/\/|\*|\/\*)/.test(text)) return;
        const rest = text.replace(new RegExp(READ_COPY.source, 'g'), '');
        if (/unitNum/.test(rest)) found.push(`${rel}:${i + 1}: ${text.trim()}`);
      });
    }
    expect(found).toEqual([]);
  });
});
