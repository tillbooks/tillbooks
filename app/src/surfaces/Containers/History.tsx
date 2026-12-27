/** «Verlauf»: the invoices, credit notes and kept deposits of one customer, newest first, each with its way back. */
import { Link } from 'react-router-dom';

import { formatDate, useT } from '../../i18n';
import { documentHref } from '../../lib/addresses';
import { plainNumber } from '../../lib/plainNumber';
import { Act } from './Slip';
import { amount, pieces, type Detail, type Keep, type Note, type Size } from './containers';

interface Event {
  key: string;
  day: string;
  rank: number;
  paper: string;
  words: string;
  minor: number | null;
  note?: Note;
  keep?: Keep;
}

export function History({ detail, size, names, stillMinor, itemId, asOf, can, busy, onCancel, onTakeBack }: {
  detail: Detail | null;
  size: Size;
  names: readonly string[];
  stillMinor: number;
  /** Only this container (`board`). */
  itemId?: string | undefined;
  asOf: string | null;
  can: { back: boolean; lost: boolean; cancel: boolean };
  busy: boolean;
  onCancel: (n: Note) => void;
  onTakeBack: (k: Keep) => void;
}) {
  const t = useT();
  const cur = t('containers.cur');
  if (detail === null) return <div className="containers__none" aria-busy="true" />;
  const mine = (id: string) => itemId === undefined || id === itemId;
  const count = (lines: readonly { itemId: string; name: string; qty: number }[]) =>
    lines
      .filter((l) => mine(l.itemId))
      .map((l) => pieces(plainNumber(l.qty), l.qty === 1, l.name, names))
      .join(', ');
  const worth = (lines: readonly { itemId: string; qty: number; unitMinor: number }[]) => lines.reduce((n, l) => n + (mine(l.itemId) ? l.qty * l.unitMinor : 0), 0);
  const events: Event[] = [
    ...detail.lines.filter((l) => mine(l.itemId)).map((l) => ({ key: `o${l.documentId}:${l.position}`, day: l.day, rank: 0, paper: l.number, words: t('containers.history.out', { pieces: count([l]) }), minor: l.qty * l.unitMinor })),
    ...detail.notes
      .filter((n) => n.lines.some((l) => mine(l.itemId)))
      .map((n) => {
        const draft = n.status === 'draft';
        const what = t('containers.history.back', { pieces: count(n.lines) });
        return { key: `n${n.id}`, day: n.day, rank: 1, paper: n.number ?? t('containers.history.draft'), words: draft ? `${what}, ${cur} ${amount(worth(n.lines))}` : what, minor: draft ? null : -worth(n.lines), note: n };
      }),
    ...detail.keeps
      .filter((k) => (k.takenBackOn === null || (asOf !== null && k.takenBackOn > asOf)) && k.lines.some((l) => mine(l.itemId)))
      .map((k) => ({ key: `k${k.id}`, day: k.day, rank: 2, paper: t('containers.history.deposit'), words: t('containers.history.kept', { pieces: count(k.lines) }), minor: -worth(k.lines), keep: k })),
  ].sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : b.rank - a.rank));
  const act = (e: Event) => {
    if (e.note !== undefined) {
      const n = e.note;
      // It gives goods back too: cancelling it here would cancel those unseen.
      if (n.withGoods) {
        return (
          <Link className="btn btn--secondary" to={documentHref(n.id)}>
            {t('containers.history.open')}
          </Link>
        );
      }
      return <Act label={t(n.status === 'draft' ? 'containers.history.discard' : 'containers.history.cancel')} tone="secondary" can={can.back && (n.status === 'draft' || can.cancel)} right={t(can.back ? 'containers.right.cancel' : 'containers.right.issue')} busy={busy} onPress={() => onCancel(n)} />;
    }
    const k = e.keep;
    if (k === undefined) return null;
    return <Act label={t('containers.history.takeBack')} tone="secondary" can={can.lost && can.cancel} right={t(can.lost ? 'containers.right.cancel' : 'containers.right.post')} busy={busy} onPress={() => onTakeBack(k)} />;
  };
  if (size === 'phone') {
    return (
      <>
        {events.map((e) => (
          <div key={e.key} className="containers__pl">
            <span>
              {e.words}
              <small className="t-num">{`${formatDate(e.day)}, ${e.paper}`}</small>
            </span>
            <span className="containers__plEnd">
              {e.minor !== null && <span className="t-num">{`${cur} ${amount(e.minor)}`}</span>}
              {act(e)}
            </span>
          </div>
        ))}
        <div className="containers__pl is-strong">
          <span>{t('containers.history.still')}</span>
          <span className="t-num">{`${cur} ${amount(stillMinor)}`}</span>
        </div>
      </>
    );
  }
  return (
    <div className="containers__hist">
      <div className="containers__tr is-head">
        <span>{t('containers.col.date')}</span>
        <span>{t('containers.col.paper')}</span>
        <span>{t('containers.col.container')}</span>
        <span className="is-end">{cur}</span>
        <span />
      </div>
      {events.map((e) => (
        <div key={e.key} className="containers__tr">
          <span className="t-num">{formatDate(e.day)}</span>
          <span className="t-num">{e.paper}</span>
          <span>{e.words}</span>
          <span className="is-end t-num">{e.minor === null ? '' : amount(e.minor)}</span>
          <span className="containers__do">{act(e)}</span>
        </div>
      ))}
      <div className="containers__tr is-foot">
        <span />
        <span />
        <span>{t('containers.history.still')}</span>
        <span className="is-end t-num">{amount(stillMinor)}</span>
        <span />
      </div>
    </div>
  );
}
