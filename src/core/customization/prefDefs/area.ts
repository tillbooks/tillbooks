/**
 * D211 point 4 (owner, 18.11.2026), the AREA PAGES area: how one person arranges the area overview pages
 * (`/area/<navId>`, the Studio's `GroupOverview`), the way the Übersicht is arranged.
 *
 * `area.layout` is ONE preference for every area: an object keyed by the area's navId (a menu group or a
 * nested parent, `sales`, `lager-group`), each value the ordered list of that area's tiles as
 * `{ id, on, size?, c? }`: `id` a page's navId, `on` false for a page the person hid from the area page (it
 * stays in the menu and in the search), `size` `large` or `small` when the person chose one (absent: a page
 * with a key figure is large, the rest small), `c` the width its corner was pulled to, in columns of twelve
 * (3, 6, 9 or 12; absent: a column of the page). An area the object never names is the default arrangement,
 * the person's own menu order, so a reset of one area deletes its key and leaves the others alone.
 *
 * `person` scope, like `overview.tiles`: a Treuhänder who switches mandates keeps the arrangement. The
 * Studio normalises the value against the current menu on every read (an unknown page is dropped, a page
 * the list never names is appended, shown), because the engine does not know the Studio's catalog; the
 * engine bounds it by root and size. The figures themselves are `area_figures`'s and are not affected: the
 * list only orders, hides and sizes.
 */

import type { PrefArea, PrefDef } from './types.js';

const AREA: PrefArea = { id: 'area', label: { en: 'Area pages', 'de-CH': 'Bereichsseiten' } };

export const AREA_PREFS: readonly PrefDef[] = [
  {
    key: 'area.layout',
    // Every area of the full menu stored at once, each page with every field set, is about 5 KB.
    schema: { type: 'json', root: 'object', maxBytes: 8192 },
    default: {},
    scope: 'person',
    area: AREA,
    label: { en: 'Tiles on the area pages', 'de-CH': 'Kacheln der Bereichsseiten' },
    description: {
      en: 'Your order of the tiles on each area page, which ones you hid, which show large and how wide they are.',
      'de-CH': 'Deine Reihenfolge der Kacheln auf jeder Bereichsseite, welche du ausgeblendet hast, welche gross erscheinen und wie breit sie sind.',
    },
  },
];
