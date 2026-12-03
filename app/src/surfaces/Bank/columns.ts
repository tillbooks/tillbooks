/**
 * D177 point 7 (A39 §16.2): the bank table's columns, resizable by drag in the header, remembered per
 * person, and reset by a double-click.
 *
 * TWO COLUMNS FLEX: the counterparty and the ACCOUNT ("Buchen auf"). They share the room the fixed columns
 * leave, so they grow with the window, and each cuts with an ellipsis (the counterparty's whole name is
 * its tooltip, the account's the Details panel). The person may still give the counterparty a width.
 *
 * NOTHING IS CUT MID-GLYPH (the D177 UX judge). The date ("08.10.") and the amount keep their natural
 * width in every layout; with the Details panel open the table does not squeeze every column, it drops
 * the MWST and the paperclip columns instead (the panel shows both in full).
 *
 * THE NO-SIDEWAYS-SCROLL RULE (D167) holds at the defaults, in both layouts, at 1280 px: `Bank.test.tsx`
 * sums them. A person who widens a column past the room chose to; the table then scrolls inside its
 * panel, never the page.
 *
 * WHERE THE WIDTHS LIVE (D213, R19). The person preference `bank.column_widths`, so they follow the person
 * to another device and an agent can arrange them. A column the person never touched has no entry and keeps
 * its default; every stored width is clamped on read, so a value from an older shape or a hand-set one reads
 * as "within the bounds". The browser copy under the old Studio key (per seat, `columnStorageKey`) is
 * imported into the engine once and cleared; outside a `PrefsProvider` it is what the hook starts from.
 * A drag moves the width on screen at once and writes the preference when the pointer lets go.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { importLegacyPref, usePref, type PrefValue } from '../../lib/prefs';

/** D213 (R19): the preference that holds the widths (`src/core/customization/prefDefs/bankColumns.ts`). */
export const COLUMN_WIDTHS_PREF = 'bank.column_widths';

/** Every column of the open tab's table, in order (the Gebucht and Ignoriert tabs drop `pick` and `vat`). */
export const BANK_COLUMNS = ['pick', 'date', 'party', 'target', 'vat', 'conf', 'amount', 'clip', 'book', 'ignore'] as const;
export type BankColumn = (typeof BANK_COLUMNS)[number];

/** The two columns that flex (no width of their own unless the person gives the counterparty one). */
export const FLEX_COLUMNS = ['party', 'target'] as const;
export type FixedColumn = Exclude<BankColumn, (typeof FLEX_COLUMNS)[number]>;

/** The columns a person may drag. */
export const RESIZABLE_COLUMNS = ['date', 'party', 'vat', 'amount'] as const;
export type ResizableColumn = (typeof RESIZABLE_COLUMNS)[number];

/**
 * The width of every fixed column, in px. The date and the amount at their natural width (the density's
 * 16 px padding on each side included); the control columns (pick, paperclip, Buchen, the ×) at their
 * control's width with a 4 px padding.
 */
export const DEFAULT_COLUMN_WIDTHS: Readonly<Record<FixedColumn, number>> = Object.freeze({
  pick: 28,
  date: 80,
  vat: 152,
  // A41.5: the "Sicherheit" column, three dots and a word or two ("Prüfen, Neu"); the reason is its tooltip.
  conf: 104,
  amount: 112,
  clip: 40,
  // A41.5: the icon-only Freigeben, a 32px control in a 44px hit area (its padding takes the rest).
  book: 52,
  ignore: 40,
});

/**
 * D177: the columns the table drops while the Details panel is open beside it: the MWST and the paperclip
 * (the panel shows both in full), A41.5's confidence (the panel says it in words) and the pick box (a bulk
 * pick is a list-wide act, made with the panel shut).
 */
export const HIDDEN_WITH_PANEL: readonly BankColumn[] = ['vat', 'conf', 'clip', 'pick'];

/** The narrowest a dragged column may become: never under its content (a date, a figure). */
export const MIN_COLUMN_WIDTHS: Readonly<Record<ResizableColumn, number>> = Object.freeze({
  date: 80,
  party: 96,
  vat: 96,
  amount: 104,
});

/** The widest a dragged column may become: a column never takes the whole table. */
export const MAX_COLUMN_WIDTH = 480;

/** One keyboard step on a column's handle (ArrowLeft, ArrowRight). */
export const COLUMN_KEY_STEP = 8;

/** D177: where the Details sit. From this viewport width beside the table, below it in the drawer. */
export const PANEL_BESIDE_MIN_VIEWPORT = 1180;

/**
 * UX judge round 2, item 6: beside the panel the counterparty column takes this width (unless the person
 * dragged it), so "Buchen auf" keeps the room for an account's number and name next to the ★'s fixed
 * slot. The panel's title names the selected line's counterparty in full.
 */
