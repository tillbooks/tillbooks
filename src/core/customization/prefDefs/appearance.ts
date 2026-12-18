/**
 * D178 point 7, the APPEARANCE area: how the Studio looks to one person.
 *
 * Both were browser-only until D178 (`till-theme`, `till-density` in `localStorage`), so a second browser
 * or a cleared cache reset them and no agent could read them. Both are `person` scope: a Treuhänder who
 * switches mandates keeps their look. The defaults are the behaviour the Studio already had: the theme
 * follows the operating system until the person picks a side, and the density is Komfortabel.
 */

import type { PrefArea, PrefDef } from './types.js';

const APPEARANCE: PrefArea = { id: 'appearance', label: { en: 'Appearance', 'de-CH': 'Darstellung' } };

export const APPEARANCE_PREFS: readonly PrefDef[] = [
  {
    key: 'appearance.theme',
    schema: { type: 'enum', values: ['light', 'dark', 'system'] },
    default: 'system',
    scope: 'person',
    area: APPEARANCE,
    label: { en: 'Colour scheme', 'de-CH': 'Farbschema' },
    description: {
      en: 'Light, dark, or whatever your device is set to.',
      'de-CH': 'Hell, dunkel oder wie dein Gerät gerade eingestellt ist.',
    },
    valueLabels: {
      light: { en: 'Light', 'de-CH': 'Hell' },
      dark: { en: 'Dark', 'de-CH': 'Dunkel' },
      system: { en: 'Same as system', 'de-CH': 'Wie das System' },
    },
  },
  {
    key: 'appearance.density',
    schema: { type: 'enum', values: ['komfortabel', 'kompakt'] },
    default: 'komfortabel',
    scope: 'person',
    area: APPEARANCE,
    label: { en: 'Density', 'de-CH': 'Dichte' },
    description: {
      en: 'Compact fits more rows on a screen; comfortable gives them more room.',
      'de-CH': 'Kompakt zeigt mehr Zeilen auf einmal, Komfortabel lässt ihnen mehr Luft.',
    },
    valueLabels: {
      komfortabel: { en: 'Comfortable', 'de-CH': 'Komfortabel' },
      kompakt: { en: 'Compact', 'de-CH': 'Kompakt' },
    },
  },
  // D257 item 6 (owner, 30.11.2026): the Studio's language, a person's own like the theme. de-CH is the default;
  // English is selectable. Applied at load and on change by `LocaleStamp` (`app/src/app/locale.tsx`). The value
  // labels name each language in itself, so a person who cannot read the current one still finds their own.
  {
    key: 'appearance.language',
    schema: { type: 'enum', values: ['de-CH', 'en'] },
    default: 'de-CH',
    scope: 'person',
    area: APPEARANCE,
    label: { en: 'Language', 'de-CH': 'Sprache' },
    description: {
      en: 'The language of the Studio. Amounts and dates keep their own format.',
      'de-CH': 'Die Sprache des Studios. Beträge und Daten behalten ihr eigenes Format.',
    },
    valueLabels: {
      'de-CH': { en: 'Deutsch', 'de-CH': 'Deutsch' },
      en: { en: 'English', 'de-CH': 'English' },
    },
  },
  // D195: how a date reads everywhere in the Studio (`formatDate`) and how the shared DateField parses one.
  {
    key: 'appearance.date_format',
    schema: { type: 'enum', values: ['ch', 'iso', 'us'] },
    default: 'ch',
    scope: 'person',
    area: APPEARANCE,
    label: { en: 'Date format', 'de-CH': 'Datumsformat' },
    description: {
      en: 'How dates are shown and typed: 31.12.2026, 2026-12-31 or 12/31/2026.',
      'de-CH': 'Wie Daten angezeigt und eingegeben werden: 31.12.2026, 2026-12-31 oder 12/31/2026.',
    },
    valueLabels: {
      ch: { en: '31.12.2026', 'de-CH': '31.12.2026' },
      iso: { en: '2026-12-31', 'de-CH': '2026-12-31' },
      us: { en: '12/31/2026', 'de-CH': '12/31/2026' },
    },
  },
  // D195: whether a signed amount (the bank list) carries a plus before money in, or only a minus before money out.
  {
    key: 'appearance.amount_sign',
    schema: { type: 'enum', values: ['plus_minus', 'minus_only'] },
    default: 'plus_minus',
    scope: 'person',
    area: APPEARANCE,
    label: { en: 'Signs on amounts', 'de-CH': 'Vorzeichen bei Beträgen' },
    description: {
      en: 'Plus before money in and minus before money out, or only the minus.',
      'de-CH': 'Plus vor Geld, das reinkommt, und Minus vor Geld, das rausgeht, oder nur das Minus.',
    },
    valueLabels: {
      plus_minus: { en: '+ and −', 'de-CH': '+ und −' },
      minus_only: { en: 'Only −', 'de-CH': 'Nur −' },
    },
  },
  // D216 W7 (owner, 20.11.2026): the date field's calendar is the Studio's own popover, the same in the Mac app
  // (WKWebView) and every browser, Monday first, the pick in the person's date format; `native` keeps the browser's
  // own picker (D195), which the Mac app may not open.
  {
    key: 'appearance.calendar',
    schema: { type: 'enum', values: ['studio', 'native'] },
    default: 'studio',
    scope: 'person',
    area: APPEARANCE,
    label: { en: 'Calendar in date fields', 'de-CH': 'Kalender im Datumsfeld' },
    description: {
      en: 'The calendar of a date field: the Studio\'s own, the same everywhere, or the browser\'s.',
      'de-CH': 'Der Kalender eines Datumsfelds: der eigene des Studios, überall gleich, oder der des Browsers.',
    },
    valueLabels: {
      studio: { en: 'Studio', 'de-CH': 'Studio' },
      native: { en: 'Browser', 'de-CH': 'Browser' },
    },
  },
  // D216 X1 (owner, 20.11.2026; the orchestrator's correction the same evening): the notice after an update covers
  // nothing, ever: a compact chip in the page's header row beside its Mehr, on a phone a one-line strip under the app
  // bar that pushes the page down (`header`, the default). `bottom_center` keeps it at the bottom centre of the content
  // with room of its own at the page's end; `bottom_right` keeps the floating notice at the bottom right.
  // D276 (owner, 16.12.2026, option C «Im Menü unten»): `menu_foot` is the default. The foot of the menu carries the
  // notice in words above the status row (the question as a small card, then one line «<version> verfügbar»); the
  // collapsed menu keeps a ring around the status dot, the phone a dot on its Menü button and the line in the header.
  {
    key: 'appearance.toast_place',
    schema: { type: 'enum', values: ['menu_foot', 'header', 'bottom_center', 'bottom_right'] },
    default: 'menu_foot',
    scope: 'person',
    area: APPEARANCE,
    label: { en: 'Notices', 'de-CH': 'Hinweise' },
    description: {
      en: 'A notice such as a new or installed version sits in the foot of the menu, in the page header, at the bottom centre with room of its own, or floats at the bottom right.',
      'de-CH': 'Ein Hinweis wie eine neue oder installierte Version steht unten im Menü, im Kopf der Seite, unten in der Mitte mit eigenem Platz, oder schwebt unten rechts.',
    },
    valueLabels: {
      menu_foot: { en: 'In the menu, at the bottom', 'de-CH': 'Im Menü unten' },
      header: { en: 'In the header', 'de-CH': 'Im Kopf' },
      bottom_center: { en: 'Bottom centre', 'de-CH': 'Unten Mitte' },
      bottom_right: { en: 'Bottom right', 'de-CH': 'Unten rechts' },
    },
  },
  // D214 point 11 (owner, 20.11.2026, round 2): the finish of a card and a row, applied as root attributes like the
  // density (`data-card-depth`, `data-card-radius`, `data-row-hover`), so every surface picks them up from the tokens.
  {
    key: 'appearance.card_depth',
    schema: { type: 'enum', values: ['soft', 'flat'] },
    default: 'soft',
    scope: 'person',
    area: APPEARANCE,
    label: { en: 'Card edge', 'de-CH': 'Kartenkante' },
    description: {
      en: 'A soft shadow lifts each card off the page, or cards lie flat on it.',
      'de-CH': 'Ein weicher Schatten hebt jede Karte von der Seite ab, oder die Karten liegen flach auf.',
    },
    valueLabels: {
      soft: { en: 'Shadow', 'de-CH': 'Schatten' },
      flat: { en: 'Flat', 'de-CH': 'Flach' },
    },
  },
  // D257 item 7 (owner, 30.11.2026): brass only where something posts or issues. The one primary of a page header
  // (Neuer Kontakt, an export) creates or writes a file and never posts, so it is outlined (`outline`, the
  // default); `filled` keeps the solid accent it had before. Stamped as `data-header-primary` (`app/src/app/finish.tsx`).
  {
    key: 'appearance.header_primary',
    schema: { type: 'enum', values: ['outline', 'filled'] },
    default: 'outline',
    scope: 'person',
    area: APPEARANCE,
    label: { en: 'Main button in the page header', 'de-CH': 'Hauptknopf im Seitenkopf' },
    description: {
      en: 'Outlined keeps the accent colour for booking and issuing; filled paints the main button of every page header in it too.',
      'de-CH': 'Umrandet lässt die Akzentfarbe dem Buchen und Ausstellen; ausgefüllt malt auch den Hauptknopf jedes Seitenkopfs darin.',
    },
    valueLabels: {
      outline: { en: 'Outlined', 'de-CH': 'Umrandet' },
      filled: { en: 'Filled', 'de-CH': 'Ausgefüllt' },
    },
  },
  {
    key: 'appearance.card_radius',
    schema: { type: 'enum', values: ['large', 'medium', 'small'] },
    default: 'large',
    scope: 'person',
    area: APPEARANCE,
    label: { en: 'Card corners', 'de-CH': 'Kartenecken' },
    description: {
      en: 'How round the corners of a card are. Fields and buttons keep their own corners.',
      'de-CH': 'Wie rund die Ecken einer Karte sind. Felder und Knöpfe behalten ihre eigenen Ecken.',
    },
    valueLabels: {
      large: { en: 'Round', 'de-CH': 'Rund' },
      medium: { en: 'Medium', 'de-CH': 'Mittel' },
      small: { en: 'Square', 'de-CH': 'Eckig' },
    },
  },
  {
    key: 'appearance.row_hover',
    schema: { type: 'enum', values: ['inset', 'full'] },
    default: 'inset',
    scope: 'person',
    area: APPEARANCE,
    label: { en: 'Row under the pointer', 'de-CH': 'Zeile unter dem Zeiger' },
    description: {
      en: 'A hovered row is one tint with rounded corners just past its text, or one tint over the full width.',
      'de-CH': 'Eine Zeile unter dem Zeiger ist eine Tönung mit runden Ecken knapp über ihren Text hinaus, oder eine Tönung über die ganze Breite.',
    },
    valueLabels: {
      inset: { en: 'Inset', 'de-CH': 'Eingerückt' },
      full: { en: 'Full width', 'de-CH': 'Ganze Breite' },
    },
  },
  {
    // D216 point 8 (Z9): a date in a list reads TT.MM. (the year only where it is not this year; the full date sits
    // with the open line's facts), or always in the full format of \`appearance.date_format\`.
    key: 'appearance.list_date',
    schema: { type: 'enum', values: ['short', 'full'] },
    default: 'short',
    scope: 'person',
    area: APPEARANCE,
    label: { en: 'Dates in lists', 'de-CH': 'Datum in Listen' },
    description: {
      en: 'A date in a list as day and month, the year only when it is not this year; or always the full date.',
      'de-CH': 'Ein Datum in einer Liste als Tag und Monat, das Jahr nur, wenn es nicht dieses ist; oder immer das ganze Datum.',
    },
    valueLabels: {
      short: { en: '20.11.', 'de-CH': '20.11.' },
      full: { en: '20.11.2026', 'de-CH': '20.11.2026' },
    },
  },
];
