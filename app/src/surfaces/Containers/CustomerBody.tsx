/**
 * One customer opened in a list, one act at a time: the body of the views «Nach Kunde» and «Übersichtstafel»
 * (`containers.view`), which the owner was shown beside «Rücknahme» on 25.12.2026.
 */
import { Segmented } from '../../components/Segmented';
import { useT } from '../../i18n';
import { plainNumber } from '../../lib/plainNumber';
import { Act, BackAct, Decline, KeepAct, KeepDay, KeepTax, Said, Slip, TooMany, Typed, Warnings, readSlip, type SlipProps } from './Slip';
import { EMPTY_ENTRY, amount, pricesOf } from './containers';
import type { ReactNode } from 'react';

export type BodyAct = 'back' | 'lost' | 'history';

export function CustomerBody({ slip: p, act, onAct, history }: { slip: SlipProps; act: BodyAct; onAct: (act: BodyAct) => void; history: ReactNode }) {
  const t = useT();
  const cur = t('containers.cur');
  const pick = (next: BodyAct) => {
    // Only what is in view is counted: the other act starts empty.
    if (next !== 'history' && next !== act) p.onEntry({ ...EMPTY_ENTRY, day: p.entry.day, tax: p.entry.tax });
    onAct(next);
  };
  const choice = (
    <div className="containers__pick">
      <Segmented
        label={t('containers.body.what')}
        value={act}
        onChange={pick}
        options={[
          { value: 'back', label: t('containers.col.back') },
          { value: 'lost', label: t('containers.col.lost') },
          { value: 'history', label: t('containers.tab.history') },
        ]}
      />
    </div>
  );
  if (act === 'history') return <>{choice}{history}</>;
  if (p.asOf !== null || p.customer.held.length === 0) return <>{choice}<Slip {...p} /></>;
  const r = readSlip(p);
  const side = act === 'back' ? r.back : r.lost;
  const planned = act === 'back' ? (r.back?.notes.flatMap((n) => n.lines) ?? []) : (r.lost?.lines ?? []);
  const worth = (itemId: string): string => {
    const lines = planned.filter((l) => l.itemId === itemId);
    return lines.length === 0 ? '' : amount(lines.reduce((n, l) => n + l.amountMinor, 0));
  };
  const prices = (itemId: string): string =>
    pricesOf(p.detail, itemId)
      .map((x, i, l) => t(`containers.body.at.${l.length === 1 ? 'only' : i === 0 ? 'first' : 'then'}`, { n: plainNumber(x.qty), price: `${cur} ${amount(x.unitMinor)}` }))
      .join(', ');
  const all = () => p.onEntry({ ...p.entry, [act]: Object.fromEntries(p.customer.held.filter((h) => h.free > 0).map((h) => [h.itemId, String(h.free)])) });
  const proposal = p.proposals[act];
  const phone = p.size === 'phone';
  return (
    <div className="containers__body">
      {choice}
      {!phone && (
        <div className="containers__tr is-head">
          <span>{t('containers.col.container')}</span>
          <span className="is-end">{t('containers.col.with')}</span>
          <span className="is-end">{t('containers.col.inDraft')}</span>
          <span className="is-end">{t(`containers.col.${act}`)}</span>
          <span className="is-end">{cur}</span>
        </div>
      )}
      {r.lines.map((l) => (
        <div key={l.held.itemId}>
          {phone ? (
            <div className="containers__pl">
              <span>
                {l.held.name}
                <small className="t-num">{[t('containers.body.with', { n: plainNumber(l.held.out) }), ...(l.held.drafts > 0 ? [t('containers.slip.inDraft', { n: plainNumber(l.held.drafts) })] : []), ...(prices(l.held.itemId) === '' ? [] : [prices(l.held.itemId)])].join(', ')}</small>
              </span>
              <span className="containers__plEnd">
                <Typed p={p} line={l} side={act} />
                {worth(l.held.itemId) !== '' && <span className="t-num">{`${cur} ${worth(l.held.itemId)}`}</span>}
              </span>
            </div>
          ) : (
            <div className="containers__tr">
              <span>
                {l.held.name}
                {prices(l.held.itemId) !== '' && <small className="containers__prices t-num">{prices(l.held.itemId)}</small>}
              </span>
              <span className="is-end t-num">{plainNumber(l.held.out)}</span>
              <span className="is-end t-num">{l.held.drafts > 0 ? plainNumber(l.held.drafts) : ''}</span>
              <span className="is-end">
                <Typed p={p} line={l} side={act} />
              </span>
              <span className="is-end t-num">{worth(l.held.itemId)}</span>
            </div>
          )}
          {l.over && (
            <div className="containers__over">
              <TooMany p={p} line={l} />
            </div>
          )}
        </div>
      ))}
      <Warnings p={p} r={r} />
      {act === 'lost' && r.lost !== null && r.lost.taxed && r.lost.taxMinor !== null && (
        <div className="containers__tr is-foot">
          <span>{t('containers.body.taxIn')}</span>
          <span />
          <span />
          <span />
          <span className="is-end t-num">{amount(r.lost.taxMinor)}</span>
        </div>
      )}
      {proposal !== undefined && (
        <div className="containers__saidRow">
          <Said of={proposal} />
        </div>
      )}
      <div className="containers__acts">
        {proposal === undefined && <Act label={t(`containers.body.all.${act}`)} tone="secondary" can={p.can[act]} right={t(act === 'back' ? `containers.right.${p.can.backRight}` : 'containers.right.post')} onPress={all} />}
        <span className="containers__gap" />
        {act === 'lost' && (
          <>
            <KeepDay p={p} />
            <KeepTax p={p} r={r} />
          </>
        )}
        <b className="t-num">{`${cur} ${amount(side?.amountMinor ?? 0)}`}</b>
        <Decline p={p} of={proposal} />
        {act === 'back' ? <BackAct p={p} r={r} /> : <KeepAct p={p} r={r} />}
      </div>
    </div>
  );
}