export const COMPACT_PARTY_WIDTH = 128;

/** The fixed columns a layout shows: all of them, or without MWST, the paperclip and the pick box beside the panel. */
export function fixedColumnsFor(panelOpen: boolean): FixedColumn[] {
  const all: FixedColumn[] = ['pick', 'date', 'vat', 'conf', 'amount', 'clip', 'book', 'ignore'];
  return panelOpen ? all.filter((c) => !HIDDEN_WITH_PANEL.includes(c)) : all;
}

/** The Studio key the widths are remembered under, per seat. */
export function columnStorageKey(actor: string | null | undefined): string {
  return `till.studio.bank.columns.v2:${actor ?? 'anon'}`;
}

/** The resizable columns' widths; the counterparty's is null while it flexes. */
export type ColumnWidths = Readonly<{ date: number; party: number | null; vat: number; amount: number }>;

const DEFAULTS: ColumnWidths = { date: DEFAULT_COLUMN_WIDTHS.date, party: null, vat: DEFAULT_COLUMN_WIDTHS.vat, amount: DEFAULT_COLUMN_WIDTHS.amount };

/** A width the store or a drag offers, held inside the column's bounds and rounded to whole pixels. */
export function clampWidth(column: ResizableColumn, width: number): number {
  if (!Number.isFinite(width)) return MIN_COLUMN_WIDTHS[column];
  return Math.round(Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTHS[column], width)));
}

/** The widths a stored value names (only those), each clamped: anything unreadable is "none". */
function widthsOf(parsed: unknown): Partial<Record<ResizableColumn, number>> {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
  const stored = parsed as Record<string, unknown>;
  const out: Partial<Record<ResizableColumn, number>> = {};
  for (const c of RESIZABLE_COLUMNS) {
    const v = stored[c];
    if (typeof v === 'number' && Number.isFinite(v)) out[c] = clampWidth(c, v);
  }
  return out;
}

/** The widths the person set under the old browser key (only those), read defensively. */
function readStored(key: string): Partial<Record<ResizableColumn, number>> {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return {};
    return widthsOf(JSON.parse(raw) as unknown);
  } catch {
    return {};
  }
}

/** The old browser value as the preference takes it, or undefined when it names no width. */
function parseLegacyWidths(raw: string): { [column: string]: number } | undefined {
  try {
    const widths = widthsOf(JSON.parse(raw) as unknown);
    return Object.keys(widths).length === 0 ? undefined : (widths as { [column: string]: number });
  } catch {
    return undefined;
  }
}

/** The widths the table shows from the old browser key: the person's where they set one, the default elsewhere. */
export function readColumnWidths(key: string): ColumnWidths {
  return { ...DEFAULTS, ...readStored(key) };
}

/**
 * The person's widths for the bank table: read once per seat, set by a drag or a key, written back, reset
 * per column by a double-click (back to the default, the stored width forgotten). `measure` reads a
 * flexing column's rendered width, so a drag on the counterparty starts where it stands.
 */
export function useColumnWidths(actor: string | null | undefined): {
  widths: ColumnWidths;
  setWidth: (column: ResizableColumn, width: number) => void;
  /** Persist what a drag left (called once, when the pointer lets go). */
  commit: () => void;
  reset: (column: ResizableColumn) => void;
} {
  const legacyKey = columnStorageKey(actor);
  const [saved, save] = usePref<PrefValue>(COLUMN_WIDTHS_PREF, { initial: readStored(legacyKey) as PrefValue });
  useEffect(() => {
    void importLegacyPref(COLUMN_WIDTHS_PREF, legacyKey, parseLegacyWidths);
  }, [legacyKey]);
  const savedWidths = widthsOf(saved);
  // A drag in progress: the widths on screen before the release writes them.
  const [dragged, setDragged] = useState<Partial<Record<ResizableColumn, number>> | null>(null);
  const stored = dragged ?? savedWidths;
  const widths: ColumnWidths = { ...DEFAULTS, ...stored };
  const latest = useRef(stored);
  latest.current = stored;
  // `latest` moves at once, so a key press that sets a width and commits in one handler commits the new one.
  const setWidth = useCallback((column: ResizableColumn, width: number) => {
    const next = { ...latest.current, [column]: clampWidth(column, width) };
    latest.current = next;
    setDragged(next);
  }, []);
  const commit = useCallback(() => {
    const next = latest.current;
    setDragged(null);
    void save(next as PrefValue);
  }, [save]);
  const reset = useCallback(
    (column: ResizableColumn) => {
      const { [column]: _gone, ...rest } = latest.current;
      setDragged(null);
      void save(rest as PrefValue);
    },
    [save],
  );
  return { widths, setWidth, commit, reset };
}
