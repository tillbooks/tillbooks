/**
 * What moves on the day a size changes (`item_unit_moves`): prices, the suppliers' packs, what is written with the old size, the
 * other units and the stock. Every price is the engine's; what does not come out even says so. A row leads to its figure.
 */
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { ChevronRightGlyph, WarnTriangleGlyph } from '../../../../components/icons';
import { ErrorBanner, PermissionDenied, Skeleton } from '../../../../components/states';
import { Segmented } from '../../../../components/Segmented';
import { formatDate, formatMoney, useT } from '../../../../i18n';
import { itemHref } from '../../../../lib/addresses';
import type { DeskRead } from '../../../../lib/useDesk';
import { unitWord } from '../parts/qty';
import { bySize, dayBefore, reduced, same, sizeOn, sizeText, type Unit } from './model';
import type { Moves, PriceMove, Side, Units } from './useUnits';
import { counted, inWords, qtyIn, sizeIn } from './words';

export type Open = (tab: 'preise' | 'einkauf' | 'lager') => (() => void) | null;

/** What does not come out even, or does not follow: the sign and its words, in the colour of a warning. */
function Warn({ children }: { children: ReactNode }) {
  return (
    <span className="ieu-warn">
      <WarnTriangleGlyph size={16} />
      {children}
    </span>
  );
}

function Row({ what, sub, value, note, hint, to, open, below }: { what: ReactNode; sub?: string; value?: ReactNode; note?: string; /** Said on hover: a fact the row has no room for. */ hint?: string; to?: string | (() => void) | null; /** The row unfolds what stands `below` it. */ open?: boolean; below?: ReactNode }) {
  const inner = (
    <>
      <span className="ieu-move__what">
        <span>{what}</span>
        {sub === undefined || sub === '' ? null : <span className="ieu-dim">{sub}</span>}
      </span>
      <span className="ieu-move__value">
        <span>{value}</span>
        {note === undefined || note === '' ? null : <span className="ieu-dim">{note}</span>}
      </span>
      {to === undefined || to === null ? <span /> : <ChevronRightGlyph size={14} />}
    </>
  );
  return (
    <li>
      {to === undefined || to === null ? (
        <div className="ieu-move" title={hint}>{inner}</div>
      ) : typeof to === 'string' ? (
        <Link className="ieu-move" to={to} title={hint}>
          {inner}
        </Link>
      ) : (
        <button type="button" className="ieu-move" title={hint} aria-expanded={open} onClick={to}>
          {inner}
        </button>
      )}
      {below}
    </li>
  );
}

/** A group and its rows, all of them, as on the picked page. `total`: how many the engine counted when it names only the newest. */
function Group({ title, rows, total = rows.length }: { title: string; rows: ReactNode[]; total?: number }) {
  const t = useT();
  if (rows.length === 0) return null;
  return (
    <section>
      <h3>{title}</h3>
      <ul className="ieu-moves__list">{rows}</ul>
      {total > rows.length ? <p className="ieu-dim">{t('itemEinheiten.more', { n: total - rows.length })}</p> : null}
    </section>
  );
}

const amount = (minor: number, currency: string, bare: boolean): string => (bare ? formatMoney(minor, currency).slice(currency.length + 1) : formatMoney(minor, currency)).replace('-', '−');

