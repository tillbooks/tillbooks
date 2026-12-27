/**
 * What is typed or chosen and not stored (`DraftStore.open`): why, right below its field; all of it in one list, where
 * nothing depends on a field being on the page; and the question before the page is left with it.
 */
import { useEffect, useRef, useState, type RefObject } from 'react';
import { useBlocker } from 'react-router-dom';

import { FloatingCard } from '../../../components/FloatingCard';
import { ChevronRightGlyph, VOCABULARY } from '../../../components/icons';
import { formatPrefsNow, useT } from '../../../i18n';
import type { Err } from '../../../lib/client';
import { nowhere } from './focus';
import { ConfirmDialog } from '../../Accounts/ConfirmDialog';
import { rowOf, type DraftStore, type EntryState } from './draftStore';
import { usePage, type PageValue } from './pageContext';
import { Ib } from './parts';
import { refusalWords } from './refusal';
import { whyId, type OpenDraft } from './useDraft';

const CrossGlyph = VOCABULARY.close.glyph;
const PlusGlyph = VOCABULARY.add.glyph;

/** Why it is not stored, in words. */
function whyWords(t: ReturnType<typeof useT>, { key, text, why, error }: EntryState, nameOf: (contactId: string) => string | undefined): string {
  if (why === 'press') return t('beleg.open.press');
  if (why === 'gone') {
    const name = nameOf(key.split(':')[2] ?? '');
    return name === undefined ? t('beleg.open.gone') : t('beleg.open.goneOf', { name });
  }
  if (error !== null) return refusalWords(t, error);
  if (why === 'missing') return t(key.endsWith(':quantity') ? 'beleg.open.quantity' : 'beleg.open.missing');
  if (/:(supplyDate|supplyPeriodEnd|dueDate|validUntil)$/.test(key)) return t('beleg.open.noDate', { text, format: t(`date.placeholder.${formatPrefsNow().dateFormat}`) });
  return t(key === 'set:currency' ? 'beleg.open.noCurrency' : 'beleg.open.unread', { text });
}

/** Words that stay until the person took them. */
function Said({ id, words, onDone }: { id?: string; words: string; onDone: () => void }) {
  const t = useT();
  return (
    <p id={id} className="beleg-bad beleg-why is-said" role="alert">
      <span>{words}</span>
      <Ib name={t('beleg.open.seen')} className="is-small" onClick={onDone}>
        <CrossGlyph size={14} />
      </Ib>
    </p>
  );
}

/** Below its field or its row: what keeps this entry from being stored. A choice is not on screen, so it can go here. */
export function OpenWhy({ keys }: { keys: readonly string[] }) {
  const t = useT();
  const { draft, book } = usePage();
  const words = (e: EntryState) => whyWords(t, e, (id) => book.contacts.find((c) => c.id === id)?.name);
  return (
    <>
      {keys.map((key) => {
        const e = draft.state.entries[key];
        if (e === undefined || e.why === null || e.why === 'press' || e.why === 'gone') return null;
        if (e.when === 'choice') return <Said key={key} id={whyId(key)} words={words(e)} onDone={() => draft.store.forget(key)} />;
        return (
          <p key={key} id={whyId(key)} className="beleg-bad beleg-why" role="alert">
            {words(e)}
          </p>
        );
      })}
    </>
  );
}

/** In the head: refused acts that hold nothing of the person (a move, a removal, an undo), one by one. */
export function RefusedActs({ draft, more, onMore }: { draft: OpenDraft; more: Err | null; onMore: () => void }) {
  const t = useT();
  const { store, state } = draft;
  // Whoever may not change anything is told so once, for good, by the page itself.
  const said = Object.entries(state.refused).filter(([, e]) => !(state.denied && e.error === 'permission_denied'));
  return (
    <>
      {said.map(([key, e]) => (
        <Said key={key} words={refusalWords(t, e)} onDone={() => store.dismiss(key)} />
      ))}
      {more !== null && <Said words={refusalWords(t, more)} onDone={onMore} />}
    </>
  );
}

/** What the list holds: everything open that has a reason. What is only on its way needs no word. */
export const listed = (draft: OpenDraft): EntryState[] => Object.values(draft.state.entries).filter((e) => e.why !== null);

/** The page can show this entry's field now, closed or folded as it may be. */
export function hasField(key: string, { view, type, locked, derived }: Pick<PageValue, 'view' | 'type' | 'locked' | 'derived'>): boolean {
  if (locked || key.startsWith('last#') || key.startsWith('press:')) return false;
  if (key === 'set:dueDate') return type === 'invoice' || type === 'credit_note';
  if (key === 'set:validUntil') return type === 'quote';
  if (key.endsWith(':optional') && type !== 'quote') return false;
  const row = rowOf(key);
  if (row !== null) return !derived && ((view?.lines.some((l) => l.id === row) ?? false) || (view?.parts.some((p) => p.id === row) ?? false));
  return !derived || !['last', 'set:currency', 'set:contactId', 'set:supplyDate'].includes(key);
}

