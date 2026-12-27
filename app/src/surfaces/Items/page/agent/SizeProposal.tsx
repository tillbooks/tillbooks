/** A new size as a proposal in the talk: what it changes, and the two ways on. Only «Übernehmen» writes, with the size shown here as the one seen. */
import { useRef, useState } from 'react';

import { formatDate, useT } from '../../../../i18n';
import type { UnitActs } from '../einheiten/acts';
import { sizeText } from '../einheiten/model';
import { unitWord } from '../parts/qty';
import type { SizeOrder } from './sizeOrder';
import './proposal.css';

export function SizeProposal({ order, stock, acts }: { order: SizeOrder; stock: string; acts: Pick<UnitActs, 'plan' | 'start'> }) {
  const t = useT();
  const [now, setNow] = useState<{ at: 'open' | 'busy' | 'taken' | 'left' } | { at: 'refused'; why: string }>({ at: 'open' });
  const { unit, day, from, to } = order;
  const root = useRef<HTMLDivElement>(null);
  // The buttons go with the answer: the field of the agent has the focus again.
  const onEnd = () => root.current?.closest('aside')?.querySelector<HTMLInputElement>('form input')?.focus();
  const take = async () => {
    setNow({ at: 'busy' });
    const known = unit.changes?.some((c) => c.validFrom === day) === true;
    const why = await (known ? acts.plan(unit, day, to) : acts.start(unit, day, to));
    setNow(why === null ? { at: 'taken' } : { at: 'refused', why });
    onEnd();
  };
  const open = now.at === 'open' || now.at === 'busy';
  return (
    <div ref={root}>
      {now.at === 'taken' || now.at === 'left' ? null : <p className="iask-size">
        {t('itemAsk.size.label', { unit: unitWord(t, unit.unit), day: formatDate(day) })}:
        <br />
        {sizeText(from)} → <b>{sizeText(to)}</b> {unitWord(t, stock)}
      </p>}
      {open ? (
        <div className="iask-acts">
          <button type="button" className="btn btn--primary btn--sm" disabled={now.at === 'busy'} onClick={() => void take()}>
            {t('itemAsk.size.take')}
          </button>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            disabled={now.at === 'busy'}
            onClick={() => {
              setNow({ at: 'left' });
              onEnd();
            }}
          >
            {t('itemAsk.size.leave')}
          </button>
        </div>
      ) : (
        <p className={now.at === 'refused' ? 'iask-below' : 'iask-dim'}>{now.at === 'refused' ? now.why : t(now.at === 'taken' ? 'itemAsk.size.taken' : 'itemAsk.size.left')}</p>
      )}
    </div>
  );
}