function PriceRow({ p, stock, bare, to }: { p: PriceMove; stock: string; bare: boolean; to: (() => void) | null }) {
  const t = useT();
  const unit = p.unit ?? stock;
  const text = ({ priceMinor, currency }: Side) => (priceMinor === null || currency === null ? t('itemEinheiten.uneven') : amount(priceMinor, currency, bare));
  const who = p.source === 'item' ? t('itemEinheiten.everybody') : p.source === 'credit' ? t('itemEinheiten.returned') : (p.name ?? '');
  const milli = (n: number) => qtyIn(t, n / 1000, p.workedOutFrom ?? unit);
  const [low, high] = [p.fromQtyMilli ?? 0, p.belowQtyMilli ?? 0];
  const range = [low > 1 ? t('itemEinheiten.fromQty', { n: milli(low) }) : '', high > 0 ? t('itemEinheiten.belowQty', { n: milli(high) }) : ''];
  const { stated } = p.to;
  const [was, now] = [p.from.stated, p.to.stated];
  const stays = stated !== undefined && was !== undefined && now !== undefined && was.minor === now.minor && was.unit === now.unit && (stated.unit ?? stock) !== unit;
  const others = (p.from.by !== null && p.to.by !== null && p.from.by !== p.to.by) || p.from.priceListId !== p.to.priceListId;
  const sub = [
    p.segments === undefined ? '' : p.segments.join(' + '),
    p.source === 'group' && p.priceGroup !== undefined ? p.priceGroup : '',
    ...range,
    others ? t('itemEinheiten.otherPrice') : stays ? t('itemEinheiten.stated', { amount: amount(stated.minor, p.to.currency ?? p.from.currency ?? '', bare || (p.to.currency ?? p.from.currency) === null), unit: unitWord(t, stated.unit ?? stock) }) : '',
  ].filter((x) => x !== '').join(', ');
  return (
    <Row
      what={who}
      sub={sub}
      // No line is charged this: the price stands in the other unit.
      hint={p.workedOutFrom === undefined ? undefined : t('itemEinheiten.converted')}
      value={
        p.to.priceMinor === null ? (
          <Warn>{t('itemEinheiten.uneven')}</Warn>
        ) : (
          <>
            {p.from.priceMinor === null ? <Warn>{t('itemEinheiten.uneven')}</Warn> : text(p.from)} <span className="ieu-arrow">→</span> <b>{text(p.to)}</b>
          </>
        )
      }
      note={t('itemEinheiten.per', { unit: unitWord(t, unit) })}
      to={to}
    />
  );
}

export function MovesCard({ read, data, day, days, onDay, open, wide }: { read: DeskRead<Moves>; data: Units & { stock: string }; day: string; days: readonly string[]; onDay: (day: string) => void; open: Open; wide: boolean }) {
  const t = useT();
  const { value, error, again } = read;
  return (
    <section className="ip-card ieu-moves" data-wide={wide || undefined} aria-busy={read.reading}>
      <div className="ip-card__head">
        <h2>{t('itemEinheiten.fromDay', { day: formatDate(day) })}</h2>
      </div>
      {days.length < 2 ? null : (
        <div className="ieu-days">
          <Segmented label={t('itemEinheiten.whichDay')} value={day} onChange={onDay} options={days.slice(0, 5).map((d) => ({ value: d, label: formatDate(d) }))} />
        </div>
      )}
      {error === null ? null : error.error === 'permission_denied' ? <PermissionDenied /> : <ErrorBanner error={error} context="read" onRetry={again} />}
      {value === null ? error === null ? <Skeleton rows={4} /> : null : <Groups m={value} data={data} open={open} />}
    </section>
  );
}

