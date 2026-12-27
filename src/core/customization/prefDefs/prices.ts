/** The page «Preise» (D324, the owner's yes of 23.12.2026; PRICE-BUILD §5): how it looks for one person. No price depends on any of it. */
import type { PrefArea, PrefDef } from './types.js';

const PRICES: PrefArea = { id: 'prices', label: { en: 'Prices', 'de-CH': 'Preise' } };

export const PRICES_PREFS: readonly PrefDef[] = [
  {
    // As `items.page_arrangement`: short rows packed and checked by the Studio (`workspace/arrangement.ts`). `prices.start` (the
    // view the page opens with) comes with its second view: until then it has one value.
    key: 'prices.page_arrangement',
    schema: { type: 'json', root: 'object', maxBytes: 16384 },
    default: {},
    scope: 'person',
    area: PRICES,
    label: { en: 'Boxes and fields of the Prices page', 'de-CH': 'Boxen und Felder der Seite Preise' },
    description: {
      en: 'What you arranged on the Prices page and the views you kept.',
      'de-CH': 'Was du auf der Seite Preise angeordnet hast und die Ansichten, die du behalten hast.',
    },
  },
];
