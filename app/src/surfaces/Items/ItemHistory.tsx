/**
 * D00 US-D00.25: the item page's group "Verlauf". One line per changed field from `item_history`: day, field, before,
 * after, who, and an undo icon where putting the old value back does something (`item_history_restore`). A field that
 * was changed again since asks first with the value it holds now (`history_field_changed`); where the company asks for
 * a reason (`items.history.restore_changed`), one field appears under the line. Older books start with the creation
 * day the record carries. A yes names what it was shown (`latestEntryId`), so a change in between asks again; a field
 * with unsaved typing in the form asks before that typing goes.
 *
 * Every line says its own day, time and person (S21). A long text is cut at a word and opens on a click. The engine says which currency each
 * amount stood in and which one it would stand in now: the page beside may be older than the list.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { bookDayOf, bookTimeZone } from '../../lib/bookDay';
import { useSeatNames } from '../../app/useSeatNames';
import { formatDate, useT } from '../../i18n';
import { IconButton } from '../../components/IconButton';
import { ErrorBanner, refusalText } from '../../components/states';
import { RECORD } from '../../lib/desk';
import { useBeside, useDesk } from '../../lib/useDesk';
import { ConfirmDialog } from '../Accounts/ConfirmDialog';
import { historyFieldLabel, historyValueWords, type HistoryValue as Value, type ReadWith } from './itemHistoryWords';
import type { Account, Category, Item } from './model';

interface Entry {
  id: string;
  seq: number;
  kind: 'created' | 'changed' | 'deleted';
  field: string | null;
  oldValue: Value;
  newValue: Value;
  /** The currency an amount stood in. */
  oldCurrency: string | null;
  newCurrency: string | null;
  /** What the old amount would stand in after a put-back. */
  currencyNow: string | null;
  /** The main unit a quantity counted in, and would count in after a put-back. */
  oldUnit?: string | null;
  newUnit?: string | null;
  unitNow?: string | null;
  actor: string | null;
  at: string;
  /** The save it belongs to. */
  changeSet?: string;
  origin: string | null;
  proposedBy: string | null;
  reason: string | null;
  restorable: boolean;
}

interface Asking {
  entry: Entry;
  current: Value;
  /** What the two values are read with after the yes. */
  beside: ReadWith;
  alsoChanged: string[];
  /** What the yes is given to (`latestEntryId`); undefined when only the form's typing is asked about. */
  shown?: string;
}

type Extra = { confirmChanged?: string; reason?: string };

/** What the old value would be read with after a put-back. */
const afterwards = (e: Entry): ReadWith => ({ currency: e.currencyNow, unit: e.unitNow });

