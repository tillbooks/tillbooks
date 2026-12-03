/**
 * D211: the pages each area's `area_figures` read CAN answer a figure for, known before it answers.
 *
 * WHY THE STUDIO KNOWS THIS AT ALL. A page with a figure is a large tile, the rest sit in the compact row.
 * The read takes a moment, and the tiles must not jump from one row to the other when it lands
 * ("Loading: reserve the figure's space, no layout shift"). So the page lays out the pages that can carry
 * a figure as large tiles with a quiet placeholder at once, and only a page whose figure then turns out
 * absent (no right to its source) or failed moves to the compact row.
 *
 * MIRRORED, NOT INVENTED: this is `AREA_FIGURE_DEFS` in `src/core/dashboards/areaFigures.ts` (the browser
 * cannot import that module, it reaches the database). `figurePages.test.ts` reads that source from disk
 * and fails when the two disagree, so a figure the engine adds or drops reddens the Studio's suite by name.
 */
export const FIGURE_PAGES: Readonly<Record<string, readonly string[]>> = {
  'overview-cluster': [],
  bank: ['bank-inbox', 'umsatz', 'payments', 'bank-accounts'],
  sales: ['deals', 'quotes', 'sales-orders', 'documents', 'open-items', 'dunning'],
  purchasing: ['requisitions', 'purchasing', 'goods-receipts', 'landed-costs', 'bills', 'three-way-match', 'capture-inbox', 'creditor-payments'],
  accounting: ['journal', 'mwst', 'periods', 'checklists', 'reports', 'procurement-analytics', 'asset-reports', 'forecast', 'review'],
  'master-data': [],
  projects: ['projects', 'time', 'personal'],
  'lager-group': ['inventory', 'inventory-valuation', 'cycle-counts', 'inventory-alerts'],
  'anlagen-group': ['assets', 'asset-reconciliation'],
};

/** Whether `area`'s read can answer a figure for the page `navId`. */
export function canHaveFigure(area: string, navId: string): boolean {
  return FIGURE_PAGES[area]?.includes(navId) ?? false;
}
