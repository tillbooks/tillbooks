/** One unit of the item in the table, and what it opens to: its sizes by day, one step in. */
import { useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { ChevronDownGlyph, ChevronRightGlyph, PlusGlyph } from '../../../../components/icons';
import { DateField } from '../../../../components/DateField';
import { IconButton } from '../../../../components/IconButton';
import { formatDate, formatPrefsNow, parseDateAs, useT } from '../../../../i18n';
import { bookToday } from '../../../../lib/bookDay';
import { useHome } from '../parts/ItemRoom';
import { unitWord } from '../parts/qty';
import type { UnitActs } from './acts';
import { Box, DayBox, Entry, goOn } from './Box';
import { changeOn, dayAfter, dayBefore, nextFreeDay, past, planned, readGtin, readName, readSize, same, sizeOn, sizeText, type Size, type Unit } from './model';
import { inWords, sizeIn } from './words';

/** How the table stands: which columns have room, and what the person shows. */
export interface Look {
  /** Room for the words and the bar code in columns of their own. */
  wide: boolean;
  words: boolean;
  codes: boolean;
  old: boolean;
  onOld: (show: boolean) => void;
  canEdit: boolean;
}
export const columnsOf = (at: Look): number => 3 + (at.wide && at.words ? 1 : 0) + (at.wide && at.codes ? 1 : 0);

/** A day typed: ISO, or the words for what is wrong with it. */
function useReadDay(): (text: string, taken: readonly string[]) => { day: string } | { slip: string } {
  const t = useT();
  return (text, taken) => {
    const format = formatPrefsNow().dateFormat;
    // A day is typed in full, with its four-digit year: «1.3.27» says how, a day the calendar has not says so.
    const whole = /^\s*(\d{1,2}[./-]\d{1,2}[./-]\d{4}|\d{4}-\d{1,2}-\d{1,2})\s*$/.test(text);
    const day = whole ? (parseDateAs(text, format) ?? parseDateAs(text, 'iso')) : null;
    if (day === null) return { slip: whole ? t('itemEinheiten.slip.no_day') : t(`date.placeholder.${format}`) };
    if (day <= bookToday()) return { slip: t('itemEinheiten.slip.past') };
    return taken.includes(day) ? { slip: t('itemEinheiten.slip.day_taken') } : { day };
  };
}

/** Left altogether: the cursor is neither in this row nor in the calendar it opened. */
const left = (e: FocusEvent<HTMLElement>): boolean => {
  const to = e.relatedTarget as Element | null;
  return !(to !== null && (e.currentTarget.contains(to) || to.closest('.date-calendar') !== null));
};
const escapes = (e: KeyboardEvent, go: () => void) => {
  if (e.key !== 'Escape') return;
  e.preventDefault();
  e.stopPropagation();
  go();
};

export function UnitRow({ u, starts, units, stock, today, day, at, acts, uses, onUses }: { u: Unit; /** It stands open when the page is opened. */ starts: boolean; units: readonly Unit[]; stock: string; today: string; /** The next day a size changes. */ day: string | null; at: Look; acts: UnitActs; uses: ReactNode; /** What needs the unit, or why it stays; both absent: nothing is said any more. */ onUses: (uses: string[] | null, why?: string, counts?: Readonly<Record<string, number>>) => void }) {
  const held = uses !== null;
  const t = useT();
  const home = useHome();
  const readDay = useReadDay();
  const [open, setOpen] = useState(starts);
  const [fresh, setFresh] = useState(false);
  const name = unitWord(t, u.unit);
  const main = unitWord(t, stock);
  const now = sizeOn(u, today);
  const since = changeOn(u, today);
  const next = planned(u, today);
  const old = past(u, today);
  const n = columnsOf(at);
  const [inColumn, codeColumn] = [at.wide && at.words, at.wide && at.codes];
  const measure = <span className="ieu-unit">{main}</span>;

  const words = at.words ? inWords(t, units, u, today, stock) : '';
  const later = day === null ? '' : inWords(t, units, u, day, stock);
  // A closed row says that its size changes; an open one shows it. One that is only counted anew says that.
  const coming = next[0] !== undefined ? (open ? '' : `${t('itemEinheiten.from', { day: formatDate(next[0].validFrom) })} ${sizeIn(t, next[0], stock)}`) : day !== null && inColumn && later !== inWords(t, units, u, today, stock) ? `${t('itemEinheiten.from', { day: formatDate(day) })} ${later}` : '';
  const notes = [words, coming].filter((x) => x !== '');

  const sizeStore = (of: (x: Unit) => Size, go: (saw: Unit, to: Size, stands: () => boolean) => Promise<string | null>) => (text: string, saw: Unit, stands: () => boolean) => {
    const to = readSize(text);
    if ('slip' in to) return t(`itemEinheiten.slip.${to.slip}`);
    return same(to, of(saw)) ? null : go(saw, to, stands);
  };
  const size = (key: string, label: string, day: string, go: (saw: Unit, to: Size, stands: () => boolean) => Promise<string | null>) => {
    const of = (x: Unit) => sizeOn(x, day);
    const text = sizeText(of(u));
    return at.canEdit ? <Box at={key} col="size" width="size" numeric label={label} value={text} seen={u} store={sizeStore(of, go)} /> : <span className="t-num">{text}</span>;
  };
  const code = at.canEdit ? (
    <Box
      at={`code:${u.unit}`}
      col="code"
      width="code"
      numeric
      label={t('itemEinheiten.codeOf', { unit: name })}
      value={u.gtin ?? ''}
      seen={u}
      store={(text, saw, stands) => {
        const to = readGtin(text);
        return 'slip' in to ? t('itemEinheiten.slip.gtin') : to.gtin === saw.gtin ? null : acts.code(saw, to.gtin, stands);
      }}
    />
  ) : (
    <span className="t-num">{u.gtin ?? ''}</span>
  );
  const sub = (key: string, when: ReactNode, holds: ReactNode, said = '', end: ReactNode = null) => (
    <tr key={key} className="ieu-sub">
      <td>{when}</td>
      <td className="ieu-size">
        {holds}
        {at.wide ? measure : null}
      </td>
      {inColumn ? <td className="ieu-dim ieu-words">{said}</td> : null}
      {codeColumn ? <td /> : null}
      <td className="ieu-x">{end}</td>
    </tr>
  );

  return (
    <>
      <tr data-unit={u.unit}>
        <th scope="row">
          <span className="ieu-name">
            <button type="button" className="ieu-open" aria-expanded={open} onClick={() => setOpen(!open)}>
              <span className="visually-hidden">{t('itemEinheiten.sizesOf', { unit: name })}</span>
              {open ? <ChevronDownGlyph size={16} /> : <ChevronRightGlyph size={16} />}
            </button>
            <span>
              {name}
              {(inColumn ? [] : notes).map((x) => (
                <span key={x} className="ieu-dim ieu-under">
                  {x}
                </span>
              ))}
            </span>
          </span>
        </th>
        <td className="ieu-size">
          {size(`size:${u.unit}`, t('itemEinheiten.holds', { unit: name, main }), today, acts.resize)}
          {at.wide ? measure : null}
        </td>
        {inColumn ? (
          <td className="ieu-dim ieu-words">
            {notes.map((x) => (
              <span key={x}>{x}</span>
            ))}
          </td>
        ) : null}
        {codeColumn ? <td>{code}</td> : null}
        <td className="ieu-x">
          {!at.canEdit ? null : (
            <IconButton
              icon="close"
              small
              quiet={false}
              name={t('itemEinheiten.removeOf', { what: name })}
              context=""
              onClick={() =>
                held
                  ? onUses(null)
                  : void acts.remove(u).then((no) => {
                      if (no === null) home();
                      else if ('uses' in no) onUses(no.uses, undefined, no.counts);
                      else onUses(null, no.why);
                    })
              }
            />
          )}
        </td>
      </tr>
      {uses === null ? null : (
        <tr className="ieu-sub">
          <td colSpan={n}>{uses}</td>
        </tr>
      )}
      {!open ? null : (
        <>
          {at.old ? old.map((o) => sub(`old ${o.until}`, <span className="ieu-dim">{t('itemEinheiten.until', { day: formatDate(o.until) })}</span>, <span className="t-num ieu-dim">{sizeText(o)}</span>)) : null}
          {since === null ? null : sub('since', <span className="ieu-dim">{t('itemEinheiten.since', { day: formatDate(since.validFrom) })}</span>, <span className="t-num">{sizeText(now)}</span>)}
          {next.map((c) =>
            sub(
              c.validFrom,
              at.canEdit ? (
                <span className="ieu-day">
                  {t('itemEinheiten.ab')}
                  <DayBox
                    at={`day:${u.unit}:${c.validFrom}`}
                    label={t('itemEinheiten.dayOf', { unit: name })}
                    day={c.validFrom}
                    seen={u}
                    min={dayAfter(today)}
                    store={(text, saw, stands) => {
                      const to = readDay(text, next.filter((x) => x !== c).map((x) => x.validFrom));
                      return 'slip' in to ? to.slip : to.day === c.validFrom ? null : acts.move(saw, c.validFrom, to.day, stands);
                    }}
                  />
                </span>
              ) : (
                t('itemEinheiten.from', { day: formatDate(c.validFrom) })
              ),
              size(`size:${u.unit}:${c.validFrom}`, t('itemEinheiten.holdsFrom', { unit: name, main, day: formatDate(c.validFrom) }), c.validFrom, (saw, to, stands) => acts.plan(saw, c.validFrom, to, stands)),
              at.words ? inWords(t, units, u, c.validFrom, stock) : '',
              at.canEdit ? (
                <IconButton icon="close" small quiet={false} name={t('itemEinheiten.removeOf', { what: `${name} ${t('itemEinheiten.from', { day: formatDate(c.validFrom) })}` })} context="" onClick={() => void acts.unplan(u, c.validFrom).then((why) => (why === null ? home() : onUses(null, why)))} />
              ) : null,
            ),
          )}
          {codeColumn || !at.codes || (!at.canEdit && u.gtin === null) ? null : (
            <tr className="ieu-sub">
              <td colSpan={n}>
                <span className="ieu-day">
                  <span className="ieu-dim">{t('itemEinheiten.code')}</span>
                  {code}
                </span>
              </td>
            </tr>
          )}
          {fresh ? <NewSize u={u} stock={stock} at={at} taken={next.map((c) => c.validFrom)} first={nextFreeDay(units, today)} min={dayAfter(today)} acts={acts} onEnd={() => (setFresh(false), home())} /> : null}
          {at.canEdit && !fresh ? (
            <tr className="ieu-sub ieu-more">
              <td colSpan={n}>
                <button type="button" className="ieu-add" onClick={() => setFresh(true)}>
                  <PlusGlyph size={16} />
                  {t('itemEinheiten.newSize')}
                </button>
                {old.length === 0 ? null : (
                  <button type="button" className="ieu-add" aria-expanded={at.old} onClick={() => at.onOld(!at.old)}>
                    <ChevronDownGlyph size={16} />
                    {t(at.old ? 'itemEinheiten.hideOld' : 'itemEinheiten.showOld')}
                  </button>
                )}
              </td>
            </tr>
          ) : null}
        </>
      )}
    </>
  );
}

/** A size from a day on: stored when the row is left with both, or with Enter. */
function NewSize({ u, stock, at, taken, first, min, acts, onEnd }: { u: Unit; stock: string; at: Look; taken: readonly string[]; first: string; min: string; acts: UnitActs; onEnd: () => void }) {
  const t = useT();
  const readDay = useReadDay();
  const [day, setDay] = useState(formatDate(first));
  const [size, setSize] = useState('');
  const [slip, setSlip] = useState<{ day?: string; size?: string }>({});
  const now = useRef({ day, size, busy: false });
  now.current.size = size;
  const name = unitWord(t, u.unit);
  const main = unitWord(t, stock);
  const put = async () => {
    if (now.current.busy || now.current.size.trim() === '') return;
    const [d, s] = [readDay(now.current.day, taken), readSize(now.current.size)];
    if ('slip' in d) return setSlip({ day: d.slip });
    if ('slip' in s) return setSlip({ size: t(`itemEinheiten.slip.${s.slip}`) });
    if (same(s, sizeOn(u, dayBefore(d.day)))) return setSlip({ size: t('itemEinheiten.slip.as_before') });
    now.current.busy = true;
    const why = await acts.start(u, d.day, s);
    now.current.busy = false;
    if (why === null) onEnd();
    else setSlip({ size: why });
  };
  return (
    <tr className="ieu-sub" onBlur={(e) => left(e) && void put()} onKeyDown={(e) => escapes(e, onEnd)}>
      <td>
        <span className="ieu-day">
          {t('itemEinheiten.ab')}
          <span className="ieu-box" data-width="day">
            <DateField
              value={parseDateAs(day, formatPrefsNow().dateFormat)}
              min={min}
              ariaLabel={t('itemEinheiten.dayOf', { unit: name })}
              invalid={slip.day !== undefined}
              onChange={() => undefined}
              typed={{
                text: day,
                name: `new-day:${u.unit}`,
                onText: (text) => {
                  now.current.day = text;
                  setDay(text);
                  setSlip({});
                },
                onFocus: () => undefined,
                onBlur: () => undefined,
                onDone: () => void put(),
                onBack: undefined,
              }}
            />
            {slip.day === undefined ? null : (
              <span role="alert" className="ieu-box__why">
                {slip.day}
              </span>
            )}
          </span>
        </span>
      </td>
      <td className="ieu-size">
        <Entry
          at={`new-size:${u.unit}`}
          col="new"
          width="size"
          numeric
          autoFocus
          label={t('itemEinheiten.newHolds', { unit: name, main })}
          text={size}
          slip={slip.size ?? null}
          onText={(text) => {
            setSize(text);
            setSlip({});
          }}
          onKeyDown={(e) => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            void put();
          }}
        />
        {at.wide ? <span className="ieu-unit">{main}</span> : null}
      </td>
      {at.wide && at.words ? <td /> : null}
      {at.wide && at.codes ? <td /> : null}
      <td className="ieu-x">
        <IconButton icon="close" small quiet={false} name={t('itemEinheiten.leave')} context="" onMouseDown={(e) => e.preventDefault()} onClick={onEnd} />
      </td>
    </tr>
  );
}

