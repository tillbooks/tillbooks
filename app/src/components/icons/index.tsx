/**
 * The Studio's one icon module (Ruhig 3, D154): every shared glyph, drawn on the one grid in `base.ts`.
 *
 * Never emoji. Each glyph is decorative: the adjacent text or the trigger's `aria-label` carries the
 * meaning, so every glyph is `aria-hidden` and `focusable="false"`. Colour comes from `currentColor`
 * so a token-backed class sets it, and no hex ever appears here.
 *
 * `vocabulary.tsx` holds the glyphs that may stand alone on an `IconButton`. The glyphs below
 * are the shell, status and disclosure set: they sit beside words or inside a primitive that names
 * itself. A per-surface `glyphs.tsx` is migrated here in the E-step; `test/style/icon-vocabulary-guard`
 * refuses any new one.
 */
import { glyphBase as base, type GlyphProps } from './base';

export { glyphBase, type GlyphProps, type IconSize } from './base';
export { VOCABULARY, GripGlyph, PinGlyph, UndoGlyph, RestoreGlyph, WarnTriangleGlyph, type VocabularyIcon, type VocabularyEntry } from './vocabulary';
export { KIND_GLYPHS, type KindGlyph } from './kinds';

/**
 * D177: a match, two arrows passing (⇄): a bank line tied to an entry already on the books. A source
 * glyph beside words (the Details panel's Woher line), never alone on a button.
 */
export function MatchGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M4.5 8.5h14l-3-3" />
      <path d="M19.5 15.5h-14l3 3" />
    </svg>
  );
}

/** A sun: shown in dark mode, where the toggle switches to light. */
export function SunGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </svg>
  );
}

/** A moon: shown in light mode, where the toggle switches to dark. */
export function MoonGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
    </svg>
  );
}

/**
 * A screen on its stand: "Wie das System", the colour scheme that follows the device (D214 point 8). Inside a
 * Segmented that names it, never alone on a button.
 */
export function ScreenGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <rect x="3" y="4" width="18" height="12" rx="2" />
      <path d="M8 20h8M12 16v4" />
    </svg>
  );
}

/**
 * D216 E2 (owner, 20.11.2026): a card corner, round, medium or square, for Kartenecken. The corner itself is the
 * meaning, so the choice needs no "(14 px)"; inside a Segmented that names it on hover, never alone on a button.
 */
export function CornerRoundGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M6 19v-5a9 9 0 0 1 9-9h3" />
    </svg>
  );
}

export function CornerMediumGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M6 19v-9a5 5 0 0 1 5-5h7" />
    </svg>
  );
}

export function CornerSquareGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M6 19V5h12" />
    </svg>
  );
}

/** Three well-spaced rows: the Komfortabel density (D214 point 8), inside a Segmented that names it. */
export function ComfortableRowsGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M4 6h16M4 12h16M4 18h16" />
    </svg>
  );
}

/** Four tight rows: the Kompakt density (D214 point 8), inside a Segmented that names it. */
export function CompactRowsGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M4 7h16M4 10.5h16M4 14h16M4 17.5h16" />
    </svg>
  );
}

/** A question mark in a circle: the help affordance trigger. */
export function HelpGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <circle cx="12" cy="12" r="9" />
      <path d="M9.5 9a2.5 2.5 0 0 1 4.5 1.5c0 1.5-2 2-2 3" />
      <path d="M12 17h.01" />
    </svg>
  );
}

/** A plain cross: the close control on a Modal or a DetailDrawer. The button carries the label. */
export function CloseGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}

/**
 * A pair of chevrons: a sortable column that is not the active sort. The active direction swaps this
 * for a single chevron (`SortUpGlyph` / `SortDownGlyph`), so the state is a glyph and never colour
 * alone.
 */
export function SortNeutralGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M8 9l4-4 4 4M8 15l4 4 4-4" />
    </svg>
  );
}

/** A single up chevron: the column sorted ascending. */
export function SortUpGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M6 15l6-6 6 6" />
    </svg>
  );
}

/** A single down chevron: the column sorted descending. */
export function SortDownGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M6 9l6 6 6-6" />
    </svg>
  );
}

/**
 * A right-pointing chevron: the collapsed state of a group disclosure in DataTable. The expanded
 * state rotates it a quarter turn to point down (a CSS transform on the open button), so the glyph
 * itself stays one shape and the direction reads as state, never colour alone.
 */
export function ChevronRightGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M9 6l6 6-6 6" />
    </svg>
  );
}

/*
 * The status set (K-22, D137). One family of six, all a 24-unit circle with one mark inside, drawn at
 * the `Status` primitive's 14px. The SHAPE carries the state for a colour-blind reader and on a
 * grayscale printout; colour only reinforces it. Never a text dingbat in its place.
 */