/** Figures alone say nothing without their line; words can stand in a new one. */
const isWords = (e: EntryState): boolean => e.when !== 'choice' && e.text.trim() !== '' && (e.key.startsWith('last#') || /^(line:.*:description|part:[^:]+)$/.test(e.key));

/**
 * Every entry that is not stored: its name, what was typed, why not, and a way out. So whatever took a field away (a
 * line removed, a card closed, another kind), its words are here.
 */
export function OpenList({ anchor, open, onClose, onGo, canPress }: { anchor: RefObject<HTMLButtonElement | null>; open: boolean; onClose: (back: boolean) => void; onGo: (key: string) => void; canPress: boolean }) {
  const t = useT();
  const page = usePage();
  const { draft, book, locked, derived, usual, act } = page;
  const card = useRef<HTMLDivElement | null>(null);
  const entries = listed(draft);
  const shown = open && entries.length > 0;
  // The cursor goes in with the list and stays in it while there is something to decide.
  const wasShown = useRef(false);
  useEffect(() => {
    const opened = shown && !wasShown.current;
    wasShown.current = shown;
    if (shown && (opened || nowhere()) && !card.current?.contains(document.activeElement)) card.current?.querySelector<HTMLElement>('button')?.focus();
  }, [shown, entries.length]);
  useEffect(() => {
    if (open && entries.length === 0) onClose(true);
  });
  const take = (e: EntryState) => void act([{ op: 'line_add', ref: 'new', line: { description: e.text, taxCode: usual === '' ? null : usual } }], undefined, e.key);
  return (
    <FloatingCard open={shown} dialog aria-label={t('beleg.open.left')} anchorRef={anchor} cardRef={card} align="start" follow estimate={200} onDismiss={() => onClose(false)} onLeave={(by) => onClose(by === 'escape')} className="beleg-pop beleg-open">
      <ul aria-label={t('beleg.open.left')}>
        {entries.map((e) => (
          <li key={e.key} data-entry={e.key} data-when={e.when}>
            <span className="beleg-open-words">
              <span className="beleg-open-name beleg-dim">{e.name}</span>
              <span className="beleg-open-text">{e.text}</span>
              <span className="beleg-open-why">{whyWords(t, e, (id) => book.contacts.find((c) => c.id === id)?.name)}</span>
            </span>
            {!locked && !derived && isWords(e) && e.when !== 'press' && !hasField(e.key, page) && (
              <Ib name={t('beleg.open.take')} onClick={() => take(e)}>
                <PlusGlyph size={16} />
              </Ib>
            )}
            {(e.when === 'press' ? e.why === 'press' && canPress : hasField(e.key, page)) && (
              <Ib quiet name={t('beleg.open.goTo', { name: e.name })} tip={t('beleg.open.go')} onClick={() => onGo(e.key)}>
                <ChevronRightGlyph size={16} />
              </Ib>
            )}
            <Ib name={t('beleg.open.dropIt', { name: e.name })} tip={t('beleg.open.drop')} onClick={() => draft.store.forget(e.key)}>
              <CrossGlyph size={16} />
            </Ib>
          </li>
        ))}
      </ul>
    </FloatingCard>
  );
}

/**
 * Another page was chosen while something is not stored: it is stored first, and only what cannot be stored is asked
 * about. Over a connection that does not answer the person is told so and decides. The address a new document gets while
 * it is written is no leaving.
 */
export function LeaveGuard({ store, waits, onStay }: { store: DraftStore; waits: boolean; onStay: () => void }) {
  const t = useT();
  const [ask, setAsk] = useState(false);
  const blocker = useBlocker(({ currentLocation, nextLocation }) => currentLocation.pathname !== nextLocation.pathname && !(store.documentId !== null && nextLocation.pathname.endsWith(`/${store.documentId}`)) && store.hasOpen());
  const now = useRef(blocker);
  now.current = blocker;
  const blocked = blocker.state === 'blocked';
  useEffect(() => {
    if (!blocked) return undefined;
    let live = true;
    void store.flush().then(() => {
      if (!live) return;
      if (!store.hasOpen()) now.current.proceed?.();
      else setAsk(true);
    });
    return () => {
      live = false;
      setAsk(false);
    };
  }, [blocked, store]);
  // After the question is gone: it hands the cursor back to where it was asked from.
  const stays = useRef(false);
  useEffect(() => {
    if (blocked || !stays.current) return;
    stays.current = false;
    onStay();
  });
  if (!blocked || !(ask || waits)) return null;
  const stay = () => {
    stays.current = true;
    blocker.reset?.();
  };
  // Nothing is let go here: what is on its way is asked again also after the page is gone, as long as it can be.
  if (!ask) return <ConfirmDialog key="waits" message={t('beleg.leave.slow')} confirmLabel={t('beleg.leave.go')} cancelLabel={t('document.dirty.keep')} onConfirm={() => blocker.proceed?.()} onCancel={stay} />;
  return (
    <ConfirmDialog
      key="ask"
      message={t('document.dirty.confirm')}
      confirmLabel={t('document.dirty.discard')}
      cancelLabel={t('document.dirty.keep')}
      onConfirm={() => {
        store.discard();
        blocker.proceed?.();
      }}
      onCancel={stay}
    />
  );
}
