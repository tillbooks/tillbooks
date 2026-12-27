/** One field per unit: type into any, the others follow, today or from a planned day. Nothing is stored. */
import { useRef, useState } from 'react';
import { flushSync } from 'react-dom';

import { Segmented } from '../../../../components/Segmented';
import { formatDate, useT } from '../../../../i18n';
import { unitWord } from '../parts/qty';
import { Entry, goOn } from './Box';
import { ONE, bySize, daysAhead, nameOf, readSize, sizeOn, type Size, type Unit } from './model';
import { about } from './words';

export function Convert({ units, stock, today }: { units: readonly Unit[]; stock: string; today: string }) {
  const t = useT();
  const days = daysAhead(units, today);
  const [asked, setDay] = useState(today);
  const day = days.includes(asked) ? asked : today;
  const down = bySize(units, day).reverse();
  const names = [...down.map((u) => u.unit), stock];
  const [read, setRead] = useState<{ unit: string; amount: Size }>({ unit: '', amount: ONE });
  const from = names.includes(read.unit) ? read : { unit: names[0] as string, amount: ONE };
  /** What is typed right now, and the field it is typed in; a number in it moves the others at once. */
  const [draft, setDraft] = useState<{ unit: string; text: string } | null>(null);
  /** What stood there before this typing: it comes back when what is typed is no number, and with Escape. */
  const before = useRef(read);
  const end = (back: boolean) => {
    if (back) setRead(before.current);
    setDraft(null);
  };
  const wrong = draft !== null && 'slip' in readSize(draft.text);
  const size = (name: string): Size => {
    const u = down.find((x) => x.unit === name);
    return u === undefined ? ONE : sizeOn(u, day);
  };
  const held = size(from.unit);
  const shown = (name: string): string => {
    if (draft?.unit === name) return draft.text;
    // What is typed is no number: the other fields have nothing to say.
    if (wrong) return '';
    const of = size(name);
    return about(from.amount.num * held.num * of.den, from.amount.den * held.den * of.num);
  };
  return (
    <div className="ieu-sum" role="group" aria-label={t('itemEinheiten.convert')}>
      {names.map((name, i) => (
        <span key={name} className="ieu-pair">
          {i === 0 ? null : <span className="ieu-eq">=</span>}
          <Entry
            at={`sum:${name}`}
            col="sum"
            width="sum"
            numeric
            label={t('itemEinheiten.convertIn', { unit: unitWord(t, name) })}
            text={shown(name)}
            slip={wrong && draft?.unit === name ? '' : null}
            dirty={false}
            onText={(text) => {
              const amount = readSize(text);
              if (draft === null) before.current = read;
              setDraft({ unit: name, text });
              if (!('slip' in amount)) setRead({ unit: name, amount });
            }}
            onBlur={() => draft !== null && end(wrong)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' && e.key !== 'Escape') return;
              if (e.key === 'Escape' && draft === null) return;
              e.preventDefault();
              e.stopPropagation();
              const el = e.currentTarget;
              flushSync(() => draft !== null && end(wrong || e.key === 'Escape'));
              if (e.key === 'Enter' && !wrong) goOn(el);
              else el.select();
            }}
          />
          {nameOf(unitWord(t, name), shown(name) === '1' ? 1 : 2)}
        </span>
      ))}
      {days.length === 0 ? null : (
        <>
          <span className="ieu-gap" />
          <Segmented label={t('itemEinheiten.convertOn')} value={day} onChange={setDay} options={[{ value: today, label: t('itemEinheiten.today') }, ...days.map((d) => ({ value: d, label: t('itemEinheiten.from', { day: formatDate(d) }) }))]} />
        </>
      )}
    </div>
  );
}
