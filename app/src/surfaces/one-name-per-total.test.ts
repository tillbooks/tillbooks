/**
 * One name per meaning: a sum without VAT is «Netto», a sum with VAT is «Total inkl. MWST», in every list of documents
 * and on the opened document. «Total» alone said both: an offer's list showed the net, the opened offer the gross.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

const NET = { 'de-CH': 'Netto', en: 'Net' } as const;
const GROSS = { 'de-CH': 'Total inkl. MWST', en: 'Total incl. VAT' } as const;

/** Where a list or a detail names a document's sum: the page, the key its column reads, what the engine's amount is. */
const SUMS: [surface: string, file: string, key: string, sum: 'net' | 'gross'][] = [
  ['Quotes', 'Quotes.tsx', 'quotes.field.net', 'net'],
  ['Quotes', 'QuoteEditor.tsx', 'quotes.field.net', 'net'],
  ['Quotes', 'Quotes.tsx', 'quotes.field.gross', 'gross'],
  ['Documents', 'Documents.tsx', 'document.column.total', 'gross'],
  ['SalesOrders', 'SalesOrders.tsx', 'so.column.total', 'gross'],
  ['SalesOrders', 'SalesOrders.tsx', 'so.total.net', 'net'],
  ['Bills', 'Bills.tsx', 'bills.column.gross', 'gross'],
  ['Purchasing', 'Purchasing.tsx', 'po.d236.field.gross', 'gross'],
  ['Recurring', 'Recurring.tsx', 'recurring.col.amount', 'net'],
];

const words = (surface: string, locale: 'de-CH' | 'en', key: string): unknown =>
  key.split('.').reduce<unknown>((node, k) => (node as Record<string, unknown>)[k], JSON.parse(readFileSync(join(HERE, surface, `messages.${locale}.json`), 'utf8')));

describe('one name per sum', () => {
  it.each(SUMS)('%s, %s: %s is the %s sum', (surface, file, key, sum) => {
    expect(readFileSync(join(HERE, surface, file), 'utf8')).toContain(`'${key}'`);
    for (const locale of ['de-CH', 'en'] as const) expect(words(surface, locale, key)).toBe((sum === 'net' ? NET : GROSS)[locale]);
  });

  it('no list of documents heads a sum with «Total» alone', () => {
    const alone = SUMS.map(([surface, file]) => [surface, file] as const).flatMap(([surface, file]) => {
      const source = readFileSync(join(HERE, surface, file), 'utf8');
      return [...source.matchAll(/header: t\('([\w.]+)'\)/g)].map((m) => m[1] as string).filter((key) => {
        try {
          return words(surface, 'de-CH', key) === 'Total';
        } catch {
          return false;
        }
      });
    });
    expect(alone).toEqual([]);
  });
});