/** A check in a circle: done, paid, posted, accepted. */
export function StatusSuccessGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <circle cx="12" cy="12" r="9" />
      <path d="M8 12.5l2.5 2.5L16 9.5" />
    </svg>
  );
}

/** An exclamation in a circle: needs attention (overdue, due soon, awaiting approval). */
export function StatusWarnGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7.5v5.5" />
      <path d="M12 16.5h.01" />
    </svg>
  );
}

/** An open eye: looked at, not worked in (the bar of a role view). The vocabulary's «Einblenden» is its button. */
export function EyeGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M2.75 12S6 5.75 12 5.75 21.25 12 21.25 12 18 18.25 12 18.25 2.75 12 2.75 12z" />
      <circle cx="12" cy="12" r="2.75" />
    </svg>
  );
}

/** A cross in a circle: failed, rejected, blocked. */
export function StatusDangerGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <circle cx="12" cy="12" r="9" />
      <path d="M9 9l6 6M15 9l-6 6" />
    </svg>
  );
}

/** An empty circle: a neutral state with nothing to act on (draft, open). */
export function StatusNeutralGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <circle cx="12" cy="12" r="9" />
    </svg>
  );
}

/**
 * D216 Z7: a point in a ring: the rule behind a suggestion changed since it was drafted. Its own glyph (never the
 * refresh or reset arrow), before the date, the words on hover.
 */
export function StatusChangedGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <circle cx="12" cy="12" r="8" />
      <circle cx="12" cy="12" r="2.5" fill="currentColor" />
    </svg>
  );
}

/** A clock face: in progress or scheduled (sent, running, planned). */
export function StatusPendingGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7.5V12l3 2" />
    </svg>
  );
}

/** A dash in a circle: out of play (archived, paused, ended, cancelled). */
export function StatusInactiveGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <circle cx="12" cy="12" r="9" />
      <path d="M8.5 12h7" />
    </svg>
  );
}

/** An arrow rising out of a tray: the FileDrop zone's upload mark. */
export function UploadGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M12 15V4M7.5 8.5L12 4l4.5 4.5" />
      <path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" />
    </svg>
  );
}

/** Goods that come in: the tray of `UploadGlyph` with the arrow down into it. */
export function InboundGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M12 4v11M7.5 10.5L12 15l4.5-4.5" />
      <path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" />
    </svg>
  );
}

/** Goods that change their place: one arrow there, one back. */
export function TransferGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M4 9h13M14 6l3 3-3 3" />
      <path d="M20 15H7M10 12l-3 3 3 3" />
    </svg>
  );
}

/**
 * THE agent mark, one shape everywhere (hub judge r2, 02.12.2026): a small robot head with an antenna. A row the
 * agent wrote (Provenance), a Vorschlag (Übersicht, Pendenzen), an agent question or proposed answer (Einrichten).
 * Named in words beside it or on hover, never colour alone. It replaced the diamond with a centre point.
 */
export function AgentMarkGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M12 4.5V7" />
      <circle cx="12" cy="3.6" r="0.9" fill="currentColor" stroke="none" />
      <rect x="5" y="7" width="14" height="11" rx="2.5" />
      <circle cx="9.3" cy="12" r="1" fill="currentColor" stroke="none" />
      <circle cx="14.7" cy="12" r="1" fill="currentColor" stroke="none" />
      <path d="M9.5 15.2h5M3 11.5v3M21 11.5v3" />
    </svg>
  );
}

/** A small point: a quiet separator mark for a row a person or an import wrote (Provenance). */
export function PointGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <circle cx="12" cy="12" r="1.5" fill="currentColor" />
    </svg>
  );
}

/** Three points in a row: the overflow trigger ("more actions"). The button carries the label. */
export function MoreGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <circle cx="6" cy="12" r="1.25" fill="currentColor" />
      <circle cx="12" cy="12" r="1.25" fill="currentColor" />
      <circle cx="18" cy="12" r="1.25" fill="currentColor" />
    </svg>
  );
}

/** A down chevron: a closed Select's caret. Decorative; the trigger's state is `aria-expanded`. */
export function ChevronDownGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M7 10l5 5 5-5" />
    </svg>
  );
}

// --- D178 N2 (A39 §18.4): the bank facts card's fact glyphs ---------------------------------------
// Each names the KIND of a fact on its line (a date, the counterparty's IBAN, the bank's text) beside the
// value, never alone on a button; the fact's name reaches assistive tech as words beside it. Calm strokes
// on the shared grid, so the card reads as one family with the vocabulary.

/** A calendar sheet: the booking and value dates. */
export function CalendarGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <rect x="4" y="5.5" width="16" height="14.5" rx="2.5" />
      <path d="M4 10h16M8.5 3.5v4M15.5 3.5v4" />
    </svg>
  );
}

