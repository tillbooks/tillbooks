/**
 * D02 7e (C-8): the card of a drafted order says in one sentence which price it states or teaches, with its unit, its item and
 * whose word it is. SYNTHETIC BY CONSTRUCTION.
 */
import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { I18nProvider, useT } from '../../i18n';
import { parseDrafted } from './model';
import { readbackRows } from './vorschlagDetails';

const PRICE = { kind: 'taught', supplier: 'Beispiel AG', item: 'Akkuschrauber', currency: 'EUR', unitPriceMicro: 490_000_000, priceUnit: 1, unit: 'Karton', factor: 12, by: 'paper', who: null, ref: 'Offerte 2211', on: '2026-12-20' };

function said(price: Record<string, unknown>): string[] {
  const t = renderHook(() => useT(), { wrapper: I18nProvider }).result.current;
  const [action] = parseDrafted({ actions: [{ actionId: 'a', actor: 'agent', actionTool: 'po_send', payload: { poId: 'po_1' }, status: 'pending', createdAt: '2026-12-21T09:00:00.000Z', taughtPrices: [price] }] });
  return readbackRows(t, 'de-CH', action!).filter((r) => /^__(taught|stated)/.test(r.key)).map((r) => `${r.label}: ${r.value}`);
}

describe('the price a drafted order states or teaches', () => {
  it('a send that teaches a paper\'s price per Karton', () => {
    expect(said(PRICE)).toEqual(['Lieferantenpreis: Danach gilt EUR 490.00 je Karton von 12 als Preis von Beispiel AG für Akkuschrauber: Papier Offerte 2211 vom 20.12.2026']);
  });
  it('an order that states a person\'s word on a price per 100', () => {
    expect(said({ ...PRICE, kind: 'claimed', unitPriceMicro: 6_330_000, priceUnit: 100, unit: 'piece', factor: 1, by: 'person', who: 'Anna Muster, im Chat', ref: null }))
      .toEqual(['Genannter Preis: EUR 6.33 je 100 Stück für Akkuschrauber (Beispiel AG): Anna Muster, im Chat, 20.12.2026']);
  });
  it('a row without a price is left out, never shown as nought', () => {
    expect(said({ ...PRICE, unitPriceMicro: null })).toEqual([]);
  });
});

describe('the lines of a drafted call-off that do not go where the agreement says (D02 7h)', () => {
  it('names the item, where it goes and what was agreed, also when nobody said where', () => {
    const t = renderHook(() => useT(), { wrapper: I18nProvider }).result.current;
    const otherPlaces = [{ position: 1, item: 'Kabelbinder', agreed: 'Lager Nord', goesTo: 'Lager Süd' }, { position: 2, item: null, agreed: 'Lager Nord', goesTo: null }];
    const [action] = parseDrafted({ actions: [{ actionId: 'a', actor: 'agent', actionTool: 'po_send', payload: { poId: 'po_1' }, status: 'pending', createdAt: '2026-12-21T09:00:00.000Z', otherPlaces }] });
    expect(readbackRows(t, 'de-CH', action!).filter((r) => r.key.startsWith('__place')).map((r) => `${r.label}: ${r.value}`))
      .toEqual(['Lieferort: Kabelbinder: Lager Süd. Vereinbart ist Lager Nord.', 'Lieferort: 2: kein Ort genannt. Vereinbart ist Lager Nord.']);
  });
});
