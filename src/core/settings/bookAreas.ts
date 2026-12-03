/**
 * D257 item 1 (owner, 30.11.2026): THE BOOK'S AREAS AND THE BETRIEBSARTEN. Which optional areas a book shows in
 * its menu is a WORKSPACE setting per area (`areas.<id>`, a boolean), so every person in the book sees the same
 * menu; "Anlegen" asks for the Betriebsart and applies its G23 standard package, which sets all fourteen.
 *
 * A LEAF MODULE ON PURPOSE (the `./areas.ts` precedent): the registry builds its fourteen rows from it, the
 * standard packages their area sets, the Studio its rail filter and its Betriebsart tiles. It imports nothing.
 *
 * THE CORE. Every row of the menu not named by an area here is core and shows in every book: Übersicht,
 * Pendenzen, the bank rows, Belege, Offene Posten, the Buchhaltung rows, Kontakte, Artikel, Dateien. Which menu
 * rows an area carries is the Studio's (`AREA_ROWS`, `app/src/app/nav.ts`), held complete by its test.
 *
 * A switched-off area stays routed, findable by search and pinnable as a favourite (the D210 rule): the setting
 * decides what the MENU shows, never what the book can do.
 */

/** The fourteen optional areas, in the order the settings screen shows them (§H-ENUM, single point). */
export const BOOK_AREAS = [
  'kasse',
  'offerten',
  'pipeline',
  'auftraege',
  'mahnwesen',
  'serien',
  'kreditoren',
  'bestellungen',
  'lager',
  'anlagen',
  'projekte',
  'personal',
  'fx',
  'korrespondenz',
] as const;
export type BookArea = (typeof BOOK_AREAS)[number];

export interface BookAreaText {
  readonly en: string;
  readonly 'de-CH': string;
}

export interface BookAreaDef {
  readonly id: BookArea;
  readonly label: BookAreaText;
  /** What the area holds, for the hint and the search words. */
  readonly holds: BookAreaText;
  /**
   * The registry default, which is also the migration: a book that never set the area shows it as the compact
   * menu of D210 did (Kasse, Offerten, Mahnwesen, Serien, Kreditoren, Korrespondenz on; the rest off).
   */
  readonly defaultOn: boolean;
}

export const BOOK_AREA_DEFS: readonly BookAreaDef[] = [
  { id: 'kasse', label: { 'de-CH': 'Kasse', en: 'Cash register' }, holds: { 'de-CH': 'Bargeld, Kassenbuch, Tagesabschluss', en: 'Cash, cash book, end of day' }, defaultOn: true },
  { id: 'offerten', label: { 'de-CH': 'Offerten', en: 'Quotes' }, holds: { 'de-CH': 'Offerten an Kunden', en: 'Quotes to customers' }, defaultOn: true },
  { id: 'pipeline', label: { 'de-CH': 'Pipeline', en: 'Pipeline' }, holds: { 'de-CH': 'Verkaufschancen und Prognose', en: 'Deals and the forecast' }, defaultOn: false },
  { id: 'auftraege', label: { 'de-CH': 'Aufträge', en: 'Sales orders' }, holds: { 'de-CH': 'Auftrag und Lieferschein', en: 'Order and delivery note' }, defaultOn: false },
  { id: 'mahnwesen', label: { 'de-CH': 'Mahnwesen', en: 'Dunning' }, holds: { 'de-CH': 'Zahlungserinnerungen und Mahnungen', en: 'Reminders and dunning letters' }, defaultOn: true },
  { id: 'serien', label: { 'de-CH': 'Serien', en: 'Recurring' }, holds: { 'de-CH': 'Abos, Mitgliederbeiträge, Serienrechnungen', en: 'Subscriptions, membership fees, recurring invoices' }, defaultOn: true },
  { id: 'kreditoren', label: { 'de-CH': 'Kreditoren', en: 'Supplier bills' }, holds: { 'de-CH': 'Kreditoren, Belegeingang, Kreditorenzahlungen', en: 'Supplier bills, receipt inbox, bill payments' }, defaultOn: true },
  { id: 'bestellungen', label: { 'de-CH': 'Bestellungen', en: 'Purchase orders' }, holds: { 'de-CH': 'Anforderung, Bestellung, Wareneingang, Abgleich', en: 'Requisition, order, goods receipt, match' }, defaultOn: false },
  { id: 'lager', label: { 'de-CH': 'Lager', en: 'Stock' }, holds: { 'de-CH': 'Bestand, Lagerorte, Inventur', en: 'Stock, warehouses, counts' }, defaultOn: false },
  { id: 'anlagen', label: { 'de-CH': 'Anlagen', en: 'Fixed assets' }, holds: { 'de-CH': 'Anlagenverzeichnis und Abschreibungen', en: 'Asset register and depreciation' }, defaultOn: false },
  { id: 'projekte', label: { 'de-CH': 'Projekte und Zeit', en: 'Projects and time' }, holds: { 'de-CH': 'Projekte und Zeiterfassung', en: 'Projects and time tracking' }, defaultOn: false },
  { id: 'personal', label: { 'de-CH': 'Personal', en: 'Staff' }, holds: { 'de-CH': 'Personal, Spesen, Lohn', en: 'Staff, expenses, payroll' }, defaultOn: false },
  { id: 'fx', label: { 'de-CH': 'Fremdwährungen', en: 'Foreign currencies' }, holds: { 'de-CH': 'Kurse und Kursdifferenzen', en: 'Rates and exchange differences' }, defaultOn: false },
  { id: 'korrespondenz', label: { 'de-CH': 'Korrespondenz', en: 'Correspondence' }, holds: { 'de-CH': 'Briefe und Mails an Kontakte', en: 'Letters and mails to contacts' }, defaultOn: true },
];

