/**
 * The one note on a customer and the day to come back to them. Nobody is asked to save: a field is stored when it is left
 * (`open_items_followup`), and the message puts back what stood there before.
 *
 * One key per change, kept while its answer is missing, so leaving the field again sends the same change and not a second.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';

import { useT } from '../../i18n';
import { isErr } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { CAP, useCan } from '../../lib/capabilities';
import { DateField } from '../../components/DateField';
import type { ToastState } from '../Agent/DecisionToast';

interface Held {
  note: string | null;
  followUpOn: string | null;
}

export function FollowUp({ workspaceId, customerId, start, onSay }: { workspaceId: string; customerId: string; start: Held | null; onSay: (toast: Omit<ToastState, 'id'>) => void }) {
  const t = useT();
  const client = useClient();
  const may = useCan(CAP.tasksWrite);
  const [stored, setStored] = useState<Held>(() => start ?? { note: null, followUpOn: null });
  const [text, setText] = useState(stored.note ?? '');
  const pending = useRef<{ asked: string; key: string } | null>(null);
  const noteId = useId();
  const dayId = useId();

  // A new answer of the engine (the list was read again) replaces what is not being typed.
  const said = JSON.stringify(start);
  useEffect(() => {
    const next = (JSON.parse(said) as Held | null) ?? { note: null, followUpOn: null };
    setStored(next);
    setText(next.note ?? '');
  }, [said]);

  const store = useCallback(
    async (change: Partial<Held>): Promise<Held | null> => {
      const asked = JSON.stringify([customerId, change]);
      if (pending.current?.asked !== asked) pending.current = { asked, key: crypto.randomUUID() };
      const response = await client.call('open_items_followup', { workspaceId, customerId, ...change, idempotencyKey: pending.current.key });
      if (isErr(response.body)) return null;
      pending.current = null;
      const now = response.body.followUp as Held | null | undefined;
      const held = { note: now?.note ?? null, followUpOn: now?.followUpOn ?? null };
      setStored(held);
      setText(held.note ?? '');
      return (response.body.previous as Held | undefined) ?? { note: null, followUpOn: null };
    },
    [client, workspaceId, customerId],
  );

  const change = async (next: Partial<Held>, words: string) => {
    const previous = await store(next);
    if (previous === null) {
      onSay({ tone: 'warn', message: t('openItems.note.failed') });
      return;
    }
    const undo = async () => {
      const back = await store({ note: previous.note, followUpOn: previous.followUpOn });
      onSay(back === null ? { tone: 'warn', message: t('openItems.note.failed') } : { tone: 'success', message: t('openItems.note.reset') });
    };
    onSay({ tone: 'success', message: words, undo: { label: t('openItems.note.undo'), run: () => void undo() } });
  };

  return (
    <div className="oi-note">
      <span className="oi-note-text">
        <label htmlFor={noteId}>{t('openItems.note.label')}</label>
        <input
          id={noteId}
          className="field"
          maxLength={500}
          disabled={!may}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.currentTarget.blur();
          }}
          onBlur={() => {
            const note = text.trim() === '' ? null : text.trim();
            if (note !== stored.note) void change({ note }, t('openItems.note.stored'));
          }}
        />
      </span>
      <span className="oi-note-day">
        <label htmlFor={dayId}>{t('openItems.note.day')}</label>
        <DateField
          id={dayId}
          value={stored.followUpOn}
          disabled={!may}
          onChange={(followUpOn) => {
            if (followUpOn !== stored.followUpOn) void change({ followUpOn }, t('openItems.note.dayStored'));
          }}
        />
      </span>
    </div>
  );
}
