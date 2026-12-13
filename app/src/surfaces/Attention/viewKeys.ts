/**
 * The view choices the Pendenzen gear holds (D218), in the mockup's order; Bank's gear (D224) holds them around its own
 * keys. `lines.bank_text` lives on the settings screen only. D261: the opened line's layout first (the owner: a layout
 * he keeps is one switch at the top of the page's own gear). Both gears are the shared `PageViewMenu` (`LinesGear`).
 */
export const VIEW_PREF_KEYS = ['lines.open_layout', 'lines.multi_view', 'lines.multi_start', 'lines.part_fields', 'lines.vat_mark', 'lines.account_names', 'lines.details_place'] as const;
