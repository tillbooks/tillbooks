/**
 * The rail icon for each surface, and the rail's own glyphs. One small line glyph per NavIconName,
 * drawn in `currentColor` so the active-pill accent flows through with no extra styling. Decorative:
 * the adjacent label carries the meaning, so every glyph is `aria-hidden` and `focusable="false"`. No
 * hex, ever.
 *
 * ONE `<svg>` FOR THE WHOLE RAIL (D154's one-glyph-module rule, D178). Each name maps to the SHAPES
 * inside one shared frame, so the rail's own glyphs (the favourite star, the drag grip, the chevron,
 * the move and rename arrows, the Menü glyph) live here beside the surface icons instead of in an
 * inline `<svg>` per component. `test/style/icon-vocabulary-guard.test.mjs` counts the frames.
 */
import type { ReactNode, SVGProps } from 'react';

import type { NavIconName } from './nav';

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

const SHAPES: Readonly<Record<NavIconName, ReactNode>> = {
  /** Übersicht (F00): a four-tile dashboard grid. */
  overview: (
    <>
      <rect x="4" y="4" width="7" height="7" rx="1.5" />
      <rect x="13" y="4" width="7" height="7" rx="1.5" />
      <rect x="4" y="13" width="7" height="7" rx="1.5" />
      <rect x="13" y="13" width="7" height="7" rx="1.5" />
    </>
  ),
  /** Agent (A35): a speech bubble with a spark, the "talk to your books" surface. */
  agent: (
    <>
      <path d="M4 5h16v10H9l-4 4v-4H4z" />
      <path d="M12 8l1 2 2 1-2 1-1 2-1-2-2-1 2-1z" />
    </>
  ),
  /** Suche (G07): a magnifier. */
  search: (
    <>
      <circle cx="11" cy="11" r="6" />
      <path d="M15.5 15.5 20 20" />
    </>
  ),
  /** Setup: a sliders / controls glyph. */
  setup: (
    <>
      <path d="M4 6h10M18 6h2M4 12h2M10 12h10M4 18h8M16 18h4" />
      <circle cx="16" cy="6" r="2" />
      <circle cx="8" cy="12" r="2" />
      <circle cx="14" cy="18" r="2" />
    </>
  ),
  /** Migration: an arrow crossing a threshold, a book moving across into TILL. */
  migration: (
    <>
      <path d="M4 4v16" />
      <path d="M9 12h11" />
      <path d="M16 8l4 4-4 4" />
    </>
  ),
  /** Betrieb: a pulse, how the installation is doing (backup, sync, diagnostics). */
  operations: <path d="M3 12h4l3-7 4.5 14 2.5-7h4" />,
  /** Umgebungen: layers, one set of books above the other. */
  environments: (
    <>
      <path d="M12 3.5l8.5 4.25L12 12 3.5 7.75z" />
      <path d="M3.5 12l8.5 4.25L20.5 12" />
      <path d="M3.5 16.25l8.5 4.25 8.5-4.25" />
    </>
  ),
  /** Konfiguration: a nut, how this book is put together (never the gear, which is the settings' own). */
  configuration: (
    <>
      <path d="M12 3l7.8 4.5v9L12 21l-7.8-4.5v-9z" />
      <circle cx="12" cy="12" r="3.25" />
    </>
  ),
  /**
   * A24 Zugriff: two people, not a padlock.
   *
   * The padlock belongs to the permission-denied STATE, where it says "this is closed to you". The
   * rail item is the opposite thing: a screen about who is here. Reusing the lock would make the one
   * glyph mean both "denied" and "access management", and the shared `LockGlyph` already owns the first.
   */
  members: (
    <>
      <circle cx="9" cy="8" r="3.25" />
      <path d="M3.5 19.5a5.5 5.5 0 0 1 11 0" />
      <path d="M16 5.6a3.25 3.25 0 0 1 0 4.8" />
      <path d="M17.5 14.6a5.5 5.5 0 0 1 3 4.9" />
    </>
  ),
  /** Customization: a base row with two fields grown onto it, which is what a custom field is. */
  customization: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M3 9h18" />
      <path d="M8 13h8M8 16.5h5" />
    </>
  ),
  /**
   * G01 Automatisierungen: one thing leading to another, not a gearwheel and not a robot.
   *
   * A gear is "settings" everywhere in software and would collide with Setup; a robot would say the
   * rules are the agent's, which is exactly the misreading this capability must not invite (a rule
   * runs as the person who wrote it). Two nodes and an arrow is what a trigger and an action are.
   */
  automations: (
    <>
      <circle cx="6" cy="6.5" r="2.5" />
      <circle cx="18" cy="17.5" r="2.5" />
      <path d="M6 9v6a3 3 0 0 0 3 3h6.2" />
      <path d="M13.2 15.2 15.5 18l-2.3 2.4" />
    </>
  ),
  /**
   * Konten: the chart of accounts as a numbered list (a number mark beside the rows). The boxed lines it
   * was read the same as the Berichte sheet beside it at 18px (judge, 22.11.2026).
   */
  accounts: (
    <>
      <path d="M12.5 7h8M12.5 12h8M12.5 17h8" />
      <path d="M3.5 10h6M3 14h6M6.2 7.5 5 16.5M8.7 7.5l-1.2 9" />
    </>
  ),
  /**
   * Journal: an open book of entries. Also the Buchhaltung group's glyph: the owner wants the group and
   * its Journal to wear the same book (menu icons, pick B, 22.11.2026: "Journal: same book"), the one
   * page allowed its group's glyph. The two-panel book it replaced read as a layout icon at 18px.
   */
  journal: (
    <>
      <path d="M12 6.5C10.3 5 7.7 4.5 3.5 4.5v13.5c4.2 0 6.8.5 8.5 2 1.7-1.5 4.3-2 8.5-2V4.5c-4.2 0-6.8.5-8.5 2z" />
      <path d="M12 6.5V20" />
    </>
  ),
  /** Periods: a calendar of accounting periods. */
  periods: (
    <>
      <rect x="4" y="5" width="16" height="15" rx="2" />
      <path d="M4 9h16M9 3v4M15 3v4" />
    </>
  ),
  /** VAT: a percent glyph for the tax surface. */
  vat: (
    <>
      <path d="M6 18L18 6" />
      <circle cx="7.5" cy="7.5" r="2" />
      <circle cx="16.5" cy="16.5" r="2" />
    </>
  ),
  /** Fremdwährung (A22): two currencies swapping, drawn as a pair of curved exchange arrows. */
  fx: <path d="M4 8h13l-3-3M20 16H7l3 3" />,
  /** Contacts: a person card. */
  contacts: (
    <>
      <circle cx="12" cy="9" r="3" />
      <path d="M6 19a6 6 0 0 1 12 0" />
    </>
  ),
  /** Items: a tagged product. */
  items: (
    <>
      <path d="M4 13l7-7a2 2 0 0 1 1.4-.6H18a2 2 0 0 1 2 2v5.6a2 2 0 0 1-.6 1.4l-7 7a2 2 0 0 1-2.8 0l-5.6-5.6a2 2 0 0 1 0-2.8z" />
      <path d="M15.5 8.5h.01" />
    </>
  ),
  /** Prices: a coin with its value struck on it (the approved page «Preise», D324). */
  prices: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M14.6 9.2c-.5-.8-1.4-1.2-2.6-1.2-1.5 0-2.6.7-2.6 1.9 0 2.7 5.3 1.3 5.3 4.1 0 1.2-1.1 2-2.7 2-1.3 0-2.3-.5-2.8-1.3M12 6.5v11" />
    </>
  ),
  /**
   * Files: a folder, because the surface leads with the filing tree.
   *
   * Deliberately NOT a sheet of paper with a folded corner: that is the documents glyph two rows down
   * in this same rail, and two nearly identical page glyphs in one navigation is a texture rather than
   * a pair of destinations. The tree is what distinguishes this screen from Belege, so the tree is what
   * the glyph shows.
   */
  files: (
    <>
      <path d="M3 7a2 2 0 0 1 2-2h3.6a2 2 0 0 1 1.4.6L11.4 7H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
      <path d="M3 11h18" />
    </>
  ),
  /** Documents: a stacked sheet with lines (a Beleg). */
  documents: (
    <>
      <path d="M7 3h7l5 5v13a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z" />
      <path d="M14 3v5h5M9 13h6M9 17h6" />
    </>
  ),
  /** Payments: banknotes, the money that moved. */
  payments: (
    <>
      <rect x="2" y="6" width="20" height="12" rx="2" />
      <circle cx="12" cy="12" r="2.5" />
      <path d="M6 12h.01M18 12h.01" />
    </>
  ),
  /** Open items: an outstanding invoice with a clock on it. The Verkauf group's second glyph. */
  openItems: (
    <>
      <path d="M13 3H7a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h6" />
      <path d="M6 8h7M6 12h5" />
      <circle cx="17" cy="16" r="4.5" />
      <path d="M17 14v2l1.5 1" />
    </>
  ),
  /**
   * Dunning: a bell, the reminder. Deliberately not an envelope (Belege and the send verb already own
   * mail-shaped metaphors) and not an exclamation badge (a standing rail glyph must not shout).
   */
  dunning: (
    <>
      <path d="M6 16v-5a6 6 0 0 1 12 0v5" />
      <path d="M4 16h16" />
      <path d="M10 19a2 2 0 0 0 4 0" />
    </>
  ),
  /** The bank: a bank front. The Bank group's glyph, and the bank tile's on the Übersicht. */
  bank: (
    <>
      <path d="M3 9.5 12 4l9 5.5" />
      <path d="M5 10v8M10 10v8M14 10v8M19 10v8" />
      <path d="M3 20.5h18" />
    </>
  ),
  /** Bankkonten: a stack of coins, where the money sits. The bank front belongs to the Bank group. */
  bankAccounts: (
    <>
      <ellipse cx="12" cy="7" rx="7" ry="2.5" />
      <path d="M5 7v3.5c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5V7" />
      <path d="M5 10.5V14c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5v-3.5" />
      <path d="M5 14v3.5c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5V14" />
    </>
  ),
  /**
   * Reconciliation: two opposing arrows meeting, the bank line and the book line converging.
   * Deliberately not a checkmark (the settled glyph owns that) and not a magnifier (search owns it).
   */
  reconciliation: (
    <>
      <path d="M4 9h13" />
      <path d="M14 6l3 3-3 3" />
      <path d="M20 15H7" />
      <path d="M10 12l-3 3 3 3" />
    </>
  ),
  /**
   * Auswertungen: a sheet with a totalled column and a rule above the total.
   *
   * Deliberately NOT a bar chart or a pie: A08 returns statements rather than series, and a chart glyph
   * would promise the dashboards F00 owns and this surface does not have.
   */
  reports: (
    <>
      <path d="M5.5 3.5h13a1 1 0 0 1 1 1v15a1 1 0 0 1-1 1h-13a1 1 0 0 1-1-1v-15a1 1 0 0 1 1-1Z" />
      <path d="M8 7.5h8M8 11h5M8 14.5h5" />
      <path d="M13.5 17.5h3" />
    </>
  ),
  /**
   * Kreditoren (A17): an inbound document. The arrow points INTO the sheet, which is the one thing that
   * distinguishes a bill received from an invoice issued, and the Documents glyph next to it in the rail
   * has no arrow at all.
   */
  bills: (
    <>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5" />
      <path d="M12 11v6" />
      <path d="M9.5 14.5 12 17l2.5-2.5" />
    </>
  ),
  /**
   * Recurring invoices (Serien): the repeat loop, because the surface is the standing instruction that
   * re-produces a document, not the documents themselves (those live on Belege). A sheet with a small
   * repeat badge read the same as Offene Posten's sheet with a clock at 18px (judge, 22.11.2026).
   * Square-cornered, so it never reads as the vocabulary's round Aktualisieren.
   */
  recurring: (
    <>
      <path d="M17 3l3 3-3 3" />
      <path d="M4 11.5V10a4 4 0 0 1 4-4h12" />
      <path d="M7 21l-3-3 3-3" />
      <path d="M20 12.5V14a4 4 0 0 1-4 4H4" />
    </>
  ),
  /** Containers with a deposit: the crate the empties come back in. */
  containers: (
    <>
      <path d="M3.5 8h17l-1.2 11.500H4.700z" />
      <path d="M4 12h16M4.400 15.700h15.200M9 8v11.500M15 8v11.500" />
    </>
  ),
  /** Projects: a briefcase, the B00 master (judge round 1 L5: the flag it was is D154's "Markieren"). */
  projects: (
    <>
      <rect x="3" y="7" width="18" height="13" rx="2" />
      <path d="M9 7V5.5A1.5 1.5 0 0 1 10.5 4h3A1.5 1.5 0 0 1 15 5.5V7" />
      <path d="M3 12.5h18" />
    </>
  ),
  /** Time: a clock face, the B01 timesheet. */
  time: (
    <>
      <circle cx="12" cy="12" r="8" />
      <path d="M12 8v4l3 2" />
    </>
  ),
  /** E03 Aufgaben: a checklist, two items ticked. */
  tasks: (
    <>
      <path d="M3.5 5.5 5 7l3-3" />
      <path d="M11 6h9.5" />
      <path d="M3.5 12.5 5 14l3-3" />
      <path d="M11 13h9.5" />
      <rect x="3.5" y="17.5" width="4" height="4" rx="1" />
      <path d="M11 20h9.5" />
    </>
  ),
  /** C01 Pipeline: a funnel, the canonical deals glyph. */
  deals: <path d="M3.5 4.5h17l-6.5 8v6l-4 2v-8z" />,
  /** Inventory: stacked crates on a shelf, the D01 Lager. */
  inventory: (
    <>
      <path d="M3 7l9-4 9 4-9 4-9-4z" />
      <path d="M3 7v10l9 4 9-4V7" />
      <path d="M12 11v10" />
    </>
  ),
  /** D260: one person, the mark of a setting that is only yours (never Personal's two people, which mean staff). */
  self: (
    <>
      <circle cx="12" cy="8" r="3.6" />
      <path d="M5 20a7 7 0 0 1 14 0" />
    </>
  ),
  /** E02 Personal: two people, the canonical HR/team glyph. */
  personal: (
    <>
      <circle cx="9" cy="8" r="3.2" />
      <path d="M3.5 20a5.5 5.5 0 0 1 11 0" />
      <circle cx="17" cy="9" r="2.6" />
      <path d="M15 20a4.5 4.5 0 0 1 6.5-4" />
    </>
  ),
  /** Korrespondenz: an envelope, the local mail index. Same stroke grammar as every sibling glyph. */
  correspondence: (
    <>
      <rect x="3" y="5.5" width="18" height="13" rx="2" />
      <path d="m3.5 7 8.5 6 8.5-6" />
    </>
  ),

  // --- Menu icons (owner pick B, 22.11.2026): every compact-menu page its own glyph, every group its own.
  /** Pendenzen: an inbox tray, everything that waits for you. The bell stays with Mahnwesen. */
  attention: (
    <>
      <path d="M3 13.5h5l1.5 2.5h5l1.5-2.5h5" />
      <path d="M5.6 5h12.8l2.6 8.5V18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4.5z" />
    </>
  ),
  /** Umsatz: rising columns on a base line. Not Verlauf's single rising line. */
  turnover: (
    <>
      <path d="M3.5 20.5h17" />
      <path d="M7 20.5v-5M12 20.5v-9M17 20.5V7" />
    </>
  ),
  /** Kasse (D243): a cash drawer under a till. */
  cashRegister: (
    <>
      <path d="M4 13.5h16v6H4z" />
      <path d="M7 13.5V8h10v5.5" />
      <path d="M9.5 10.5h5M10 16.5h4" />
    </>
  ),
  /** Insights (D303): a pie with one slice drawn out, the board of charts. Not Umsatz's columns. */
  insights: (
    <>
      <path d="M11 4.5a8 8 0 1 0 8.5 8.5H11z" />
      <path d="M14 2v8h8a8 8 0 0 0-8-8z" />
    </>
  ),
  /** Kreditorenzahlungen: a coin going out. The banknote stays with Zahlungen. */
  creditorPayments: (
    <>
      <circle cx="9" cy="12" r="6" />
      <path d="M9 9v6" />
      <path d="M17.5 12h4M19.5 9.5 22 12l-2.5 2.5" />
    </>
  ),
  /** Offerten: a clipboard, the proposal not yet signed. Not a pencil (Bearbeiten owns it). */
  quotes: (
    <>
      <rect x="5" y="4.5" width="14" height="16.5" rx="2" />
      <rect x="9" y="2.5" width="6" height="4" rx="1" />
      <path d="M8.5 11.5h7M8.5 15h5" />
    </>
  ),
  /** Belegeingang: a receipt inside a scan frame. The folder stays with Dateien. */
  captureInbox: (
    <>
      <path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16" />
      <rect x="8.5" y="7.5" width="7" height="9" rx="1" />
    </>
  ),
  /** Export: an arrow up out of a tray. The sheet stays with Berichte. */
  export: (
    <>
      <path d="M12 14.5V3.5M8 7.5l4-4 4 4" />
      <path d="M5 11.5v7.5a1.5 1.5 0 0 0 1.5 1.5h11a1.5 1.5 0 0 0 1.5-1.5v-7.5" />
    </>
  ),
  /** The Verkauf group: a shop front with an awning and a door. */
  sales: (
    <>
      <path d="M4 9.5 5.5 4h13L20 9.5" />
      <path d="M4 9.5h16" />
      <path d="M5.5 9.5V20h13V9.5" />
      <path d="M10 20v-5h4v5" />
    </>
  ),
  /** The Einkauf group: a delivery truck, what you buy arriving. */
  purchasing: (
    <>
      <rect x="2.5" y="6" width="11.5" height="10" rx="1" />
      <path d="M14 9.5h3.5l3.5 3.5v3h-7" />
      <circle cx="7" cy="18" r="1.8" />
      <circle cx="17" cy="18" r="1.8" />
    </>
  ),
  /** The Stammdaten group: an archive box, the registers you keep. */
  masterData: (
    <>
      <rect x="3" y="4" width="18" height="5" rx="1" />
      <path d="M5 9v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9" />
      <path d="M10 13h4" />
    </>
  ),

  // --- The rail's own glyphs (D178) --------------------------------------------------------------
  /** The favourite star, outlined: "pin this page". */
  star: <path d="M12 3.5l2.6 5.3 5.9.9-4.2 4.1 1 5.8-5.3-2.8-5.3 2.8 1-5.8L3.2 9.7l5.9-.9z" />,
  /** The favourite star, filled: "this page is pinned". */
  starFilled: <path d="M12 3.5l2.6 5.3 5.9.9-4.2 4.1 1 5.8-5.3-2.8-5.3 2.8 1-5.8L3.2 9.7l5.9-.9z" fill="currentColor" />,
  /** Menü: three rows of a list, the section header's glyph under the `icon_14` header style. */
  menu: <path d="M5 7h14M5 12h14M5 17h14" />,
  /** The drag grip: two columns of dots, pointer-only and hidden from assistive tech. */
  grip: <path d="M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01" />,
  /** The disclosure chevron: points right, rotates down when its node is open (CSS). */
  chevron: <path d="M9 6l6 6-6 6" />,
  /** Move up (the WCAG 2.5.7 keyboard and single-pointer reorder). */
  arrowUp: <path d="M12 19V5M6 11l6-6 6 6" />,
  /** Move down. */
  arrowDown: <path d="M12 5v14M6 13l6 6 6-6" />,
  /** Rename a favourite (its alias). */
  rename: (
    <>
      <path d="M4 20h4L18.5 9.5a2.1 2.1 0 0 0-3-3L5 17v3z" />
      <path d="M13.5 7.5l3 3" />
    </>
  ),
  // D257 item 1: the Bereiche settings area, and the six Betriebsart tiles of "Anlegen" (the picker's glyphs).
  /** Bereiche: three tiles and a plus, the areas a book switches on. */
  areas: (
    <>
      <rect x="4" y="4" width="7" height="7" rx="1" />
      <rect x="13" y="4" width="7" height="7" rx="1" />
      <rect x="4" y="13" width="7" height="7" rx="1" />
      <path d="M16.5 13v7M13 16.5h7" />
    </>
  ),
  /** Dienstleistung: a person. */
  bizService: (
    <>
      <circle cx="12" cy="8" r="4" />
      <path d="M4 20c0-4 4-6 8-6s8 2 8 6" />
    </>
  ),
  /** Handel: a shop front with its awning. */
  bizShop: (
    <>
      <path d="M4 9l1-5h14l1 5M4 9h16v11H4z" />
      <path d="M4 9c0 2 4 2 4 0 0 2 4 2 4 0 0 2 4 2 4 0 0 2 4 2 4 0" />
    </>
  ),
  /** Gastronomie: fork and knife. */
  bizFood: <path d="M7 3v8M5 3v5a2 2 0 0 0 4 0V3M7 11v10M17 3c-2 2-2 7 0 9v9" />,
  /** Handwerk und Bau: a house with its door. */
  bizBuild: (
    <>
      <path d="M3 21h18M5 21V10l7-6 7 6v11" />
      <path d="M9 21v-6h6v6" />
    </>
  ),
  /** Verein: two people. */
  bizClub: (
    <>
      <circle cx="8" cy="9" r="3" />
      <circle cx="16" cy="9" r="3" />
      <path d="M2 20c1-4 4-5 6-5s5 1 6 5M10 20c1-4 4-5 6-5s5 1 6 5" />
    </>
  ),
  /** Alle Bereiche: a full grid of nine tiles. */
  bizAll: (
    <>
      <rect x="4" y="4" width="4" height="4" rx="0.5" />
      <rect x="10" y="4" width="4" height="4" rx="0.5" />
      <rect x="16" y="4" width="4" height="4" rx="0.5" />
      <rect x="4" y="10" width="4" height="4" rx="0.5" />
      <rect x="10" y="10" width="4" height="4" rx="0.5" />
      <rect x="16" y="10" width="4" height="4" rx="0.5" />
      <rect x="4" y="16" width="4" height="4" rx="0.5" />
      <rect x="10" y="16" width="4" height="4" rx="0.5" />
      <rect x="16" y="16" width="4" height="4" rx="0.5" />
    </>
  ),
};

/** Render the glyph for a nav item (or a rail control) by its icon name, in the one shared frame. */
export function NavIcon({ name, size = 18, ...rest }: { name: NavIconName } & IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      {SHAPES[name]}
    </svg>
  );
}
