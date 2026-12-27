/** What every part of the open draft shares. */
import { createContext, useContext } from 'react';

import type { PickerItem } from '../ItemPicker';
import type { DraftView, EditOp, PageLine } from './draftTypes';
import type { FocusField } from './focus';
import type { Notes } from './tell';
import type { Toasts } from './Toast';
import type { Book } from './useBook';
import type { OpenDraft } from './useDraft';
import type { OpenOf } from './useOrderOpen';
import type { LateOps } from './draftStore';
import type { SheetState } from './useSheet';

export interface Lead {
  key: string;
  n: number;
}

/** Which positions an act takes along, ticked on the lines themselves. */
export interface Picks {
  can: (position: number) => boolean;
  has: (position: number) => boolean;
  pick: (position: number, on: boolean) => void;
  off: boolean;
}

export interface PageValue {
  draft: OpenDraft;
  view: DraftView | null;
  book: Book;
  sheet: SheetState;
  type: string;
  currency: string;
  /** Nothing can be changed by this person. */
  locked: boolean;
  /** A Gutschrift drawn from an invoice: its lines are the invoice's. */
  derived: boolean;
  /** The VAT code a line without an article begins with. */
  usual: string;
  phone: boolean;
  toasts: Toasts;
  notes: Notes;
  focusField: FocusField;
  /** The entry the page leads to now: whoever holds its field closed opens it. */
  lead: Lead | null;
  itemOf: (line: PageLine) => PickerItem | undefined;
  /** What is still open of the order this line bills, in the line's own unit; null when it bills none. */
  openOf: (line: PageLine) => OpenOf | null;
  /** Store acts and say what happened, with the way back. `from`: the field whose words became these acts. */
  act: (ops: EditOp[] | LateOps, say?: string | ((lines: readonly PageLine[]) => string | null), from?: string) => ReturnType<OpenDraft['store']['edit']>;
  undo: (revisionId?: string) => void;
  picks?: Picks | null;
  /** The options of an accepted offer the customer took. */
  taken?: ReadonlySet<number>;
}

const Context = createContext<PageValue | null>(null);
export const PageProvider = Context.Provider;
export function usePage(): PageValue {
  const value = useContext(Context);
  if (value === null) throw new Error('usePage outside the document page');
  return value;
}