function Groups({ m, data, open }: { m: Moves; data: Units & { stock: string }; open: Open }) {
  const t = useT();
  const { units, stock } = data;
  const [eve, day] = [dayBefore(m.day), m.day];
  const currencies = [...new Set(m.prices.flatMap((p) => [p.from.currency, p.to.currency]).filter((c): c is string => c !== null))];
  const bare = currencies.length === 1;
  const names = m.units.map((u) => u.unit);
  // First what one piece and the changed unit cost; a unit that keeps its size comes after them.
  const rank = (p: PriceMove): number => ((p.unit ?? stock) === stock ? 0 : names.includes(p.unit as string) ? 1 : 2);
  // As on the picked page: a price that stands in a unit which changes is shown per piece, one that stands per piece is shown per
  // changed unit. What the engine works out for any further unit is not listed.
  const shown = (p: PriceMove): boolean => {
    const stated = p.to.stated ?? p.from.stated;
    if (stated === undefined) return true;
    const [stands, reads] = [stated.unit ?? stock, p.unit ?? stock];
    return stands === reads || (names.includes(stands) && reads === stock) || (stands === stock && names.includes(reads));
  };
  const prices = m.prices.filter(shown).sort((a, b) => rank(a) - rank(b));
  const others = bySize(units, day).filter((u) => !names.includes(u.unit) && inWords(t, units, u, eve, stock) !== inWords(t, units, u, day, stock));
  /** The written line whose paper lies open under its row. */
  const [paper, setPaper] = useState<string | null>(null);
  const onHand = m.onHand > 0 && Number.isInteger(m.onHand) ? { num: m.onHand, den: 1 } : m.onHand > 0 ? reduced(Math.round(m.onHand * 1000), 1000) : null;
  return (
    <div className="ieu-moves__groups">
      <Group
        title={bare ? t('itemEinheiten.group.pricesIn', { currency: currencies[0] as string }) : t('itemEinheiten.group.prices')}
        rows={[
          ...prices.map((p, i) => <PriceRow key={`p${i}`} p={p} stock={stock} bare={bare} to={open('preise')} />),
          ...m.sets.map((s) => <Row key={s.itemId} what={s.name} value={t('itemEinheiten.setPrice')} to={itemHref(s.itemId, 'preise')} />),
        ]}
      />
      {m.payersLeft === 0 ? null : <p className="ieu-dim">{t('itemEinheiten.payersLeft', { n: m.payersLeft })}</p>}
      <Group
        title={t('itemEinheiten.group.buying')}
        rows={m.packs.map((p) => (
          <Row key={`${p.supplierContactId} ${p.unit}`} what={p.supplierName ?? '–'} sub={t('itemEinheiten.pack', { unit: unitWord(t, p.unit) })} value={p.follows ? qtyIn(t, p.factor, stock) : <Warn>{t('itemEinheiten.packStays', { n: sizeText({ num: p.factor, den: 1 }) })}</Warn>} to={open('einkauf')} />
        ))}
      />
      <Group
        title={t('itemEinheiten.group.written')}
        total={m.writtenCount}
        rows={m.written.map((w, i) => {
          const key = `${w.kind} ${w.id} ${i}`;
          const pieces = reduced(w.quantityMilli * w.num, 1000 * w.den);
          return (
            <Row
              key={key}
              what={w.number ?? t(`itemEinheiten.kind.${w.type ?? w.kind}`)}
              sub={[
                // A Serie runs: it is no draft. Its rhythm stands where a paper has its kind.
                w.kind === 'recurring_schedule' ? (w.number === null ? '' : t('itemEinheiten.kind.recurring_schedule')) : w.number === null ? t('itemEinheiten.draft') : t(`itemEinheiten.kind.${w.type ?? w.kind}`),
                w.kind === 'recurring_schedule' && w.interval !== undefined ? t(`itemEinheiten.rhythm.${w.interval}`) : '',
                w.contactName ?? '',
              ].filter((x) => x !== '').join(', ')}
              value={t('itemEinheiten.writtenWith', { qty: qtyIn(t, w.quantityMilli / 1000, w.unit), size: sizeText(w) })}
              open={paper === key}
              to={() => setPaper(paper === key ? null : key)}
              below={
                paper !== key ? null : (
                  <dl className="ieu-paper">
                    {w.date === null ? null : (
                      <>
                        <dt>{t('itemEinheiten.paperOf')}</dt>
                        <dd>{formatDate(w.date)}</dd>
                      </>
                    )}
                    <dt>{t('itemEinheiten.paperQty')}</dt>
                    <dd>
                      {qtyIn(t, w.quantityMilli / 1000, w.unit)} = {sizeIn(t, pieces, stock)}
                    </dd>
                  </dl>
                )
              }
            />
          );
        })}
      />
      {m.withheld === undefined ? null : <p className="ieu-dim">{t('itemEinheiten.withheld')}</p>}
      <Group
        title={t('itemEinheiten.group.others')}
        rows={others.map((u) => (
          <Row
            key={u.unit}
            what={qtyIn(t, 1, u.unit)}
            sub={same(sizeOn(u, eve), sizeOn(u, day)) ? t('itemEinheiten.stays', { size: sizeIn(t, sizeOn(u, day), stock) }) : ''}
            value={
              <>
                {inWords(t, units, u, eve, stock) || sizeIn(t, sizeOn(u, eve), stock)} <span className="ieu-arrow">→</span> <b>{inWords(t, units, u, day, stock) || sizeIn(t, sizeOn(u, day), stock)}</b>
              </>
            }
          />
        ))}
      />
      <Group
        title={t('itemEinheiten.group.stock')}
        rows={
          onHand === null
            ? []
            : units.filter((u) => names.includes(u.unit)).map((u) => (
                <Row
                  key={u.unit}
                  what={t('itemEinheiten.onHand', { n: sizeIn(t, onHand, stock) })}
                  sub={`${counted(t, onHand, u, eve, stock)} → ${counted(t, onHand, u, day, stock)}`}
                />
              ))
        }
      />
    </div>
  );
}

/** Whether anything of a unit changes on that day. */
export const changesOn = (units: readonly Unit[], day: string): boolean => units.some((u) => !same(sizeOn(u, dayBefore(day)), sizeOn(u, day)));
