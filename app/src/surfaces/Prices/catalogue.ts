/** What the page «Preise» has in its view «Preisauskunft», and how it starts (the approved page, D324). Ids are stored; they never change. */
import type { Catalogue } from '../../components/workspace/arrangement';

export const PAGE: Catalogue = {
  boxes: [
    { id: 'treppe', x: 0, y: 0, w: 12, h: 18, lv: 2, levels: 2 },
    { id: 'wann', x: 0, y: 18, w: 4, h: 7 },
    { id: 'andere', x: 4, y: 18, w: 4, h: 7 },
    { id: 'mehr', x: 8, y: 18, w: 4, h: 7 },
  ],
  // What the staircase shows besides its steps.
  fields: ['unused'],
  startFields: ['unused'],
  tabs: ['auskunft'],
  fixedTab: 'auskunft',
};