const PAGE = 10;
const CLIP = 60;
/** Day and time in the book's zone. */
function whenOf(at: string | undefined): string {
  if (at === undefined || Number.isNaN(Date.parse(at))) return '';
  const time = new Intl.DateTimeFormat('de-CH', { timeZone: bookTimeZone(), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(at));
  return `${formatDate(bookDayOf(at))}, ${time}`;
}
/** The beginning of a long text, ending with a whole word where there is one. */
function clipped(full: string): string {
  const cut = full.slice(0, CLIP);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), CLIP / 2)).trimEnd()}…`;
}

export function ItemHistory({
  workspaceId,
  item,
  items,
  accounts,
  categories,
  canManage,
  fields,
  nameOf,
  unsaved = [],
  onRestored,
  onError,
}: {
  workspaceId: string;
  item: Item;
  items: Item[];
  accounts: Account[];
  categories: Category[];
  canManage: boolean;
  /** Only the changes of these fields. */
  fields?: readonly string[];
  /** What the page around it calls a field. */
  nameOf?: (field: string) => string | undefined;
  /** Fields the form beside holds unsaved typing in. */
  unsaved?: readonly string[];
  /** The field, when the person agreed to let the unsaved typing in it go; else null. */
  onRestored: (letGo: string | null) => void;
  onError: (e: Err | null) => void;
}) {
  const t = useT();
  const client = useClient();
  const beside = useBeside(useDesk('item', item.id, workspaceId));
  const names = useSeatNames();
  const [entries, setEntries] = useState<Entry[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [reasonFor, setReasonFor] = useState<{ id: string; extra: Extra; typing: boolean } | null>(null);
  const [failed, setFailed] = useState<Err | null>(null);
  const [reason, setReason] = useState('');
  /** Entries whose long texts stand open. */
  const [whole, setWhole] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  /** The record the list was loaded for: a page of an earlier one is dropped. */
  const loadedFor = useRef(item);

  const only = fields?.join(' ');
  const read = useCallback(
    async (before?: string) => {
      const { body } = await client.call('item_history', { workspaceId, itemId: item.id, limit: PAGE, ...(only === undefined ? {} : { fields: only.split(' ') }), ...(before === undefined ? {} : { before }) });
      return isErr(body) ? body : { entries: (body.entries as Entry[] | undefined) ?? [], nextBefore: (body.nextBefore as string | null | undefined) ?? null };
    },
    [client, workspaceId, item.id, only],
  );

  const first = useCallback(() => {
    void read().then((page) => {
      if (loadedFor.current !== item) return;
      setLoaded(true);
      setFailed('error' in page ? page : null);
      setEntries('error' in page ? [] : page.entries);
      setNextBefore('error' in page ? null : page.nextBefore);
    });
  }, [read, item]);

  // `item` is a new object after every reload of the page, so a saved change shows at once.
  useEffect(() => {
    loadedFor.current = item;
    first();
    return () => {
      loadedFor.current = {} as Item;
    };
  }, [first, item]);

  async function more() {
    if (nextBefore === null) return;
    const page = await read(nextBefore);
    if (loadedFor.current !== item) return;
    if ('error' in page) {
      onError(page);
      return;
    }
    setEntries((was) => [...was, ...page.entries]);
    setNextBefore(page.nextBefore);
  }

  async function putBack(entry: Entry, extra: Extra = {}, typing = false) {
    setBusy(true);
    onError(null);
    const end = await beside({
      name: t('item.history.putBack'),
      why: (e) => refusalText(t, e),
      order: RECORD,
      act: async ({ key, send }) => {
        const res = await send('item_history_restore', { itemId: item.id, entryId: entry.id, ...extra, idempotencyKey: key });
        return isErr(res as Err) ? { refused: res as Err } : { done: null };
      },
    });
    const body = 'refused' in end ? (end.refused as Err & Record<string, unknown>) : null;
    setBusy(false);
    setAsking(null);
    if (body === null) {
      setReasonFor(null);
      onRestored(typing ? entry.field : null);
    } else if (body.error === 'history_field_changed' && typeof body.latestEntryId === 'string') {
      setAsking({ entry, current: (body.current as Value | undefined) ?? null, alsoChanged: (body.alsoChanged as string[] | undefined) ?? [], beside: { currency: body.currency as string | undefined, unit: body.unit as string | undefined }, shown: body.latestEntryId });
    } else if (body.error === 'reason_required' && extra.reason === undefined) {
      setReason('');
      setReasonFor({ id: entry.id, extra, typing });
    } else onError(body);
  }

  /** The words of the question: always the value that goes, the value that comes, and typing that goes with it. */
  function question({ entry, current, beside, alsoChanged, shown }: Asking): string {
    const field = entry.field ?? '';
    // Both in today's currency and unit: that is what the item would read after the yes.
    const values = { field: label(field), current: words(field, current, beside), old: words(field, entry.oldValue, beside) };
    const typing = unsaved.includes(field) ? t('item.history.confirmUnsaved', values) : '';
    if (shown === undefined) return `${typing} ${t('item.history.confirmPlain', values)}`;
    const asked = alsoChanged.length > 0 ? t('item.history.confirmAlso', { ...values, also: alsoChanged.map(label).join(', ') }) : t('item.history.confirmChanged', values);
    return `${typing} ${asked}`.trim();
  }

  const label = (field: string): string => nameOf?.(field) ?? historyFieldLabel(t, field);

  function words(field: string, value: Value, beside: ReadWith): string {
    if (value !== null && value !== '') {
      if (field === 'categoryId') return categories.find((c) => c.id === value)?.name ?? t('item.history.gone');
      if (field === 'variantOfId') return items.find((i) => i.id === value)?.name ?? t('item.history.gone');
      if (field === 'revenueAccountId' || field === 'expenseAccountId') {
        const account = accounts.find((a) => a.id === value);
        return account === undefined ? t('item.history.gone') : `${account.number} ${account.name}`;
      }
    }
    return historyValueWords(t, field, value, beside);
  }

  function change(e: Entry) {
    const said = [words(e.field ?? '', e.oldValue, { currency: e.oldCurrency, unit: e.oldUnit }), words(e.field ?? '', e.newValue, { currency: e.newCurrency, unit: e.newUnit })];
    const open = whole.has(e.id);
    const of = fields?.length !== 1 ? `${label(e.field ?? '')}: ` : '';
    if (said.every((x) => x.length <= CLIP)) return `${of}${said.join(' → ')}`;
    const flip = () => setWhole((was) => new Set(open ? [...was].filter((id) => id !== e.id) : [...was, e.id]));
    return (
      <button type="button" className="item-timeline__long" aria-expanded={open} onClick={flip}>
        {of}
        {said.map((x) => (open || x.length <= CLIP ? x : clipped(x))).join(' → ')}
      </button>
    );
  }

  function who(e: Entry): string {
    if (e.actor === null) return t('item.history.unattributed');
    if (e.origin === 'release' && e.proposedBy !== null) return t('item.history.proposal', { person: names(e.actor).label });
    if (e.origin === 'rule' || e.origin === 'scheduled') return t('item.history.automatic');
    return names(e.actor).label;
  }

  const hasCreated = entries.some((e) => e.kind === 'created');
  return (
    <>
      <ul className="item-timeline" data-testid="item-history">
        {entries.map((e) => (
          <li key={e.id} className="item-timeline__row">
            <span>
              {e.field === null ? t('item.history.created') : change(e)}
              <span className="item-timeline__when">
                {[whenOf(e.at), who(e), e.reason].filter((x) => x !== null && x !== '').join(' · ')}
              </span>
            </span>
            {canManage && e.restorable && e.field !== null && (
              <IconButton
                icon="restore"
                small
                name={t('item.history.putBack')}
                context={`${label(e.field)}: ${words(e.field, e.oldValue, afterwards(e))}`}
                disabled={busy}
                onClick={() => (unsaved.includes(e.field ?? '') ? setAsking({ entry: e, current: e.newValue, beside: afterwards(e), alsoChanged: [] }) : void putBack(e))}
              />
            )}
            {reasonFor?.id === e.id && (
              <form
                className="item-timeline__reason"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (reason.trim() !== '') void putBack(e, { ...reasonFor.extra, reason: reason.trim() }, reasonFor.typing);
                }}
              >
                <input
                  className="field"
                  value={reason}
                  autoFocus
                  aria-label={t('item.history.reason')}
                  placeholder={t('item.history.reason')}
                  onChange={(event) => setReason(event.target.value)}
                />
                <IconButton icon="done" small type="submit" name={t('item.history.putBack')} context={t('item.history.reason')} disabled={busy || reason.trim() === ''} />
              </form>
            )}
          </li>
        ))}
        {loaded && failed === null && !hasCreated && nextBefore === null && (
          <li className="item-timeline__row">
            <span>
              {t('item.history.created')}
              <span className="item-timeline__when">{whenOf(item.createdAt)}</span>
            </span>
          </li>
        )}
      </ul>
      {nextBefore !== null && (
        <button type="button" className="btn btn--sm btn--ghost item-timeline__more" onClick={() => void more()}>
          {t('item.history.more')}
        </button>
      )}
      {failed !== null && <ErrorBanner error={failed} onRetry={first} context="read" />}
      {asking !== null && (
        <ConfirmDialog
          message={question(asking)}
          confirmLabel={t('item.history.putBack')}
          cancelLabel={t('item.cancel')}
          tone="plain"
          onConfirm={() => void putBack(asking.entry, asking.shown === undefined ? {} : { confirmChanged: asking.shown }, unsaved.includes(asking.entry.field ?? ''))}
          onCancel={() => setAsking(null)}
        />
      )}
    </>
  );
}