/** The settings key of an area. */
export function bookAreaKey(area: BookArea): string {
  return `areas.${area}`;
}

/** The area a settings key names, or null. */
export function bookAreaOfKey(key: string): BookArea | null {
  if (!key.startsWith('areas.')) return null;
  const id = key.slice('areas.'.length);
  return (BOOK_AREAS as readonly string[]).includes(id) ? (id as BookArea) : null;
}

/** The areas on when nothing is stored: the registry defaults. */
export const DEFAULT_BOOK_AREAS: readonly BookArea[] = BOOK_AREA_DEFS.filter((a) => a.defaultOn).map((a) => a.id);

// --- the Betriebsarten (D257 item 1) ------------------------------------------------------------------

export const BETRIEBSARTEN = ['dienstleistung', 'handel', 'gastronomie', 'handwerk_bau', 'verein', 'alle'] as const;
export type Betriebsart = (typeof BETRIEBSARTEN)[number];

export interface BetriebsartDef {
  readonly id: Betriebsart;
  /** The G23 standard package that carries it (`config_standards`). */
  readonly packageId: string;
  readonly label: BookAreaText;
  /** Examples, shown on hover of the tile (DESIGN.md rule 7: no caption on the page). */
  readonly examples: BookAreaText;
  /** The areas it switches on; every other area it switches off. Exactly D257 item 1. */
  readonly areas: readonly BookArea[];
}

export const BETRIEBSART_DEFS: readonly BetriebsartDef[] = [
  {
    id: 'dienstleistung',
    packageId: 'betriebsart_dienstleistung',
    label: { 'de-CH': 'Dienstleistung', en: 'Services' },
    examples: { 'de-CH': 'Beratung, Agentur, Freelancer', en: 'Consulting, agency, freelancer' },
    areas: ['offerten', 'mahnwesen', 'serien', 'kreditoren', 'projekte', 'korrespondenz'],
  },
  {
    id: 'handel',
    packageId: 'betriebsart_handel',
    label: { 'de-CH': 'Handel', en: 'Trade' },
    examples: { 'de-CH': 'Laden, Onlineshop', en: 'Shop, online store' },
    areas: ['kasse', 'offerten', 'auftraege', 'mahnwesen', 'kreditoren', 'bestellungen', 'lager', 'fx'],
  },
  {
    id: 'gastronomie',
    packageId: 'betriebsart_gastronomie',
    label: { 'de-CH': 'Gastronomie', en: 'Hospitality' },
    examples: { 'de-CH': 'Restaurant, Café', en: 'Restaurant, café' },
    areas: ['kasse', 'kreditoren', 'bestellungen', 'lager', 'anlagen', 'personal'],
  },
  {
    id: 'handwerk_bau',
    packageId: 'betriebsart_handwerk_bau',
    label: { 'de-CH': 'Handwerk und Bau', en: 'Crafts and construction' },
    examples: { 'de-CH': 'Werkstatt, Baustelle', en: 'Workshop, building site' },
    areas: ['offerten', 'auftraege', 'mahnwesen', 'kreditoren', 'bestellungen', 'lager', 'anlagen', 'projekte', 'personal'],
  },
  {
    id: 'verein',
    packageId: 'betriebsart_verein',
    label: { 'de-CH': 'Verein', en: 'Association' },
    examples: { 'de-CH': 'Verein, Stiftung', en: 'Club, foundation' },
    areas: ['kasse', 'mahnwesen', 'serien', 'kreditoren', 'korrespondenz'],
  },
  {
    id: 'alle',
    packageId: 'betriebsart_alle',
    label: { 'de-CH': 'Alle Bereiche', en: 'All areas' },
    examples: { 'de-CH': 'Jeder Bereich, Pipeline inbegriffen', en: 'Every area, the pipeline included' },
    areas: [...BOOK_AREAS],
  },
];

/** The settings layer of a Betriebsart's package: every area named, on or off. */
export function betriebsartSettings(def: BetriebsartDef): Record<string, boolean> {
  return Object.fromEntries(BOOK_AREAS.map((a) => [bookAreaKey(a), def.areas.includes(a)]));
}