/** A person: the counterparty (its IBAN). */
export function PersonGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <circle cx="12" cy="8.5" r="3.5" />
      <path d="M5 19.5a7 7 0 0 1 14 0" />
    </svg>
  );
}

/** Two people: something of mine that the others see too. */
export function PeopleGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <circle cx="9" cy="8" r="3.25" />
      <path d="M3 19.5v-.5a6 6 0 0 1 12 0v.5" />
      <path d="M15.5 4.9a3.25 3.25 0 0 1 0 6.2" />
      <path d="M18 13.8a6 6 0 0 1 3 5.2v.5" />
    </svg>
  );
}

/** Three text lines of falling length: the bank's own description of the movement. */
export function TextLinesGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M5 7h14M5 12h14M5 17h9" />
    </svg>
  );
}

/** A sheet with a folded corner: further information the bank delivered beside the main text. */
export function NoteGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M6.5 4h7.5l4.5 4.5V18a2 2 0 0 1-2 2h-10a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z" />
      <path d="M13.5 4v4.5H18M8.5 13h7M8.5 16.5h4.5" />
    </svg>
  );
}

/** A number sign: a reference (end-to-end, the bank's own, a QR reference). */
export function HashGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M9.5 4.5l-2 15M16.5 4.5l-2 15M5 9h15M4 15h15" />
    </svg>
  );
}

/** A tag: the bank transaction code and its label. */
export function TagGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M4 5.5V11l8.5 8.5a1.5 1.5 0 0 0 2.1 0l4.9-4.9a1.5 1.5 0 0 0 0-2.1L11 4H5.5A1.5 1.5 0 0 0 4 5.5z" />
      <circle cx="8.5" cy="8.5" r="1.25" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** Two arrows turning into each other: an exchange (the foreign amount, the rates, the fee). */
export function ExchangeGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M19 9.5A7.5 7.5 0 0 0 5.4 7.6M5 4.5v3.3h3.3" />
      <path d="M5 14.5a7.5 7.5 0 0 0 13.6 1.9M19 19.5v-3.3h-3.3" />
    </svg>
  );
}

/** A table with its columns: how many of them wait for more room (`DataTable`). */
export function ColumnsGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M4.75 5.5h14.5v13H4.75zM9.6 5.5v13M14.4 5.5v13" />
    </svg>
  );
}

/** A building with columns: the Bankkonto the line belongs to. */
export function BankGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M4 9.5L12 4.5l8 5M5 20h14M6.5 10.5v6.5M10 10.5v6.5M14 10.5v6.5M17.5 10.5v6.5" />
    </svg>
  );
}

/**
 * D180: an arrow turning back on itself, "Standard wiederherstellen". It always sits beside its word in
 * a menu row, never alone on a button (it is not in the vocabulary).
 */
export function ResetGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M5 12a7 7 0 1 0 2.05-4.95L5 9.1" />
      <path d="M5 4.75V9.1h4.35" />
    </svg>
  );
}

/**
 * D180: a bookmark, "Als Ansicht speichern". It always sits beside its word in a menu row, never alone
 * on a button (it is not in the vocabulary).
 */
export function SaveViewGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M7.5 4h9a1.5 1.5 0 0 1 1.5 1.5V20l-6-4-6 4V5.5A1.5 1.5 0 0 1 7.5 4z" />
    </svg>
  );
}

/** D216 W5: where a line's details open. In the row: a line with its details opened under it. */
export function DockInlineGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M4 6h16" />
      <rect x="4" y="9" width="16" height="7" rx="1.5" />
      <path d="M4 19h16" />
    </svg>
  );
}

/** D216 W5: the details beside the list, on the right. */
export function DockRightGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <rect x="3.5" y="5" width="17" height="14" rx="2" />
      <path d="M14 5v14" />
    </svg>
  );
}

/** D216 W5: the details under the list, at the bottom. */
export function DockBottomGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <rect x="3.5" y="5" width="17" height="14" rx="2" />
      <path d="M3.5 13.5h17" />
    </svg>
  );
}

/** D216 W5: the details placed by TILL (right or bottom by the number of lines). */
export function DockAutoGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <rect x="3.5" y="5" width="17" height="14" rx="2" />
      <path d="M14 5v8.5h6.5" />
    </svg>
  );
}

/** A42 section 19: a barred circle: a person said «Keine Auszahlung» for the line. */
export function NoneGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <circle cx="12" cy="12" r="9" />
      <path d="M6 18L18 6" />
    </svg>
  );
}