/** One more unit: its name and what it holds. */
export function NewUnit({ units, stock, at, acts, onEnd }: { units: readonly Unit[]; stock: string; at: Look; acts: UnitActs; onEnd: () => void }) {
  const t = useT();
  const main = unitWord(t, stock);
  const [now, set] = useState({ name: '', size: '' });
  const [slip, setSlip] = useState<{ name?: string; size?: string }>({});
  const busy = useRef(false);
  const row = useRef<HTMLTableRowElement>(null);
  const taken = [stock, main, ...units.flatMap((u) => [u.unit, unitWord(t, u.unit)])];
  const naming = (): { name: string } | { slip: string } => {
    const read = readName(now.name, taken);
    return 'name' in read ? read : { slip: t(`itemEinheiten.slip.name_${read.slip}`) };
  };
  const put = async (asked: boolean) => {
    if (busy.current || (now.name.trim() === '' && now.size.trim() === '')) return;
    const [name, size] = [naming(), readSize(now.size)];
    if ('slip' in name) {
      // «Name fehlt»: the cursor goes where it is missing.
      if (asked) row.current?.querySelector<HTMLInputElement>('input[data-at="new-name"]')?.focus();
      return setSlip({ name: name.slip });
    }
    // Left with the name alone: the row waits for its size.
    if ('slip' in size) return size.slip === 'missing' && !asked ? undefined : setSlip({ size: t(`itemEinheiten.slip.${size.slip}`) });
    busy.current = true;
    const why = await acts.add(name.name, size);
    busy.current = false;
    if (why === null) onEnd();
    else setSlip({ name: why });
  };
  /** The first Escape takes back what could not be stored, the next one the row. */
  const back = () => {
    if (slip.name === undefined && slip.size === undefined) return onEnd();
    set({ name: slip.name === undefined ? now.name : '', size: slip.size === undefined ? now.size : '' });
    setSlip({});
  };
  const type = (part: 'name' | 'size') => (text: string) => {
    set({ ...now, [part]: text });
    setSlip({});
  };
  return (
    <tr ref={row} onBlur={(e) => left(e) && void put(false)} onKeyDown={(e) => escapes(e, back)}>
      <td>
        <span className="ieu-name">
          <span className="ieu-open" />
          <Entry
            at="new-name"
            col="unit"
            width="name"
            autoFocus
            label={t('itemEinheiten.newName')}
            placeholder={t('itemEinheiten.newExample')}
            text={now.name}
            slip={slip.name ?? null}
            onText={type('name')}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return;
              e.preventDefault();
              if (now.name.trim() === '' && now.size.trim() === '') return;
              const read = naming();
              if ('slip' in read) setSlip({ name: read.slip });
              else if (now.size.trim() === '') goOn(e.currentTarget);
              else void put(true);
            }}
          />
        </span>
      </td>
      <td className="ieu-size">
        <Entry
          at="new-holds"
          col="unit"
          width="size"
          numeric
          label={t('itemEinheiten.newContent', { main })}
          text={now.size}
          slip={slip.size ?? null}
          onText={type('size')}
          onKeyDown={(e) => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            void put(true);
          }}
        />
        {at.wide ? <span className="ieu-unit">{main}</span> : null}
      </td>
      {at.wide && at.words ? <td /> : null}
      {at.wide && at.codes ? <td /> : null}
      <td className="ieu-x">
        <IconButton icon="close" small quiet={false} name={t('itemEinheiten.leave')} context="" onMouseDown={(e) => e.preventDefault()} onClick={onEnd} />
      </td>
    </tr>
  );
}

