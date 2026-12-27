/**
 * The notes on a posted entry, in the opened booking. A note is A25 review metadata (`comment_entry`): it never
 * touches the books. Reading rides on `get_entry`; the opener is absent without the `review` right.
 */
import type { SeatName } from '../../lib/displayName';
import { useEffect, useRef, useState } from 'react';

import { VOCABULARY } from '../../components/icons';
import { useSeatNames } from '../../app/useSeatNames';
import { bookDayOf } from '../../lib/bookDay';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { formatDate, useT } from '../../i18n';
import type { EntryNote } from './types';

const CommentGlyph = VOCABULARY.comment.glyph;

/**
 * A text begun and not saved, per entry: closing the row or opening another one never throws typed words away. The
 * key of a save already sent stays with its text, so sending the same words again never leaves the note twice.
 */
const unsaved = new Map<string, { text: string; key?: string }>();
/** Fields on screen, told when a save sent from an earlier showing of the row is answered. */
const fields = new Map<string, (note: EntryNote, clear: boolean) => void>();
const draftKey = (workspaceId: string, entryId: string) => `${workspaceId}:${entryId}`;
export const hasUnsavedNote = (workspaceId: string, entryId: string): boolean => unsaved.has(draftKey(workspaceId, entryId));

export function EntryNotes({ workspaceId, entryId, notes, writing, onWriting, onAdded }: { workspaceId: string; entryId: string; notes: readonly EntryNote[]; /** The field is open; its opener stands with the entry's other acts. */ writing: boolean; onWriting: (on: boolean) => void; onAdded: (note: EntryNote) => void }) {
  const t = useT();
  const client = useClient();
  const seatName = useSeatNames();
  const [text, setTextState] = useState(() => unsaved.get(draftKey(workspaceId, entryId))?.text ?? '');
  const setText = (next: string) => {
    if (next.trim() === '') unsaved.delete(draftKey(workspaceId, entryId));
    else if (unsaved.get(draftKey(workspaceId, entryId))?.text.trim() !== next.trim()) unsaved.set(draftKey(workspaceId, entryId), { text: next });
    setTextState(next);
  };
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const latest = useRef({ onAdded, onWriting });
  latest.current = { onAdded, onWriting };
  useEffect(() => {
    const id = draftKey(workspaceId, entryId);
    const settled = (note: EntryNote, clear: boolean) => {
      latest.current.onAdded(note);
      if (!clear) return;
      setTextState('');
      latest.current.onWriting(false);
    };
    fields.set(id, settled);
    return () => {
      if (fields.get(id) === settled) fields.delete(id);
    };
  }, [workspaceId, entryId]);
  // What TILL's own period preparation left is a machine label for the review, not somebody's note.
  const shown = notes.filter((n) => n.source !== 'prepare');

  const save = async () => {
    const said = text.trim();
    if (said === '' || busy) return;
    const id = draftKey(workspaceId, entryId);
    const sent = unsaved.get(id)?.key ?? `comment:${workspaceId}:${entryId}:${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    unsaved.set(id, { text, key: sent });
    setBusy(true);
    setFailed(false);
    const { body } = await client.call('comment_entry', { workspaceId, entryId, text: said, idempotencyKey: sent });
    setBusy(false);
    if (isErr(body)) {
      setFailed(true);
      return;
    }
    const review = body.review as { id: string; reviewer: string | null; createdAt: string };
    // Words typed since then are a new note and stay.
    const clear = unsaved.get(id)?.key === sent;
    if (clear) unsaved.delete(id);
    fields.get(id)?.({ id: review.id, text: said, by: review.reviewer, kind: 'comment', source: 'manual', at: review.createdAt }, clear);
  };

  if (shown.length === 0 && !writing) return null;
  return (
    <>
      {shown.map((note) => (
        <p key={note.id} className="jl-fact">
          <CommentGlyph size={16} aria-hidden="true" />
          <span>
            {note.text ?? t('journal.note.withheld')} <span className="jl-dim">{[whoSaid(seatName(note.by), t), formatDate(bookDayOf(note.at))].filter((x) => x !== '').join(', ')}</span>
          </span>
        </p>
      ))}
      {writing && (
        <form
          className="jl-note"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <input
            className="field"
            aria-label={t('journal.note.label')}
            placeholder={t('journal.note.placeholder')}
            value={text}
            disabled={busy}
            autoFocus
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              // Escape gives this note up and leaves the field, not the whole booking.
              if (event.key !== 'Escape') return;
              event.preventDefault();
              setText('');
              onWriting(false);
            }}
          />
        </form>
      )}
      {failed && (
        <p role="alert" className="jl-fact jl-fact--bad">
          {t('journal.note.failed')}
        </p>
      )}
    </>
  );
}

/** Who, as a name worth reading: this very installation is nobody's name, so it is left out. */
export function whoSaid(seat: SeatName, t: (key: string) => string): string {
  return !seat.resolved && (seat.label === t('seat.local') || seat.label === t('seat.studio')) ? '' : seat.label;
}
