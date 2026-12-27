/** The question as a sentence: each word that can be another one is a control in it, and the price follows at once. */
import { useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react';

import { PickerButton, type ComboboxOption } from '../../components/AccountCombobox';
import { DateField } from '../../components/DateField';
import { Select } from '../../components/Select';
import { Tooltip } from '../../components/Tooltip';
import { useI18n } from '../../i18n';
import { parseQtyToMilli } from '../Items/model';
import { unitWord } from '../Items/page/itemFields';
import { qtyWords, type Question } from './question';

const EVERYBODY = 'all';
/** A pause in typing asks the question; leaving the field and Enter ask it at once. */
const PAUSE = 350;

export interface SentenceProps {
  question: Question;
  items: readonly { id: string; name: string; sku?: string | null }[];
  customers: readonly { id: string; name: string }[];
  /** The units the item can be asked in; the first is its main unit. */
  units: readonly string[];
  /** The unit that is asked. */
  unit: string | null;
  /** The day the answer is for. */
  day: string;
  onAsk: (change: Partial<Question>, typed?: boolean) => void;
  /** The quantity in the field is not the one that was asked: still being typed, or none at all. */
  onOpen: (open: 'typed' | 'bad' | null) => void;
  /** The answer: it stands at the end of the last line. */
  children?: ReactNode;
}

/** A name with its dots shows itself whole on hover and focus; one that is not cut says nothing twice. */
function Whole({ name, children }: { name: string; children: ReactElement }) {
  const [cut, setCut] = useState(false);
  const look = (e: { currentTarget: HTMLElement }) => {
    const words = e.currentTarget.querySelector('.picker-trigger__value');
    setCut(words !== null && words.scrollWidth > words.clientWidth);
  };
  return (
    <span className="prices-name" onPointerEnter={look} onFocus={look}>
      <Tooltip content={cut ? name : ''} suppressed={!cut}>
        {children}
      </Tooltip>
    </span>
  );
}

function Quantity({ milli, onAsk, onOpen }: { milli: number; onAsk: (milli: number) => void; onOpen: SentenceProps['onOpen'] }) {
  const { t } = useI18n();
  const [text, setText] = useState(qtyWords(milli));
  const read = parseQtyToMilli(text);
  const good = read !== null && read > 0;
  const open = !good ? 'bad' : read !== milli ? 'typed' : null;
  useEffect(() => onOpen(open), [open, onOpen]);
  const held = useRef(milli);
  // Another question from elsewhere (a row, «Zurück»): its quantity. What is being typed stays as it is typed.
  useEffect(() => {
    if (held.current !== milli) setText(qtyWords(milli));
    held.current = milli;
  }, [milli]);
  const ask = () => {
    if (!good || read === held.current) return;
    held.current = read;
    onAsk(read);
  };
  const now = useRef(ask);
  now.current = ask;
  useEffect(() => {
    const later = setTimeout(() => now.current(), PAUSE);
    return () => clearTimeout(later);
  }, [text]);
  return (
    <span className="prices-qty">
      <input
        className="prices-word prices-word--qty"
        inputMode="decimal"
        autoComplete="off"
        aria-label={t('prices.ask.quantity')}
        aria-invalid={!good || undefined}
        aria-describedby={good ? undefined : 'prices-qty-bad'}
        // Room for what is typed, and beside it the field's own padding and edge: in `ch` alone two digits were cut.
        style={{ width: `calc(${Math.max(2, text.length) + 0.5}ch + 2 * var(--t-space-1) + 2px)` }}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onFocus={(e) => e.target.select()}
        onBlur={() => {
          ask();
          if (good) setText(qtyWords(read));
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') ask();
        }}
      />
      {good ? null : (
        <span className="prices-bad" id="prices-qty-bad" role="alert">
          {t('prices.ask.noQuantity')}
        </span>
      )}
    </span>
  );
}

export function Sentence({ question: q, items, customers, units, unit, day, onAsk, onOpen, children }: SentenceProps) {
  const { t } = useI18n();
  const who = useMemo<ComboboxOption[]>(() => [{ id: EVERYBODY, label: t('prices.ask.everybody') }, ...customers.map((c) => ({ id: c.id, label: c.name }))].map((o) => ({ ...o, current: o.id === (q.contact ?? EVERYBODY) })), [customers, q.contact, t]);
  const what = useMemo<ComboboxOption[]>(() => items.map((i) => ({ id: i.id, label: i.name, ...(i.sku === null || i.sku === undefined || i.sku === '' ? {} : { meta: i.sku, keywords: i.sku }), current: i.id === q.item })), [items, q.item]);
  const customer = customers.find((c) => c.id === q.contact);
  const item = items.find((i) => i.id === q.item);
  const whoName = q.contact === null ? t('prices.ask.everybody') : (customer?.name ?? t('prices.ask.pickWho'));
  const itemName = item?.name ?? t('prices.ask.pickItem');
  const words: Record<string, ReactNode> = {
    who: (
      <Whole name={whoName}>
        <PickerButton className={`prices-word${q.contact !== null && customer === undefined ? ' is-open' : ''}`} label={`${t('prices.ask.who')}: ${whoName}`} options={who} value={q.contact ?? EVERYBODY} searchLabel={t('prices.ask.searchWho')} noMatchLabel={t('prices.ask.none')} onChange={(id) => onAsk({ contact: id === EVERYBODY ? null : id })}>
          {whoName}
        </PickerButton>
      </Whole>
    ),
    quantity: <Quantity milli={q.milli} onAsk={(milli) => onAsk({ milli }, true)} onOpen={onOpen} />,
    unit:
      units.length > 1 ? (
        <Select className={`prices-word prices-word--unit${unit !== null && !units.includes(unit) ? ' is-open' : ''}`} ariaLabel={t('prices.ask.unit')} value={unit ?? units[0]!} options={units.map((u) => ({ value: u, label: unitWord(t, u) }))} placeholder={unitWord(t, unit)} popMinWidth={160} onChange={(u) => onAsk({ unit: u })} />
      ) : unitWord(t, unit ?? units[0]) === '' ? null : (
        // Until the first answer nobody knows in which unit this item is sold: its room, without a word.
        <span className="prices-plain" {...(unit === null ? { 'aria-hidden': true, 'data-unknown': true } : {})}>
          {unitWord(t, unit ?? units[0])}
        </span>
      ),
    item: (
      <Whole name={itemName}>
        <PickerButton className={`prices-word${item === undefined ? ' is-open' : ''}`} label={`${t('prices.ask.item')}: ${itemName}`} options={what} value={q.item ?? ''} searchLabel={t('prices.ask.searchItem')} noMatchLabel={t('prices.ask.none')} onChange={(id) => onAsk({ item: id, unit: null })}>
          {itemName}
        </PickerButton>
      </Whole>
    ),
    day: <DateField className="prices-word--day" ariaLabel={t('prices.ask.day')} value={q.at ?? day} onChange={(at) => onAsk({ at })} />,
  };
  // The order of the words is the language's: the sentence stands whole in the messages, its places are filled here.
  const parts = t(q.contact === null ? 'prices.ask.all' : 'prices.ask.one')
    // What belongs together stays on one line: «zahlt für 3 Bund», «am 23.12.2026».
    .match(/[^{]*\{\w+\}(?: \{unit\})?/g)!
    .map((part) => {
      const [before = '', place = '', , unitPlace] = part.split(/[{}]/);
      return (
        <span className="prices-part" key={place}>
          {before.trim()} {words[place]} {unitPlace === undefined ? null : words[unitPlace]}
        </span>
      );
    });
  return (
    <div className="prices-sentence" role="group" aria-label={t('prices.ask.label')}>
      {parts.slice(0, -1)}
      <div className="prices-end">
        {parts.at(-1)}
        {children}
      </div>
    </div>
  );
}
