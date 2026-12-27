/** What the item page has: its boxes, fields and tabs, and how it starts (the approved page of round 4). Ids are stored; they never change. */
import type { Catalogue } from '../../../components/workspace/arrangement';
import { FIELDS } from './itemFields';

export const TAB_IDS = ['artikel', 'lager', 'planung', 'einkauf', 'preise', 'verkauf', 'kosten', 'einheiten', 'stammdaten'] as const;
export type TabId = (typeof TAB_IDS)[number];

export const PAGE: Catalogue = {
  // `planung` has its place already: the box comes with P6, and who arranged the page before keeps it.
  boxes: [
    { id: 'lager', x: 0, y: 0, w: 8, h: 10, lv: 2, levels: 2 },
    { id: 'planung', x: 8, y: 0, w: 4, h: 8 },
    { id: 'einkauf', x: 0, y: 10, w: 4, h: 9 },
    { id: 'preise', x: 4, y: 10, w: 4, h: 9 },
    { id: 'verkauf', x: 8, y: 8, w: 4, h: 7 },
    { id: 'kosten', x: 0, y: 19, w: 8, h: 5 },
  ],
  fields: FIELDS.filter((f) => f.id !== 'base.name').map((f) => f.id),
  startFields: ['base.category', 'pack.main_unit', 'pack.factor', 'pack.gtin', 'sales.list_price', 'sales.vat_code', 'purch.main_supplier', 'stock.default_bin'],
  tabs: [...TAB_IDS],
  fixedTab: 'artikel',
};