/** What still needs a unit, with the way to it. */
export function Uses({ uses, counts, doors }: { uses: readonly string[]; counts: Readonly<Record<string, number>>; doors: Readonly<Record<string, string | (() => void) | null>> }) {
  const t = useT();
  // The three places a Serie keeps lines in are one use to whoever reads it.
  // And the three places a price stands in (the item's own, a list, a group) are «Preise».
  const PRICES = ['price_list_item', 'price_list_group_price', 'item.unit_price'];
  const one = (x: string) => (x.startsWith('recurring_schedule') ? 'recurring_schedule' : PRICES.includes(x) ? 'price_list_item' : x);
  const ORDER = ['price_list_item', 'document_line', 'so_line', 'sales_agreement_line', 'recurring_schedule', 'requisition_line', 'item.unit_purchase', 'item.unit_ship', 'item.unit_sales'];
  const rank = (x: string) => (ORDER.includes(x) ? ORDER.indexOf(x) : ORDER.length - 1);
  const named = [...new Set(uses.map(one))].sort((a, b) => rank(a) - rank(b));
  return (
    <span className="ieu-uses">
      <span role="alert">{t('itemEinheiten.needed')}</span>
      {named.map((x) => {
        // A Serie counts once, in whichever of its three places the line stands.
        const serie = Math.max(0, ...Object.entries(counts).filter(([k]) => k === x || k.startsWith(`${x}.`)).map(([, v]) => v));
        const n = x === 'price_list_item' ? (counts.price_list_item ?? 0) + (counts.price_list_group_price ?? 0) + (uses.includes('item.unit_price') ? 1 : 0) : x.startsWith('item.') ? 0 : serie;
        const word = `${t(`itemEinheiten.use.${x.replace('.', '_')}`)}${n > 0 ? `\u00a0${n}` : ''}`;
        const to = doors[x] ?? null;
        return to === null ? <span key={x}>{word}</span> : typeof to === 'string' ? <Link key={x} className="ieu-link" to={to}>{word}</Link> : <button key={x} type="button" className="ieu-link" onClick={to}>{word}</button>;
      })}
    </span>
  );
}