/** D243 R01: Einnahme, money into the Kasse: an arrow down into a tray. The word is the accessible name. */
export function CashInGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M12 3v10" />
      <path d="M8 9l4 4 4-4" />
      <path d="M4 15v4h16v-4" />
    </svg>
  );
}

/** D243 R01: Ausgabe, money out of the Kasse: an arrow up out of a tray. The word is the accessible name. */
export function CashOutGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M12 13V3" />
      <path d="M8 7l4-4 4 4" />
      <path d="M4 15v4h16v-4" />
    </svg>
  );
}

/** D216 B2: a page with a slash: no statement yet (never a dotted ring, which reads as loading). */
export function NoStatementGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M7 3.5h7l4 4v13H7z" />
      <path d="M14 3.5v4h4" />
      <path d="M4 4l16 16" />
    </svg>
  );
}

/**
 * UI pilot (owner, 21.11.2026): "an", the arrow between Soll and Haben in an open booking (`BzBooking`): Soll an
 * Haben. Its word is the tooltip and the accessible name of the cell it sits in, never the glyph's.
 */
export function ArrowAnGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M5 12h13" />
      <path d="M13.5 7.5L18 12l-4.5 4.5" />
    </svg>
  );
}

/** UI pilot: the %-mark beside a part's VAT figure ("MWST <amount> auf <account>" on hover, the words beside it). */
export function PercentGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M18 6L6 18" />
      <circle cx="7.5" cy="7.5" r="2.25" />
      <circle cx="16.5" cy="16.5" r="2.25" />
    </svg>
  );
}

/**
 * UI pilot, side-by-side round 1 (22.11.2026): one glyph per source of a Pendenzen Vorschlag (the pick: payout, agent
 * spark, rule star, invoice). The payout: the processor's statement, its lines, then the arrow out to the bank.
 */
export function PayoutGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M4 6h16M4 12h10M4 18h6" />
      <path d="M17 15l3 3-3 3" />
    </svg>
  );
}

/** UI pilot: the agent's proposal, a four-point spark. */
export function SparkGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M12 3.5l1.9 5.6 5.6 1.9-5.6 1.9L12 18.5l-1.9-5.6L4.5 11l5.6-1.9z" />
    </svg>
  );
}

/** UI pilot: an open invoice the line settles. */
export function InvoiceGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <rect x="5" y="3.5" width="14" height="17" rx="2" />
      <path d="M9 8h6M9 12h6M9 16h3" />
    </svg>
  );
}

/** UI pilot: a rule changed since the proposal (a clock: it is older than the rule). */
export function ClockGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

// --- The Einrichten hub (02.12.2026): its step states and the areas the rail has no shape for -----------

/** Einrichten: a short level line, a step TILL cannot do yet, or one that is not relevant. */
export function DashGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M7 12h10" />
    </svg>
  );
}

/** Einrichten: a plain check, done or TILL's default in force. One glyph for both; the value says which. */
export function DoneCheckGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M5.5 12.5l4 4 9-9" />
    </svg>
  );
}

/** Abschluss: a ring with a bar, a step this period does not need. */
export function NotNeededGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <circle cx="12" cy="12" r="7.5" />
      <path d="M9 12h6" />
    </svg>
  );
}

/** Einrichten: an open ring, still open. */
export function OpenRingGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <circle cx="12" cy="12" r="6" />
    </svg>
  );
}

/** Einrichten: a building, the company area. */
export function CompanyGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <rect x="5" y="3.5" width="14" height="17" rx="1.5" />
      <path d="M9 8h1.5M13.5 8H15M9 12h1.5M13.5 12H15M10.5 20.5v-4h3v4" />
    </svg>
  );
}

/** Einrichten: a shield, the security and data area. */
export function ShieldGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M12 3.5l7 2.8v5.2c0 4.3-3 7.6-7 9-4-1.4-7-4.7-7-9V6.3z" />
    </svg>
  );
}

/** Einrichten: a flag, the go-live area. */
export function GoLiveFlagGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M6 21V4M6 4.5h11l-2.5 4 2.5 4H6" />
    </svg>
  );
}

/** Berichte: a sheet with lines, a statement. */
export function FileGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M6 3.5h8.5l4 4v13H6z" />
      <path d="M14.5 3.5v4h4M9 12.5h6M9 16h6" />
    </svg>
  );
}

/** Berichte: three level lines, a list. */
export function ListGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M5 7h14M5 12h14M5 17h14" />
    </svg>
  );
}

/** A plus beside its word: something new. */
export function PlusGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

/** Two arrows, one each way: this set against that. */
export function CompareGlyph(props: GlyphProps) {
  return (
    <svg {...base(props)}>
      <path d="M4 8h15M15.5 4.5 19 8l-3.5 3.5M20 16H5M8.5 12.5 5 16l3.5 3.5" />
    </svg>
  );
}
