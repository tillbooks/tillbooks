/** Fällig (Gültig bis on a quote): 10, 30 or 60 days with their dates, a date of one's own, or the customer's terms (P7). */
import { useRef } from 'react';

import { FloatingCard } from '../../../components/FloatingCard';
import { ChevronDownGlyph } from '../../../components/icons';
import { formatDate, useT } from '../../../i18n';
import { addDays } from '../../../lib/bookDay';
import { DayField, PickButton } from './bound';
import type { EditOp } from './draftTypes';
import { OpenWhy } from './OpenEntries';
import { usePage } from './pageContext';
import { typedAt, wantedAt, whyId } from './useDraft';

export const DUE_DAYS = [10, 30, 60] as const;

export interface DuePickerProps {
  /** `dueDate`, or `validUntil` on a quote; the entry is `set:<field>`. */
  field: 'dueDate' | 'validUntil';
  /** The date a person stated; null while it follows the terms. */
  value: string | null;
  /** The day the days are counted from: the day of the issue. */
  from: string;
  /** What the issue will set by itself: the date and where it comes from. */
  terms: { date: string; words: string } | null;
  open: boolean;
  onOpen: (open: boolean) => void;
}

export function DuePicker({ field, value: held, from, terms, open, onOpen: setOpen }: DuePickerProps) {
  const t = useT();
  const { draft, locked } = usePage();
  const button = useRef<HTMLButtonElement | null>(null);
  const card = useRef<HTMLDivElement | null>(null);
  const at = `set:${field}`;
  const value = wantedAt(draft, at, held);
  const label = t(`beleg.${field}`);
  const derived = terms === null ? null : terms.date;
  const shown = value ?? derived;
  // What was typed and is not stored stands here also when the card is closed.
  const typed = typedAt(draft, at);
  const words = typed !== null && typed.trim() !== '' ? typed : shown === null ? null : formatDate(shown);
  const why = draft.state.entries[at]?.why ?? null;
  const close = (back: boolean) => {
    // Its field goes with the card and is left by that; a browser does not always say so.
    if (typed !== null) draft.store.leave(at);
    setOpen(false);
    if (back) button.current?.focus();
  };
  const ops = (iso: string | null): EditOp[] => [{ op: 'set', fields: { [field]: iso } }];
  const pick = (iso: string | null, of: string) => (
    <PickButton key={of} at={at} name={label} value={iso} held={held} words={of} ops={() => ops(iso)} onDone={() => close(true)}>
      <span>{of}</span>
      {(iso ?? derived) !== null && <span className="beleg-dim t-num">{formatDate(iso ?? (derived as string))}</span>}
    </PickButton>
  );
  const none = t(field === 'validUntil' ? 'beleg.due.open' : 'beleg.due.none');
  return (
    <>
      <button
        ref={button}
        type="button"
        className={why !== null && typed !== null ? 'beleg-f is-bad' : 'beleg-f'}
        data-field={`${at}:card`}
        aria-label={`${label}: ${words ?? none}`}
        aria-describedby={why === null ? undefined : whyId(at)}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={locked}
        onClick={() => (open ? close(false) : setOpen(true))}
      >
        <span className={value === null && typed === null ? 'beleg-v is-derived t-num' : 'beleg-v t-num'}>{words ?? (field === 'validUntil' ? none : '–')}</span>
        <ChevronDownGlyph size={16} />
      </button>
      <FloatingCard
        open={open}
        dialog
        aria-label={label}
        anchorRef={button}
        cardRef={card}
        align="start"
        follow
        estimate={220}
        onDismiss={() => close(false)}
        onLeave={(by) => close(by === 'escape')}
        className="beleg-pop beleg-due"
        onKeyDown={(e) => {
          // The card stands at the end of the document: past its last control the way goes on from the button.
          if (e.key !== 'Tab' || e.shiftKey || e.target !== [...(card.current?.querySelectorAll('button, input') ?? [])].pop()) return;
          e.preventDefault();
          close(true);
        }}
        onBlur={(e) => {
          // The calendar of the date field is its own layer: only a move to another control closes the card.
          const to = e.relatedTarget;
          if (to !== null && !card.current?.contains(to) && to !== button.current && to.closest('.date-calendar') === null) close(false);
        }}
      >
        {terms !== null && pick(null, terms.words)}
        {field === 'validUntil' && terms === null && pick(null, t('beleg.due.open'))}
        {DUE_DAYS.map((n) => pick(addDays(from, n), t('beleg.due.days', { n })))}
        <div className="beleg-own-date">
          <DayField at={at} name={label} says={t('beleg.due.own')} day={held} ops={ops} />
          <OpenWhy keys={[at]} />
        </div>
      </FloatingCard>
    </>
  );
}
