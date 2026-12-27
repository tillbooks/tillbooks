/** What a step body may ask of the page: one write at a time, and the page reads the books again afterwards. */
import type { Err } from '../../lib/client';
import type { ActCall, Evidence } from '../Checklists/RunDetail';
import type { YearDraftView } from '../Checklists/model';
import type { PeriodView, StepView } from './model';

export interface StepRefusal {
  itemId: string | null;
  code: string;
  detail: string | null;
  /** What still waits, on `year_has_drafts`. */
  kinds?: readonly YearDraftView[];
}

/** One write on an item of the checklist. */
export interface ItemWrite {
  verb: 'checklist_item_complete' | 'checklist_item_skip' | 'checklist_item_reopen';
  itemId: string;
  input: Record<string, unknown>;
}

export interface ClosingActs {
  working: boolean;
  refusal: StepRefusal | null;
  /** Answer, sign or acknowledge an item of the period's checklist; the run starts by itself when there is none. */
  complete: (itemId: string, evidence: Evidence | null) => void;
  skip: (itemId: string, reason?: string) => void;
  reopen: (itemId: string) => void;
  /** The same for a body that says the outcome itself: the refusal, or null once it is written and read again. */
  write: (write: ItemWrite) => Promise<Err | null>;
  /** Domain verbs one after another; a refusal stops the sequence and lands on the item. */
  run: (itemId: string, calls: ActCall[]) => void;
  /** A body wrote through its own verb: read the period again, say so in the card's head, and offer the way back. */
  changed: (said?: string, undo?: () => Promise<void>) => void;
}

export interface StepProps {
  workspaceId: string;
  view: PeriodView;
  step: StepView;
  /** Why nothing can post in this period (it is locked), in words; null while it can. */
  locked: string | null;
  /** The address of this very step, for the way back from another page. */
  here: string;
  acts: ClosingActs;
  /** The place beside the page where a step may dock its one panel. */
  dock: HTMLElement | null;
}
