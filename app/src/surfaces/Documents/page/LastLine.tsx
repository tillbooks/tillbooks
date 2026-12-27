/**
 * The last line of the table (P11): one field that finds articles and saved sets of lines and takes free text. Enter takes the first hit, Esc
 * makes the words text, Tab goes on to the quantity, and leaving the field stores what is in it. The new line is on screen
 * with the key, so the cursor goes on with the key, too, and nothing that is typed next waits for an answer. The words live in the
 * draft's store like those of every other field, so whoever leaves the page or issues it stores them as free text too.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';

import { VOCABULARY } from '../../../components/icons';
import { OverflowMenu } from '../../../components/OverflowMenu';
import { useT } from '../../../i18n';
import { CAP, useCan } from '../../../lib/capabilities';
import { ItemEditor } from '../../Items/ItemEditor';
import { bookToday } from '../../../lib/bookDay';
import { isErr } from '../../../lib/client';
import { useClient } from '../../../lib/client-context';
import { useKeepInView } from '../../../lib/useKeepInView';
import { useWorkspaceId } from '../../../app/workspace';
import { matchItems, pickableItems, type PickerItem } from '../ItemPicker';
import type { EditOp, Told } from './draftTypes';
import { amountText, quantityText, readSmartLine } from './figures';
import { nowhere, sinceNow } from './focus';
import { OpenWhy } from './OpenEntries';
import { usePage } from './pageContext';
import { useWidthChange } from './parts';
import { useLineSets, type LineSet } from './useLineSets';
import { lineUnit, useUnitWord } from './UnitCell';
import { isStillIn, whyId } from './useDraft';

const PlusGlyph = VOCABULARY.add.glyph;
const SearchGlyph = VOCABULARY.search.glyph;

type FormData = Pick<Parameters<typeof ItemEditor>[0], 'accounts' | 'categories'>;
export type PartKind = 'text' | 'subtotal' | 'group' | 'page_break';

/** `kept`: how many sets were kept from this page: the list is read again. */
export function LastLine({ onPart, onAdded, kept }: { onPart: (kind: PartKind) => void; onAdded: (told: Told, id: string) => void; kept: number }) {
  const t = useT();
  const word = useUnitWord();
  const client = useClient();
  const workspaceId = useWorkspaceId() as string;
  const listId = useId();
  const { draft, view, book, usual, phone, locked, focusField, act } = usePage();
  const mayCreate = useCan(CAP.manageMasterData);
  const field = useRef<HTMLTextAreaElement | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  const typed = draft.state.entries.last;
  const text = typed?.text ?? '';
  const [free, setFree] = useState(false);
  /** What is marked, by its id ('' is the free text): the sets come in above the articles when their answer arrives. */
  const [mark, setMark] = useState<string | null>(null);
  const [form, setForm] = useState<FormData | null>(null);
  /** The empty field was asked what there is (a press, the arrow down). */
  const [asked, setAsked] = useState(false);
  const [inUse, setInUse] = useState(false);

  const items = useMemo(() => pickableItems(book.items ?? []), [book.items]);
  const units = useMemo(() => [...new Set(items.map((i) => i.unit ?? '').filter((u) => u !== '').flatMap((u) => [u, word(u)]))], [items, word]);
  const reading = (words: string) => (phone ? readSmartLine(words, units, Number(bookToday().slice(0, 4))) : { quantityMilli: null, unit: null, words: words.trim(), text: words.trim(), unitPriceMinor: null });
  const read = reading(text);
  const hits = free || locked ? [] : matchItems(items, read.words, 6);
  const offerNew = !free && !locked && hits.length === 0 && mayCreate && book.items !== null && read.words !== '' && inUse;
  // The sets stand first in the list, but Enter never takes one while an article fits: what it always took, it takes still.
  const all = useLineSets(workspaceId, view, inUse && !locked && (asked || read.words !== ''), kept);
  const words = read.words.toLowerCase();
  const sets = free || locked ? [] : words === '' ? (asked ? all : []) : all.filter((s) => s.name.toLowerCase().includes(words)).slice(0, 6);
  // An article in another unit than the one that was typed is offered, never taken by itself: 2 hours are not 2 metres.
  const fits = (i: PickerItem) => read.unit === null || word(i.unit ?? '') === word(read.unit);
  const found = sets.length + hits.length;
  const usually = hits.some(fits) ? sets.length + hits.findIndex(fits) : hits.length === 0 && sets.length > 0 ? 0 : found;
  const entries = [...sets.map((s) => s.id), ...hits.map((i) => i.id), ''];
  const at = mark === null ? -1 : entries.indexOf(mark);
  const marked = at === -1 ? null : at;
  const setMarked = (n: number | null) => setMark(n === null ? null : (entries[n] ?? null));
  const active = marked ?? (read.words === '' ? -1 : usually);
  const chosen = hits[active - sets.length];
  const shown = inUse && !free && found > 0;

  const measure = useCallback(() => {
    const el = field.current;
    if (el === null) return;
    el.style.height = 'auto';
    if (el.scrollHeight > 0) el.style.height = `${el.scrollHeight + 2}px`;
  }, []);
  useLayoutEffect(measure, [measure, text]);
  useWidthChange(field, measure);

  useEffect(() => {
    if (shown && marked !== null) document.getElementById(`${listId}-${marked}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [listId, marked, shown]);

  const reset = () => {
    setAsked(false);
    setFree(false);
    setMarked(null);
  };
  /** `from`: the words that became the line. On a phone the quantity is said in the line itself: the cursor stays for the next one. */
  const goOn = async (op: EditOp, then: 'quantity' | null, item?: PickerItem, from: 'last' | undefined = 'last') => {
    reset();
    const { id, done } = draft.store.add(op, from, item === undefined ? {} : { description: item.name, unit: item.unit ?? null, taxCode: item.defaultTaxCode ?? null, priceOpen: false });
    if (then === 'quantity' && !phone) focusField(`line:${id}:quantity`);
    const answer = await done;
    if (answer.ok) onAdded(answer.told, draft.store.idOf(id));
    // Refused, its row is gone and the words stand here again.
    else if (then === 'quantity' && nowhere()) focusField('last', 'end');
  };
  const amounts = { ...(read.quantityMilli === null ? {} : { quantityMilli: read.quantityMilli }), ...(read.unitPriceMinor === null ? {} : { unitPriceMinor: read.unitPriceMinor }) };
  const take = (item: PickerItem) => void goOn({ op: 'line_add', line: { itemId: item.id, fillFromItem: true, ...amounts } }, 'quantity', item);
  /** All its lines as one act: one «Rückgängig» takes them off again. */
  const takeSet = (s: LineSet) => {
    reset();
    void act([{ op: 'saved_lines_add', lineSetId: s.id }], t(s.lineCount === 1 ? 'beleg.sets.addedOne' : 'beleg.sets.added', { n: s.lineCount }), 'last');
  };
  const takeActive = () => {
    const set = sets[active];
    if (set !== undefined) takeSet(set);
    else if (chosen !== undefined) take(chosen);
    else store('quantity');
  };
  const asText = (words: string): EditOp => {
    const r = reading(words);
    const figures = { ...(r.quantityMilli === null ? {} : { quantityMilli: r.quantityMilli }), ...(r.unitPriceMinor === null ? {} : { unitPriceMinor: r.unitPriceMinor }) };
    return { op: 'line_add', line: { description: r.text === '' ? words.trim() : r.text, taxCode: usual === '' ? null : usual, ...figures } };
  };
  // Stored later (on leaving the page) it still begins with the customer's code as it is known then.
  const making = useRef(asText);
  making.current = asText;
  const type = (words: string) => draft.store.type('last', words, (now) => [making.current(now)], 'words', { name: t('beleg.open.line') });
  const store = (then: 'quantity' | null) => {
    if (text.trim() !== '') void goOn(asText(text), then);
  };
  const openForm = async () => {
    const still = sinceNow();
    const [accounts, categories] = await Promise.all([client.call('list_accounts', { workspaceId }), client.call('item_categories_list', { workspaceId })]);
    if (!still()) return;
    was.current = text;
    setForm({
      accounts: isErr(accounts.body) ? [] : ((accounts.body.accounts as FormData['accounts']) ?? []),
      categories: isErr(categories.body) ? [] : ((categories.body.categories as FormData['categories']) ?? []),
    });
  };
  /** The words the form was opened with; what was typed after it closed is the next line's. */
  const was = useRef('');
  const made = async () => {
    const still = sinceNow();
    const known = new Set((book.items ?? []).map((i) => i.id));
    setForm(null);
    const fresh = (await book.reloadItems())?.find((i) => !known.has(i.id));
    const same = draft.store.get().entries.last?.text === was.current;
    if (fresh !== undefined) void goOn({ op: 'line_add', line: { itemId: fresh.id, fillFromItem: true, ...(same ? amounts : {}) } }, still() ? 'quantity' : null, fresh, same ? 'last' : undefined);
  };
  const keys = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || locked) return;
    if (shown && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      // The entry after the last hit is the free text, once there is one.
      setMarked(Math.min(Math.max(active + (e.key === 'ArrowDown' ? 1 : -1), 0), read.words === '' ? found - 1 : found));
    } else if (e.key === 'ArrowDown' && text === '') {
      e.preventDefault();
      setAsked(true);
    } else if (e.key === 'Enter' && !e.shiftKey) {
      if (shown && active >= 0) {
        e.preventDefault();
        takeActive();
      } else if (phone && read.words !== '') {
        e.preventDefault();
        store('quantity');
      } else if (text === '') e.preventDefault();
    } else if (e.key === 'Tab' && !e.shiftKey && text.trim() !== '') {
      e.preventDefault();
      store('quantity');
    } else if (e.key === 'Escape' && text === '' && asked) {
      e.preventDefault();
      e.stopPropagation();
      reset();
    } else if (e.key === 'Escape' && text !== '') {
      e.preventDefault();
      e.stopPropagation();
      if (shown) setFree(true);
      else {
        type('');
        reset();
      }
    }
  };
  const hold = (e: { preventDefault: () => void }) => e.preventDefault();
  const hint = locked || !inUse || text.trim() === '' || phone ? null : shown ? t('beleg.last.hits', { n: found }) : t('beleg.last.free');
  // Refused every change, the words that did not become a line stay where they were typed.
  const listed = shown || offerNew || hint !== null || (inUse && !locked && text.trim() !== '');
  useKeepInView(box, listed);
  // The bar at the foot of a phone lies over the page: the list scrolls clear of it (`scroll-margin-bottom` in page.css).
  useEffect(() => {
    if (listed && phone) box.current?.scrollIntoView?.({ block: 'nearest' });
  }, [listed, phone, found]);
  if (locked && text === '') return null;
  return (
    <div className="beleg-lw is-last">
      <div className="beleg-ln">
        <PlusGlyph size={16} className="beleg-plus" />
        <span className="beleg-last">
          <SearchGlyph size={16} />
          <textarea
            ref={field}
            rows={1}
            role="combobox"
            aria-expanded={shown}
            aria-controls={shown ? listId : undefined}
            aria-autocomplete="list"
            aria-activedescendant={shown && active >= 0 ? `${listId}-${active}` : undefined}
            data-field="last"
            aria-label={t('beleg.last.label')}
            placeholder={t('beleg.last.label')}
            value={text}
            readOnly={locked}
            aria-invalid={typed?.why != null || undefined}
            aria-describedby={typed?.why != null ? whyId('last') : undefined}
            onFocus={() => setInUse(true)}
            onClick={() => text === '' && setAsked(true)}
            onChange={(e) => {
              type(e.target.value);
              setMarked(null);
              if (e.target.value === '') setFree(false);
            }}
            onKeyDown={keys}
            onBlur={(e) => {
              // Looking something up in another window is not leaving the line.
              if (isStillIn(e)) return;
              setInUse(false);
              setAsked(false);
              // What the engine refused stays until it is changed or asked again.
              if (form === null && !locked && typed?.why == null) store(null);
            }}
          />
          {/* What the search finds hangs on the field and is as wide as it (the page picked on 24.12.2026). */}
          {listed && (
            <div ref={box} className="beleg-sug">
              {!shown && text.trim() !== '' && <p className="beleg-dim">{t('beleg.sets.none')}</p>}
              {hint !== null && <p className="beleg-dim">{hint}</p>}
              {shown && (
                <ul id={listId} role="listbox" aria-label={t(sets.length > 0 ? 'beleg.sets.list' : 'itemPicker.list')}>
                  {sets.length > 0 && (
                    <li role="presentation" className="is-cap">
                      {t('beleg.sets.title')}
                    </li>
                  )}
                  {sets.map((s, n) => (
                    <li key={s.id} id={`${listId}-${n}`} role="option" aria-selected={n === active} className={n === active ? 'is-set is-active' : 'is-set'} onMouseDown={hold} onMouseEnter={() => setMarked(n)} onClick={() => takeSet(s)}>
                      <span>
                        {s.name}
                        <span className="beleg-dim">
                          {t(s.lineCount === 1 ? 'beleg.sets.one' : 'beleg.sets.many', { n: s.lineCount })}
                        </span>
                      </span>
                      <span className="beleg-amt t-num">{s.totalMinor == null ? '' : amountText(s.totalMinor)}</span>
                    </li>
                  ))}
                  {sets.length > 0 && hits.length > 0 && (
                    <li role="presentation" className="is-cap">
                      {t('beleg.sets.articles')}
                    </li>
                  )}
                  {hits.map((i, at) => {
                    const n = sets.length + at;
                    const price = (i as PickerItem & { defaultUnitPriceMinor?: number | null }).defaultUnitPriceMinor ?? null;
                    return (
                      <li key={i.id} id={`${listId}-${n}`} role="option" aria-selected={n === active} className={n === active ? 'is-active' : undefined} onMouseDown={hold} onMouseEnter={() => setMarked(n)} onClick={() => take(i)}>
                        <span>
                          {i.name} {(i.sku ?? '') !== '' && <span className="beleg-dim">{i.sku}</span>}
                        </span>
                        <span className="beleg-dim">{word(lineUnit({} as never, i.unit))}</span>
                        <span className="beleg-amt t-num">{price === null || price === 0 ? '' : amountText(price)}</span>
                      </li>
                    );
                  })}
                  {read.words !== '' && (
                    <li id={`${listId}-${found}`} role="option" aria-selected={active === found} className={active === found ? 'is-active' : undefined} onMouseDown={hold} onMouseEnter={() => setMarked(found)} onClick={() => store('quantity')}>
                      <span>{t('beleg.last.asText', { text: read.text })}</span>
                    </li>
                  )}
                </ul>
              )}
              {offerNew && (
                <button type="button" className="beleg-o" onMouseDown={hold} onClick={() => void openForm()}>
                  <span>
                    <PlusGlyph size={16} /> {t('itemPicker.create')}
                  </span>
                </button>
              )}
            </div>
          )}
        </span>
        <span className="beleg-acts">
          {!locked && (
            <OverflowMenu
              label={t('beleg.last.more')}
              items={(['text', 'subtotal', 'group', 'page_break'] as const).map((k) => ({ key: k, label: t(`beleg.part.${k}`), onSelect: () => onPart(k) }))}
            />
          )}
        </span>
      </div>
      <OpenWhy keys={['last']} />
      {phone && (read.quantityMilli !== null || read.unitPriceMinor !== null) && (
        <p className="beleg-read" role="status">
          {read.quantityMilli !== null && (
            <span>
              <b className="t-num">{quantityText(read.quantityMilli)}</b> {shown && chosen !== undefined ? word(chosen.unit ?? '') : ''}
            </span>
          )}
          <b>{(shown ? chosen?.name : undefined) ?? read.text}</b>
          {read.unitPriceMinor !== null && <span className="t-num">{amountText(read.unitPriceMinor)}</span>}
        </p>
      )}
      {form !== null && (
        <ItemEditor
          mode="create"
          workspaceId={workspaceId}
          accounts={form.accounts}
          categories={form.categories}
          vatCodes={book.taxCodes as unknown as Parameters<typeof ItemEditor>[0]['vatCodes']}
          baseCurrency={book.baseCurrency}
          onClose={() => {
            setForm(null);
            focusField('last', 'end');
          }}
          onSaved={() => void draft.store.during(made())}
        />
      )}
    </div>
  );
}
