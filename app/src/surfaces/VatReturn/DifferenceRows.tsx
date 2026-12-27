/**
 * The bookings behind «Abstimmung offen» (round 4, the owner: "no dead ends"): each booking whose 2200 movement the
 * form does not carry, with its share of the difference, from `vat_period_checks.difference`. A row opens its
 * booking in the panel beside the form; a rest no booking carries is its own row «nicht zugeordnet».
 */
import { useT, formatDate } from '../../i18n';
import { ChevronGlyph } from './glyphs';
import type { VatDifferenceRow, VatDifferenceView } from './model';
import { figure } from './money';

export function DifferenceRows({ difference, onOpen }: { difference: VatDifferenceView; onOpen: (row: VatDifferenceRow) => void }) {
  const t = useT();
  const more = difference.total - difference.rows.length;
  return (
    <section className="vr-diff" aria-label={t('vat.return.side.diffRows')}>
      <ul className="vr-diff-list">
        {difference.rows.map((r) => (
          <li key={r.id}>
            <button type="button" className="vr-diff-row" onClick={() => onOpen(r)}>
              <span className="vr-diff-date t-money">{formatDate(r.date)}</span>
              <span className="vr-diff-text">{r.description ?? r.ref ?? r.id}</span>
              <span className="vr-diff-amount t-money">{figure(r.amountMinor)}</span>
              <ChevronGlyph className="vr-chevron" size={16} />
            </button>
          </li>
        ))}
        {difference.unattributedMinor !== 0 && (
          <li>
            <span className="vr-diff-row vr-diff-row--rest">
              <span className="vr-diff-date" />
              <span className="vr-diff-text">{t('vat.return.side.diffNone')}</span>
              <span className="vr-diff-amount t-money">{figure(difference.unattributedMinor)}</span>
            </span>
          </li>
        )}
      </ul>
      {more > 0 && <p className="vr-diff-more">{t('vat.return.side.diffMore', { count: more })}</p>}
    </section>
  );
}
